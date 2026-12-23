import { Router, type Request, type Response, type NextFunction } from "express";
import {
  db,
  tenantsTable,
  studentSubscriptionsTable,
  tenantUsageSnapshotsTable,
  subscriptionPaymentsTable,
  studentKpTable,
  kpLedgerTable,
  kpPendingGrantsTable,
  questionLocksTable,
} from "@workspace/db";
import { eq, and, desc, gte, sql, isNull, inArray } from "drizzle-orm";
import { marketQuestionsTable } from "@workspace/db";
import crypto from "node:crypto";
import { requireAuth } from "../lib/auth";
import { generateLicenseKey, compareLicenseKeys } from "../lib/license";
import { logger } from "../lib/logger";
import { annualPrice, bearerMatches, checkoutEmail, extendYear, financeSummary,
  FINAL_FAILURES, normalizePhone, palmConfig, requestPayment, validOrderId,
  verifyPayment } from "../lib/palmpesa";

const router = Router();

// ---------------------------------------------------------------------------
// SUPER-ADMIN ROUTES (used by the central admin web UI)
// All require an `admin` role JWT. In a real deployment, this is its own
// "central" admin account distinct from any per-school admin.
// ---------------------------------------------------------------------------

// Hard separation from per-school admin: only the dedicated super-admin role
// can touch the central control plane. A school's `admin@school.tz` (role
// "admin") is intentionally NOT enough — central routes must not leak data
// across tenants or expose other schools' license keys.
router.use("/central/v1/admin", requireAuth(["super_admin"]));

/** Mask all but the prefix and last 4 chars of a license key. */
function maskLicenseKey(key: string): string {
  if (key.length <= 16) return "•".repeat(key.length);
  return `${key.slice(0, 12)}${"•".repeat(key.length - 16)}${key.slice(-4)}`;
}

router.get("/central/v1/admin/tenants", async (_req, res) => {
  const tenants = await db.select().from(tenantsTable).orderBy(tenantsTable.id);

  // Counts + latest usage per tenant — N+1 is fine at the scale we're targeting
  // (the user said "more than 10 schools"; even 10,000 tenants is trivial).
  const enriched = await Promise.all(
    tenants.map(async (t) => {
      const subs = await db
        .select()
        .from(studentSubscriptionsTable)
        .where(eq(studentSubscriptionsTable.tenant_id, t.id));
      const active = subs.filter((s) => s.status === "active").length;
      const mrr = subs
        .filter((s) => s.status === "active")
        .reduce((sum, s) => sum + (s.monthly_price_tsh ?? 0), 0);
      const [latestUsage] = await db
        .select()
        .from(tenantUsageSnapshotsTable)
        .where(eq(tenantUsageSnapshotsTable.tenant_id, t.id))
        .orderBy(desc(tenantUsageSnapshotsTable.snapshot_at))
        .limit(1);
      // Mask license keys in the list view to keep them out of dashboards,
      // shoulder-surfing, screen recordings, and copy-pasted screenshots. Full
      // value is only available on the detail endpoint, which is also a
      // separate explicit request a super-admin has to make.
      return {
        ...t,
        license_key: maskLicenseKey(t.license_key),
        students_total: subs.length,
        students_active: active,
        mrr_tsh: mrr,
        latest_usage: latestUsage ?? null,
      };
    }),
  );
  res.json({ tenants: enriched });
});

router.post("/central/v1/admin/tenants", async (req, res) => {
  const { name, slug, region, plan, contact_email, contact_phone, students_cap } = req.body ?? {};
  if (!name || !slug) {
    res.status(400).json({ error: "name and slug are required" });
    return;
  }
  const existing = await db.select().from(tenantsTable).where(eq(tenantsTable.slug, slug));
  if (existing.length > 0) {
    res.status(409).json({ error: "A tenant with that slug already exists" });
    return;
  }
  const license_key = generateLicenseKey();
  const [created] = await db
    .insert(tenantsTable)
    .values({
      name,
      slug,
      region: region ?? "Tanzania",
      plan: plan ?? "standard",
      license_key,
      contact_email: contact_email ?? null,
      contact_phone: contact_phone ?? null,
      students_cap: students_cap ?? 500,
    })
    .returning();
  res.status(201).json({ tenant: created });
});

router.get("/central/v1/admin/tenants/:id", async (req, res) => {
  const id = Number(req.params.id);
  const [tenant] = await db.select().from(tenantsTable).where(eq(tenantsTable.id, id));
  if (!tenant) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const subscriptions = await db
    .select()
    .from(studentSubscriptionsTable)
    .where(eq(studentSubscriptionsTable.tenant_id, id))
    .orderBy(studentSubscriptionsTable.student_code);
  const usage = await db
    .select()
    .from(tenantUsageSnapshotsTable)
    .where(eq(tenantUsageSnapshotsTable.tenant_id, id))
    .orderBy(desc(tenantUsageSnapshotsTable.snapshot_at))
    .limit(20);
  res.json({ tenant, subscriptions, usage });
});

router.post("/central/v1/admin/tenants/:id/subscriptions", async (req, res) => {
  const tenant_id = Number(req.params.id);
  const { student_code, student_name, plan, status, monthly_price_tsh, parent_phone, expires_at } = req.body ?? {};
  if (!student_code || !student_name) {
    res.status(400).json({ error: "student_code and student_name are required" });
    return;
  }
  const existing = await db
    .select()
    .from(studentSubscriptionsTable)
    .where(
      and(
        eq(studentSubscriptionsTable.tenant_id, tenant_id),
        eq(studentSubscriptionsTable.student_code, student_code),
      ),
    );
  const expiresDate = expires_at ? new Date(expires_at) : null;
  if (existing.length > 0) {
    const [updated] = await db
      .update(studentSubscriptionsTable)
      .set({
        student_name,
        plan: plan ?? existing[0].plan,
        status: status ?? existing[0].status,
        monthly_price_tsh: monthly_price_tsh ?? existing[0].monthly_price_tsh,
        parent_phone: parent_phone ?? existing[0].parent_phone,
        expires_at: expiresDate ?? existing[0].expires_at,
        last_payment_at: status === "active" ? new Date() : existing[0].last_payment_at,
        updated_at: new Date(),
      })
      .where(eq(studentSubscriptionsTable.id, existing[0].id))
      .returning();
    res.json({ subscription: updated });
    return;
  }
  const [created] = await db
    .insert(studentSubscriptionsTable)
    .values({
      tenant_id,
      student_code,
      student_name,
      plan: plan ?? "basic",
      status: status ?? "active",
      monthly_price_tsh: monthly_price_tsh ?? 5000,
      parent_phone: parent_phone ?? null,
      expires_at: expiresDate,
      last_payment_at: status === "active" ? new Date() : null,
    })
    .returning();
  res.status(201).json({ subscription: created });
});

router.delete("/central/v1/admin/tenants/:id/subscriptions/:studentCode", async (req, res) => {
  const tenant_id = Number(req.params.id);
  const student_code = req.params.studentCode;
  await db
    .delete(studentSubscriptionsTable)
    .where(
      and(
        eq(studentSubscriptionsTable.tenant_id, tenant_id),
        eq(studentSubscriptionsTable.student_code, student_code),
      ),
    );
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// SCHOOL-FACING SYNC API
// Called by each school's local api-server. Auth is the per-tenant license key
// in `x-tenant-license-key`. NEVER use a JWT here — these calls happen
// machine-to-machine without a user session.
// ---------------------------------------------------------------------------

async function authenticateTenant(req: Request, res: Response, next: NextFunction): Promise<void> {
  const provided = (req.header("x-tenant-license-key") ?? "").trim();
  if (!provided) {
    res.status(401).json({ error: "Missing x-tenant-license-key" });
    return;
  }
  const tenants = await db.select().from(tenantsTable);
  const tenant = tenants.find((t) => compareLicenseKeys(t.license_key, provided));
  if (!tenant || !tenant.active) {
    res.status(403).json({ error: "Invalid or inactive tenant license" });
    return;
  }
  (req as Request & { tenant?: typeof tenant }).tenant = tenant;
  next();
}

/**
 * POST /central/v1/roster — the school pushes who it actually has.
 * Body: { students: [{ student_code, student_name, grade? }] }
 *
 * Why this exists: subscriptions live here, keyed by tenant + student_code,
 * but until now nothing created them. A school onboarded by photographing its
 * class lists ended up with 600 students and zero subscription rows — and
 * `/central/v1/payments/initiate` refuses a student with no subscription, so
 * a parent could not even pay. Enforcement without provisioning locks a school
 * out instead of collecting money from it.
 *
 * So the roster push is the provisioning step. Every student the school knows
 * about gets a `trial` subscription expiring TRIAL_DAYS out; the trial window
 * is the school's runway to collect before anything is ever gated.
 *
 * It is deliberately additive. A student missing from the push is NOT
 * cancelled: a half-finished roster import, a class photographed but not yet
 * committed, or a sync that raced a delete must never silently end a paid
 * subscription. Removal stays an explicit operator action.
 */
const TRIAL_DAYS = Math.max(1, Number(process.env["SUBSCRIPTION_TRIAL_DAYS"] ?? 30));
// K9 is sold per student per YEAR — the parent is buying a learning profile
// that builds over a school year, not a month's access to an app they cannot
// even open. The school collects it alongside its own fees.
const ANNUAL_TSH = Math.max(0, Number(process.env["SUBSCRIPTION_ANNUAL_TSH"] ?? 30_000));
const normalisedMonthly = (annual: number) => Math.round(annual / 12);

router.post("/central/v1/roster", authenticateTenant, async (req, res) => {
  const tenant = (req as Request & { tenant?: typeof tenantsTable.$inferSelect }).tenant!;
  const raw = Array.isArray(req.body?.students) ? req.body.students : [];
  if (raw.length === 0) {
    res.status(400).json({ error: "students must be a non-empty array" });
    return;
  }
  if (raw.length > 5000) {
    res.status(413).json({ error: "push at most 5000 students at a time" });
    return;
  }

  type Incoming = { student_code: string; student_name: string; grade: string | null };
  const students: Incoming[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const code = String((entry as Record<string, unknown>)?.["student_code"] ?? "").trim();
    const name = String((entry as Record<string, unknown>)?.["student_name"] ?? "").trim();
    const grade = String((entry as Record<string, unknown>)?.["grade"] ?? "").trim();
    if (!code || !name || seen.has(code)) continue;
    seen.add(code);
    students.push({ student_code: code.slice(0, 64), student_name: name.slice(0, 200), grade: grade || null });
  }
  if (students.length === 0) {
    res.status(400).json({ error: "no usable students in the push" });
    return;
  }

  const existing = await db
    .select({
      student_code: studentSubscriptionsTable.student_code,
      status: studentSubscriptionsTable.status,
    })
    .from(studentSubscriptionsTable)
    .where(eq(studentSubscriptionsTable.tenant_id, tenant.id));
  const known = new Map(existing.map((e) => [e.student_code, e.status]));

  const toCreate = students.filter((s) => !known.has(s.student_code));
  // The cap is the operator's commercial limit and this is the one place it
  // can actually bite. Provision up to it and report the overflow by name,
  // rather than silently dropping students or silently exceeding the plan.
  const room = Math.max(0, tenant.students_cap - known.size);
  const provisioning = toCreate.slice(0, room);
  const overCap = toCreate.slice(room);

  const expires = new Date(Date.now() + TRIAL_DAYS * 86_400_000);
  let created = 0;
  for (const student of provisioning) {
    const [row] = await db
      .insert(studentSubscriptionsTable)
      .values({
        tenant_id: tenant.id,
        student_code: student.student_code,
        student_name: student.student_name,
        plan: "trial",
        status: "trial",
        billing_period: "year",
        period_price_tsh: ANNUAL_TSH,
        monthly_price_tsh: normalisedMonthly(ANNUAL_TSH),
        expires_at: expires,
      })
      .onConflictDoNothing({
        target: [studentSubscriptionsTable.tenant_id, studentSubscriptionsTable.student_code],
      })
      .returning({ id: studentSubscriptionsTable.id });
    if (row) created += 1;
  }

  // Keep names in step with the school's own roster — a student the school
  // renamed after a misread class list should not stay misspelled on the
  // parent's receipt. Nothing else about an existing subscription is touched.
  let renamed = 0;
  for (const student of students) {
    if (!known.has(student.student_code)) continue;
    const [row] = await db
      .update(studentSubscriptionsTable)
      .set({ student_name: student.student_name, updated_at: new Date() })
      .where(
        and(
          eq(studentSubscriptionsTable.tenant_id, tenant.id),
          eq(studentSubscriptionsTable.student_code, student.student_code),
          sql`${studentSubscriptionsTable.student_name} <> ${student.student_name}`,
        ),
      )
      .returning({ id: studentSubscriptionsTable.id });
    if (row) renamed += 1;
  }

  if (overCap.length > 0) {
    logger.warn(
      { tenant_id: tenant.id, cap: tenant.students_cap, over: overCap.length },
      "roster push exceeded the tenant student cap",
    );
  }

  res.json({
    pushed: students.length,
    created,
    renamed,
    already_known: known.size,
    students_cap: tenant.students_cap,
    over_cap: overCap.map((s) => s.student_code),
    trial_days: TRIAL_DAYS,
    trial_expires_at: expires.toISOString(),
    annual_price_tsh: ANNUAL_TSH,
  });
});

/**
 * POST /central/v1/subscriptions/activate — the school collected the money.
 * Body: { student_code, months?, reference?, collected_by? }
 *
 * This is the shape the commercial model actually takes in a Tanzanian
 * school: the K9 annual fee goes on the same fee slip as everything else, the
 * bursar receipts it with the rest, and central simply hears "this student is
 * paid up until <date>". No parent is asked to run a separate app payment for
 * a service their child accesses through the school's own computers.
 *
 * The subscription is keyed to the STUDENT, never a phone or a device, so it
 * survives a parent changing SIM, a sibling using the same number, and the
 * child moving between classes.
 *
 * Extension is from whichever is later — today or the current expiry — so
 * paying early adds a year rather than losing the remainder.
 */
router.post("/central/v1/subscriptions/activate", authenticateTenant, async (req, res) => {
  const tenant = (req as Request & { tenant?: { id: number } }).tenant!;
  const studentCode = String(req.body?.student_code ?? "").trim();
  const months = Number(req.body?.months ?? 12);
  if (!Number.isSafeInteger(months) || months < 1 || months > 36) {
    res.status(400).json({error:"months must be a whole number from 1 to 36"}); return;
  }
  const reference = String(req.body?.reference ?? "").trim().slice(0, 120) || null;
  // Tenant licenses may record school collections only; provider receipts
  // and parent payment provenance are never accepted as client declarations.
  const collectedBy = "school";
  if (!studentCode) {
    res.status(400).json({ error: "student_code required" });
    return;
  }

  const result = await db.transaction(async tx => {
    const [existing] = await tx.select().from(studentSubscriptionsTable).where(and(
      eq(studentSubscriptionsTable.tenant_id, tenant.id),
      eq(studentSubscriptionsTable.student_code, studentCode),
    )).for("update");
    if (!existing) return null;
    if (reference && existing.collected_by === "school" && existing.collection_reference === reference)
      return existing; // Immediate replay of school-collected activation.
    const from = existing.expires_at && existing.expires_at > new Date() ? existing.expires_at : new Date();
    const until = new Date(from);
    until.setMonth(until.getMonth() + months);
    const [updated] = await tx.update(studentSubscriptionsTable).set({
      status:"active",plan:"learning",billing_period:months===12?"year":"month",
      period_price_tsh:months===12?ANNUAL_TSH:Math.round((ANNUAL_TSH/12)*months),
      monthly_price_tsh:normalisedMonthly(ANNUAL_TSH),collected_by:collectedBy,
      collection_reference:reference,last_payment_at:new Date(),expires_at:until,updated_at:new Date(),
    }).where(eq(studentSubscriptionsTable.id,existing.id)).returning();
    return updated ?? null;
  });
  if (!result) {
    res.status(404).json({error:"That student is not on this school's roster yet."}); return;
  }
  res.json({subscription:result,expires_at:result.expires_at?.toISOString() ?? null});
});

router.post("/central/v1/sync", authenticateTenant, async (req, res) => {
  const tenant = (req as Request & { tenant?: { id: number } }).tenant!;
  const ip = (req.headers["x-forwarded-for"] as string) ?? req.socket.remoteAddress ?? null;
  await db
    .update(tenantsTable)
    .set({ last_sync_at: new Date(), last_sync_ip: ip })
    .where(eq(tenantsTable.id, tenant.id));
  const subs = await db
    .select()
    .from(studentSubscriptionsTable)
    .where(eq(studentSubscriptionsTable.tenant_id, tenant.id));
  res.json({
    tenant_id: tenant.id,
    server_time: new Date().toISOString(),
    subscriptions: subs.map((s) => ({
      student_code: s.student_code,
      student_name: s.student_name,
      status: s.status,
      plan: s.plan,
      monthly_price_tsh: s.monthly_price_tsh,
      billing_period: "year",
      period_price_tsh: annualPrice(s.billing_period, s.period_price_tsh, ANNUAL_TSH),
      parent_phone: s.parent_phone,
      expires_at: s.expires_at?.toISOString() ?? null,
    })),
  });
});

// ---------------------------------------------------------------------------
// PAYMENT / STK PUSH ROUTES — parent app initiates via local school server,
// which proxies to here. License-key authed (school <-> central). After verified
// provider confirmation, we extend the student's subscription and notify the bursar
// via the subscription_payments rows they read from /admin endpoints below.
// ---------------------------------------------------------------------------

// A request reservation binds every later provider observation to a tenant,
// student, price and immutable transaction ID. Legacy demo rows are not
// eligible for provider verification or genuine receipts.
type PayRow = typeof subscriptionPaymentsTable.$inferSelect;
function expected(row: PayRow) {
  return { transaction_id: row.checkout_request_id, order_id: row.provider_order_id, amount: row.amount_tsh };
}
function publicPayment(row: PayRow) {
  const { payer_name: _name, payer_email: _email, ...safe } = row;
  // Historical simulated successes cannot be presented as real payments.
  if (safe.provider !== "palmpesa" || (safe.status === "success" && !safe.verified_at)) {
    return { ...safe, status: "failed", mpesa_receipt: null,
      failure_reason: "Historical payment not provider verified", kp_granted: 0 };
  }
  return { ...safe, kp_granted: 0 }; // Tenant-safe membership grant integration pending.
}

async function reconcilePayment(row: PayRow, orderId: string): Promise<void> {
  const config = palmConfig();
  if (!config || row.provider !== "palmpesa") throw new Error("PalmPesa unavailable");
  const status = await verifyPayment(config, expected(row), orderId);
  await db.transaction(async tx => {
    // Both initiation and settlement lock subscription first to avoid deadlocks.
    const [sub] = await tx.select().from(studentSubscriptionsTable).where(and(
      eq(studentSubscriptionsTable.tenant_id, row.tenant_id),
      eq(studentSubscriptionsTable.student_code, row.student_code),
    )).for("update");
    const [p] = await tx.select().from(subscriptionPaymentsTable)
      .where(eq(subscriptionPaymentsTable.id,row.id)).for("update");
    if (!p || p.provider !== "palmpesa" || p.checkout_request_id !== status.transaction_id ||
      p.amount_tsh !== status.amount || (p.provider_order_id && p.provider_order_id !== status.order_id)) {
      throw new Error("Reserved payment identity mismatch");
    }
    // A real completion is final, including duplicate or out-of-order callbacks.
    if (p.status === "success" && p.verified_at) return;
    if (status.status === "COMPLETED") {
      if (!sub || !status.reference) throw new Error("Paid subscription needs operator reconciliation");
      const now = new Date();
      await tx.update(studentSubscriptionsTable).set({
        status:"active", plan:"learning", billing_period:"year", period_price_tsh:p.amount_tsh,
        monthly_price_tsh:normalisedMonthly(p.amount_tsh), collected_by:"parent_palmpesa",
        collection_reference:status.order_id, last_payment_at:now,
        expires_at:extendYear(sub.expires_at,now), updated_at:now,
      }).where(eq(studentSubscriptionsTable.id,sub.id));
      await tx.update(subscriptionPaymentsTable).set({
        provider_order_id:status.order_id, status:"success", mpesa_receipt:status.reference,
        verified_at:now, completed_at:now, failure_reason:null,
      }).where(eq(subscriptionPaymentsTable.id,p.id));
    } else if (FINAL_FAILURES.has(status.status)) {
      await tx.update(subscriptionPaymentsTable).set({
        provider_order_id:status.order_id, status:"failed", failure_reason:status.status,
        completed_at:new Date(),
      }).where(eq(subscriptionPaymentsTable.id,p.id));
    } else if (p.status === "pending") {
      await tx.update(subscriptionPaymentsTable).set({provider_order_id:status.order_id})
        .where(eq(subscriptionPaymentsTable.id,p.id));
    }
  });
}

async function initiatePalmPayment(req: Request, res: Response, tenant: {id:number}) {
  const config = palmConfig();
  if (!config || process.env["K9_PALMPESA_ENABLED"] !== "true") {
    res.status(503).json({error:"Live payment requests are not enabled"}); return;
  }
  const code = typeof req.body?.student_code === "string" ? req.body.student_code.trim() : "";
  const phone = typeof req.body?.phone === "string" ? normalizePhone(req.body.phone) : null;
  const name = typeof req.body?.payer_name === "string" ? req.body.payer_name.trim() : "";
  const email = typeof req.body?.payer_email === "string" ? req.body.payer_email.trim() : "";
  const quoted = req.body?.amount_tsh;
  const key = req.body?.checkout_key;
  if (typeof key !== "string" || !/^[a-f0-9-]{36}$/.test(key)) {
    res.status(400).json({error:"A unique checkout key is required"}); return; }
  const transactionId = "K9-" + crypto.createHash("sha256")
    .update(JSON.stringify([tenant.id, code, key])).digest("hex");
  if (!code || !phone || !name || name.length > 255 || !checkoutEmail(email) ||
       !Number.isSafeInteger(quoted)) {
    res.status(400).json({error:"Student, valid mobile number, payer name, email and amount required"}); return;
  }
  const reservation = await db.transaction(async tx => {
    const [sub] = await tx.select().from(studentSubscriptionsTable).where(and(
      eq(studentSubscriptionsTable.tenant_id,tenant.id),
      eq(studentSubscriptionsTable.student_code,code),
    )).for("update");
    if (!sub) return {error:"Subscription not found",status:404} as const;
    const price = annualPrice(sub.billing_period,sub.period_price_tsh,ANNUAL_TSH);
    const [pending] = await tx.select().from(subscriptionPaymentsTable).where(and(
      eq(subscriptionPaymentsTable.tenant_id,tenant.id),
      eq(subscriptionPaymentsTable.student_code,code),
      eq(subscriptionPaymentsTable.provider,"palmpesa"),
      eq(subscriptionPaymentsTable.status,"pending"),
    )).orderBy(desc(subscriptionPaymentsTable.id)).limit(1);
    const [existing] = await tx.select().from(subscriptionPaymentsTable).where(and(
      eq(subscriptionPaymentsTable.checkout_request_id,transactionId),
      eq(subscriptionPaymentsTable.tenant_id,tenant.id),
      eq(subscriptionPaymentsTable.student_code,code),
      eq(subscriptionPaymentsTable.provider,"palmpesa"),
    )).limit(1);
    if (existing) {
      if (existing.amount_tsh !== quoted || existing.phone !== phone ||
          existing.payer_name !== name || existing.payer_email !== email)
        return {error:"Checkout key already bound to different payment details",status:409} as const;
      return {payment:existing} as const;
    }
    if (!price || price !== quoted) return {error:"Quote changed; refresh your subscription before paying",status:409} as const;
    if (pending) return {error:"A payment is still pending for this student; check it before trying again",status:409} as const;
    const [payment] = await tx.insert(subscriptionPaymentsTable).values({
      tenant_id:tenant.id, student_code:code, student_name:sub.student_name, plan:"learning",
      amount_tsh:price, phone, payer_name:name, payer_email:email,
      provider:"palmpesa", status:"pending", checkout_request_id:transactionId,
    }).returning();
    if (!payment) throw new Error("Could not reserve payment");
    return {payment} as const;
  });
  if ("error" in reservation) {
    res.status(reservation.status ?? 500).json({error:reservation.error}); return;
  }
  const payment = reservation.payment;
  try {
    // Replaying the same reservation with the same details is idempotent.
    // Request POST never upgrades the subscription, even when it says completed.
    if (payment.status === "pending" && !payment.provider_order_id) {
      const accepted = await requestPayment(config,expected(payment),{phone,name,email});
      await db.update(subscriptionPaymentsTable).set({provider_order_id:accepted.order_id})
        .where(and(eq(subscriptionPaymentsTable.id,payment.id),
          isNull(subscriptionPaymentsTable.provider_order_id)));
      await reconcilePayment({...payment,provider_order_id:accepted.order_id},accepted.order_id);
    } else if (payment.status !== "success" && payment.provider_order_id) {
      await reconcilePayment(payment,payment.provider_order_id);
    }
  } catch {
    // Keep pending on lost responses; a retry or callback recovers this same
    // transaction ID. Never create a second payment on an uncertain result.
    logger.warn({payment_id:payment.id},"PalmPesa request or verification unresolved");
  }
  const [current] = await db.select().from(subscriptionPaymentsTable)
    .where(eq(subscriptionPaymentsTable.id,payment.id));
  if (!current) throw new Error("Reserved payment missing");
  res.status(202).json({payment_id:current.id,checkout_request_id:current.checkout_request_id,
    status:current.status,amount_tsh:current.amount_tsh,phone:current.phone,
    message:current.provider_order_id ? "Check your mobile-money prompt; payment is verified separately."
      : "Request pending. Retry with the same details if the prompt does not arrive."});
}
router.post("/central/v1/payments/initiate",authenticateTenant, async (req,res) => {
  await initiatePalmPayment(req,res,(req as Request & {tenant?: {id:number}}).tenant!);
});
// Already covered by the super_admin JWT middleware above. A single explicitly
// consented launch test can be made by the operator after live configuration.
router.post("/central/v1/admin/tenants/:id/payments/initiate", async (req,res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {res.status(400).json({error:"Invalid tenant"});return;}
  const [tenant] = await db.select().from(tenantsTable).where(and(eq(tenantsTable.id,id),eq(tenantsTable.active,true)));
  if (!tenant) {res.status(404).json({error:"Tenant unavailable"});return;}
  await initiatePalmPayment(req,res,tenant);
});

// A callback is an untrusted notification. Re-fetch the provider record
// using its exact order ID, and match its transaction and amount to our
// reserved payment. This also recovers a lost initiation response.
router.post("/central/v1/payments/palmpesa/callback", async (req,res) => {
  const {transaction_id,order_id,amount,currency} = req.body ?? {};
  if (typeof transaction_id !== "string" || !/^K9-[a-f0-9]{64}$/.test(transaction_id) ||
      !validOrderId(order_id) || currency !== "TZS" || !Number.isSafeInteger(amount)) {
    res.status(400).json({error:"Invalid notification"}); return;
  }
  const [payment] = await db.select().from(subscriptionPaymentsTable).where(and(
    eq(subscriptionPaymentsTable.checkout_request_id,transaction_id),
    eq(subscriptionPaymentsTable.provider,"palmpesa")));
  if (!payment || payment.amount_tsh !== amount ||
      (payment.provider_order_id && payment.provider_order_id !== order_id)) {
    res.status(404).json({error:"Unknown payment"}); return;
  }
  if (payment.status === "success" && payment.verified_at && payment.provider_order_id === order_id) {
    res.json({received:true}); return;
  }
  try {
    await reconcilePayment(payment,order_id);
    res.json({received:true});
  } catch {
    res.status(503).json({error:"Verification unavailable; retry later"});
  }
});
router.get("/central/v1/payments/:id", authenticateTenant, async (req,res) => {
  const tenant = (req as Request & {tenant?: {id:number}}).tenant!;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) { res.status(400).json({error:"Invalid id"}); return; }
  const [payment] = await db.select().from(subscriptionPaymentsTable).where(and(
    eq(subscriptionPaymentsTable.tenant_id,tenant.id),eq(subscriptionPaymentsTable.id,id)));
  if (!payment) { res.status(404).json({error:"Payment not found"}); return; }
  if (payment.provider === "palmpesa" && payment.provider_order_id && payment.status !== "success") {
    try { await reconcilePayment(payment,payment.provider_order_id); }
    catch { logger.warn({payment_id:id},"Payment status unverifiable"); }
  }
  const [current] = await db.select().from(subscriptionPaymentsTable).where(eq(subscriptionPaymentsTable.id,id));
  res.setHeader("Cache-Control","no-store");
  res.json({payment:publicPayment(current ?? payment)});
});

// Service-to-service only. No names, phones, IDs or raw transactions.
router.get("/central/v1/finance/summary", async (req,res) => {
  res.setHeader("Cache-Control","no-store");
  if (!bearerMatches(req.header("authorization"),process.env["KOBETECH_FINANCE_TOKEN"])) {
    res.status(401).json({error:"Unauthorized"}); return;
  }
  const result = await db.execute<{receipts:string;gross:string;subscriptions:string}>(sql`
    WITH paid AS (
      SELECT tenant_id,student_code,provider_order_id,amount_tsh
      FROM subscription_payments WHERE provider='palmpesa' AND status='success'
        AND verified_at IS NOT NULL AND provider_order_id IS NOT NULL AND amount_tsh > 0
    )
    SELECT (SELECT count(*)::text FROM paid) AS receipts,
      (SELECT coalesce(sum(amount_tsh),0)::text FROM paid) AS gross,
      (SELECT count(*)::text FROM student_subscriptions s
        WHERE s.status='active' AND s.expires_at > now() AND s.collected_by='parent_palmpesa'
          AND EXISTS (SELECT 1 FROM paid p WHERE p.tenant_id=s.tenant_id
             AND p.student_code=s.student_code AND p.provider_order_id=s.collection_reference)) AS subscriptions
  `);
  const totals = result.rows[0];
  if (!totals) {res.status(503).json({error:"Finance summary unavailable"});return;}
  res.json(financeSummary(Number(totals.receipts),totals.gross,Number(totals.subscriptions)));
});

router.get("/central/v1/payments", authenticateTenant, async (req, res) => {
  const tenant = (req as Request & { tenant?: { id: number } }).tenant!;
  const limit = Math.min(Number(req.query.limit ?? 50), 200);
  const payments = await db
    .select()
    .from(subscriptionPaymentsTable)
    .where(eq(subscriptionPaymentsTable.tenant_id, tenant.id))
    .orderBy(desc(subscriptionPaymentsTable.initiated_at))
    .limit(limit);
  const sanitized = payments.map(publicPayment);
  const successful = sanitized.filter((p) => p.status === "success");
  const collected_tsh = successful.reduce((sum, p) => sum + p.amount_tsh, 0);
  res.json({
    payments: sanitized,
    summary: {
      total_count: payments.length,
      success_count: successful.length,
      pending_count: sanitized.filter((p) => p.status === "pending").length,
      failed_count: sanitized.filter((p) => p.status === "failed").length,
      collected_tsh,
    },
  });
});

// Super-admin view of all payments for a tenant (mounted under the /admin prefix).
router.get("/central/v1/admin/tenants/:id/payments", async (req, res) => {
  const tenant_id = Number(req.params.id);
  const payments = await db
    .select()
    .from(subscriptionPaymentsTable)
    .where(eq(subscriptionPaymentsTable.tenant_id, tenant_id))
    .orderBy(desc(subscriptionPaymentsTable.initiated_at))
    .limit(100);
  res.json({ payments: payments.map(publicPayment) });
});

// ---------------------------------------------------------------------------
// SUPER-ADMIN: Question Market admin (CRUD on questions)
// The market is operator-curated: super admin authors questions, students
// across all schools lock + answer. These routes sit under /central/v1/admin
// which already requires a super_admin JWT (see router.use at top).
// ---------------------------------------------------------------------------
router.get("/central/v1/admin/market/questions", async (req, res) => {
  const status = (req.query.status as string | undefined)?.trim();
  const limit = Math.min(Number(req.query.limit ?? 200), 500);
  const where = status ? eq(marketQuestionsTable.status, status) : undefined;
  const rows = await db
    .select()
    .from(marketQuestionsTable)
    .where(where as never)
    .orderBy(desc(marketQuestionsTable.created_at))
    .limit(limit);
  // Active locks per question (for the "active locks" column in the admin UI).
  const lockCounts = await db
    .select({
      question_id: questionLocksTable.question_id,
      n: sql<number>`count(*)::int`,
    })
    .from(questionLocksTable)
    .where(
      and(
        isNull(questionLocksTable.released_at),
        gte(questionLocksTable.expires_at, new Date()),
      ),
    )
    .groupBy(questionLocksTable.question_id);
  const lockMap = new Map(lockCounts.map((l) => [l.question_id, l.n]));
  res.json({
    questions: rows.map((q) => ({ ...q, active_locks: lockMap.get(q.id) ?? 0 })),
  });
});

// Allowed lifecycle states an admin can set on a question. We deliberately
// exclude "won" (set automatically when a student answers correctly) and
// "locked" (transient state owned by the lock flow).
const ADMIN_SETTABLE_STATUSES = new Set(["open", "expired"]);
const KP_REWARD_MIN = 1;
const KP_REWARD_MAX = 100_000;

router.post("/central/v1/admin/market/questions", async (req, res) => {
  const { subject, prompt, choices, correct_index, kp_reward, expires_at } =
    req.body ?? {};
  if (typeof subject !== "string" || !subject.trim()) {
    res.status(400).json({ error: "subject required" });
    return;
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    res.status(400).json({ error: "prompt required" });
    return;
  }
  if (
    !Array.isArray(choices) ||
    choices.length < 2 ||
    choices.length > 6 ||
    !choices.every((c) => typeof c === "string" && c.trim())
  ) {
    res.status(400).json({ error: "choices must be 2-6 non-empty strings" });
    return;
  }
  const ci = Number(correct_index);
  if (!Number.isInteger(ci) || ci < 0 || ci >= choices.length) {
    res
      .status(400)
      .json({ error: `correct_index must be integer in [0, ${choices.length})` });
    return;
  }
  const rewardRaw = kp_reward ?? 500;
  const reward = Number(rewardRaw);
  if (!Number.isFinite(reward) || !Number.isInteger(reward) || reward < KP_REWARD_MIN || reward > KP_REWARD_MAX) {
    res.status(400).json({
      error: `kp_reward must be integer in [${KP_REWARD_MIN}, ${KP_REWARD_MAX}]`,
    });
    return;
  }
  let expiresAtDate: Date | null = null;
  if (expires_at != null && expires_at !== "") {
    const d = new Date(expires_at);
    if (Number.isNaN(d.getTime())) {
      res.status(400).json({ error: "expires_at must be a valid ISO datetime" });
      return;
    }
    expiresAtDate = d;
  }
  const [created] = await db
    .insert(marketQuestionsTable)
    .values({
      subject: subject.trim(),
      prompt: prompt.trim(),
      choices,
      correct_index: ci,
      kp_reward: reward,
      status: "open",
      expires_at: expiresAtDate,
    })
    .returning();
  res.status(201).json({ question: created });
});

router.patch("/central/v1/admin/market/questions/:id", async (req, res) => {
  const id = Number(req.params.id);
  const patch: Record<string, unknown> = {};
  if (typeof req.body?.prompt === "string" && req.body.prompt.trim()) {
    patch.prompt = req.body.prompt.trim();
  }
  if (typeof req.body?.subject === "string" && req.body.subject.trim()) {
    patch.subject = req.body.subject.trim();
  }
  if (req.body?.kp_reward !== undefined) {
    const n = Number(req.body.kp_reward);
    if (!Number.isInteger(n) || n < KP_REWARD_MIN || n > KP_REWARD_MAX) {
      res.status(400).json({
        error: `kp_reward must be integer in [${KP_REWARD_MIN}, ${KP_REWARD_MAX}]`,
      });
      return;
    }
    patch.kp_reward = n;
  }
  if (req.body?.status !== undefined) {
    if (typeof req.body.status !== "string" || !ADMIN_SETTABLE_STATUSES.has(req.body.status)) {
      res.status(400).json({
        error: `status must be one of: ${[...ADMIN_SETTABLE_STATUSES].join(", ")}`,
      });
      return;
    }
    patch.status = req.body.status;
  }
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: "no fields to update" });
    return;
  }
  const [updated] = await db
    .update(marketQuestionsTable)
    .set(patch)
    .where(eq(marketQuestionsTable.id, id))
    .returning();
  if (!updated) {
    res.status(404).json({ error: "question not found" });
    return;
  }
  res.json({ question: updated });
});

// ---------------------------------------------------------------------------
// SUPER-ADMIN: Global KP economy view (ledger + headline stats)
// ---------------------------------------------------------------------------
router.get("/central/v1/admin/kp/stats", async (_req, res) => {
  const since = new Date(Date.now() - 86_400_000);
  const [agg24h] = await db
    .select({
      n: sql<number>`count(*)::int`,
      net: sql<number>`coalesce(sum(${kpLedgerTable.delta}), 0)::int`,
    })
    .from(kpLedgerTable)
    .where(gte(kpLedgerTable.created_at, since));
  const [pending] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(kpPendingGrantsTable)
    .where(isNull(kpPendingGrantsTable.claimed_at));
  const [ledgerSum] = await db
    .select({ s: sql<number>`coalesce(sum(${kpLedgerTable.delta}), 0)::int` })
    .from(kpLedgerTable);
  const [balanceSum] = await db
    .select({ s: sql<number>`coalesce(sum(${studentKpTable.balance}), 0)::int` })
    .from(studentKpTable);
  res.json({
    entries_24h: agg24h?.n ?? 0,
    net_kp_24h: agg24h?.net ?? 0,
    pending_grants: pending?.n ?? 0,
    conservation: {
      ledger_sum: ledgerSum?.s ?? 0,
      balance_sum: balanceSum?.s ?? 0,
      balanced: (ledgerSum?.s ?? 0) === (balanceSum?.s ?? 0),
    },
  });
});

router.get("/central/v1/admin/kp/ledger", async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 50), 200);
  const tenantFilter = req.query.tenant_id
    ? Number(req.query.tenant_id)
    : null;
  if (tenantFilter !== null && !Number.isFinite(tenantFilter)) {
    res.status(400).json({ error: "tenant_id must be an integer" });
    return;
  }
  // Resolve school per-row in SQL using a LATERAL subquery so the tenant
  // filter is applied in the database (correct paging) and we deterministically
  // pick the most recent subscription when a student exists in multiple
  // tenants — the `(tenant_id, student_code)` uniqueness in
  // student_subscriptions means there's typically one row, but ordering by
  // created_at desc keeps us correct under any reseed.
  const whereClause =
    tenantFilter !== null
      ? sql`WHERE sub.tenant_id = ${tenantFilter}`
      : sql``;
  const result = await db.execute(sql`
    SELECT
      l.id,
      l.created_at,
      l.delta,
      l.reason,
      l.balance_after,
      l.user_id,
      u.student_code,
      u.name AS student_name,
      sub.tenant_id,
      t.name AS school_name
    FROM kp_ledger l
    LEFT JOIN users u ON u.id = l.user_id
    LEFT JOIN LATERAL (
      SELECT s.tenant_id, s.created_at
      FROM student_subscriptions s
      WHERE s.student_code = u.student_code
      ORDER BY s.created_at DESC
      LIMIT 1
    ) sub ON TRUE
    LEFT JOIN tenants t ON t.id = sub.tenant_id
    ${whereClause}
    ORDER BY l.created_at DESC
    LIMIT ${limit}
  `);
  const entries = (result.rows as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    created_at: r.created_at,
    delta: Number(r.delta),
    reason: r.reason,
    balance_after: Number(r.balance_after),
    user_id: Number(r.user_id),
    student_code: r.student_code ?? null,
    student_name: r.student_name ?? null,
    tenant_id: r.tenant_id == null ? null : Number(r.tenant_id),
    school_name: r.school_name ?? null,
  }));
  res.json({ entries });
});

router.post("/central/v1/usage", authenticateTenant, async (req, res) => {
  const tenant = (req as Request & { tenant?: { id: number } }).tenant!;
  const { students_total, students_active_24h, ai_questions_24h, print_jobs_24h } = req.body ?? {};
  await db.insert(tenantUsageSnapshotsTable).values({
    tenant_id: tenant.id,
    students_total: Number(students_total ?? 0),
    students_active_24h: Number(students_active_24h ?? 0),
    ai_questions_24h: Number(ai_questions_24h ?? 0),
    print_jobs_24h: Number(print_jobs_24h ?? 0),
  });
  logger.info({ tenant: tenant.id }, "usage snapshot recorded");
  res.status(201).json({ ok: true });
});

export default router;
