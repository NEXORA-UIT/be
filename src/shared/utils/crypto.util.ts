import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const ENVELOPE_VERSION = 'v1';

function deriveKeyBuffer(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length === 32) {
    return decoded;
  }
  return createHash('sha256').update(trimmed, 'utf8').digest();
}

function resolveKeyring(): { activeKid: string; keys: Map<string, Buffer> } {
  const keys = new Map<string, Buffer>();
  const activeKid = process.env.OAUTH_TOKEN_ENCRYPTION_KEY_ID?.trim() || 'default';

  const rawKeyring = process.env.OAUTH_TOKEN_ENCRYPTION_KEYS?.trim();
  if (rawKeyring) {
    if (rawKeyring.startsWith('{')) {
      const parsed = JSON.parse(rawKeyring) as Record<string, string>;
      for (const [kid, secret] of Object.entries(parsed)) {
        if (kid.trim() && typeof secret === 'string' && secret.trim()) {
          keys.set(kid.trim(), deriveKeyBuffer(secret));
        }
      }
    } else {
      for (const entry of rawKeyring.split(',')) {
        const eqIdx = entry.indexOf('=');
        if (eqIdx > 0) {
          const kid = entry.slice(0, eqIdx).trim();
          const secret = entry.slice(eqIdx + 1).trim();
          if (kid && secret) {
            keys.set(kid, deriveKeyBuffer(secret));
          }
        }
      }
    }
  }

  const primaryConfigured = process.env.OAUTH_TOKEN_ENCRYPTION_KEY?.trim();
  if (primaryConfigured && !keys.has(activeKid)) {
    keys.set(activeKid, deriveKeyBuffer(primaryConfigured));
  }

  if (keys.size === 0 && process.env.NODE_ENV !== 'production') {
    const fallbackSecret = process.env.JWT_ACCESS_SECRET?.trim();
    if (fallbackSecret) {
      keys.set(
        activeKid,
        createHash('sha256').update(`nexora-oauth:${fallbackSecret}`, 'utf8').digest(),
      );
    }
  }

  if (!keys.has(activeKid)) {
    if (keys.size > 0) {
      const firstKid = keys.keys().next().value as string;
      return { activeKid: firstKid, keys };
    }
    throw new Error(
      'OAUTH_TOKEN_ENCRYPTION_KEY is required for token encryption in production (JWT_ACCESS_SECRET fallback is dev/test only)',
    );
  }

  return { activeKid, keys };
}

function decryptWithKey(key: Buffer, ivPart: string, tagPart: string, dataPart: string): string {
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function encryptSecret(plaintext: string): string {
  const { activeKid, keys } = resolveKeyring();
  const key = keys.get(activeKid)!;
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    activeKid,
    iv.toString('base64url'),
    authTag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(':');
  const { activeKid, keys } = resolveKeyring();

  // Versioned envelope: v1:<kid>:<iv>:<tag>:<ciphertext>
  if (parts.length === 5 && parts[0] === ENVELOPE_VERSION) {
    const [, kid, ivPart, tagPart, dataPart] = parts;
    if (!kid || !ivPart || !tagPart || !dataPart) {
      throw new Error('Invalid encrypted secret format');
    }
    const key = keys.get(kid);
    if (!key) {
      throw new Error(`Unknown encryption key id: ${kid}`);
    }
    return decryptWithKey(key, ivPart, tagPart, dataPart);
  }

  // Legacy 3-part envelope: <iv>:<tag>:<ciphertext>
  if (parts.length === 3) {
    const [ivPart, tagPart, dataPart] = parts;
    if (!ivPart || !tagPart || !dataPart) {
      throw new Error('Invalid encrypted secret format');
    }
    const candidateKeys: Buffer[] = [];
    const activeKey = keys.get(activeKid);
    if (activeKey) candidateKeys.push(activeKey);
    for (const [kid, key] of keys.entries()) {
      if (kid !== activeKid) candidateKeys.push(key);
    }
    let lastError: unknown;
    for (const key of candidateKeys) {
      try {
        return decryptWithKey(key, ivPart, tagPart, dataPart);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Failed to decrypt secret');
  }

  throw new Error('Invalid encrypted secret format');
}
