import { describe, it, expect } from 'vitest';
import { looksLikeSecret, redactForCopy } from '../instruction-redact.js';

// Fake values are built at runtime so no token-shaped literal sits in the source.
const fake = (prefix: string, n = 36) => prefix + 'A1b2C3d4E5'.repeat(Math.ceil(n / 10)).slice(0, n);

describe('instruction copy redaction', () => {
  it('flags token-shaped and credential lines', () => {
    expect(looksLikeSecret(`- **GitHub Token**: ${fake('ghp_')}`)).toBe(true);
    expect(looksLikeSecret(`token ${fake('github_pat_', 60)}`)).toBe(true);
    expect(looksLikeSecret(`ANTHROPIC=${fake('sk-ant-api03-', 40)}`)).toBe(true);
    expect(looksLikeSecret('SCRAPER_API_KEY=abc123')).toBe(true);
    expect(looksLikeSecret('db password: hunter2')).toBe(true);
    expect(looksLikeSecret(`- **API Key**: ${fake('vps_', 24)}`)).toBe(true);
  });

  it('leaves ordinary instructions alone', () => {
    expect(looksLikeSecret('Run `npm test` before committing.')).toBe(false);
    expect(looksLikeSecret('Use the GitHub token from the credential store.')).toBe(false);
    expect(looksLikeSecret('Ask the user for an API key when needed.')).toBe(false);
  });

  it('replaces only the secret lines and keeps line endings', () => {
    const src = ['# Project', 'Build with npm.', `GH: ${fake('ghp_')}`, 'Deploy on push.', ''].join('\r\n');
    const { content, removed } = redactForCopy(src, 'CLAUDE.md');
    expect(removed).toBe(1);
    expect(content).not.toContain('ghp_');
    expect(content.split('\r\n')).toEqual([
      '# Project', 'Build with npm.', '[line removed: looked like a secret; see CLAUDE.md]', 'Deploy on push.', '',
    ]);
  });

  it('returns content unchanged when nothing matches', () => {
    const src = '# Notes\n\nNothing sensitive here.\n';
    expect(redactForCopy(src, 'CLAUDE.md')).toEqual({ content: src, removed: 0 });
  });
});
