import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function resolveEncryptionKey(): Buffer {
  const configured = process.env.OAUTH_TOKEN_ENCRYPTION_KEY?.trim();
  if (configured) {
    if (/^[0-9a-fA-F]{64}$/.test(configured)) {
      return Buffer.from(configured, 'hex');
    }
    const decoded = Buffer.from(configured, 'base64');
    if (decoded.length === 32) {
      return decoded;
    }
    return createHash('sha256').update(configured, 'utf8').digest();
  }

  if (process.env.NODE_ENV !== 'production') {
    const fallbackSecret = process.env.JWT_ACCESS_SECRET?.trim();
    if (fallbackSecret) {
      return createHash('sha256').update(`nexora-oauth:${fallbackSecret}`, 'utf8').digest();
    }
  }

  throw new Error(
    'OAUTH_TOKEN_ENCRYPTION_KEY is required for token encryption in production (JWT_ACCESS_SECRET fallback is dev/test only)',
  );
}

export function encryptSecret(plaintext: string): string {
  const key = resolveEncryptionKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    iv.toString('base64url'),
    authTag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted secret format');
  }

  const [ivPart, tagPart, dataPart] = parts;
  if (!ivPart || !tagPart || !dataPart) {
    throw new Error('Invalid encrypted secret format');
  }
  const key = resolveEncryptionKey();
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
