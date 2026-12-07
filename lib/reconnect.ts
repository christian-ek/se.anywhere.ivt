/**
 * How long to wait before logging in again after `failures` failed attempts
 * in a row (connect errors or a session that stopped answering). Repeated
 * logins don't help a gateway that has stopped answering and may keep it
 * from recovering, so back off: 5, 10, 20, 40, then 60 minutes.
 */
export const RECONNECT_BASE_MS = 5 * 60 * 1000;
export const RECONNECT_MAX_MS = 60 * 60 * 1000;

export function reconnectDelayMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(RECONNECT_BASE_MS * 2 ** (failures - 1), RECONNECT_MAX_MS);
}
