import {
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Decrypts a `v1:<iv_b64url>:<tag_b64url>:<ct_b64url>` AES-256-GCM TOTP secret.
 */
export function decryptTotpSecret(encryptedValue: string, keyHex: string): string {
  if (!HEX_64_RE.test(keyHex)) {
    throw new Error('DEMO_TOTP_ENCRYPTION_KEY must be a 64-character hex string');
  }

  const parts = encryptedValue.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted TOTP secret format');
  }

  const [, ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || !ctB64) {
    throw new Error('Invalid encrypted TOTP secret components');
  }

  const key = Buffer.from(keyHex, 'hex');
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(ctB64, 'base64url');

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Generates a cryptographically random opaque token (default 256-bit / 32 bytes).
 */
export function generateOpaqueToken(numBytes = 32): string {
  return randomBytes(numBytes).toString('base64url');
}

/**
 * Computes the SHA-256 digest of a session token salted with the server pepper.
 */
export function hashSessionToken(rawSessionToken: string, pepper: string): Buffer {
  return createHash('sha256').update(`${pepper}:${rawSessionToken}`, 'utf8').digest();
}

/**
 * Derives a session-bound CSRF token from the raw session token using HMAC-SHA256.
 */
export function deriveCsrfToken(rawSessionToken: string, pepper: string): string {
  return createHmac('sha256', pepper).update(`csrf:${rawSessionToken}`, 'utf8').digest('base64url');
}

/**
 * Computes the SHA-256 digest of a CSRF token for storage and constant-time comparison.
 */
export function hashCsrfToken(csrfToken: string): Buffer {
  return createHash('sha256').update(csrfToken, 'utf8').digest();
}

/**
 * Constant-time buffer equality check.
 */
export function timingSafeEqualBytes(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
