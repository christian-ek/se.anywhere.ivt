// Normalising raw gateway values before they reach Homey capabilities.

/**
 * Temperature sensors report these when the sensor is disconnected ("open")
 * or shorted, e.g. a heat pump without a room sensor reports -3276.8.
 */
export const SENSOR_OPEN = -3276.8;
export const SENSOR_SHORT = 3276.7;

export function isSensorFault(value: unknown): boolean {
  return value === SENSOR_OPEN || value === SENSOR_SHORT;
}

/**
 * Numeric strings become numbers (the thermostat dial needs a number), sensor
 * fault markers become null, everything else passes through unchanged.
 */
export function parseValue(raw: unknown): unknown {
  let value = raw;
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    value = Number(value);
  }
  return isSensorFault(value) ? null : value;
}
