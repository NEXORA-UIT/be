import { AppError } from '../../../shared/errors/app.error.js';

type FirewallScanResponse = {
  risk_score?: number;
  action?: 'ALLOW' | 'TAINTED' | 'BLOCK';
  findings?: string[];
};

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
      headers: { 'Content-Type': 'application/json' },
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
