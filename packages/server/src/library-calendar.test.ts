import assert from 'node:assert/strict';
import test from 'node:test';
import { occurrences } from '@briand/web/data/occurrences';

test('weekly dates follow the event time zone across daylight saving with cancellation and relocation', () => {
  const dates = occurrences(
    {
      startsAt: '2026-03-01T14:00:00Z',
      endsAt: '2026-03-01T15:00:00Z',
      timeZone: 'America/New_York',
      recurrence: { frequency: 'weekly', count: 4, weekdays: ['SU'] },
    },
    [
      { originalStart: '2026-03-15T09:00:00-04:00', cancelled: true },
      { originalStart: '2026-03-22T13:00:00Z', newStartsAt: '2026-03-12T12:00:00Z', location: 'Café' },
    ],
    new Date('2026-03-01'),
    new Date('2026-03-17'),
  );
  assert.deepEqual(
    dates.map(d => d.start.toISOString()),
    ['2026-03-01T14:00:00.000Z', '2026-03-08T13:00:00.000Z', '2026-03-12T12:00:00.000Z'],
  );
  assert.equal(dates[2].end?.toISOString(), '2026-03-12T13:00:00.000Z');
  assert.equal(dates[2].location, 'Café');
});

test('monthly and yearly recurrences skip impossible days, preserve local dates and stop at inclusive until', () => {
  const calendar = (startsOn: string, recurrence: Record<string, unknown>) =>
    occurrences({ startsOn, recurrence }, [], new Date(2024, 0, 1), new Date(2029, 0, 1)).map(({ start }) => [
      start.getFullYear(),
      start.getMonth() + 1,
      start.getDate(),
    ]);
  assert.deepEqual(calendar('2026-01-31', { frequency: 'monthly', until: '2026-03-31' }), [
    [2026, 1, 31],
    [2026, 3, 31],
  ]);
  assert.deepEqual(calendar('2024-02-29', { frequency: 'yearly', count: 2 }), [
    [2024, 2, 29],
    [2028, 2, 29],
  ]);
  assert.deepEqual(calendar('2026-02-01', { frequency: 'daily', interval: 2, count: 3 }), [
    [2026, 2, 1],
    [2026, 2, 3],
    [2026, 2, 5],
  ]);
  assert.deepEqual(calendar('2026-06-01', { frequency: 'weekly', interval: 2, count: 4, weekdays: ['MO', 'WE'] }), [
    [2026, 6, 1],
    [2026, 6, 3],
    [2026, 6, 15],
    [2026, 6, 17],
  ]);
});

test('ongoing events are retained, cancelled series are empty and recurrences moved out of range disappear', () => {
  const from = new Date(2026, 5, 15, 12),
    until = new Date(2026, 5, 22);
  const event = { startsOn: '2026-06-14', endsOn: '2026-06-16', recurrence: { frequency: 'weekly', count: 2 } };
  assert.equal(occurrences({ ...event, state: 'cancelled' }, [], from, until).length, 0);
  const dates = occurrences(event, [{ originalDate: '2026-06-21', newStartsOn: '2026-06-22' }], from, until);
  assert.equal(dates.length, 1);
  assert.equal(dates[0].start.getDate(), 14);
  assert.equal(dates[0].end?.getDate(), 17);
});

test('base and rescheduled all-day dates stay visible for the whole final day', () => {
  const event = { startsOn: '2026-06-14', endsOn: '2026-06-15', recurrence: { frequency: 'weekly', count: 2 } };
  const moved = [{ originalDate: '2026-06-21', newStartsOn: '2026-06-18', newEndsOn: '2026-06-18' }];
  const read = (day: number, hour: number) =>
    occurrences(event, moved, new Date(2026, 5, day, hour), new Date(2026, 5, 22));
  assert.equal(read(15, 23).length, 2);
  assert.equal(read(16, 0).length, 1);
  assert.equal(read(18, 23).length, 1);
  assert.equal(read(19, 0).length, 0);
});
