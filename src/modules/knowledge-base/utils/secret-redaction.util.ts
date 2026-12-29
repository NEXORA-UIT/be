const SECRET_PATTERNS: RegExp[] = [
  // Complete PEM private key block (incl. RSA-OAEP, PGP PRIVATE KEY BLOCK, headers > 40 chars)
  /-----BEGIN [A-Z0-9 -]{0,64}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 -]{0,64}PRIVATE KEY(?: BLOCK)?-----/gi,
  // Truncated / unclosed PEM private key block reaching EOF
  /-----BEGIN [A-Z0-9 -]{0,64}PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/gi,
  // JWT tokens (including trailing base64 '=' padding; lookbehind avoids mangling plain words)
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+=*/g,
  // Database / cache connection URIs (including JSON single/double-escaped :\/\/)
  /(?:postgres(?:ql)?|mysql|redis(?:s)?|mongodb(?:\+srv)?):(?:\/\/|\\\/\\\/|\\\\\/\\\\\/)[^\s'"<>]+/gi,
  // Cloud & API tokens (lookbehind catches key_sk-proj- / aws_AKIA while sparing task-*, disk-*, flask-*, risk-*, ask-*)
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{8,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{12,}/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{16,}/g,
  /(?<![A-Za-z0-9])sk[-_](?:proj[-_]|live[-_]|test[-_])?[A-Za-z0-9_-]{12,}/g,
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
