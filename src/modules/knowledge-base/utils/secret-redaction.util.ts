const SECRET_PATTERNS: RegExp[] = [
  // Complete PEM private key block (case-insensitive)
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/gi,
  // Truncated / unclosed PEM private key block reaching EOF
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*$/gi,
  // JWT tokens (no leading \b so prefixes after '_' are also caught)
  /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  // Database / cache connection URIs (including JSON-escaped :\/\/)
  /(?:postgres(?:ql)?|redis(?:s)?|mongodb(?:\+srv)?):(?:\/\/|\\\/\\\/)[^\s'"<>\\]+/gi,
  // Cloud & API tokens (no leading \b so key_sk-proj- / aws_AKIA / my_ghp_ are caught)
  /AKIA[0-9A-Z]{16}/g,
  /gh[pousr]_[A-Za-z0-9_]{8,}/g,
  /github_pat_[A-Za-z0-9_]{12,}/g,
  /AIza[0-9A-Za-z_-]{16,}/g,
  /sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}/g,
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
