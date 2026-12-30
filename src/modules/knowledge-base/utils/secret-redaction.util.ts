// Token boundary: not preceded by an alphanumeric (spares task-*, disk-*, flask-*, risk-*, ask-*),
// but still matches right after JSON-escaped control sequences such as `\nsk-proj-...`.
const TOKEN_BOUNDARY = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrtbf]|\\u000[9a-dA-D]))`;

// Header of a PEM private key: letters, digits, space, `_`, `-` and CR/LF (raw or JSON-escaped),
// up to 512 tokens (RSA-OAEP, ENCRYPTED, PGP ... PRIVATE KEY BLOCK, long vendor headers).
export const PEM_HEADER_PATTERN = String.raw`(?:[A-Za-z0-9 _\t\r\n]|-(?!-)|\\[rnt]){0,512}?`;
export const PEM_LABEL_SEPARATOR = String.raw`(?:[ \t\r\n]|\\[rnt])`;

// Database / cache / broker URI schemes (case-insensitive, also JSON-escaped `:\/\/`).
const URI_SCHEMES = String.raw`(?:postgres(?:ql)?(?:\+[a-z][a-z0-9_]*)?|mysql2?|cockroachdb|mariadb|mssql|sqlserver|redis(?:s)?|mongodb(?:\+srv)?|amqps?)`;
const URI_SEPARATOR = String.raw`:(?:\\{0,3}\/){2}`;
/** Case-insensitive hint that a connection URI scheme is present (kept separate from token hints). */
export const SECRET_URI_HINT_RE = new RegExp(`${URI_SCHEMES}${URI_SEPARATOR}`, 'i');

// Provider API key shapes. Plain `sk-<kebab-case-identifier>` / `sk_snake_case` are NOT secrets.
const SK_KEY = String.raw`(?:sk-(?:proj|live|test|ant|svcacct|admin)-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{20,}|sk_(?:live|test|proj|admin|ant)_[A-Za-z0-9_-]{12,})`;

/** Case-sensitive hint that a (possibly partial) API token / JWT / PEM header is present. */
export const SECRET_TOKEN_HINT_RE = new RegExp(
  String.raw`${TOKEN_BOUNDARY}(?:-----BEGIN|ey[IJ]|sk-(?:proj|live|test|ant|svcacct|admin)-|sk-[A-Za-z0-9]{20,}|sk_(?:live|test|proj|admin|ant)_|gh[pousr]_|github_pat_|AKIA|AIza)`,
);

const SECRET_PATTERNS: RegExp[] = [
  // Complete PEM private key block
  new RegExp(
    String.raw`-----BEGIN${PEM_LABEL_SEPARATOR}${PEM_HEADER_PATTERN}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END${PEM_LABEL_SEPARATOR}${PEM_HEADER_PATTERN}PRIVATE KEY(?: BLOCK)?-----`,
    'gi',
  ),
  // Truncated / unclosed PEM private key block reaching EOF
  new RegExp(
    String.raw`-----BEGIN${PEM_LABEL_SEPARATOR}${PEM_HEADER_PATTERN}PRIVATE KEY(?: BLOCK)?-----[\s\S]*$`,
    'gi',
  ),
  // JWT tokens (including trailing base64 '=' padding)
  new RegExp(
    String.raw`${TOKEN_BOUNDARY}ey[JI][A-Za-z0-9_-]+\.ey[JI][A-Za-z0-9_-]+\.[A-Za-z0-9_-]+=*`,
    'g',
  ),
  // Database / cache / broker connection URIs
  new RegExp(String.raw`${URI_SCHEMES}${URI_SEPARATOR}[^\s'"<>]+`, 'gi'),
  // Cloud & API tokens
  new RegExp(String.raw`${TOKEN_BOUNDARY}AKIA[0-9A-Z]{16}`, 'g'),
  new RegExp(String.raw`${TOKEN_BOUNDARY}gh[pousr]_[A-Za-z0-9_]{8,}`, 'g'),
  new RegExp(String.raw`${TOKEN_BOUNDARY}github_pat_[A-Za-z0-9_]{12,}`, 'g'),
  new RegExp(String.raw`${TOKEN_BOUNDARY}AIza[0-9A-Za-z_-]{16,}`, 'g'),
  new RegExp(String.raw`${TOKEN_BOUNDARY}${SK_KEY}`, 'g'),
];

export function redactSecrets(input: string): string {
  let output = input
    .replace(/\bAuthorization:[ \t]*Bearer[ \t]+[^\s"']+/gi, 'Authorization: Bearer [REDACTED]')
    .replace(
      /^([+ -]?[ \t]*(?:export[ \t]+)?(?:[\w]+_)?PASSWORD[ \t]*=)[^\r\n]*/gim,
      '$1[REDACTED]',
    );
  const canaryToken = process.env.NEXORA_CANARY_TOKEN?.trim();
  if (canaryToken) {
    output = output.split(canaryToken).join('[REDACTED]');
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}
