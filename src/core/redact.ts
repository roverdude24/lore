/**
 * Secret redaction. On by default at ingest (`writeRecordBatch`, `lore index`,
 * `lore sync`, `lore hook`, `lore push`) unless the caller opts out with
 * `redact: false` / `--no-redact`. Message text and tool payloads pass through
 * this pass so obvious credentials never land in the index, and read-side search
 * / SQL surfaces also apply it as defense-in-depth for pre-existing rows.
 *
 * The patterns are deliberately conservative: well-known credential shapes with
 * low false-positive risk. This is a safety net, not a guarantee — it will not
 * catch every secret, and over-aggressive matching would corrupt legitimate
 * content, which for a memory tool is its own kind of data loss.
 */

const REDACTED = "[REDACTED]";

interface RedactRule {
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

/** Ordered list of credential patterns. Each match is replaced with [REDACTED]. */
const RULES: RedactRule[] = [
  // PEM private key blocks (any flavor: RSA, EC, OPENSSH, PGP, PKCS8), including body.
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----/g,
    replace: () => REDACTED,
  },
  // OpenAI / Anthropic keys: sk-ant-, sk-proj-, or generic sk- followed by a long token.
  {
    pattern: /\bsk-(?:ant-[A-Za-z0-9_-]{10,}|proj-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{20,})/g,
    replace: () => REDACTED,
  },
  // GitHub tokens: fine-grained github_pat_ and classic ghp_/gho_/ghu_/ghs_/ghr_.
  {
    pattern: /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{36,})\b/g,
    replace: () => REDACTED,
  },
  // AWS access key ids.
  {
    pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    replace: () => REDACTED,
  },
  // Slack tokens.
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => REDACTED,
  },
  // Bearer tokens (with or without an Authorization: header prefix).
  {
    pattern: /\b((?:Authorization:\s*)?Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replace: (_match, prefix) => `${prefix}${REDACTED}`,
  },
  // Standalone JWTs (three base64url segments with JSON header + payload).
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => REDACTED,
  },
  // Env / config assignments ending in KEY, TOKEN, or SECRET with a non-placeholder value.
  {
    pattern: /\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET)\s*=\s*)(["']?)([^\s"'`<>[\](){};,$&]{12,})\2/gi,
    replace: (match, prefix, quote, value) => {
      if (/^(?:process\.env\.|os\.environ|env\.)/i.test(value)) return match;
      return `${prefix}${quote}${REDACTED}${quote}`;
    },
  },
];

export interface RedactionResult {
  text: string;
  redactions: number;
}

export function redactSecrets(text: string): RedactionResult {
  let out = text;
  let redactions = 0;
  for (const rule of RULES) {
    out = out.replace(rule.pattern, (match, ...args) => {
      const groups = args.slice(0, -2) as string[];
      const replacement = rule.replace(match, ...groups);
      if (replacement !== match) redactions++;
      return replacement;
    });
  }
  return { text: out, redactions };
}
