import { Router } from "express";
import PDFDocument from "pdfkit";
import { requireAuth } from "../lib/auth";
import { logger } from "../lib/logger";

const router = Router();

const SCHOOL_NAME = process.env["SCHOOL_NAME"] ?? "Demo Secondary School";

/**
 * GET /v1/bursar/subscription-payments
 * Lists subscription mobile-money collections for THIS school. Reads from the
 * central server using the school's tenant license key.
 *
 * The bursar uses this to reconcile incoming parent payments and to see
 * which subscriptions just renewed.
 *
 * AUTH: locked down to teacher/admin staff only — payment rows contain
 * parent phone numbers and M-Pesa receipts (PII). The other bursar demo
 * endpoints below are intentionally left unauthed for the demo, but the
 * payments feed is real PII so it gets explicit auth.
 */
router.get("/v1/bursar/subscription-payments", requireAuth(["admin", "teacher", "super_admin"]), async (_req, res) => {
  const base = process.env["CENTRAL_BASE_URL"] ?? "";
  const key = process.env["TENANT_LICENSE_KEY"] ?? "";
  if (!base || !key) {
    res.json({ payments: [], summary: { total_count: 0, success_count: 0, pending_count: 0, failed_count: 0, collected_tsh: 0 } });
    return;
  }
  try {
    const upstream = await fetch(`${base}/api/central/v1/payments?limit=50`, {
      headers: { "x-tenant-license-key": key },
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok) {
      res.status(502).json({ error: `Central returned ${upstream.status}` });
      return;
    }
    const body = await upstream.json();
    res.json(body);
  } catch (err) {
    logger.warn({ err }, "bursar subscription-payments fetch failed");
    res.status(502).json({ error: "Central unreachable" });
  }
});

/**
 * GET /v1/bursar/subscription-payments/:id/receipt.pdf
 * Streams a printable PDF receipt for a successful M-Pesa payment so the
 * bursar can give a copy to the parent or file it for accounting. Pulls
 * the canonical row from central (license-key authed) and renders with
 * pdfkit. Only `success` payments get a receipt — pending/failed return 404
 * with a clear message so the bursar UI can handle that gracefully.
 */
router.get("/v1/bursar/subscription-payments/:id/receipt.pdf", requireAuth(["admin", "teacher", "super_admin"]), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "Invalid payment id" });
    return;
  }
  const base = process.env["CENTRAL_BASE_URL"] ?? "";
  const key = process.env["TENANT_LICENSE_KEY"] ?? "";
  if (!base || !key) {
    res.status(503).json({ error: "Central server not configured" });
    return;
  }
  let payment: {
    id: number;
    student_code: string;
    student_name: string;
    plan: string;
    amount_tsh: number;
    phone: string;
    status: string;
    mpesa_receipt: string | null;
    provider?: string;
    verified_at?: string | null;
    initiated_at: string;
    completed_at: string | null;
  };
  try {
    const upstream = await fetch(`${base}/api/central/v1/payments/${id}`, {
      headers: { "x-tenant-license-key": key },
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok) {
      res.status(upstream.status).json({ error: `Central returned ${upstream.status}` });
      return;
    }
    const body = (await upstream.json()) as { payment: typeof payment };
    payment = body.payment;
  } catch (err) {
    logger.warn({ err, id }, "receipt: central unreachable");
    res.status(502).json({ error: "Central unreachable" });
    return;
  }
  if (payment.status !== "success" || payment.provider !== "palmpesa" || !payment.verified_at) {
    res.status(404).json({ error: `No receipt: payment is ${payment.status}` });
    return;
  }

  res.setHeader("content-type", "application/pdf");
  res.setHeader("content-disposition", `attachment; filename="receipt-${payment.mpesa_receipt ?? payment.id}.pdf"`);

  const doc = new PDFDocument({ size: "A5", margin: 36 });
  doc.pipe(res);

  // Header strip — green brand bar
  doc.rect(0, 0, doc.page.width, 60).fill("#00A86B");
  doc.fillColor("#FFFFFF").fontSize(18).font("Helvetica-Bold").text(SCHOOL_NAME, 36, 18);
  doc.fontSize(10).font("Helvetica").text("Subscription payment receipt", 36, 40);
  doc.fillColor("#1A1A2E");

  doc.moveDown(3);
  doc.fontSize(11).font("Helvetica").fillColor("#666666").text("Receipt no.");
  doc.fontSize(14).font("Helvetica-Bold").fillColor("#1A1A2E").text(payment.mpesa_receipt ?? "—");
  doc.moveDown(0.8);

  const completed = payment.completed_at ? new Date(payment.completed_at) : new Date(payment.initiated_at);
  const rows: Array<[string, string]> = [
    ["Date", completed.toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short" })],
    ["Student", `${payment.student_name} (${payment.student_code})`],
    ["Plan", payment.plan.charAt(0).toUpperCase() + payment.plan.slice(1)],
    ["Paid by", payment.phone],
    ["Method", "PalmPesa mobile money"],
  ];
  doc.fontSize(10);
  for (const [label, value] of rows) {
    const y = doc.y;
    doc.fillColor("#666666").font("Helvetica").text(label, 36, y, { width: 100 });
    doc.fillColor("#1A1A2E").font("Helvetica-Bold").text(value, 140, y, { width: doc.page.width - 176 });
    doc.moveDown(0.5);
  }

  doc.moveDown(0.5);
  doc.moveTo(36, doc.y).lineTo(doc.page.width - 36, doc.y).strokeColor("#E5E7EB").stroke();
  doc.moveDown(0.5);
  const totalY = doc.y;
  doc.fontSize(12).fillColor("#666666").font("Helvetica").text("Amount paid", 36, totalY);
  doc
    .fontSize(20)
    .fillColor("#00A86B")
    .font("Helvetica-Bold")
    .text(`TSh ${payment.amount_tsh.toLocaleString()}`, 36, totalY, { align: "right" });

  doc.moveDown(2);
  doc
    .fontSize(9)
    .fillColor("#666666")
    .font("Helvetica-Oblique")
    .text(
      "This payment renews the student's annual subscription. Keep this receipt for your records.",
      { align: "left" },
    );
  doc.moveDown(2);
  doc.fontSize(8).fillColor("#999999").text("Powered by KobeAI", { align: "center" });

  doc.end();
});

/**
 * GET /v1/admin/cheat-sheet.pdf
 * Single-page PDF that school IT can print and pin near the on-prem server
 * rack. Covers daily ops: how to reset PINs, restart the AI box, where to
 * find logs, and who to call. No PII, so unauthenticated by design — the
 * cheat sheet is meant to be physically pinned, not gated behind a login.
 */
router.get("/v1/admin/cheat-sheet.pdf", (_req, res) => {
  const doc = new PDFDocument({ size: "A4", margin: 50 });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="kobeai-cheat-sheet.pdf"`);
  doc.pipe(res);

  doc.fillColor("#00A86B").fontSize(24).font("Helvetica-Bold")
    .text("KobeAI", { continued: true })
    .fillColor("#1A1A2E").text("  School IT Cheat Sheet");
  doc.moveDown(0.3);
  doc.fillColor("#555").fontSize(10).font("Helvetica")
    .text(`School: ${SCHOOL_NAME}    •    Pin near the server rack    •    v1`);
  doc.moveDown(1);

  const section = (title: string) => {
    doc.fillColor("#00A86B").fontSize(13).font("Helvetica-Bold").text(title);
    doc.fillColor("#222").fontSize(10).font("Helvetica");
    doc.moveDown(0.2);
  };
  const item = (label: string, body: string) => {
    doc.font("Helvetica-Bold").text(label, { continued: true })
      .font("Helvetica").text(`  ${body}`);
    doc.moveDown(0.3);
  };

  section("If the server is down");
  item("1.", "Check the green LED on the on-prem box. If off, press the power button once.");
  item("2.", "Wait 90 seconds for the AI service (Ollama) to warm up.");
  item("3.", "From any laptop on the school Wi-Fi, open http://kobeai.local — you should see the dashboard.");
  item("4.", "If still down, run `sudo systemctl restart kobeai` from the server console.");

  section("If a student forgets their PIN");
  item("Teacher Dashboard →", "Students → search by name → Reset PIN.");
  item("New PIN", "is shown once on screen. Write it down or have the student set their own.");

  section("If a parent's M-Pesa payment didn't credit");
  item("1.", "Open Bursar page → Subscription Payments. Search by phone or M-Pesa receipt.");
  item("2.", "If status = 'pending' for >5 min, hit Verify (super-admin) or wait for callback.");
  item("3.", "Manual deposit: Bursar → Add Deposit → enter Student ID + amount.");

  section("If a classroom TV won't connect");
  item("1.", "Confirm the classroom PC is on the school Wi-Fi.");
  item("2.", "Reload the K9 classroom display in the browser (F5), then return to full screen.");
  item("3.", "If still failing, check API server is up (step above).");

  section("If a printer won't print");
  item("1.", "Check the print agent (small box beside the printer) is powered and on Wi-Fi.");
  item("2.", "Check printer power + paper, then resend from Teacher Dashboard → Documents → Print.");
  item("3.", "Agent log: run `journalctl -u kobeai-tap-box -f` on the print agent.");

  section("Daily checklist (5 minutes, every morning)");
  item("✓", "Server LED green; dashboard loads at http://kobeai.local.");
  item("✓", "Date/time on dashboard is correct (UTC drift breaks attendance).");
  item("✓", "At least one print agent online.");
  item("✓", "Backup ran overnight — Settings → Backups → last status = OK.");

  section("Who to call");
  item("Tier 1 (school IT)", "you. Try the steps above first.");
  item("Tier 2 (KobeAI support)", "support@kobeai.tz · WhatsApp +255 700 000 000.");
  item("After hours", "post in #kobeai-schools Slack channel — reply within 1 hour.");

  doc.moveDown(1);
  doc.fontSize(8).fillColor("#888").font("Helvetica-Oblique")
    .text("This sheet is generated live from your KobeAI server. Re-print after every major upgrade.", { align: "center" });
  doc.end();
});

// Bulk prompts lack a payer-consent and idempotency contract. Disable until
// an authorized individual checkout / invoicing workflow is implemented.
router.post("/v1/bursar/invoices/bulk", requireAuth(["admin", "teacher", "super_admin"]), async (_req,res) => {
  res.status(409).json({error:"Bulk payment prompts are disabled. Use the individually verified payment workflow."});
});

export default router;
