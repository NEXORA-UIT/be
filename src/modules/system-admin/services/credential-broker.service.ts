export type VaultHealthStatus = {
  provider: 'infisical' | 'local-aes-256-gcm' | 'local-fallback';
  healthy: boolean;
  configured: boolean;
  infisicalHealthy?: boolean;
};

/**
 * Credential Broker health probe.
 * - Uses Infisical HTTP health check when both `INFISICAL_SITE_URL` and `INFISICAL_TOKEN` are set.
 * - Automatically falls back to local `AES-256-GCM` (`OAUTH_TOKEN_ENCRYPTION_KEY`) otherwise.
 * - Never exposes, returns, or logs secret values.
 */
export async function getVaultHealth(fetchImpl: typeof fetch = fetch): Promise<VaultHealthStatus> {
  const infisicalUrl = process.env.INFISICAL_SITE_URL?.trim();
  const infisicalToken = process.env.INFISICAL_TOKEN?.trim();

  if (infisicalUrl && infisicalToken) {
    const normalizedUrl = infisicalUrl.replace(/\/+$/, '');
    try {
      const response = await fetchImpl(`${normalizedUrl}/api/status`, {
        method: 'GET',
        signal: AbortSignal.timeout(3_000),
      });
      if (response.ok) {
        return {
          provider: 'infisical',
          healthy: true,
          configured: true,
        };
      }
    } catch {
      // Fall back to reporting local AES-256-GCM status if Infisical is unreachable.
    }

    const localHealthy = hasValidLocalEncryptionKey();
    return {
      provider: localHealthy ? 'local-fallback' : 'infisical',
      healthy: false,
      configured: true,
      infisicalHealthy: false,
    };
  }

  const localConfigured = hasValidLocalEncryptionKey();
  return {
    provider: 'local-aes-256-gcm',
    healthy: localConfigured,
    configured: localConfigured,
  };
}

function hasValidLocalEncryptionKey(): boolean {
  const key = process.env.OAUTH_TOKEN_ENCRYPTION_KEY?.trim();
  if (!key) return false;
  const lower = key.toLowerCase();
  if (lower.includes('replace-with-') || lower.includes('changeme') || /^0+$/.test(key)) {
    return false;
  }
  // Standard 32-byte key in hex (64 hex chars) or base64 (decodes to 32 bytes)
  if (/^[0-9a-fA-F]{64}$/.test(key)) {
    return true;
  }
  const base64Buf = Buffer.from(key, 'base64');
  return base64Buf.length === 32 && base64Buf.toString('base64') === key;
}
