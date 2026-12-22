import assert from 'node:assert/strict';
import test from 'node:test';
import { captureDescriptors, findModule } from '@briand/shared/module-directory';
import { completeDateTimes, knownTimeZone, wallClockInZone } from './record-repair.js';
import { validateImportedSchema } from './schema-validation.js';

test('a time on the clock becomes a time with its zone’s offset, through daylight-saving changes', () => {
  assert.equal(wallClockInZone('2026-11-23T09:00:00', 'America/Los_Angeles'), '2026-11-23T09:00:00-08:00');
  assert.equal(wallClockInZone('2026-07-04T18:30', 'America/Los_Angeles'), '2026-07-04T18:30:00-07:00');
  assert.equal(wallClockInZone('2026-01-16 19:00', 'Europe/London'), '2026-01-16T19:00:00+00:00');
  assert.equal(wallClockInZone('2026-06-16T19:00:00', 'Europe/London'), '2026-06-16T19:00:00+01:00');
  assert.equal(wallClockInZone('2026-03-01T08:15:00', 'Asia/Kolkata'), '2026-03-01T08:15:00+05:30');
  // The morning after clocks go back (1 November 2026) and after they go forward (8 March 2026).
  assert.equal(wallClockInZone('2026-11-01T09:00:00', 'America/New_York'), '2026-11-01T09:00:00-05:00');
  assert.equal(wallClockInZone('2026-03-08T09:00:00', 'America/New_York'), '2026-03-08T09:00:00-04:00');
  // Already complete, not a time, or not a real date: left to validation.
  for (const value of [
    '2026-11-23T09:00:00Z',
    '2026-11-23T09:00:00-08:00',
    '2026-11-23',
    'tomorrow at nine',
    '2026-02-31T09:00:00',
  ])
    assert.equal(wallClockInZone(value, 'America/Los_Angeles'), undefined, value);
  assert.equal(knownTimeZone('America/Los_Angeles'), 'America/Los_Angeles');
  for (const value of ['Mars/Olympus', 'America/Los_Angeles; DROP', '', 7, undefined, 'x'.repeat(80)])
    assert.equal(knownTimeZone(value), undefined);
});

test('an event with times on the clock is completed so that the Events collection accepts it', async () => {
  const events = findModule('events')!;
  const path = captureDescriptors(events.bundle).find(item => item.path === 'event')!;
  const valid = async (data: Record<string, unknown>) =>
    (await validateImportedSchema(path.schema!, events.bundle.schemas, data)).valid;
  // What the model writes for "Monday 9:00 standup": the collection refuses it as it stands.
  const written = {
    title: 'Standup',
    startsAt: '2026-11-23T09:00:00',
    endsAt: '2026-11-23T10:00:00',
    state: 'planned',
  };
  assert.equal(await valid(written), false);
  // With the owner's zone it is completed, and says which zone it was read in.
  const completed = completeDateTimes(written, path.schema, 'America/Los_Angeles');
  assert.deepEqual(completed, {
    title: 'Standup',
    startsAt: '2026-11-23T09:00:00-08:00',
    endsAt: '2026-11-23T10:00:00-08:00',
    state: 'planned',
    timeZone: 'America/Los_Angeles',
  });
  assert.equal(await valid(completed), true);
  // The record's own zone wins over the owner's (an event while travelling).
  assert.equal(
    completeDateTimes({ ...written, timeZone: 'Asia/Tokyo' }, path.schema, 'America/Los_Angeles').startsAt,
    '2026-11-23T09:00:00+09:00',
  );
  // Times that already carry an offset, all-day events and records with no zone to go by are left exactly as given.
  const exact = { title: 'Dinner', startsAt: '2026-01-16T19:00:00Z' };
  assert.equal(completeDateTimes(exact, path.schema, 'America/Los_Angeles'), exact);
  const allDay = { title: 'Conference', startsOn: '2026-11-23' };
  assert.equal(completeDateTimes(allDay, path.schema, 'America/Los_Angeles'), allDay);
  assert.equal(completeDateTimes(written, path.schema, undefined), written);
});
