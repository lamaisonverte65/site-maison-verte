// SYNC-02: reversible state changes only for an explicitly linked provider UID.
// Never infer identity from dates/name, touch direct bookings, or write finance.
const kinds = new Set(["convert", "split", "manual_periods"]);
const active = new Set(["pending", "accepted", "deposit_paid", "paid", "fully_paid", "confirmed"]);
const iso = /^\d{4}-\d{2}-\d{2}$/;
const key = (source, uid) => `${source}\u0000${uid}`;
const valid = (start, end) => iso.test(start || "") && iso.test(end || "") && start < end;
const ids = (action, field) => [...new Set([...(Array.isArray(action[field]) ? action[field] : []), ...(Array.isArray(action.payload?.[field]) ? action.payload[field] : [])].filter(Boolean).map(String))];
export const actionBookingIds = (action) => ids(action, "created_booking_ids");

export function planExternalBookingSync(actions, bookings, current, today) {
  const sources = new Set(current.successfulSources || []);
  const occupations = new Map((current.occupations || []).map(o => [key(o.source, o.external_uid), o]));
  const byId = new Map(bookings.map(b => [String(b.id), b]));
  const eligible = actions.filter(a => a.is_active === true && a.status === "applied" && kinds.has(a.action) && ["booking", "airbnb"].includes(a.source) && a.uid);
  const counts = new Map(), uidCounts = new Map();
  for (const a of eligible) { const k = key(a.source, a.uid); uidCounts.set(k, (uidCounts.get(k) || 0) + 1); }
  for (const a of eligible) for (const id of actionBookingIds(a)) counts.set(id, (counts.get(id) || 0) + 1);
  const changes = [], reviews = [];
  for (const a of eligible) {
    if (!sources.has(a.source)) continue;
    const linked = actionBookingIds(a);
    const sourceRow = occupations.get(key(a.source, a.uid));
    const past = valid(a.start_date, a.end_date) && a.end_date <= today;
    if (past) continue; // historical events routinely disappear from rolling feeds
    const rows = linked.map(id => byId.get(id)).filter(Boolean);
    const platform = rows.filter(b => b.source === `${a.source}_import` || b.source === a.source);
    const candidates = platform.filter(b => active.has(b.status) && valid(b.start_date, b.end_date) && b.end_date > today && counts.get(String(b.id)) === 1);
    const review = reason => reviews.push({ actionId: a.id, source: a.source, uid: a.uid, reason });
    if (uidCounts.get(key(a.source, a.uid)) !== 1 || rows.length !== linked.length || platform.some(b => counts.get(String(b.id)) !== 1)) { review("ambiguous_or_missing_link"); continue; }
    if (!sourceRow) {
      if (current.uids?.has(key(a.source, a.uid))) { review("uid_present_without_valid_period"); continue; }
      if (!current.confirmedMissing?.has(key(a.source, a.uid))) continue;
      // A different UID is never treated as proof of the same identity.
      // A confirmed absence releases the old dossier; a replacement occupation
      // continues to block independently. An administrator decides any relink.
      for (const b of candidates.filter(b => !b.external_sync_manual_hold)) changes.push({ kind: "cancel", action: a, booking: b, patch: { status: "cancelled" } });
      if (candidates.some(b => b.external_sync_manual_hold)) review("manual_reactivation_source_absent");
      if (candidates.length && (current.occupations || []).some(o => o.source === a.source && o.external_uid !== a.uid && o.start_date < a.end_date && o.end_date > a.start_date)) review("possible_replacement_uid");
      if (ids(a, "created_block_ids").length || rows.some(b => !platform.includes(b))) review("independent_manual_items_preserved");
      continue;
    }
    if (!valid(sourceRow.start_date, sourceRow.end_date)) continue;
    for (const b of candidates.filter(b => b.external_sync_manual_hold)) {
      changes.push({ kind: "resume", action: a, booking: b, patch: { external_sync_manual_hold: false } });
    }
    for (const b of platform.filter(b => b.status === "cancelled" && valid(b.start_date, b.end_date) && b.end_date > today)) {
      // The persisted, matching auto-cancellation event is required. Manual
      // cancellations and unknown origins remain untouched.
      const e = b.autoCancellation;
      const previous = e?.previous?.status;
      const timestampMatches = Number.isFinite(Date.parse(b.cancelled_at)) && Date.parse(b.cancelled_at) === Date.parse(e?.synchronized_at);
      if (!timestampMatches || e?.source !== a.source || e?.external_uid !== a.uid || e?.changes?.status !== "cancelled" || !active.has(previous)) { review("cancelled_uid_present_again_manual_or_unknown"); continue; }
      if (sourceRow.start_date !== a.start_date || sourceRow.end_date !== a.end_date || b.start_date !== e.previous.start_date || b.end_date !== e.previous.end_date || b.start_date < sourceRow.start_date || b.end_date > sourceRow.end_date) { review("reactivation_dates_changed"); continue; }
      changes.push({ kind: "restore", action: a, booking: b, patch: { status: previous } });
    }
    if (sourceRow.start_date === a.start_date && sourceRow.end_date === a.end_date && candidates.every(b => b.start_date === a.start_date && b.end_date === a.end_date)) continue;
    // Only a 1:1 conversion of the entire original period can be resized automatically.
    // A split may contain unrelated reservations/blocks; never invent their new boundaries.
    if (linked.length !== 1 || ids(a, "created_block_ids").length || candidates.length !== 1) {
      if (candidates.length) review("split_or_mixed_dates");
      continue;
    }
    const b = candidates[0];
    if (b.external_sync_manual_hold) { review("manual_reactivation_dates_changed"); continue; }
    const matchesOriginal = b.start_date === a.start_date && b.end_date === a.end_date;
    const matchesSource = b.start_date === sourceRow.start_date && b.end_date === sourceRow.end_date;
    const originalItem = a.payload?.items?.length === 1 ? a.payload.items[0] : null;
    const originalPeriod = a.payload?.original;
    const wasFullPeriod = originalItem && originalPeriod && originalItem.startDate === originalPeriod.startDate && originalItem.endDate === originalPeriod.endDate;
    if (!matchesOriginal && !matchesSource && !wasFullPeriod && a.action !== "convert") { review("manual_dates_differ"); continue; }
    const nights = Math.round((Date.parse(sourceRow.end_date) - Date.parse(sourceRow.start_date)) / 86400000);
    changes.push({ kind: "dates", action: a, booking: b, patch: { start_date: sourceRow.start_date, end_date: sourceRow.end_date, nights }, matchesSource });
  }
  return { changes, reviews };
}

export async function reconcileLinkedExternalBookings(repository, actions, current, today, now) {
  const bookingIds = [...new Set(actions.flatMap(actionBookingIds))];
  const bookings = bookingIds.length ? await repository.loadBookings(bookingIds) : [];
  const plan = planExternalBookingSync(actions, bookings, current, today);
  const applied = [];
  for (const change of plan.changes) {
    // One RPC performs status/date change + history and checks the latest feed,
    // optimistic version and conflicts. A conflict is a review, not a write.
    const result = await repository.applyChange(change, now);
    if (result?.outcome === "review") {
      plan.reviews.push({ actionId: change.action.id, source: change.action.source, uid: change.action.uid, reason: result.reason });
    } else if (result?.outcome === "applied") {
      applied.push(change.kind);
    }
  }
  return { cancelled: applied.filter(k => k === "cancel").length, restored: applied.filter(k => k === "restore").length, resized: applied.filter(k => k === "dates").length, reviews: plan.reviews };
}

// Validate the transport envelope before passing a feed to the permissive parser.
// An empty *valid VCALENDAR* is meaningful; HTML, truncated or malformed data is not.
export function validateExternalCalendarText(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").replace(/\r?\n[ \t]/g, "").trim().split(/\r?\n/);
  if (lines[0]?.toUpperCase() !== "BEGIN:VCALENDAR" || lines.at(-1)?.toUpperCase() !== "END:VCALENDAR" || !lines.some(l => /^VERSION:2\.0$/i.test(l))) throw new Error("Enveloppe iCal invalide");
  const stack = [];
  let count = 0;
  for (const line of lines) {
    const open = /^BEGIN:(.+)$/i.exec(line);
    const close = /^END:(.+)$/i.exec(line);
    if (open) { const type = open[1].toUpperCase(); if (type === "VEVENT") count++; stack.push(type); }
    else if (close && stack.pop() !== close[1].toUpperCase()) throw new Error("Composant iCal incomplet");
  }
  if (stack.length) throw new Error("Flux iCal incomplet");
  return count;
}
