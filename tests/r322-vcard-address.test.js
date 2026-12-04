import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { enrichCustomersForVCard, generateCustomersVCard, parseCustomersVCard, previewVCardImport } from '../src/utils/customerVCard.js';
const client = {id: 42, first_name:'Élodie', last_name:'Martin', phone:'0612345678', email:'elo@example.test'};
const booking = {id:'b1',source:'website',status:'confirmed',customer_id:42,created_at:'2026-10-10',guest_first_name:'Élodie',guest_last_name:'Martin',guest_phone:'+33612345678',guest_email:'elo@example.test',guest_address:'5 rue des Écureuils',guest_city:'Arreau',guest_postal_code:'65240',guest_country:'France',internal_notes:'secret'};
const enrich = (c=client, b=booking) => enrichCustomersForVCard([c],[b])[0];
test('R32.2 explicit customer id permits address fallback without changing originals',()=>{
  const c=Object.freeze({...client}); const b=Object.freeze({...booking}); const out=enrich(c,b);
  assert.equal(out.address,b.guest_address); assert.equal(out.postal_code,'65240'); assert.equal(c.address,undefined); assert.equal(out.internal_notes,undefined);
  const card=generateCustomersVCard([out]); assert.doesNotMatch(card,/secret/); const [v]=parseCustomersVCard(card); assert.equal(v.address,b.guest_address); assert.equal(v.city,'Arreau'); assert.equal(v.country,'France');
});
test('R32.2 unique normalized phone and full name can establish a link',()=>{
  assert.equal(enrich(client,{...booking,customer_id:null,guest_email:null}).address,booking.guest_address);
});
test('R32.2 name alone, unknown explicit id or conflicting name never gives fallback',()=>{
  for(const b of [{...booking,customer_id:null,guest_email:null,guest_phone:null},{...booking,customer_id:43},{...booking,customer_id:null,guest_last_name:'Autre'}]) assert.equal(enrich(client,b).address,undefined);
});
test('R32.2 shared contact never leaks address even for filtered export',()=>{
  const other={...client,id:43,first_name:'Autre'};
  assert.ok(enrichCustomersForVCard([client,other],[{...booking,customer_id:null}]).every(c=>!c.address));
});
test('R32.2 canceled, refused, expired, pending or personal records cannot supply addresses',()=>{
  for(const status of ['cancelled','refused','expired','pending']) assert.equal(enrich(client,{...booking,status}).address,undefined);
  assert.equal(enrich(client,{...booking,source:'admin_personal'}).address,undefined);
});
test('R32.2 current address wins; consistent partial address is completed',()=>{
  const old={...client,address:'Autre rue'}; assert.deepEqual(enrich(old),old);
  assert.equal(enrich({...client,city:'Arreau'}).address,booking.guest_address);
  const partial={...client,address:'Autre rue'}; assert.deepEqual(enrich(partial,{...booking,guest_address:null}),partial);
});
test('R32.2 latest eligible address chosen without merging old addresses',()=>{
  const result=enrichCustomersForVCard([client],[booking,{...booking,id:'b2',created_at:'2026-11-10',guest_address:'Nouvelle rue',guest_city:'Lyon',guest_postal_code:null}])[0];
  assert.equal(result.address,'Nouvelle rue');assert.equal(result.postal_code,'');
});
test('R32.2 partial existing names export and round trip as duplicates by ID',()=>{
  const clients=[{id:7,first_name:'Antonio',phone:'123'},{id:74,last_name:'Pradal',phone:'456'}];
  const cards=parseCustomersVCard(generateCustomersVCard(clients)); assert.equal(cards.length,2);
  const p=previewVCardImport(cards,clients);assert.equal(p.duplicates.length,2);assert.equal(p.incomplete.length,0);assert.equal(p.accepted.length,0);
  const absent=previewVCardImport(cards,[]);assert.equal(absent.incomplete.length,2);assert.equal(absent.accepted.length,0);
});
test('R32.2 filtered and full exports get the current booking data without database writes',()=>{
  const admin=readFileSync(new URL('../src/pages/Admin.jsx',import.meta.url),'utf8');const panel=readFileSync(new URL('../src/components/admin/CustomersPanel.jsx',import.meta.url),'utf8');const ui=readFileSync(new URL('../src/components/admin/customer/CustomerVCardExchange.jsx',import.meta.url),'utf8');
  assert.match(admin,/<CustomersPanel[\s\S]*?bookingRequests=\{bookingRequests\}/);assert.match(panel,/<CustomerVCardExchange[^>]*bookingRequests=\{bookingRequests\}/);assert.match(ui,/enrichCustomersForVCard\(customers, bookingRequests\)/);assert.doesNotMatch(ui,/supabase|\.insert\(/);
});
