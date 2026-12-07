/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any, node/no-missing-require */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

// `homey` only exists inside Homey, so tests load device.ts against a stub.
class FakeDevice {
  caps: Record<string, unknown> = {};
  store: Record<string, unknown> = {};
  settings: Record<string, unknown> = { interval: 60 };
  triggers: Array<{ card: string; tokens?: unknown }> = [];
  homey = {
    clock: { getTimezone: () => 'Europe/Stockholm' },
    __: (key: string) => key,
    flow: {
      getDeviceTriggerCard: (card: string) => ({
        trigger: async (_device: unknown, tokens?: unknown) => {
          this.triggers.push({ card, tokens });
        },
      }),
    },
  };

  log() {}
  error() {}
  hasCapability(id: string) {
    return id in this.caps;
  }
  async addCapability(id: string) {
    this.caps[id] = null;
  }
  async removeCapability(id: string) {
    delete this.caps[id];
  }
  getCapabilityValue(id: string) {
    return this.caps[id];
  }
  async setCapabilityValue(id: string, value: unknown) {
    this.caps[id] = value;
  }
  getStoreValue(key: string) {
    return this.store[key];
  }
  async setStoreValue(key: string, value: unknown) {
    this.store[key] = JSON.parse(JSON.stringify(value));
  }
  async unsetStoreValue(key: string) {
    delete this.store[key];
  }
  getSetting(key: string) {
    return this.settings[key];
  }

  getSettings() {
    return this.settings;
  }

  available: unknown = true;

  async setAvailable() {
    this.available = true;
  }

  async setUnavailable(message: string) {
    this.available = message;
  }
}

const resolve = (Module as any)._resolveFilename;
(Module as any)._resolveFilename = function resolveHomey(request: string, ...rest: unknown[]) {
  return request === 'homey' ? 'homey' : resolve.call(this, request, ...rest);
};
require.cache.homey = {
  id: 'homey', filename: 'homey', loaded: true, exports: { Device: FakeDevice, Driver: class {} },
} as any;

const HeatPumpDevice = require('../drivers/heat-pump/device');

const slots = (kwh: number[]) => kwh.map((y) => ({ y, c: 1 }));

let device: any;
beforeEach(() => {
  device = new HeatPumpDevice();
  device.roomSensorFaults = 0;
  device.foldFailures = new Map();
  device.caps = {
    measure_temperature: 20, alarm_status: false, meter_power: null, cop: null,
  };
});

describe('room temperature', () => {
  it('keeps the capability on a single sensor glitch', async () => {
    await device.updateRoomTemperature(-3276.8);
    assert.equal(device.hasCapability('measure_temperature'), true);
    assert.equal(device.caps.measure_temperature, null);
    await device.updateRoomTemperature(21);
    assert.equal(device.caps.measure_temperature, 21);
  });

  it('removes it after repeated faults and adds it back when a sensor appears', async () => {
    for (let i = 0; i < 3; i++) await device.updateRoomTemperature(-3276.8);
    assert.equal(device.hasCapability('measure_temperature'), false);
    await device.updateRoomTemperature('19.5');
    assert.equal(device.caps.measure_temperature, 19.5);
  });
});

describe('alarm', () => {
  const withNotifications = (reply: () => Promise<unknown>) => {
    device.client = { get: reply };
  };

  it('fires once when an alarm starts and again only when the codes change', async () => {
    withNotifications(async () => ({ values: [{ ccd: 1010 }] }));
    await device.updateAlarm('error');
    await device.updateAlarm('error');
    assert.deepEqual(device.triggers.map((t: any) => t.tokens.code), ['1010']);

    withNotifications(async () => ({ values: [{ ccd: 1010 }, { ccd: 5501 }] }));
    await device.updateAlarm('error');
    assert.deepEqual(device.triggers.map((t: any) => t.tokens.code), ['1010', '1010, 5501']);
  });

  it('does not re-fire when the notifications read fails during an alarm', async () => {
    withNotifications(async () => ({ values: [{ ccd: 1010 }] }));
    await device.updateAlarm('error');
    withNotifications(async () => {
      throw new Error('REQUEST_TIMEOUT');
    });
    await device.updateAlarm('error');
    withNotifications(async () => ({ values: [{ ccd: 1010 }] }));
    await device.updateAlarm('error');
    assert.equal(device.triggers.length, 1);
  });

  it('does not re-announce an alarm that was active before an upgrade', async () => {
    device.caps.alarm_status = true;
    withNotifications(async () => ({ values: [{ ccd: 1010 }] }));
    await device.updateAlarm('error');
    assert.equal(device.triggers.length, 0);
    assert.equal(device.store.alarm_codes, '1010');
  });

  it('fires the OK card when the alarm clears and ignores missing values', async () => {
    withNotifications(async () => ({ values: [{ ccd: 1010 }] }));
    await device.updateAlarm('error');
    await device.updateAlarm(undefined);
    assert.equal(device.caps.alarm_status, true);
    await device.updateAlarm('ok');
    assert.equal(device.caps.alarm_status, false);
    assert.equal(device.triggers.at(-1).card, 'alarm_status_ok');
    assert.equal(device.store.alarm_codes, undefined);
  });
});

describe('cumulative energy', () => {
  const reader = (days: Record<string, number[] | Error>) => async (_source: string, day: string) => {
    const value = days[day];
    if (value instanceof Error) throw value;
    return slots(value ?? []);
  };

  it('migrates the 1.2.0 store keys and folds the previous day at midnight', async () => {
    device.store = { energy_base_kwh: 100, energy_last_date: '2026-12-05' };
    const done = await device.updateCumulativeEnergy('2026-12-06', 3, reader({ '2026-12-05': [10, 10] }));
    assert.equal(done, true);
    assert.deepEqual(device.store.energy, { base: 120, lastDate: '2026-12-06' });
    assert.equal(device.caps.meter_power, 123);
  });

  it('catches up on every missed day', async () => {
    device.store = { energy: { base: 0, lastDate: '2026-12-03' } };
    await device.updateCumulativeEnergy('2026-12-06', 0, reader({ '2026-12-03': [1], '2026-12-04': [2], '2026-12-05': [4] }));
    assert.deepEqual(device.store.energy, { base: 7, lastDate: '2026-12-06' });
  });

  it('retries an unreadable day, then skips it instead of blocking forever', async () => {
    device.store = { energy: { base: 0, lastDate: '2026-12-04' } };
    const read = reader({ '2026-12-04': new Error('HTTP_NOT_FOUND'), '2026-12-05': [5] });
    assert.equal(await device.updateCumulativeEnergy('2026-12-06', 1, read), false);
    assert.equal(await device.updateCumulativeEnergy('2026-12-06', 1, read), false);
    assert.deepEqual(device.store.energy, { base: 0, lastDate: '2026-12-04' });
    assert.equal(await device.updateCumulativeEnergy('2026-12-06', 1, read), true);
    assert.deepEqual(device.store.energy, { base: 5, lastDate: '2026-12-06' });
    assert.equal(device.caps.meter_power, 6);
  });

  it('never lets the meter go down', async () => {
    device.caps.meter_power = 50;
    device.store = { energy: { base: 10, lastDate: '2026-12-06' } };
    await device.updateCumulativeEnergy('2026-12-06', 2, reader({}));
    assert.equal(device.caps.meter_power, 50);
  });
});

describe('reconnect backoff', () => {
  const silentClient = () => ({
    get: async () => {
      throw new Error('REQUEST_TIMEOUT');
    },
    end() {},
  });

  beforeEach(() => {
    Object.assign(device, {
      pendingWrites: 0,
      polling: false,
      reconnecting: false,
      deleted: false,
      generation: 0,
      energyHourKey: null,
      connectFailures: 0,
      nextConnectAt: 0,
      slowReadDueAt: 0,
    });
    device.settings = {
      interval: 60, serial: '1', key: '2', password: '3',
    };
  });

  it('drops a silent session and waits before logging in again', async () => {
    let logins = 0;
    device.client = silentClient();
    device.createClient = async () => {
      logins++; return silentClient();
    };

    await device.poll();
    assert.equal(device.client, null);
    assert.equal(device.available, 'errors.not_responding');
    assert.ok(device.nextConnectAt > Date.now() + 4 * 60 * 1000);

    await device.poll();
    assert.equal(logins, 0, 'no new login inside the backoff window');

    device.nextConnectAt = 0;
    await device.poll();
    assert.equal(logins, 1);
    assert.equal(device.connectFailures, 2);
  });

  it('resets the backoff once the gateway answers', async () => {
    device.connectFailures = 3;
    device.client = { get: async () => ({ value: '20' }), end() {} };
    await device.poll();
    assert.equal(device.connectFailures, 0);
    assert.equal(device.available, true);
  });

  it('stops a poll after a few timeouts instead of trying every endpoint', async () => {
    let requests = 0;
    device.client = {
      get: async () => {
        requests++; throw new Error('REQUEST_TIMEOUT');
      },
      end() {},
    };
    await device.poll();
    assert.equal(requests, 3);
    assert.equal(device.available, 'errors.not_responding');
  });

  it('does not mark the device available on login alone', async () => {
    device.available = 'errors.not_responding';
    device.client = null;
    device.createClient = async () => silentClient();
    await device.poll();
    assert.equal(device.available, 'errors.not_responding');
  });

  it('reads setpoints only every few minutes', async () => {
    const asked: string[] = [];
    device.energyHourKey = 'skip';
    device.updateEnergyIfDue = async () => {};
    device.client = {
      get: async (uri: string) => {
        asked.push(uri); return { value: '20' };
      },
      end() {},
    };
    await device.poll();
    assert.ok(asked.includes('/heatingCircuits/hc1/temperatureRoomSetpoint'));
    asked.length = 0;
    await device.poll();
    assert.ok(!asked.includes('/heatingCircuits/hc1/temperatureRoomSetpoint'));
    assert.ok(!asked.includes('/dhwCircuits/dhw1/currentSetpoint'));
    assert.ok(asked.includes('/heatSources/actualSupplyTemperature'));
  });
});
