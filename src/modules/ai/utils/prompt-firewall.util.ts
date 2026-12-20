import { AppError } from '../../../shared/errors/app.error.js';

type FirewallScanResponse = {
  risk_score?: number;
  action?: 'ALLOW' | 'TAINTED' | 'BLOCK';
  findings?: string[];
};

export function buildFirewallHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const apiKey = process.env.PROMPT_FIREWALL_API_KEY?.trim();
  if (apiKey) {
    headers['X-Firewall-Key'] = apiKey;
  }
  return headers;
}

/**
 * Optional Zero-Trust Prompt Firewall hook (sidecar: NEXORA-UIT/nexora-prompt-firewall).
 * - Disabled (no-op) when `PROMPT_FIREWALL_URL` is unset so standard dev/CI flows are unaffected.
 * - Fail-open by default if the sidecar is unreachable, unless `PROMPT_FIREWALL_FAIL_CLOSED=true`.
 */
export async function assertPromptSafe(
  text: string,
  source: 'user' | 'rag' = 'user',
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const baseUrl = process.env.PROMPT_FIREWALL_URL?.trim();
  if (!baseUrl) return;

  const failClosed = process.env.PROMPT_FIREWALL_FAIL_CLOSED?.toLowerCase() === 'true';
  const normalizedUrl = baseUrl.replace(/\/+$/, '');

  let res: globalThis.Response;
  try {
    res = await fetchImpl(`${normalizedUrl}/v1/scan/input`, {
      method: 'POST',
      headers: buildFirewallHeaders(),
      body: JSON.stringify({ text, source }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    if (failClosed) {
      throw new AppError(
        503,
        'SECURITY_FIREWALL_UNAVAILABLE',
        'Prompt security firewall is currently unreachable',
      );
    }
    return;
  }

  if (!res.ok) {
    if (failClosed) {
      throw new AppError(
        503,
        'SECURITY_FIREWALL_UNAVAILABLE',
        `Prompt security firewall returned HTTP ${res.status}`,
      );
    }
    return;
  }

  let data: FirewallScanResponse;
  try {
    data = (await res.json()) as FirewallScanResponse;
  } catch {
    if (failClosed) {
      throw new AppError(
        503,
        'SECURITY_FIREWALL_UNAVAILABLE',
        'Prompt security firewall returned malformed JSON',
      );
    }
    return;
  }

  if (data.action === 'BLOCK') {
    throw new AppError(
      400,
      'PROMPT_INJECTION_BLOCKED',
      'Your prompt was blocked by Nexora Prompt Security Firewall.',
      data.findings ?? [],
    );
  }
}

type FirewallOutputScanResponse = {
  redacted_text?: string;
  alertTriggered?: boolean;
  canary_leaked?: boolean;
};

export type FirewallOutputScanResult = {
  redactedText: string;
  alertTriggered: boolean;
  canaryLeaked: boolean;
};

/**
 * Optional Zero-Trust Prompt Firewall output DLP / canary scanner.
 * - Fail-open when `PROMPT_FIREWALL_URL` is unset or unreachable.
 * - Callers should keep local `redactSecrets` always active alongside this hook.
 */
export async function scanOutputWithFirewall(
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FirewallOutputScanResult> {
  const fallback: FirewallOutputScanResult = {
    redactedText: text,
    alertTriggered: false,
    canaryLeaked: false,
  };

  const baseUrl = process.env.PROMPT_FIREWALL_URL?.trim();
  if (!baseUrl || !text) return fallback;

  const failClosed = process.env.PROMPT_FIREWALL_FAIL_CLOSED?.toLowerCase() === 'true';
  const normalizedUrl = baseUrl.replace(/\/+$/, '');
  let res: globalThis.Response;
  try {
    res = await fetchImpl(`${normalizedUrl}/v1/scan/output`, {
      method: 'POST',
      headers: buildFirewallHeaders(),
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    if (failClosed) {
      throw new AppError(
        503,
        'SECURITY_FIREWALL_UNAVAILABLE',
        'Prompt security firewall is currently unreachable',
      );
    }
    return fallback;
  }

  if (!res.ok) {
    if (failClosed) {
      throw new AppError(
        503,
        'SECURITY_FIREWALL_UNAVAILABLE',
        `Prompt security firewall returned HTTP ${res.status}`,
      );
    }
    return fallback;
  }

  let data: FirewallOutputScanResponse;
  try {
    data = (await res.json()) as FirewallOutputScanResponse;
  } catch {
    if (failClosed) {
      throw new AppError(
        503,
        'SECURITY_FIREWALL_UNAVAILABLE',
        'Prompt security firewall returned malformed JSON',
      );
    }
    return fallback;
  }

  return {
    redactedText: typeof data.redacted_text === 'string' ? data.redacted_text : text,
    alertTriggered: Boolean(data.alertTriggered),
    canaryLeaked: Boolean(data.canary_leaked),
  };
}
