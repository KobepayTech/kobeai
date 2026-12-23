import { timingSafeEqual } from "node:crypto";

const API = "https://palmpesa.co.tz/api/v2/async/payments";
export const FINAL_FAILURES = new Set(["CANCELLED", "REJECTED", "INITIATION_FAILED", "EXPIRED"]);
export type ExpectedPayment = {
  transaction_id: string; order_id: string | null; amount: number;
};
export type PalmStatus = {
  transaction_id: string; order_id: string; amount: number; currency: "TZS";
  status: string; reference: string | null;
};
export function normalizePhone(phone: string): string | null {
  const raw = phone.replace(/[\s()-]/g, "").replace(/^\+/, "");
  const n = raw.startsWith("255") ? raw : "255" + raw.replace(/^0/, "");
  return /^255[67]\d{8}$/.test(n) ? n : null;
}
export function checkoutEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
export function validOrderId(value: unknown): value is string {
  return typeof value === "string" && /^PALMPESAV2[A-Za-z0-9_-]{8,180}$/.test(value);
}
export function annualPrice(period: string, periodPrice: number, fallback: number): number {
  const amount = period === "year" ? periodPrice : fallback;
  return Number.isSafeInteger(amount) && amount >= 100 && amount <= 100_000_000 ? amount : 0;
}
export function extendYear(expires: Date | null, now: Date): Date {
  const from = expires && expires > now ? expires : now;
  const next = new Date(from);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCFullYear(next.getUTCFullYear() + 1);
  const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, last));
  return next;
}
export function bearerMatches(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const submitted = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return submitted.length === expected.length && timingSafeEqual(submitted, expected);
}
export function palmConfig() {
  const token = process.env["PALMPESA_API_TOKEN"]?.trim();
  const callback = process.env["PALMPESA_CALLBACK_URL"]?.trim();
  if (!token || !callback) return null;
  try {
    const url = new URL(callback);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.pathname !== "/api/central/v1/payments/palmpesa/callback" ||
        !url.hostname.includes(".") || /^(localhost|\d+[.]|\[)/i.test(url.hostname) ||
        url.hostname.endsWith(".local")) return null;
  } catch { return null; }
  return {token, callback};
}
export function matchProvider(data: unknown, expected: ExpectedPayment): PalmStatus | null {
  if (typeof data !== "object" || !data) return null;
  const row = data as Record<string, unknown>;
  if (row.transaction_id !== expected.transaction_id || !validOrderId(row.order_id) ||
      (expected.order_id !== null && row.order_id !== expected.order_id) ||
      row.amount !== expected.amount || row.currency !== "TZS" ||
      typeof row.status !== "string" ||
      !["INITIATING","PENDING","AMBIGUOUS","COMPLETED",...FINAL_FAILURES].includes(row.status)) return null;
  if (row.status === "COMPLETED" && (typeof row.reference !== "string" ||
      !/^[A-Za-z0-9._:-]{1,191}$/.test(row.reference))) return null;
  return {
    transaction_id: expected.transaction_id, order_id: row.order_id, amount: expected.amount,
    currency: "TZS", status: row.status,
    reference: typeof row.reference === "string" ? row.reference : null,
  };
}
async function providerRequest(path: string, token: string, init: RequestInit = {}, fetcher = fetch) {
  const result = await fetcher(API + path, {
    ...init, redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { Authorization: "Bearer " + token, Accept: "application/json", "Content-Type": "application/json" },
  });
  // No error body returned to users or logs: provider data can contain PII.
  if (!result.ok) throw new Error("PalmPesa request unavailable");
  const body = await result.json() as {success?: boolean; data?: unknown};
  if (body.success !== true) throw new Error("PalmPesa response unavailable");
  return body.data;
}
export async function requestPayment(config: NonNullable<ReturnType<typeof palmConfig>>,
    expected: ExpectedPayment, payer: {phone: string; name: string; email: string}, fetcher = fetch) {
  const data = await providerRequest("", config.token, { method: "POST", body: JSON.stringify({
    transaction_id: expected.transaction_id, amount: expected.amount, currency: "TZS",
    phone: payer.phone, name: payer.name, email: payer.email, callback_url: config.callback,
    buyer_remarks: "K9 annual learning subscription", merchant_remarks: "K9 subscription",
  }) }, fetcher);
  const matched = matchProvider(data, expected);
  if (!matched) throw new Error("PalmPesa payment identity mismatch");
  return matched; // Never settle from POST: use verified GET separately.
}
export async function verifyPayment(config: NonNullable<ReturnType<typeof palmConfig>>,
    expected: ExpectedPayment, orderId: string, fetcher = fetch) {
  if (!validOrderId(orderId) || (expected.order_id && expected.order_id !== orderId))
    throw new Error("PalmPesa order identity mismatch");
  const data = await providerRequest("/" + encodeURIComponent(orderId), config.token, {method:"GET"}, fetcher);
  const matched = matchProvider(data, {...expected, order_id: orderId});
  if (!matched) throw new Error("PalmPesa payment identity mismatch");
  return matched;
}
export function financeSummary(receipts: number, grossWholeTsh: string, subscriptions: number, asOf = new Date()) {
  if (!Number.isSafeInteger(receipts) || receipts < 0 || !Number.isSafeInteger(subscriptions) ||
      subscriptions < 0 || !/^\d+$/.test(grossWholeTsh)) throw new Error("Invalid finance aggregate");
  return {version:1, appId:"k9", asOf:asOf.toISOString(), receipts,
    grossCollections:[{currency:"TZS", amount:BigInt(grossWholeTsh).toString()+".00"}],
    paidSubscriptions:subscriptions, paidExpenses:null};
}
