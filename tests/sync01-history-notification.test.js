import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isCalendarHistory, calendarHistoryLabel } from "../src/utils/calendarHistory.js";
import { isAdminDateSelectionBlocked } from "../src/utils/adminDateAvailability.js";
import { completeDecisionNotification, decisionNotificationMessage, logBookingEvent } from "../src/services/bookingActionsService.js";

const read = path => readFileSync(path, "utf8");
test("historique : annulations et refus, statuts distincts, indépendants de la provenance", () => {
  assert.equal(isCalendarHistory("cancelled"), true);
  assert.equal(isCalendarHistory("refused"), true);
  assert.equal(calendarHistoryLabel("cancelled"), "Annulée");
  assert.equal(calendarHistoryLabel("refused"), "Refusée");
  for (const status of ["pending", "accepted", "confirmed", "paid", "expired", undefined]) {
    assert.equal(isCalendarHistory(status), false);
    assert.equal(calendarHistoryLabel(status), "");
  }
});
test("historique : tous les refus et annulations sont non bloquants", () => {
  for (const source of ["website", "direct", "admin_client", "admin_personal", "booking_import", "airbnb_import"]) {
    for (const status of ["cancelled", "refused"]) {
      const event = { extendedProps: { type: "booking_request", reservation: { id: "old", source, status, start_date: "2027-01-05", end_date: "2027-01-08" } } };
      assert.equal(isAdminDateSelectionBlocked("2027-01-05", "2027-01-08", [], [event]), false);
    }
  }
});
test("historique : intégration calendrier, filtre commun, ordre et statistiques", () => {
  const ui = read("src/components/CalendarAdmin.jsx");
  assert.match(ui, /filter\(\(reservation\) => reservation.status !== "expired"\)/);
  assert.match(ui, /const cancelled = isCalendarHistory\(status\)/);
  assert.match(ui, /calendarHistoryLabel\(status\)/);
  assert.match(ui, /showCancelled \|\| !isCalendarHistory/);
  assert.match(ui, /cancelledOrder: isCalendarHistory/);
  assert.match(ui, /!isCalendarHistory\(local.extendedProps.reservation.status\)/);
  assert.match(ui, /type === "booking_request" && !isCalendarHistory/);
  assert.match(ui, /Afficher les réservations annulées et demandes refusées/);
  assert.match(ui, /eventClick=\{openEvent\}/);
  assert.match(read("src/components/admin/calendar/CalendarHomePanel.jsx"), /!isCalendarHistory\(reservation.status\)/);
  assert.match(read("src/components/admin/calendar/ReservationSummaryPanel.jsx"), /calendarHistoryLabel\(reservation.status\)/);
});
for (const [description, error, expected] of [
  ["succès", null, "sent"],
  ["protection locale", new Error('{"error":"email_guard_blocked"}'), "blocked"],
  ["Resend indisponible", new Error("HTTP 503"), "unconfirmed"],
  ["réseau", new Error("Failed to fetch"), "unconfirmed"],
]) {
  test(`notification : ${description}, historique conservé sans renvoi`, async () => {
    const calls = [];
    const result = await completeDecisionNotification({
      send: async () => { calls.push("send"); if (error) throw error; },
      record: async status => { calls.push(status); return true; },
    });
    assert.deepEqual(calls, ["send", expected]);
    assert.deepEqual(result, { notificationStatus: expected, historySaved: true });
    const msg = decisionNotificationMessage("Demande refusée.", result);
    assert.match(msg, /^Demande refusée\./);
    if (expected === "blocked") assert.match(msg, /Email non envoyé/);
    if (expected === "unconfirmed") assert.match(msg, /Envoi de l’email non confirmé/);
    if (expected === "sent") assert.match(msg, /Email envoyé/);
  });
}
test("notification : échec historique ne transforme pas la décision en échec", async () => {
  const result = await completeDecisionNotification({ send: async () => {}, record: async () => false });
  assert.deepEqual(result, { notificationStatus: "sent", historySaved: false });
  assert.match(decisionNotificationMessage("Demande refusée.", result), /Historique non enregistré/);
});
test("notification : logBookingEvent indique si l’écriture a réussi", async () => {
  let payload;
  const db = { from: table => ({ insert: async rows => { assert.equal(table, "booking_events"); payload = rows[0]; return { error: null }; } }) };
  assert.equal(await logBookingEvent(db, "b", "booking_refused", "Refus", "message", { notification_status: "blocked" }), true);
  assert.equal(payload.metadata.notification_status, "blocked");
  assert.equal(await logBookingEvent(db, null, "booking_refused", "Refus", "message"), false);
});
test("notification : les décisions restent persistées avant le mail, puis la modale se ferme et les données se rechargent", () => {
  const admin = read("src/pages/Admin.jsx");
  for (const [type, status] of [["refuse", "refused"], ["confirm", "confirmed"]]) {
    const part = admin.split(`if (modal.type === "${type}")`)[1].split('if (modal.type ===')[0];
    assert.ok(part.indexOf(`await applyManualBookingDecision(supabase, request, "${status}")`) >= 0);
    assert.ok(part.indexOf("await completeDecisionNotification") > part.indexOf("await applyManualBookingDecision"));
    assert.match(part, /notification_status: status/);
    assert.match(part, /decisionNotificationMessage/);
  }
  assert.match(admin, /setModal\(null\);\s*await loadAdminData\(\);/);
});
