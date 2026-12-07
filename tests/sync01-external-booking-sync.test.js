import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planExternalBookingSync, reconcileLinkedExternalBookings, validateExternalCalendarText } from '../netlify/functions/_lib/external-booking-sync.js';
import { collectExternalCalendarFeeds } from '../netlify/functions/_lib/external-calendar-alerts.js';
import { isAdminDateSelectionBlocked } from '../src/utils/adminDateAvailability.js';
const today = '2026-12-04';
const action = { id: 'a', uid: 'uid-booking', source: 'booking', action: 'manual_periods', status: 'applied', is_active: true, start_date: '2026-12-04', end_date: '2026-12-06', created_booking_ids: ['b'], created_block_ids: [] };
const booking = { id: 'b', source: 'booking_import', status: 'confirmed', start_date: '2026-12-04', end_date: '2026-12-06', nights: 2, guest_first_name: 'Nicolas', guest_last_name: 'Evrard', internal_notes: 'keep', amount_paid: 0 };
const current = (occupations = [], successfulSources = ['booking'], confirmed = true) => ({ occupations, successfulSources, uids: new Set(occupations.map(o => `${o.source}\u0000${o.external_uid}`)), confirmedMissing: new Set(confirmed ? successfulSources.filter(s => !occupations.some(o=>o.source===s && o.external_uid===action.uid)).map(s=>`${s}\u0000${action.uid}`) : []) });
const occupation = (start_date = action.start_date, end_date = action.end_date, external_uid = action.uid, source = 'booking') => ({ source, external_uid, start_date, end_date });
const plan = (actions = [action], bookings = [booking], feed = current(), date = today) => planExternalBookingSync(actions, bookings, feed, date);
for (const kind of ['manual_periods','convert','split']) test(`SYNC-02 cancellation on confirmed missing ${kind} only changes status`, () => {
  const result = plan([{ ...action, action: kind }]);
  assert.equal(result.changes.length, 1);
  assert.deepEqual(result.changes[0].patch, { status: 'cancelled' });
  assert.equal(result.changes[0].booking.internal_notes, 'keep');
});
test('provider isolation: Airbnb success cannot cancel Booking, and conversely', () => {
  assert.equal(plan([action], [booking], current([], ['airbnb'])).changes.length, 0);
  assert.equal(plan([{ ...action, source: 'airbnb' }], [{ ...booking, source: 'airbnb_import' }], current()).changes.length, 0);
  assert.equal(plan([{ ...action, source: 'airbnb' }], [{ ...booking, source: 'airbnb_import' }], current([], ['airbnb'])).changes.length, 1);
});
test('same UID on another provider is not the same reservation', () => {
  assert.equal(plan([action], [booking], current([occupation(action.start_date, action.end_date, action.uid, 'airbnb')], ['booking','airbnb'])).changes.length, 1);
});
test('past stays, manual cancellation, refused, expired, inactive and unlinked bookings are unchanged', () => {
  for (const status of ['cancelled','refused','expired']) assert.equal(plan([action], [{...booking, status}]).changes.length, 0);
  assert.equal(plan([action], [booking], current(), '2026-12-06').changes.length, 0);
  assert.equal(plan([{...action, is_active:false}]).changes.length, 0);
  assert.equal(plan([{...action, created_booking_ids:[]}]).changes.length, 0);
});
test('unchanged source is a no-op; date change sets arrival departure and nights', () => {
  assert.equal(plan([action], [booking], current([occupation()])).changes.length, 0);
  assert.deepEqual(plan([action], [booking], current([occupation('2026-12-05','2026-12-08')])).changes[0].patch, {start_date:'2026-12-05',end_date:'2026-12-08',nights:3});
});
test('legacy IDs in payload are recognized', () => {
  assert.equal(plan([{...action, created_booking_ids: [], payload: {created_booking_ids:['b']}}]).changes.length, 1);
});
test('manual direct reservations and blocks are untouched; split platform bookings cancelled only', () => {
  const result = plan([{...action,created_booking_ids:['b','direct','b2'],created_block_ids:['block']}], [booking,{...booking,id:'direct',source:'admin_client'}, {...booking,id:'b2'}]);
  assert.deepEqual(result.changes.map(c=>c.booking.id), ['b','b2']);
  assert.ok(result.reviews.some(r=>r.reason==='independent_manual_items_preserved'));
});
test('split date changes need review; no arbitrary redistribution', () => {
  const result = plan([{...action,created_booking_ids:['b','b2']}], [booking,{...booking,id:'b2'}],current([occupation('2026-12-05','2026-12-08')]));
  assert.equal(result.changes.length,0); assert.ok(result.reviews.some(r=>r.reason==='split_or_mixed_dates'));
});
test('duplicate links are not processed',()=> {
  const result=plan([action,{...action,id:'a2',uid:'other'}]);
  assert.equal(result.changes.length,0);assert.ok(result.reviews.some(r=>r.reason==='ambiguous_or_missing_link'));
});
test('UID replacement does not automatically transfer identity; new UID still occupies its dates',()=> {
  const result=plan([action],[booking],current([occupation('2026-12-04','2026-12-07','new-uid')]));
  assert.equal(result.changes[0].kind,'cancel');assert.ok(result.reviews.some(r=>r.reason==='possible_replacement_uid'));
});
const stamp = '2026-12-04T21:20:18.619Z';
const cancelledBooking = { ...booking, status:'cancelled',cancelled_at:stamp,autoCancellation:{source:'booking',external_uid:action.uid,previous:{status:'confirmed',start_date:booking.start_date,end_date:booking.end_date},changes:{status:'cancelled'},synchronized_at:stamp} };
test('first missing snapshot is not cancellation; a return before confirmation is a no-op',()=> {
  assert.equal(plan([action],[booking],current([],['booking'],false)).changes.length,0);
  assert.equal(plan([action],[booking],current([occupation()])).changes.length,0);
});
test('same UID returns after verified automatic cancellation: restore original status only',()=> {
  const result=plan([action],[cancelledBooking],current([occupation()]));
  assert.equal(result.changes.length,1); assert.equal(result.changes[0].kind,'restore');
  assert.deepEqual(result.changes[0].patch,{status:'confirmed'});
  assert.equal(result.changes[0].booking.id,booking.id);
  assert.equal(result.changes[0].booking.internal_notes,'keep');
});
test('restore exact prior status, not systematically confirmed',()=> {
  const result=plan([action],[{...cancelledBooking,autoCancellation:{...cancelledBooking.autoCancellation,previous:{...cancelledBooking.autoCancellation.previous,status:'paid'}}}],current([occupation()]));
  assert.deepEqual(result.changes[0].patch,{status:'paid'});
});
test('manual or unproven cancellation, wrong source UID, altered timestamp and changed dates require review',()=> {
  for(const candidate of [{...cancelledBooking,autoCancellation:null},{...cancelledBooking,cancelled_at:'2026-12-05T00:00:00Z'},{...cancelledBooking,autoCancellation:{...cancelledBooking.autoCancellation,external_uid:'different'}}]) {
    const result=plan([action],[candidate],current([occupation()]));
    assert.equal(result.changes.length,0); assert.ok(result.reviews.length);
  }
  assert.equal(plan([action],[cancelledBooking],current([occupation('2026-12-05','2026-12-08')])).changes.length,0);
});
test('manual hold protects a manually restored booking while absent; on return resume tracking',()=> {
  const held={...booking,external_sync_manual_hold:true};
  assert.equal(plan([action],[held],current()).changes.length,0);
  assert.equal(plan([action],[held],current([occupation()])).changes[0].kind,'resume');
});
test('confirmed absence does not recreate or reactivate a genuinely cancelled stay',()=> {
  assert.equal(plan([action],[cancelledBooking],current()).changes.length,0);
});
test('present UID without valid occupation is not proof of cancellation',()=> {
  assert.equal(plan([action],[booking],{...current(),uids:new Set(['booking\u0000uid-booking'])}).changes.length,0);
});
test('optimistic update failure is not counted or followed by a separate write', async()=> {
  const repository={loadBookings:async()=>[booking],applyChange:async()=>({outcome:'stale'})};
  const result=await reconcileLinkedExternalBookings(repository,[action],current([occupation('2026-12-05','2026-12-08')]),today,'now');
  assert.equal(result.resized,0);
});
test('repository cancellation preserves personal data and is idempotent',async()=> {
  let state={...booking};const calls=[];
  const repository={loadBookings:async()=>[state],applyChange:async(c)=>{state={...state,...c.patch};calls.push(c.kind);return {outcome:'applied'};}};
  assert.equal((await reconcileLinkedExternalBookings(repository,[action],current(),today,'now')).cancelled,1);
  assert.equal((await reconcileLinkedExternalBookings(repository,[action],current(),today,'now')).cancelled,0);
  assert.deepEqual(calls,['cancel']);assert.deepEqual(state,{...booking,status:'cancelled'});
});
test('a conflicting restored stay yields an alert only; no automatic status change',async()=> {
  const repository={loadBookings:async()=>[cancelledBooking],applyChange:async c=>{assert.equal(c.kind,'restore');return {outcome:'review',reason:'conflicting_occupation'};}};
  const result=await reconcileLinkedExternalBookings(repository,[action],current([occupation()]),today,'now');
  assert.equal(result.restored,0);assert.ok(result.reviews.some(r=>r.reason==='conflicting_occupation'));
  assert.equal(cancelledBooking.status,'cancelled');
});
test('restoration is idempotent and restores the original record',async()=> {
  let state={...cancelledBooking};const calls=[];
  const repository={loadBookings:async()=>[state],applyChange:async c=>{calls.push(c.kind);state={...state,...c.patch};return {outcome:'applied'};}};
  assert.equal((await reconcileLinkedExternalBookings(repository,[action],current([occupation()]),today,'now')).restored,1);
  assert.equal((await reconcileLinkedExternalBookings(repository,[action],current([occupation()]),today,'now')).restored,0);
  assert.deepEqual(calls,['restore']);assert.equal(state.id,booking.id);assert.equal(state.internal_notes,booking.internal_notes);
});
test('already changed booking realigns action dates using the atomic RPC',async()=> {
  const calls=[];const changed={...booking,start_date:'2026-12-05',end_date:'2026-12-08',nights:3};
  const repository={loadBookings:async()=>[changed],applyChange:async c=>{calls.push(c.kind);assert.equal(c.matchesSource,true);return {outcome:'applied'};}};
  await reconcileLinkedExternalBookings(repository,[action],current([occupation(changed.start_date,changed.end_date)]),today,'now');assert.deepEqual(calls,['dates']);
});
test('valid empty iCal accepted but HTML and truncation rejected',()=> {
  assert.equal(validateExternalCalendarText('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR'),0);
  assert.equal(validateExternalCalendarText('BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR'),1);
  for (const bad of ['', '<html>error</html>', 'BEGIN:VCALENDAR\nVERSION:2.0', 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nEND:VCALENDAR']) assert.throws(()=>validateExternalCalendarText(bad));
});
test('malformed event makes the whole provider unsuccessful, explicit cancellation is not occupied', async()=> {
  const feed = await collectExternalCalendarFeeds([{source:'booking',url:'b'},{source:'airbnb',url:'a'}], async url=>url==='b'?{broken:{type:'VEVENT',uid:'broken',start:'2026-12-04'}}:{cancel:{type:'VEVENT',uid:'cancel',status:'CANCELLED'}}, x=>x);
  assert.deepEqual(feed.successfulSources,['airbnb']);assert.deepEqual(feed.occupations,[]);
});
test('cancelled period does not block R32, replacement reservation does',()=> {
  const event={extendedProps:{type:'booking_request',reservation:{...booking,status:'cancelled'}}};
  assert.equal(isAdminDateSelectionBlocked('2026-12-04','2026-12-06',[],[event]),false);
  assert.equal(isAdminDateSelectionBlocked('2026-12-04','2026-12-06',[],[event,{extendedProps:{type:'booking_request',reservation:{...booking,id:'new'}}}]),true);
});
test('calendar uses strict active-first order, independent clicks and cancelled marker, home panel excludes cancelled',()=> {
  const ui=readFileSync('src/components/CalendarAdmin.jsx','utf8');const css=readFileSync('src/components/admin/calendar/calendarStyles.js','utf8');const panel=readFileSync('src/components/admin/calendar/CalendarHomePanel.jsx','utf8');
  assert.match(ui,/eventOrder="cancelledOrder,start,-duration,title"/);assert.match(ui,/eventOrderStrict=\{true\}/);assert.match(ui,/eventClick=\{openEvent\}/);assert.match(ui,/useState\(true\)/);assert.match(ui,/cancelled:\s*"#e5e7eb"/);assert.match(ui,/Annulée/);assert.match(css,/\.fc-reservation-cancelled\s*\{\s*border: 1px dashed #9ca3af/);assert.match(panel,/!isCalendarHistory\(reservation.status\)/);
});
test('scheduler synchronizes independently from email and existing availability/export filter excludes cancelled',()=> {
  const scheduler=readFileSync('netlify/functions/check-external-calendar-alerts.js','utf8');
  assert.match(scheduler,/\["convert", "split", "manual_periods"\]/);assert.ok(scheduler.indexOf('await reconcileLinkedExternalBookings(')<scheduler.indexOf('if (!sendAlertEmails) return'));
  for (const file of ['netlify/functions/export-ical.js','netlify/functions/_lib/calendar-response.js']) {
    const s=readFileSync(file,'utf8');const statuses=s.match(/const BLOCKING_BOOKING_STATUSES = \[([\s\S]*?)\]/)[1];assert.doesNotMatch(statuses,/cancelled/);
  }
});
