import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { reconnectDelayMs } from '../lib/reconnect';

describe('reconnectDelayMs', () => {
  it('does not wait before the first attempt', () => {
    assert.equal(reconnectDelayMs(0), 0);
  });

  it('doubles from 5 minutes and stops at an hour', () => {
    const minutes = [1, 2, 3, 4, 5, 6, 10].map((n) => reconnectDelayMs(n) / 60000);
    assert.deepEqual(minutes, [5, 10, 20, 40, 60, 60, 60]);
  });
});
