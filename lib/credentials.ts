/** What the gateway login needs; stored as device settings. */
export interface Credentials {
  serial: string;
  key: string;
  password: string;
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));

/**
 * Cleans up what people type or paste from the sticker on the heat pump.
 * Serial and access key never contain whitespace. The password is kept
 * exactly as entered: it is user-chosen, and existing devices store it raw.
 * Hyphens in the access key are stripped by bosch-xmpp itself.
 */
export function normalizeCredentials(input: Partial<Record<keyof Credentials, unknown>>): Credentials {
  return {
    serial: asText(input.serial).replace(/\s+/g, ''),
    key: asText(input.key).replace(/\s+/g, ''),
    password: asText(input.password),
  };
}

export function missingCredential(credentials: Credentials): keyof Credentials | null {
  for (const field of ['serial', 'key', 'password'] as const) {
    if (!credentials[field] || credentials[field] === '-') return field;
  }
  return null;
}

export type LoginErrorKey = 'wrong_password' | 'wrong_serial_or_key' | 'no_answer' | 'unknown';

/** Classifies a failed login so the UI can tell the user what to fix (see locales `errors.*`). */
export function loginErrorKey(err: unknown): LoginErrorKey {
  // The reply decrypts to garbage when the password is wrong.
  if (err instanceof SyntaxError) return 'wrong_password';
  const message = err instanceof Error ? err.message : String(err);
  if (/auth/i.test(message)) return 'wrong_serial_or_key';
  if (/timed out|REQUEST_TIMEOUT/i.test(message)) return 'no_answer';
  return 'unknown';
}
