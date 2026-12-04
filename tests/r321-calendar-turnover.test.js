import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isAdminDateSelectionBlocked,
  overlapsKnownEvents,
} from '../src/utils/adminDateAvailability.js';

const occupied = {
  extendedProps: {
    type: 'booking_request',
    reservation: { id:'book', start_date:'2026-11-12', end_date:'2026-11-14', status:'confirmed' },
  },
};
const blocked = {
  extendedProps: {
    type: 'admin_block',
    block: { id:'block', start_date:'2026-11-18', end_date:'2026-11-20' },
  },
};
const unavailable = ['2026-11-12', '2026-11-13', '2026-11-18', '2026-11-19'];
const events = [occupied, blocked];

test('R32.1: departing on a booked arrival date is valid (forward or backward two-click)', () => {
  const earlier = '2026-11-10', arrival = '2026-11-12';
  assert.equal(isAdminDateSelectionBlocked(earlier, arrival, unavailable, events), false);
  for (const clicks of [[earlier, arrival], [arrival, earlier]]) {
    const [a, b] = clicks;
    assert.equal(isAdminDateSelectionBlocked(a < b ? a : b, a < b ? b : a, unavailable, events), false);
  }
});
test('R32.1: arriving on a booking departure date is valid', () => {
  assert.equal(isAdminDateSelectionBlocked('2026-11-14', '2026-11-16', unavailable, events), false);
});
test('R32.1: turnover rules also apply to admin blocks', () => {
  assert.equal(isAdminDateSelectionBlocked('2026-11-16', '2026-11-18', unavailable, events), false);
  assert.equal(isAdminDateSelectionBlocked('2026-11-20', '2026-11-22', unavailable, events), false);
});
test('R32.1: one shared occupied night remains forbidden', () => {
  for (const [a, b] of [['2026-11-11', '2026-11-13'], ['2026-11-13', '2026-11-15'], ['2026-11-17','2026-11-19']]) {
    assert.equal(isAdminDateSelectionBlocked(a, b, unavailable, events), true);
  }
});
test('R32.1: the UI must not pre-reject an isolated date click', () => {
  const source = readFileSync(new URL('../src/components/CalendarAdmin.jsx', import.meta.url), 'utf8');
  const handler = source.split('  function handleDateClick(info) {')[1]?.split('\n  async function saveSelectionAction(')[0];
  assert.ok(handler, 'Gestionnaire dateClick introuvable');
  assert.doesNotMatch(handler, /occupiedNightInRange\s*\(/, 'Ne pas bloquer un clic avant de connaitre la borne de depart');
  assert.match(handler, /openSelectedPeriod\(/, 'Le contrôle de période doit rester utilisé');
  assert.match(source, /selectAllow=\{\(selectInfo\)[^\n]*isAdminDateSelectionBlocked/, 'Selection FullCalendar toujours protegee');
  assert.equal(overlapsKnownEvents('2026-11-10','2026-11-12', events), false);
});
