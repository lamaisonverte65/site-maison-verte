import test from 'node:test';
import assert from 'node:assert/strict';
import { occupiedNightInRange, overlapsKnownEvents, isAdminDateSelectionBlocked } from '../src/utils/adminDateAvailability.js';
import { generateCustomersVCard, parseCustomersVCard, previewVCardImport } from '../src/utils/customerVCard.js';
import { ensureAdminPeriodAvailable } from '../netlify/functions/_lib/admin-availability.js';

const reservation = { id:'abc', start_date:'2026-11-12', end_date:'2026-11-14', status:'confirmed' };
const event = { extendedProps:{type:'booking_request',reservation} };
test('R32: reservations block occupied nights but allow same-day turnover', () => {
  assert.equal(overlapsKnownEvents('2026-11-13','2026-11-15',[event]),true);
  assert.equal(overlapsKnownEvents('2026-11-14','2026-11-16',[event]),false);
  assert.equal(overlapsKnownEvents('2026-11-10','2026-11-12',[event]),false);
  assert.equal(occupiedNightInRange('2026-11-14','2026-11-15',['2026-11-12','2026-11-13']),false);
  assert.equal(isAdminDateSelectionBlocked('2026-11-12','2026-11-13',['2026-11-12'],[]),true);
});
test('R32: edits exclude self, not other occupied events', () => {
  assert.equal(isAdminDateSelectionBlocked('2026-11-12','2026-11-14',[],[event],'abc'),false);
  const other={ extendedProps:{type:'booking_request',reservation:{id:'def', start_date:'2026-11-13',end_date:'2026-11-15',status:'confirmed'}}};
  assert.equal(isAdminDateSelectionBlocked('2026-11-12','2026-11-14',[],[event,other],'abc'),true);
});
test('R32: fail closed when authoritative availability missing', () => {
  assert.equal(occupiedNightInRange('2026-11-12','2026-11-14',null),true);
  assert.equal(isAdminDateSelectionBlocked('2026-11-12','2026-11-14',null,[]),true);
});
function database(results) {
  return { from(table) { const q = {select(){return q}, in(){return q}, lt(){return q}, gt(){return q}, eq(){return q},then(resolve){return Promise.resolve({data:results[table] || [],error:null}).then(resolve)}}; return q; } };
}
test('R32: backend rejects overlap with local booking, admin block and external occupation', async () => {
  for (const table of ['booking_requests','calendar_blocks','external_occupancies']) {
    const occupied = table==='external_occupancies' ? {source:'airbnb', start_date:'2026-11-12',end_date:'2026-11-15',is_current:true} : table==='booking_requests' ? reservation : {start_date:'2026-11-12',end_date:'2026-11-15'};
    await assert.rejects(() => ensureAdminPeriodAvailable(database({[table]:[occupied]}),'2026-11-13','2026-11-14'), /déjà occupées/);
  }
});
test('R32: backend permits same-day turnover, self edit, and technical external markers', async () => {
  await assert.doesNotReject(() => ensureAdminPeriodAvailable(database({'booking_requests':[reservation]}),'2026-11-12','2026-11-14',{excludeBookingId:'abc'}));
  await assert.doesNotReject(() => ensureAdminPeriodAvailable(database({'external_occupancies':[{source:'booking',start_date:'2026-11-13',end_date:'2026-11-14',is_current:true}]}),'2026-11-13','2026-11-14'));
  const mirror = { source:'booking', start_date:'2026-11-12',end_date:'2026-11-15',is_current:true };
  await assert.doesNotReject(() => ensureAdminPeriodAvailable(database({'external_occupancies':[mirror]}),'2026-11-12','2026-11-15',{allowMatchingExternalSource:'booking'}));
  await assert.rejects(() => ensureAdminPeriodAvailable(database({'external_occupancies':[mirror]}),'2026-11-12','2026-11-15'),/déjà occupées/);
});
test('R32: vCard Unicode, folding and field mapping round-trip', () => {
  const customer={id:'uuid-test',first_name:'Élodie',last_name:'D’Aure',email:'elo@example.com',phone:'+33 6 12 34 56 78',address:'Rue des Écureuils; 5',city:'Arreau',postal_code:'65240',country:'France'};
  const card=generateCustomersVCard([customer]);
  assert.match(card,/BEGIN:VCARD/);
  const parsed=parseCustomersVCard(card);
  assert.equal(parsed.length,1);
  assert.equal(parsed[0].firstName,'Élodie');
  assert.equal(parsed[0].lastName,'D’Aure');
  assert.equal(parsed[0].address,'Rue des Écureuils; 5');
  assert.equal(parsed[0].postalCode,'65240');
  assert.equal(parsed[0].customerId,'uuid-test');
});
test('R32: vCard import does not auto overwrite existing customers', () => {
  const incoming=[{firstName:'A',lastName:'B',email:'a@example.com',phone:'0612345678'}, {firstName:'C',lastName:'D',email:'c@example.com',phone:''}, {firstName:'Seul',lastName:'',email:'x@example.com'}];
  const existing=[{first_name:'A',last_name:'B',email:'',phone:'+33612345678'}];
  const preview=previewVCardImport(incoming,existing);
  assert.equal(preview.accepted.length,1);assert.equal(preview.duplicates.length,1);assert.equal(preview.incomplete.length,1);
});
