// Pure helpers for the gateway's hourly energy recordings. Kept free of Homey
// so they can be unit tested.

/** One hourly slot: the sum (y) and count (c) of the samples in that hour. */
export interface RecordingSlot {
  y: number;
  c: number;
}

export interface LocalTime {
  /** YYYY-MM-DD in the given time zone. */
  date: string;
  hour: number;
  minute: number;
}

export const ENERGY_ENDPOINT = '/recordings/heatSources/total/energyMonitoring';

/** The gateway fills in an hour's slot shortly after the hour ends. */
export const ENERGY_SETTLE_MINUTES = 5;

/** Below this much consumption so far today, COP is mostly noise. */
export const COP_MIN_CONSUMED_KWH = 0.1;

/** How many missed days the meter catches up on after downtime. */
export const MAX_CATCH_UP_DAYS = 31;

export function slotKwh(slot: RecordingSlot | null | undefined): number | null {
  return slot && slot.c > 0 ? slot.y / slot.c : null;
}

export function sumKwh(slots: ReadonlyArray<RecordingSlot | null | undefined>): number {
  return slots.reduce((sum, slot) => sum + (slotKwh(slot) ?? 0), 0);
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Homey apps run in UTC, but the gateway records energy per local hour and date. */
export function localTime(date: Date, timeZone: string): LocalTime {
  const parts: Record<string, string> = {};
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).forEach(({ type, value }) => {
    parts[type] = value;
  });
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

/** Calendar arithmetic on YYYY-MM-DD strings, independent of time zones. */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/**
 * Completed days whose totals are not yet in the cumulative meter: every day
 * from `lastDate` up to (not including) `today`, capped to the most recent
 * `maxDays` because the gateway does not keep recordings forever.
 */
export function daysToFold(lastDate: string, today: string, maxDays = MAX_CATCH_UP_DAYS): string[] {
  if (!(lastDate < today)) return [];
  const earliest = addDays(today, -maxDays);
  const days: string[] = [];
  for (let day = lastDate < earliest ? earliest : lastDate; day < today; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}

/**
 * Today's COP from completed hours. Some units record `outputProduced` but
 * leave it at 0, which means "not measured" rather than a COP of 0.
 */
export function computeCop(consumedKwh: number, producedKwh: number): number | null {
  if (consumedKwh < COP_MIN_CONSUMED_KWH || producedKwh <= 0) return null;
  return round2(producedKwh / consumedKwh);
}
