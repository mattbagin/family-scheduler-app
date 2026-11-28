import { describe, expect, it } from 'vitest';
import type { Occurrence } from '@shared';
import { ago, dueLabel, leaveBy, mainRange, money, personItems, relDay, shortWeekday, sleepsWord } from '../src/lib.ts';

// 2026-11-22 is a Sunday.
const TODAY = '2026-11-22';

const occ = (o: Partial<Occurrence> & { start: string; end: string }) =>
  ({ key: 'x', memberIds: [], driverId: null, travelMin: 0, ...o }) as unknown as Occurrence;

describe('personItems', () => {
  it('keeps own events and rides they drive, drops others, sorted by time', () => {
    const late = occ({ key: 'late', start: '2026-11-22T15:00', end: '2026-11-22T16:00', memberIds: [1] });
    const ride = occ({ key: 'ride', start: '2026-11-22T09:00', end: '2026-11-22T10:00', memberIds: [2], driverId: 1, travelMin: 20 });
    const other = occ({ key: 'other', start: '2026-11-22T11:00', end: '2026-11-22T12:00', memberIds: [2], driverId: 3 });
    const items = personItems(TODAY, [late, other, ride], 1);
    expect(items.map((i) => i.occ.key)).toEqual(['ride', 'late']);
    expect(items[1]).toMatchObject({ drive: false, s: 15 * 60, e: 16 * 60 });
  });

  it('a ride starts travel plus door minutes before the event and ends at its start', () => {
    const ride = occ({ start: '2026-11-22T09:00', end: '2026-11-22T10:00', memberIds: [2], driverId: 1, travelMin: 20 });
    expect(personItems(TODAY, [ride], 1)[0]).toMatchObject({ drive: true, s: 540 - 20 - 10, e: 540 });
  });

  it('driving and attending the same event counts as attending', () => {
    const e = occ({ start: '2026-11-22T09:00', end: '2026-11-22T10:00', memberIds: [1], driverId: 1, travelMin: 20 });
    expect(personItems(TODAY, [e], 1)[0]).toMatchObject({ drive: false, s: 540, e: 600 });
  });

  it('measures minutes from today midnight, so other days offset by 1440', () => {
    const tomorrow = occ({ start: '2026-11-23T01:00', end: '2026-11-23T02:00', memberIds: [1] });
    const yesterday = occ({ start: '2026-11-21T23:00', end: '2026-11-21T23:30', memberIds: [1] });
    const items = personItems(TODAY, [tomorrow, yesterday], 1);
    expect(items.map((i) => i.s)).toEqual([-60, 1440 + 60]);
  });
});

describe('dueLabel', () => {
  it.each([
    ['2026-11-19', '3 days overdue'],
    ['2026-11-21', '1 day overdue'],
    ['2026-11-22', 'Due today'],
    ['2026-11-23', 'Due tomorrow'],
    ['2026-11-25', 'Due Wednesday'],
    ['2026-12-02', 'Due Wed, Dec 2'],
  ])('due %s reads "%s"', (due, label) => {
    expect(dueLabel(TODAY, due)).toBe(label);
  });
});

describe('relDay', () => {
  it('lowercases today, tomorrow and yesterday but not weekday or dates', () => {
    expect(relDay(TODAY, '2026-11-22')).toBe('today');
    expect(relDay(TODAY, '2026-11-23')).toBe('tomorrow');
    expect(relDay(TODAY, '2026-11-21')).toBe('yesterday');
    expect(relDay(TODAY, '2026-11-25')).toBe('Wednesday');
    expect(relDay(TODAY, '2026-12-02')).toBe('Wed, Dec 2');
  });
});

describe('shortWeekday', () => {
  it('uses Monday-first weekdays cut to three letters, Sunday included', () => {
    expect(shortWeekday('2026-11-22')).toBe('Sun');
    expect(shortWeekday('2026-11-23')).toBe('Mon');
    expect(shortWeekday('2026-11-28')).toBe('Sat');
  });
});

describe('money', () => {
  it.each([[0, '$0.00'], [5, '$0.05'], [1250, '$12.50'], [123456, '$1234.56']])('%i cents is %s', (c, s) => {
    expect(money(c)).toBe(s);
  });
});

describe('sleepsWord', () => {
  it('is singular only for exactly one', () => {
    expect(sleepsWord(1)).toBe('sleep');
    expect(sleepsWord(0)).toBe('sleeps');
    expect(sleepsWord(2)).toBe('sleeps');
  });
});

describe('ago', () => {
  const now = Date.parse('2026-11-22T12:00:00Z');
  it('says just now under a minute (and for future times)', () => {
    expect(ago('2026-11-22T11:59:40Z', now)).toBe('just now');
    expect(ago('2026-11-22T12:05:00Z', now)).toBe('just now');
  });
  it('counts minutes up to 59', () => {
    expect(ago('2026-11-22T11:55:00Z', now)).toBe('5 min ago');
    expect(ago('2026-11-22T11:01:00Z', now)).toBe('59 min ago');
  });
  it('counts hours from 60 minutes up to a day', () => {
    expect(ago('2026-11-22T11:00:00Z', now)).toBe('1h ago');
    expect(ago('2026-11-21T13:00:00Z', now)).toBe('23h ago');
  });
  it('falls back to a short date after a day', () => {
    const s = ago('2026-06-10T12:00:00Z', now);
    expect(s).toMatch(/Jun/);
    expect(s).toMatch(/10/);
  });
});

describe('mainRange / leaveBy', () => {
  it('runs from yesterday to six weeks ahead', () => {
    expect(mainRange(TODAY)).toEqual({ from: '2026-11-21', to: '2027-01-03' });
  });
  it('leaves travel plus door minutes before the start, in minutes after midnight', () => {
    expect(leaveBy(occ({ start: '2026-11-22T09:00', end: '2026-11-22T10:00', travelMin: 25 }))).toBe(540 - 25 - 10);
  });
});
