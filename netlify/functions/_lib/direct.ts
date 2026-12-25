const FINGERPRINT = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/

/** The SHA-256 of a certificate, as in a session description, in capitals. */
export const isFingerprint = (value: unknown): value is string => typeof value === 'string' && FINGERPRINT.test(value)
