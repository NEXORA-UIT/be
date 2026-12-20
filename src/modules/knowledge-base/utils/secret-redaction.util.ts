const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /\b(?:postgres(?:ql)?|redis(?:s)?|mongodb(?:\+srv)?):\/\/[^\s'"<>]+/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9_]{8,}\b/g,
  /\bgho_[A-Za-z0-9_]{8,}\b/g,
  /\bghu_[A-Za-z0-9_]{8,}\b/g,
  /\bghs_[A-Za-z0-9_]{8,}\b/g,
  /\bghr_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
];

export function redactSecrets(input: string): string {
  let output = input;
  const canaryToken = process.env.NEXORA_CANARY_TOKEN?.trim();
  if (canaryToken) {
    output = output.split(canaryToken).join('[REDACTED]');
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}
