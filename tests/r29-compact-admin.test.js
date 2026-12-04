import test from "node:test";
import assert from "node:assert/strict";
import { isDirectTaxBooking } from "../netlify/functions/_lib/tourist-tax-review-validation.js";
import fs from "node:fs";
const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("R29 nav has an inline right-hand logout, no CRM or tax tabs and no refresh header", () => {
  const nav = read("src/components/admin/AdminTopBar.jsx");
  assert.match(nav, /<nav[^>]+styles\.tabs/);
  assert.match(nav, /navLogoutButton/);
  assert.doesNotMatch(nav, /label: "CRM"|key: "tourist_tax"|Imprimer le livret|Télécharger la dernière sauvegarde|Mes visites ignorées/);
});
test("R29 keeps CRM options under Clients and tax configuration under Tarifs", () => {
  const admin = read("src/pages/Admin.jsx");
  assert.match(admin, /activeTab === "customers"[\s\S]*<CrmPanel/);
  assert.match(admin, /<PricingAdmin mode="all"/);
  assert.match(read("src/components/PricingAdmin.jsx"), /pricing-tax-details/);
});
test("R29 communication omits scheduled automatic messages and displays human messages", () => {
  const panel = read("src/components/admin/communication/CommunicationPanel.jsx");
  const data = read("src/hooks/useCommunicationData.js");
  assert.doesNotMatch(panel, /EmailHistoryBlock|ScheduledMessagesPanel|MessageTemplatesBlock/);
  assert.match(data, /buildClientItem/);
  assert.match(data, /buildHistoricalOwnerNoteItem/);
  assert.match(data, /envoi non confirmé/);
});
test("R29 tax declaration is server-scoped to website/direct, never platform or admin-personal", () => {
  const tax = read("netlify/functions/admin-tourist-tax-declaration.js");
  // The endpoint must use the shared V4.17 predicate, not a duplicated filter.
  assert.match(tax, /import\s*\{\s*isDirectTaxBooking\s*\}\s*from\s*"\.\/_lib\/tourist-tax-review-validation\.js"/);
  assert.match(tax, /\.filter\(isDirectTaxBooking\)/);
  for (const source of ["website", "direct", "admin_client"]) {
    for (const tourist_tax_collector of ["la_maison_verte", null, ""]) {
      assert.equal(isDirectTaxBooking({ source, tourist_tax_collector }), true, source);
    }
    assert.equal(isDirectTaxBooking({ source, tourist_tax_collector: "platform" }), false, source);
  }
  for (const source of ["booking", "booking_import", "airbnb", "airbnb_import", "admin_personal", "unknown"]) {
    for (const tourist_tax_collector of ["la_maison_verte", "platform", null]) {
      assert.equal(isDirectTaxBooking({ source, tourist_tax_collector }), false, source);
    }
  }
  assert.equal(isDirectTaxBooking({ source: null, tourist_tax_collector: "la_maison_verte" }), true);
  assert.equal(isDirectTaxBooking({ source: null, tourist_tax_collector: null }), false);
  assert.equal(isDirectTaxBooking({ source: null, tourist_tax_collector: "platform" }), false);
  assert.equal(isDirectTaxBooking({ source: " WEBSITE ", tourist_tax_collector: " LA_MAISON_VERTE " }), true);
  assert.equal(isDirectTaxBooking(null), false);
  assert.match(tax, /requiresSourceReview/);
  assert.doesNotMatch(tax, /\.in\("tourist_tax_collector"/);
});


test("R29 archives exclude bookkeeping events from owner messages and track event load errors", () => {
  const hook = read("src/hooks/useCommunicationData.js");
  const loads = read("src/services/adminLoadState.js");
  assert.doesNotMatch(hook, /"booking_refused", "booking_confirmed_manual", "booking_accepted"/);
  assert.match(hook, /const MANUAL_REPLY_EVENTS = new Set\(\["booking_refused", "booking_confirmed_manual"\]\)/);
  assert.match(loads, /communication: \["booking_events"\]/);
});
