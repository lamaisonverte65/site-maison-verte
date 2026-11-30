import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildTouristTaxDeclarationRows, summarizeTouristTaxDeclaration } from "../netlify/functions/_lib/tourist-tax-declaration.js";
import { validateStayTaxReview, validateTaxEventInput, isDirectTaxBooking } from "../netlify/functions/_lib/tourist-tax-review-validation.js";

const bookingId = "c5c6e7c2-9fd1-484c-981a-4f2dc3a88888";
const booking = {
  id: bookingId, source: "website", tourist_tax_collector: "la_maison_verte", status: "accepted",
  guest_first_name: "Exemple", start_date: "2026-10-18", end_date: "2026-10-21",
  adults_count: 2, children_count: 0, tourist_tax_amount: 0,
  tourist_tax_collected: 0, tourist_tax_refunded: 0, tourist_tax_snapshot: null,
};
const rules = [{ id: "fixed", classification: "3_star", effective_from: "2026-10-08", effective_to: null,
  calculation_type: "fixed", fixed_rate_cents: 230, is_active: true }];
const classificationHistory = [{ classification: "3_star", effective_from: "2026-10-08", effective_to: null }];
const calculate = (b, opts = {}) => buildTouristTaxDeclarationRows({
  bookings: [b], rules, classificationHistory, todayDate: "2026-11-30", ...opts,
});
const makeNight = (date, extra = {}) => ({
  date, performed: true, adults: 2, minors: 0, taxablePeople: 2, accommodationCents: null, ...extra,
});
const correctedNights = ["2026-10-18", "2026-10-19", "2026-10-20"].map((date) => makeNight(date));
const withReview = (b, nights = correctedNights) => ({
  ...b, tax_review: { id: "a", action: "save", source_confirmed: true,
    reason: "Corrigé après contrôle", created_at: "2026-11-30T12:00:00Z", night_details: nights },
});

test("V4.17 missing historical snapshots remain to review, never fabricated", () => {
  const rows = calculate(booking);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.dueStatus === "to_review" && r.dueTaxCents === null));
});

test("V4.17 explicit manual confirmation computes a fixed tax without historical nightly prices", () => {
  const original = structuredClone(booking);
  const rows = calculate(withReview(booking));
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.dueTaxCents), [460, 460, 460]);
  assert.ok(rows.every((r) => r.dueStatus === "confirmed" && r.snapshotTaxCents === null));
  assert.equal(summarizeTouristTaxDeclaration(rows, { year: 2026, month: 10 }).totals.dueTaxCents, 1380);
  assert.deepEqual(booking, original, "Commercial booking remains untouched");
});

test("V4.17 manual nights can mark early checkout and adult exemption", () => {
  const corrected = [
    makeNight("2026-10-18", { taxablePeople: 1, minors: 1, adults: 1 }),
    makeNight("2026-10-19", { taxablePeople: 2 }),
    makeNight("2026-10-20", { performed: false }),
  ];
  const rows = calculate(withReview(booking, corrected));
  assert.deepEqual(rows.map((r) => r.dueStatus), ["confirmed", "confirmed", "excluded"]);
  assert.deepEqual(rows.map((r) => r.dueTaxCents), [230, 460, 0]);
  assert.equal(summarizeTouristTaxDeclaration(rows, { year: 2026, month: 10 }).totals.dueTaxCents, 690);
});

test("V4.17 unconfirmed legacy source never becomes tax due", () => {
  const b = withReview({ ...booking, source: null, requiresSourceReview: true });
  b.tax_review.source_confirmed = false;
  const rows = calculate(b);
  assert.ok(rows.every((r) => r.dueStatus === "to_review"));
});

test("V4.17 reset event returns to original calculation", () => {
  const rows = calculate({ ...booking, tax_review: { action: "reset", night_details: [] } });
  assert.ok(rows.every((r) => r.dueStatus === "to_review"));
});

test("V4.17 rejects platform reservations and untrusted or duplicated nights", () => {
  const platform = { ...booking, source: "booking", tourist_tax_collector: "platform" };
  assert.equal(isDirectTaxBooking(platform), false);
  assert.throws(() => validateStayTaxReview({ sourceConfirmed: true, nights: correctedNights }, platform));
  assert.deepEqual(validateStayTaxReview({ sourceConfirmed: true, nights: correctedNights }, booking), correctedNights);
  assert.throws(() => validateStayTaxReview({ sourceConfirmed: true, nights: [correctedNights[0], correctedNights[0], correctedNights[2]] }, booking));
  assert.throws(() => validateStayTaxReview({ sourceConfirmed: true, nights: correctedNights.map((n) => ({ ...n, taxablePeople: 4 })) }, booking));
  assert.throws(() => validateStayTaxReview({ sourceConfirmed: true, nights: correctedNights.map((n) => ({ ...n, date: "2026-10-25" })) }, booking));
});

test("V4.17 official amount accepts zero but never modifies the tax formula", () => {
  const result = validateTaxEventInput({ action: "save_official", year: 2026, month: 10, amountCents: 0, reason: "Official amount was zero" });
  assert.equal(result.type, "official");
  assert.throws(() => validateTaxEventInput({ action: "save_official", year: 2026, month: 10, amountCents: -1, reason: "Bad negative amount" }));
  assert.throws(() => validateTaxEventInput({ action: "save_official", year: 2026, month: 13, amountCents: 100, reason: "Bad date" }));
});

test("V4.17 append-only schema, owner-only backend, no booking or payment mutation", () => {
  const migration = readFileSync(new URL("../supabase/migrations/202611300001_v417_tourist_tax_aure_louron_review.sql", import.meta.url), "utf8");
  const endpoint = readFileSync(new URL("../netlify/functions/admin-tourist-tax-adjustments.js", import.meta.url), "utf8");
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/g);
  assert.match(migration, /REVOKE ALL ON TABLE/g);
  assert.doesNotMatch(migration, /UPDATE public\.booking_requests|UPDATE public\.accounting_entries|UPDATE public\.payments/i);
  assert.match(endpoint, /ownerOnly: true/);
  assert.doesNotMatch(endpoint, /\.update\(|\.delete\(|\.upsert\(/);
});
