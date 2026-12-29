import argon2 from 'argon2';
import * as otplib from 'otplib';

const TOTP_CODE_RE = /^\d{6}$/;

/**
 * Verifies a plaintext password against an Argon2id hash.
 */
export async function verifyPassword(
  passwordHash: string,
  plaintextPassword: string,
): Promise<boolean> {
  try {
    return await argon2.verify(passwordHash, plaintextPassword);
  } catch {
    return false;
  }
}

/**
 * Verifies a 6-digit RFC 6238 TOTP code against a Base32 secret.
 */
export async function verifyTotp(secret: string, token: string): Promise<boolean> {
  if (!TOTP_CODE_RE.test(token)) {
    return false;
  }
  try {
    const result = await otplib.verify({
      secret,
      token,
      epochTolerance: 30,
    });
    return result.valid;
  } catch {
    return false;
  }
}

/**
 * Generates a current 6-digit RFC 6238 TOTP code from a Base32 secret.
 */
export async function generateTotp(secret: string): Promise<string> {
  return otplib.generate({ secret });
}
