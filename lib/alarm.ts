import ErrorCodes from './errorcodes';

/** An entry from `/notifications`; `ccd` is the IVT error code. */
export interface GatewayNotification {
  ccd?: number | string;
  [key: string]: unknown;
}

export interface AlarmTokens {
  code: string;
  description: string;
}

/**
 * `/system/healthStatus` is "ok" when healthy and an error string otherwise.
 * Returns null when the reply carries no usable value, so a malformed reply
 * is not mistaken for an alarm.
 */
export function isAlarm(healthStatus: unknown): boolean | null {
  if (typeof healthStatus !== 'string' || healthStatus.trim() === '') return null;
  return healthStatus.trim().toLowerCase() !== 'ok';
}

export function alarmTokens(notifications: unknown): AlarmTokens {
  const values = Array.isArray(notifications) ? (notifications as GatewayNotification[]) : [];
  const codes = values
    .map((notification) => notification.ccd)
    .filter((code): code is number | string => code !== undefined && code !== null && code !== '')
    .map(String);
  return {
    code: codes.join(', '),
    description: codes
      .map((code) => `${code}: ${ErrorCodes[code]?.title ?? 'Unknown error'}`)
      .join(', '),
  };
}
