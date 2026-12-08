import test from "node:test";
import assert from "node:assert/strict";

process.env.VITE_SUPABASE_URL = "https://example.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
const exportIcal = await import("../netlify/functions/export-ical.js");

test("the site iCal export contains every local blocker and keeps stored half-open dates", () => {
  assert.equal(typeof exportIcal.buildIcalCalendar, "function");

  const requests = [
    ["pending", "2026-10-01", "2026-10-03"],
    ["accepted", "2026-10-04", "2026-10-06"],
    ["deposit_paid", "2026-10-07", "2026-10-10"],
    ["paid", "2026-10-11", "2026-10-13"],
    ["fully_paid", "2026-10-14", "2026-10-17"],
    ["confirmed", "2026-10-18", "2026-10-20"],
    ["refused", "2026-11-01", "2026-11-03"],
    ["expired", "2026-11-04", "2026-11-06"],
    ["cancelled", "2026-11-07", "2026-11-09"],
  ].map(([status, start_date, end_date], index) => ({
    id: `${index + 1}`,
    status,
    start_date,
    end_date,
  }));

  const calendar = exportIcal.buildIcalCalendar({
    blocks: [{ id: "block-1", start_date: "2026-12-01", end_date: "2026-12-05" }],
    requests,
    now: new Date("2026-09-10T08:09:10.000Z"),
  });

  for (const [status, startDate, endDate] of requests.slice(0, 6).map((row) => [row.status, row.start_date, row.end_date])) {
    const id = requests.find((row) => row.status === status).id;
    assert.match(calendar, new RegExp(`UID:request-${id}@lamaisonverte65\\.fr[\\s\\S]*?DTSTART;VALUE=DATE:${startDate.replaceAll("-", "")}[\\s\\S]*?DTEND;VALUE=DATE:${endDate.replaceAll("-", "")}`));
  }

  for (const request of requests.slice(6)) {
    assert.doesNotMatch(calendar, new RegExp(`UID:request-${request.id}@lamaisonverte65\\.fr`));
  }

  assert.match(calendar, /UID:block-block-1@lamaisonverte65\.fr[\s\S]*?DTSTART;VALUE=DATE:20261201[\s\S]*?DTEND;VALUE=DATE:20261205/);
  assert.equal((calendar.match(/BEGIN:VEVENT/g) || []).length, 7);
});

test("SYNC-03: provider enrichment, cancellation and reactivation never change the outgoing site calendar", () => {
  const now = new Date("2026-12-08T09:00:00Z");
  const blocks = [{ id: "local-block", start_date: "2027-01-03", end_date: "2027-01-04", source: "admin" }];
  const direct = { id: "direct", source: "website", status: "confirmed", start_date: "2027-01-01", end_date: "2027-01-03" };
  const build = requests => exportIcal.buildIcalCalendar({ requests, blocks, now });
  const before = build([direct]);
  for (const source of ["booking", "booking_import", "airbnb", "airbnb_import"]) {
    for (const status of ["confirmed", "cancelled", "pending", "accepted", "deposit_paid", "paid", "fully_paid"]) {
      const enriched = { id: "provider-copy", source, status, start_date: "2027-01-14", end_date: "2027-01-17", guest_first_name: "private" };
      assert.equal(build([direct, enriched]), before, `${source}/${status}`);
    }
  }
  assert.match(before, /UID:request-direct@lamaisonverte65\.fr/);
  assert.match(before, /UID:block-local-block@lamaisonverte65\.fr/);
});

test("SYNC-03: keep independent site reservations, manual blocks and legacy blockers", () => {
  const requests = ["website", "direct", "admin_client", "admin_personal", null, "legacy"].map((source, i) => ({
    id: `own-${i}`, source, status: "confirmed", start_date: "2027-07-14", end_date: "2027-07-18",
  }));
  const blocks = [{ id: "manual", source: "booking_import_manual", start_date: "2027-07-18", end_date: "2027-07-24" }];
  const calendar = exportIcal.buildIcalCalendar({ requests, blocks });
  for (const row of requests) assert.ok(calendar.includes(`UID:request-${row.id}@lamaisonverte65.fr`));
  assert.match(calendar, /UID:block-manual@lamaisonverte65\.fr/);
  assert.equal((calendar.match(/BEGIN:VEVENT/g) || []).length, 7);
  const now = new Date("2026-12-08T09:00:00Z");
  assert.equal(exportIcal.buildIcalCalendar({ requests, blocks, now }), exportIcal.buildIcalCalendar({ requests: [...requests].reverse(), blocks, now }));
});

test("SYNC-03: actual handler loads source and omits provider copies without reading private fields", async () => {
  const calls = [];
  const rows = [
    { id: "site", source: "admin_client", status: "confirmed", start_date: "2027-01-01", end_date: "2027-01-02" },
    { id: "enriched", source: "booking_import", status: "confirmed", start_date: "2027-01-14", end_date: "2027-01-17" },
  ];
  const supabase = { from(table) { calls.push(table); return { select(columns) {
    calls.push(columns);
    if (table === "calendar_blocks") return Promise.resolve({ data: [], error: null });
    return { in(column, statuses) { calls.push(column); assert.ok(statuses.includes("confirmed")); return Promise.resolve({ data: rows, error: null }); } };
  } }; } };
  const response = await exportIcal.handler({}, {}, { supabase });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls, ["calendar_blocks", "id,start_date,end_date", "booking_requests", "id,start_date,end_date,status,source", "status"]);
  assert.match(response.body, /UID:request-site@lamaisonverte65\.fr/);
  assert.doesNotMatch(response.body, /enriched/);
  assert.equal(response.headers["Cache-Control"], "no-store, max-age=0");
});
