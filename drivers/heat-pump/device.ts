import Homey from 'homey';
import { alarmTokens, isAlarm } from '../../lib/alarm';
import Capabilities from '../../lib/capabilities';
import {
  type Credentials, loginErrorKey, missingCredential, normalizeCredentials,
} from '../../lib/credentials';
import {
  addDays, computeCop, daysToFold, ENERGY_ENDPOINT, ENERGY_SETTLE_MINUTES, localTime,
  type LocalTime, type RecordingSlot, round2, slotKwh, sumKwh,
} from '../../lib/energy';
import {
  connectAndVerify, createGatewayClient, type GatewayClient, GatewayHttpError, type GatewayValue,
} from '../../lib/gateway-client';
import { reconnectDelayMs } from '../../lib/reconnect';
import { isSensorFault, parseValue } from '../../lib/values';

// Eco is left out: the gateway answers 403 to remote writes of its level.
const HOTWATER_LEVELS = ['low', 'high'];

const LAST_HOUR_SOURCES: Record<string, string> = {
  'meter_power.last_hour_total': 'consumedEnergy',
  'meter_power.last_hour_eheater': 'eheater',
  'meter_power.last_hour_compressor': 'compressor',
};

// Added to existing devices that were paired before these capabilities existed.
// `measure_temperature` is managed separately: it is removed on units without
// a room sensor and added back if one appears.
const MIGRATED_CAPABILITIES = [
  'compressor_active', 'pump_modulation', 'measure_temperature.water_setpoint', 'meter_power', 'cop',
];

const ROOM_TEMPERATURE = 'measure_temperature';

/** Consecutive sensor-fault readings before the room temperature is removed. */
const ROOM_SENSOR_FAULTS_BEFORE_REMOVAL = 3;

/**
 * Setpoints and modes change rarely and Homey's own writes update them right
 * away, so read them at most this often. Keeps load off the gateway.
 */
const SLOW_READ_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Timed-out reads in a row, with nothing answered yet this poll, before the
 * rest of the poll is skipped. Each read already waits 2 x 10 s, so a silent
 * gateway is detected in about a minute instead of after every endpoint.
 */
const TIMEOUTS_BEFORE_ABORT = 3;

/** Failed reads of one past day's recording before that day is skipped. */
const FOLD_ATTEMPTS_PER_DAY = 3;

/** Cumulative meter state, stored under one key so it is updated atomically. */
interface EnergyState {
  /** kWh of all folded (completed) days. */
  base: number;
  /** First day not yet folded into `base` (YYYY-MM-DD). */
  lastDate: string;
}

interface PollStats {
  attempted: number;
  succeeded: number;
}

type RecordingReader = (source: string, date: string) => Promise<Array<RecordingSlot | null>>;

class HeatPumpDevice extends Homey.Device {

  // `declare` keeps these out of the emitted constructor; Homey does not
  // allow overriding it. They are initialised in onInit.
  declare private client: GatewayClient | null;
  declare private pendingWrites: number;
  declare private polling: boolean;
  declare private reconnecting: boolean;
  declare private deleted: boolean;
  /** Bumped whenever the session is replaced, so a stale connect can tell. */
  declare private generation: number;
  declare private energyHourKey: string | null;
  declare private pollTimer: NodeJS.Timeout | undefined;
  declare private roomSensorFaults: number;
  declare private foldFailures: Map<string, number>;
  /** Failed connects / silent sessions in a row, for reconnect backoff. */
  declare private connectFailures: number;
  declare private nextConnectAt: number;
  /** When the rarely-changing values are next due to be read. */
  declare private slowReadDueAt: number;

  override async onInit() {
    this.client = null;
    this.pendingWrites = 0;
    this.polling = false;
    this.reconnecting = false;
    this.deleted = false;
    this.generation = 0;
    this.energyHourKey = null;
    this.roomSensorFaults = 0;
    this.foldFailures = new Map();
    this.connectFailures = 0;
    this.nextConnectAt = 0;
    this.slowReadDueAt = 0;

    for (const capability of MIGRATED_CAPABILITIES) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability).catch(this.error);
      }
    }

    this.registerCapabilityListener('target_temperature', (value: number) => this.write('/heatingCircuits/hc1/temperatureRoomSetpoint', Number(value)));
    this.registerCapabilityListener('ivt_hotwater_mode', (value: string) => this.write('/dhwCircuits/dhw1/operationMode', value));
    this.registerCapabilityListener('hotwater_boost', (value: boolean) => this.onHotWaterBoost(value));

    // Connecting can take up to 30 s, so don't hold up onInit with it.
    this.homey.setTimeout(() => this.poll(), 1000);
    this.startPolling(this.getSetting('interval'));

    this.log('IVT heat pump device has been initialized');
  }

  get isWriting() {
    return this.pendingWrites > 0;
  }

  startPolling(intervalSeconds: unknown) {
    const seconds = Math.min(Math.max(Number(intervalSeconds) || 60, 10), 3600);
    this.log(`Polling every ${seconds} s`);
    this.homey.clearInterval(this.pollTimer);
    this.pollTimer = this.homey.setInterval(() => this.poll(), seconds * 1000);
  }

  credentials(): Credentials {
    return normalizeCredentials(this.getSettings());
  }

  createClient(credentials: Credentials) {
    return createGatewayClient(credentials, {
      onError: (err) => this.error('XMPP client error:', err.message),
    });
  }

  async connect(): Promise<boolean> {
    const generation = ++this.generation;
    const credentials = this.credentials();
    const missing = missingCredential(credentials);
    if (missing) {
      await this.setUnavailable(this.homey.__('errors.missing_credentials')).catch(this.error);
      return false;
    }

    let client: GatewayClient;
    try {
      client = await this.createClient(credentials);
    } catch (err) {
      if (generation !== this.generation) return false;
      this.client = null;
      this.scheduleReconnect();
      this.error('Unable to connect to heat pump:', (err as Error).message);
      await this.setUnavailable(this.homey.__(`errors.${loginErrorKey(err)}`)).catch(this.error);
      return false;
    }
    if (generation !== this.generation || this.deleted) {
      client.end();
      return false;
    }
    this.client = client;
    // Logging in only reaches Bosch's server; the device is marked available
    // once the heat pump itself answers a read (see poll).
    this.log('Connected to heat pump');
    return true;
  }

  /** Counts a failed attempt and returns how long until the next login. */
  scheduleReconnect(): number {
    this.connectFailures++;
    const delay = reconnectDelayMs(this.connectFailures);
    this.nextConnectAt = Date.now() + delay;
    return delay;
  }

  /** Ends the current session so the next poll logs in again. */
  dropClient() {
    this.generation++;
    this.client?.end();
    this.client = null;
  }

  /**
   * Swaps the session over to new credentials, used by both the settings page
   * and the repair flow. The gateway allows one session per serial, so the old
   * one is closed first. Throws a user-facing message if the login fails; the
   * next poll then reconnects with the stored settings.
   */
  async switchCredentials(credentials: Credentials) {
    const missing = missingCredential(credentials);
    if (missing) throw new Error(this.homey.__('errors.missing_credentials'));

    this.reconnecting = true;
    this.dropClient();
    const { generation } = this;
    try {
      const client = await connectAndVerify(credentials, {
        onError: (err) => this.error('XMPP client error:', err.message),
      });
      if (generation !== this.generation || this.deleted) {
        client.end();
        return;
      }
      this.client = client;
      this.connectFailures = 0;
      this.nextConnectAt = 0;
      await this.setAvailable().catch(this.error);
    } catch (err) {
      this.error('Login with new credentials failed:', (err as Error).message);
      throw new Error(this.homey.__(`errors.${loginErrorKey(err)}`));
    } finally {
      this.reconnecting = false;
    }
  }

  // A full poll can outlast the interval when the gateway is slow, so skip
  // ticks instead of letting requests pile up in the client's serial queue.
  async poll() {
    if (this.deleted || this.polling || this.isWriting || this.reconnecting) return;
    this.polling = true;
    try {
      if (!this.client) {
        if (Date.now() < this.nextConnectAt) return;
        if (!(await this.connect())) return;
        this.slowReadDueAt = 0;
      }
      const { generation } = this;
      const { attempted, succeeded } = await this.readAll();
      // Skip if the session was replaced meanwhile (e.g. new credentials).
      if (generation !== this.generation) return;
      if (attempted > 0 && succeeded === 0 && !this.isWriting) {
        // The gateway can stay logged in but stop answering. Without this the
        // device would look healthy while every value is frozen.
        this.dropClient();
        const delay = this.scheduleReconnect();
        this.error(`No replies from the heat pump, logging in again in ${Math.round(delay / 60000)} min`);
        await this.setUnavailable(this.homey.__('errors.not_responding')).catch(this.error);
      } else if (succeeded > 0) {
        this.connectFailures = 0;
        this.nextConnectAt = 0;
        await this.setAvailable().catch(this.error);
      }
    } catch (err) {
      this.error('Poll failed:', err);
    } finally {
      this.polling = false;
    }
  }

  // --- CONTROL HANDLERS ---

  async write(endpoint: string, value: unknown) {
    if (!this.client) throw new Error(this.homey.__('errors.not_connected'));
    this.pendingWrites++;
    try {
      await this.client.put(endpoint, { value });
    } catch (err) {
      if (err instanceof GatewayHttpError) {
        this.error(`Write to ${endpoint} failed: HTTP ${err.statusCode} ${err.statusMessage}`);
        if (err.statusCode === '403') throw new Error(this.homey.__('errors.write_forbidden'));
      } else {
        this.error(`Write to ${endpoint} failed:`, (err as Error).message);
      }
      throw err;
    } finally {
      this.pendingWrites--;
    }
  }

  async onHotWaterBoost(value: boolean) {
    if (!value) return;
    await this.write('/dhwCircuits/dhw1/charge', 'start');
    // A button capability: reset it so it can be pressed again.
    this.homey.setTimeout(() => {
      this.setCapabilityValue('hotwater_boost', false).catch(this.error);
    }, 2000);
  }

  /**
   * The allowed range differs per model and level (e.g. low 30–46, high
   * 30–48), so ask the gateway instead of hard-coding it.
   */
  async setHotWaterTemperature(level: string, temperature: number) {
    if (!HOTWATER_LEVELS.includes(level)) throw new Error(`Unknown hot water mode: ${level}`);
    if (!this.client) throw new Error(this.homey.__('errors.not_connected'));
    const endpoint = `/dhwCircuits/dhw1/temperatureLevels/${level}`;
    const { minValue, maxValue } = await this.client.get(endpoint);
    if (typeof minValue === 'number' && typeof maxValue === 'number'
      && (temperature < minValue || temperature > maxValue)) {
      throw new Error(this.homey.__('errors.temperature_out_of_range', { min: minValue, max: maxValue }));
    }
    await this.write(endpoint, temperature);
  }

  // --- DATA FETCHING ---

  /** Reads every value once. Returns how many reads were attempted and how many got a reply. */
  async readAll(): Promise<PollStats> {
    const stats: PollStats = { attempted: 0, succeeded: 0 };
    const readSlow = Date.now() >= this.slowReadDueAt;
    let timeoutsInARow = 0;
    const silent = () => stats.succeeded === 0 && timeoutsInARow >= TIMEOUTS_BEFORE_ABORT;

    const read = async (name: string, endpoint: string, apply: (reply: GatewayValue) => Promise<void>) => {
      if (this.isWriting || !this.client || silent()) return;
      stats.attempted++;
      let reply: GatewayValue;
      try {
        reply = await this.client.get(endpoint);
      } catch (err) {
        if ((err as Error).message === 'REQUEST_TIMEOUT') timeoutsInARow++;
        this.log(`Failed to fetch ${name}:`, (err as Error).message);
        return;
      }
      timeoutsInARow = 0;
      stats.succeeded++;
      await apply(reply).catch((err) => this.error(`Failed to update ${name}:`, err));
    };

    for (const { name, endpoint, slow } of Capabilities) {
      if (slow && !readSlow) continue;
      await read(name, endpoint, (reply) => (name === ROOM_TEMPERATURE
        ? this.updateRoomTemperature(reply.value)
        : this.updateValue(name, parseValue(reply.value))));
    }

    await read('alarm_status', '/system/healthStatus', (reply) => this.updateAlarm(reply.value));

    await read('compressor_active', '/heatSources/flameStatus', async (reply) => {
      if (reply.value !== undefined) await this.updateValue('compressor_active', reply.value === 'on');
    });

    if (readSlow) {
      await read('ivt_hotwater_mode', '/dhwCircuits/dhw1/operationMode', async (reply) => {
        if (typeof reply.value === 'string') await this.updateValue('ivt_hotwater_mode', reply.value.toLowerCase());
      });

      await read('target_temperature', '/heatingCircuits/hc1/temperatureRoomSetpoint', async (reply) => {
        const value = parseValue(reply.value);
        if (typeof value === 'number') await this.updateValue('target_temperature', value);
      });
    }

    if (silent()) return stats;
    if (readSlow && stats.succeeded > 0) this.slowReadDueAt = Date.now() + SLOW_READ_INTERVAL_MS;
    if (!this.isWriting && this.client) await this.updateEnergyIfDue();
    return stats;
  }

  /**
   * Units without a room sensor report -3276.8, which would otherwise show up
   * as the device's main value. Drop the capability once that has been seen
   * on several polls in a row, and add it back if a sensor appears later.
   */
  async updateRoomTemperature(raw: unknown) {
    if (isSensorFault(raw)) {
      // Removing a capability drops its history and the flows that use it, so
      // only do it once the sensor is consistently absent, not on a glitch.
      this.roomSensorFaults++;
      if (!this.hasCapability(ROOM_TEMPERATURE)) return;
      if (this.roomSensorFaults >= ROOM_SENSOR_FAULTS_BEFORE_REMOVAL) {
        this.log('No room sensor connected, removing room temperature');
        await this.removeCapability(ROOM_TEMPERATURE);
      } else {
        await this.updateValue(ROOM_TEMPERATURE, null);
      }
      return;
    }
    this.roomSensorFaults = 0;
    const value = parseValue(raw);
    if (typeof value !== 'number') return;
    if (!this.hasCapability(ROOM_TEMPERATURE)) {
      this.log('Room sensor found, adding room temperature');
      await this.addCapability(ROOM_TEMPERATURE);
    }
    await this.updateValue(ROOM_TEMPERATURE, value);
  }

  /**
   * Fires the error card when an alarm starts and again whenever the set of
   * active error codes changes, and the OK card when everything clears.
   */
  async updateAlarm(healthStatus: unknown) {
    const alarm = isAlarm(healthStatus);
    if (alarm === null) return;
    const wasAlarm = this.getCapabilityValue('alarm_status') === true;

    if (!alarm) {
      await this.updateValue('alarm_status', false);
      if (this.getStoreValue('alarm_codes') !== null && this.getStoreValue('alarm_codes') !== undefined) {
        await this.unsetStoreValue('alarm_codes').catch(this.error);
      }
      if (wasAlarm) {
        await this.homey.flow.getDeviceTriggerCard('alarm_status_ok').trigger(this).catch(this.error);
      }
      return;
    }

    let tokens: { code: string; description: string } | null = null;
    try {
      tokens = alarmTokens((await this.client?.get('/notifications'))?.values);
    } catch (err) {
      this.log('Failed to fetch notifications:', (err as Error).message);
    }
    await this.updateValue('alarm_status', true);

    const storedCodes: unknown = this.getStoreValue('alarm_codes');
    if (wasAlarm) {
      // Without a successful read there is nothing new to report.
      if (!tokens) return;
      if (typeof storedCodes !== 'string') {
        // First poll after an upgrade during an active alarm: remember, don't re-announce.
        await this.setStoreValue('alarm_codes', tokens.code).catch(this.error);
        return;
      }
      if (tokens.code === storedCodes) return;
    }
    const fired = tokens ?? { code: '', description: String(healthStatus) };
    await this.setStoreValue('alarm_codes', fired.code).catch(this.error);
    await this.homey.flow.getDeviceTriggerCard('alarm_status_error').trigger(this, fired).catch(this.error);
  }

  // Recordings only change once an hour, so read them once per hour.
  async updateEnergyIfDue() {
    const now = localTime(new Date(), this.homey.clock.getTimezone());
    const hourKey = `${now.date} ${now.hour}`;
    if (hourKey === this.energyHourKey) return;
    // With a poll interval close to an hour, every poll could land inside the
    // settle window, so only wait for the slot to settle on shorter intervals.
    const settle = Number(this.getSetting('interval')) < 50 * 60;
    if (this.energyHourKey && settle && now.minute < ENERGY_SETTLE_MINUTES) return;
    if (await this.updateEnergy(now)) this.energyHourKey = hourKey;
  }

  async updateEnergy(now: LocalTime): Promise<boolean> {
    const recordings = new Map<string, Array<RecordingSlot | null>>();
    const readRecording: RecordingReader = async (source, date) => {
      const key = `${source}?interval=${date}`;
      let slots = recordings.get(key);
      if (!slots) {
        if (!this.client) throw new Error('Not connected');
        slots = (await this.client.get(`${ENERGY_ENDPOINT}/${key}`)).recording ?? [];
        recordings.set(key, slots);
      }
      return slots;
    };

    const lastHour = localTime(new Date(Date.now() - 60 * 60 * 1000), this.homey.clock.getTimezone());
    for (const [capability, source] of Object.entries(LAST_HOUR_SOURCES)) {
      try {
        const kwh = slotKwh((await readRecording(source, lastHour.date))[lastHour.hour]);
        if (kwh !== null) await this.updateValue(capability, round2(kwh));
      } catch (err) {
        this.log(`Failed to fetch ${capability}:`, (err as Error).message);
      }
    }

    let consumedToday: number;
    try {
      consumedToday = sumKwh((await readRecording('consumedEnergy', now.date)).slice(0, now.hour));
      if (!(await this.updateCumulativeEnergy(now.date, consumedToday, readRecording))) return false;
    } catch (err) {
      this.log('Failed to update energy totals:', (err as Error).message);
      return false;
    }

    // Kept apart from the totals: a gateway without `outputProduced` must not
    // make every poll re-read the recordings.
    try {
      const producedToday = sumKwh((await readRecording('outputProduced', now.date)).slice(0, now.hour));
      await this.updateValue('cop', computeCop(consumedToday, producedToday));
    } catch (err) {
      this.log('Failed to fetch cop:', (err as Error).message);
    }
    return true;
  }

  /** Reads the meter state, migrating the two separate keys used up to 1.2.0. */
  energyState(today: string): EnergyState {
    const stored: unknown = this.getStoreValue('energy');
    if (stored && typeof stored === 'object') return stored as EnergyState;
    const lastDate: unknown = this.getStoreValue('energy_last_date');
    return {
      base: Number(this.getStoreValue('energy_base_kwh')) || 0,
      lastDate: typeof lastDate === 'string' ? lastDate : today,
    };
  }

  /**
   * meter_power must only grow, so completed days are folded into a stored
   * base one at a time. After downtime every missed day is caught up; a day
   * whose recording cannot be read is retried a few times, then skipped so it
   * cannot block the meter. Returns false while a day is still being retried.
   */
  async updateCumulativeEnergy(today: string, consumedToday: number, readRecording: RecordingReader): Promise<boolean> {
    const state = this.energyState(today);
    let complete = true;

    const days = daysToFold(state.lastDate, today);
    if (days.length > 0 && days[0] !== state.lastDate) {
      this.log(`Energy history before ${days[0]} is no longer available; skipping from ${state.lastDate}`);
    }
    for (const day of days) {
      let dayTotal: number;
      try {
        dayTotal = sumKwh(await readRecording('consumedEnergy', day));
      } catch (err) {
        const failures = (this.foldFailures.get(day) ?? 0) + 1;
        this.foldFailures.set(day, failures);
        if (failures < FOLD_ATTEMPTS_PER_DAY) {
          this.log(`Could not read energy for ${day} (attempt ${failures}):`, (err as Error).message);
          complete = false;
          break;
        }
        this.error(`Skipping energy for ${day} after ${failures} failed reads`);
        dayTotal = 0;
      }
      this.foldFailures.delete(day);
      state.base += dayTotal;
      state.lastDate = addDays(day, 1);
      await this.setStoreValue('energy', state);
      this.log(`Energy rollover: added ${dayTotal.toFixed(3)} kWh for ${day}, base now ${state.base.toFixed(3)} kWh`);
    }
    if (this.getStoreValue('energy') === null || this.getStoreValue('energy') === undefined) {
      await this.setStoreValue('energy', state);
    }

    // Homey Energy treats meter_power as a cumulative meter; never let it go down.
    // While a past day is still being retried, today's total is held back so
    // the meter does not run ahead of the days it has folded.
    const current = this.getCapabilityValue('meter_power');
    const total = round2(state.base + (complete && state.lastDate === today ? consumedToday : 0));
    await this.updateValue('meter_power', typeof current === 'number' ? Math.max(current, total) : total);
    return complete;
  }

  /** Only calls setCapabilityValue on change, to avoid needless Homey events. */
  async updateValue(capability: string, value: unknown) {
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) !== value) {
      await this.setCapabilityValue(capability, value).catch(this.error);
    }
  }

  // --- LIFECYCLE ---

  override async onSettings({ newSettings, changedKeys }: {
    oldSettings: Record<string, unknown>;
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }) {
    if (['serial', 'key', 'password'].some((key) => changedKeys.includes(key))) {
      await this.switchCredentials(normalizeCredentials(newSettings));
    }
    if (changedKeys.includes('interval')) {
      this.startPolling(newSettings.interval);
    }
  }

  override async onUninit() {
    this.shutdown();
  }

  override async onDeleted() {
    this.shutdown();
  }

  shutdown() {
    this.deleted = true;
    this.homey.clearInterval(this.pollTimer);
    this.dropClient();
  }

}

export = HeatPumpDevice;
