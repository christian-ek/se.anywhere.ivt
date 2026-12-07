import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  addDays, computeCop, daysToFold, localTime, round2, slotKwh, sumKwh,
} from '../lib/energy';

describe('slotKwh / sumKwh', () => {
  it('averages a slot and skips empty ones', () => {
    assert.equal(slotKwh({ y: 6, c: 3 }), 2);
    assert.equal(slotKwh({ y: 0, c: 0 }), null);
    assert.equal(slotKwh(null), null);
    assert.equal(sumKwh([{ y: 2, c: 1 }, null, { y: 3, c: 2 }, undefined]), 3.5);
  });

  it('rounds to two decimals', () => {
    assert.equal(round2(1.005 + 0.001), 1.01);
    assert.equal(round2(20), 20);
  });
});

describe('localTime', () => {
  it('converts UTC to the Homey time zone, including the date', () => {
    // 23:30 UTC on 5 Dec is 00:30 on 6 Dec in Stockholm (UTC+1).
    assert.deepEqual(localTime(new Date('2026-12-05T23:30:00Z'), 'Europe/Stockholm'), {
      date: '2026-12-06', hour: 0, minute: 30,
    });
  });

  it('uses 0-23 hours (never 24) and follows daylight saving time', () => {
    assert.equal(localTime(new Date('2026-07-01T22:00:00Z'), 'Europe/Stockholm').hour, 0);
    assert.equal(localTime(new Date('2026-07-01T10:15:00Z'), 'Europe/Stockholm').hour, 12);
  });
});

describe('addDays', () => {
  it('crosses month and year boundaries', () => {
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
    assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  });
});

describe('daysToFold', () => {
  it('returns nothing on the same day', () => {
    assert.deepEqual(daysToFold('2026-12-06', '2026-12-06'), []);
  });

  it('returns the previous day after a normal midnight', () => {
    assert.deepEqual(daysToFold('2026-12-05', '2026-12-06'), ['2026-12-05']);
  });

  it('catches up on every missed day after downtime', () => {
    assert.deepEqual(daysToFold('2026-12-02', '2026-12-05'), ['2026-12-02', '2026-12-03', '2026-12-04']);
  });

  it('only goes back maxDays', () => {
    assert.deepEqual(daysToFold('2026-01-01', '2026-12-06', 2), ['2026-12-04', '2026-12-05']);
  });

  it('ignores a stored date in the future', () => {
    assert.deepEqual(daysToFold('2026-12-07', '2026-12-06'), []);
  });
});

describe('computeCop', () => {
  it('divides produced by consumed energy', () => {
    assert.equal(computeCop(10, 32), 3.2);
  });

  it('is empty when the unit does not measure produced heat', () => {
    assert.equal(computeCop(20, 0), null);
  });

  it('is empty before enough energy has been consumed', () => {
    assert.equal(computeCop(0.05, 1), null);
  });
});
