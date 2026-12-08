import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  claimMissingAlerts,
  collectExternalCalendarFeeds,
  persistExternalOccupancies,
  runIndependentAlertPaths,
} from "../netlify/functions/_lib/external-calendar-alerts.js";

function readJavaScriptTree(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory()
      ? readJavaScriptTree(path)
      : /\.(?:js|jsx|ts|tsx)$/.test(name) ? [readFileSync(path, "utf8")] : [];
  }).join("\n");
}

test("the external calendar checker is wired as a native scheduled-only function", () => {
  const source = readFileSync("netlify/functions/check-external-calendar-alerts.js", "utf8");
  const netlifyConfig = readFileSync("netlify.toml", "utf8");

  assert.match(source, /export const handler = schedule\("\*\/5 \* \* \* \*"/);
  assert.doesNotMatch(source, /export async function handler/);
  assert.match(netlifyConfig, /\[functions\."check-external-calendar-alerts"\][\s\S]*schedule = "\*\/5 \* \* \* \*"/);
});

test("persisted occupations are reconciled and conflict alerts processed after a successful sync", () => {
  const source = readFileSync("netlify/functions/check-external-calendar-alerts.js", "utf8");
  assert.match(source, /reconcileSuccessfulExternalSources/);
  assert.match(source, /processExternalConflictAlerts/);
  const persist = source.indexOf("await persistExternalOccupancies(");
  const reconcile = source.indexOf("await reconcileSuccessfulExternalSources(");
  const alerts = source.indexOf("await processExternalConflictAlerts(");
  assert.ok(persist >= 0 && reconcile > persist && alerts > reconcile);
  assert.match(source.slice(reconcile, alerts), /current\.successfulSources/);
});

test("no scheduler credential is exposed by the browser sources", () => {
  const browserSources = readJavaScriptTree("src");
  assert.doesNotMatch(browserSources, /SCHEDULED_FUNCTION_SECRET|VITE_.*(?:SECRET|SERVICE_ROLE|RESEND)/);
});

test("concurrent scheduled runs can claim each missing alert only once", async () => {
  const claimed = new Set();
  const repository = {
    async claim(action) {
      await Promise.resolve();
      if (claimed.has(action.id)) return false;
      claimed.add(action.id);
      return true;
    },
  };
  const actions = [{ id: "a", uid: "uid-a" }, { id: "b", uid: "uid-b" }];
  const [first, second] = await Promise.all([
    claimMissingAlerts(repository, actions),
    claimMissingAlerts(repository, actions),
  ]);
  assert.equal(first.length + second.length, 2);
  assert.deepEqual(new Set([...first, ...second].map((action) => action.id)), new Set(["a", "b"]));
});

test("failed claims are not returned for email sending", async () => {
  const result = await claimMissingAlerts({ claim: async () => false }, [{ id: "a" }]);
  assert.deepEqual(result, []);
});

test("atomic persistence sends only identity, dates, source and explicit cancellation UIDs", async () => {
  const batches=[];
  const repo={async applySnapshot(source,rows,explicit,seenAt,today){batches.push({source,rows,explicit,seenAt,today});return {accepted:true,confirmed_missing:source==="booking"?["old"]:[],pending_missing:[],suspicious:false};}};
  const result=await persistExternalOccupancies(repo,[{source:"booking",external_uid:"uid-booking",start_date:"2026-09-01",end_date:"2026-09-05",guest_name:"secret"},{source:"airbnb",external_uid:"uid-airbnb",start_date:"2026-10-01",end_date:"2026-10-03",payout:500}],"2026-08-28T12:00:00.000Z",["booking","airbnb"],{today:"2026-08-28",cancelledUids:new Set(["booking\u0000old"])});
  assert.deepEqual(batches.map(b=>b.source),["booking","airbnb"]);assert.deepEqual(batches[0].explicit,["old"]);assert.deepEqual(batches[0].rows,[{external_uid:"uid-booking",start_date:"2026-09-01",end_date:"2026-09-05"}]);
  assert.deepEqual([...result.confirmedMissing],["booking\u0000old"]);assert.doesNotMatch(JSON.stringify(batches),/guest|payout|secret/);
});
test("a first missing snapshot is pending, not a confirmed cancellation",async()=>{
  const result=await persistExternalOccupancies({applySnapshot:async()=>({accepted:true,confirmed_missing:[],pending_missing:["old"],suspicious:false})},[],"2026-08-28T12:00:00Z",["booking"],{today:"2026-08-28"});
  assert.equal(result.confirmedMissing.size,0);assert.deepEqual([...result.pendingMissing],["booking\u0000old"]);
});
test("stale snapshot is ignored and unavailable provider is not persisted",async()=>{
  const calls=[];const result=await persistExternalOccupancies({applySnapshot:async source=>{calls.push(source);return {accepted:false};}},[],"2026-08-28T12:00:00Z",["booking"],{today:"2026-08-28"});
  assert.deepEqual(calls,["booking"]);assert.deepEqual(result.successfulSources,[]);
});
test("a source that fails after a partial parse contributes no rows and is not reconciled", async () => {
  const events = {
    valid: {
      type: "VEVENT",
      uid: "partial-booking",
      start: "2026-10-10",
      end: "2026-10-15",
    },
  };
  Object.defineProperty(events, "broken", {
    enumerable: true,
    get() { throw new Error("parser entry failure"); },
  });
  const errors = [];

  const result = await collectExternalCalendarFeeds(
    [{ source: "booking", url: "booking.test" }],
    async () => events,
    (value) => String(value).slice(0, 10),
    (error, source) => errors.push({ message: error.message, source }),
  );

  assert.deepEqual(result.occupations, []);
  assert.deepEqual(result.successfulSources, []);
  assert.deepEqual([...result.uids], []);
  assert.deepEqual(errors, [{ message: "parser entry failure", source: "booking" }]);
});

test("a conflict alert failure does not suppress the existing missing-ICS alert path", async () => {
  const calls = [];

  await assert.rejects(
    runIndependentAlertPaths(
      async () => {
        calls.push("conflicts");
        throw new Error("Resend conflict failure");
      },
      async () => {
        calls.push("missing-ics");
        return { checked: 2, missing: 1 };
      },
    ),
    /Resend conflict failure/,
  );

  assert.deepEqual(calls, ["conflicts", "missing-ics"]);
});

test("SYNC-03: snapshots have comparable UID fingerprints without raw ICS, names or URLs", async () => {
  const { summarizeExternalFeed } = await import("../netlify/functions/_lib/external-calendar-alerts.js");
  const first = { one: {type: "VEVENT", uid: "private-uid", summary: "private-name", url: "https://private-url"}, two: {type: "VEVENT", uid: "other-uid", status: "CANCELLED"} };
  const a = summarizeExternalFeed("private raw feed", first);
  const b = summarizeExternalFeed("changed private raw feed", {one: first.one});
  assert.equal(a.eventCount, 2);
  assert.equal(b.eventCount, 1);
  assert.ok(a.entries.some(x => x.uidHash === b.entries[0].uidHash && !x.cancelled));
  assert.equal(a.entries.filter(x => x.cancelled).length, 1);
  assert.notEqual(a.sha256, b.sha256);
  assert.doesNotMatch(JSON.stringify(a), /private|other-uid|http/);
  assert.match(a.sha256, /^[a-f0-9]{64}$/);
});
