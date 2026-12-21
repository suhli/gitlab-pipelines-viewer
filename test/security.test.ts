import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, normalizeBaseUrl, redactSecrets } from '../src/core/security';

describe('security utilities', () => {
  it('redacts known tokens, glpat patterns, auth headers, and URL credentials', () => {
    const sample =
      'Failed calling https://user:my-secret-pass@gitlab.com/api with PRIVATE-TOKEN: tok_abc12345 and glpat-AbCdEf1234567890 and Authorization: Bearer supersecret99';
    const redacted = redactSecrets(sample, ['tok_abc12345', 'supersecret99']);

    expect(redacted).not.toContain('my-secret-pass');
    expect(redacted).not.toContain('tok_abc12345');
    expect(redacted).not.toContain('glpat-AbCdEf1234567890');
    expect(redacted).not.toContain('supersecret99');
    expect(redacted).toContain('[REDACTED]');
  });

  it('normalizes valid GitLab base URLs and rejects embedded credentials or bad protocols', () => {
    expect(normalizeBaseUrl('https://gitlab.example.com/')).toBe('https://gitlab.example.com');
    expect(normalizeBaseUrl('https://gitlab.example.com/gitlab///')).toBe(
      'https://gitlab.example.com/gitlab'
    );
    expect(() => normalizeBaseUrl('https://user:pass@gitlab.example.com')).toThrow();
    expect(() => normalizeBaseUrl('javascript:alert(1)')).toThrow();
  });

  it('allows only http/https external URLs', () => {
    expect(isSafeExternalUrl('https://gitlab.com/a/b/-/jobs/1')).toBe(true);
    expect(isSafeExternalUrl('http://gitlab.local/a/b')).toBe(true);
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
  });
});
