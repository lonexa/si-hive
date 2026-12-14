// Copying one provider's instruction file (CLAUDE.md) to the others (GEMINI.md, AGENTS.md)
// must not spread credentials: the source is often gitignored, but the copies usually are not,
// so a token in CLAUDE.md would end up one `git add .` away from a commit. Any line that looks
// like it holds a secret is replaced with a marker pointing back to the source file.

/** Patterns that mark a line as holding a secret. Deliberately broad: a copy that loses an innocent line is harmless. */
export const SECRET_LINE_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub classic / OAuth / app tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/, // GitHub fine-grained tokens
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI / Anthropic style keys
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key ids
  /\bxox[abpors]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /key\s*=/i, // API_KEY=..., key = ...
  /password/i,
  /\b(api[ _-]?key|secret|token)\b[*_`\s]*[:=][*_`\s]*\S{12,}/i, // "API Key: abc...", "**Token**: abc...", "token = abc..."
];

export function looksLikeSecret(line: string): boolean {
  return SECRET_LINE_PATTERNS.some((re) => re.test(line));
}

/** Returns the content with every secret-looking line replaced, plus how many lines were removed. */
export function redactForCopy(content: string, sourceName: string): { content: string; removed: number } {
  let removed = 0;
  const out = content.split(/(\r?\n)/).map((part) => {
    if (part === '\n' || part === '\r\n' || !looksLikeSecret(part)) return part;
    removed++;
    return `[line removed: looked like a secret; see ${sourceName}]`;
  });
  return { content: out.join(''), removed };
}
