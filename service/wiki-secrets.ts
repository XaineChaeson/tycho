import { InputError } from './errors.ts';

const SECRET_PATTERNS: { pattern: RegExp; what: string }[] = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: '私钥' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/, what: 'Bearer 令牌' },
  { pattern: /\b(?:sk|ghp|gho|glpat)[-_][A-Za-z0-9_-]{20,}/, what: '访问令牌' },
  { pattern: /\bTYCHO_[A-Z0-9_]*(?:TOKEN|SECRET|KEY|MATERIALS)\b\s*[=:]/, what: '环境变量里的 tycho 令牌' },
];

export function assertNoWikiSecrets(text: string, where: string): void {
  for (const { pattern, what } of SECRET_PATTERNS) {
    if (pattern.test(text)) throw new InputError(`${where}里像是有${what}：凭据不能写入 Wiki，删掉后再提交`);
  }
}

export function hasWikiSecret(text: string): boolean {
  return SECRET_PATTERNS.some(({ pattern }) => pattern.test(text));
}

export function redactToken(text: string, token: string | null | undefined): string {
  if (!token) return text;
  return text.split(token).join('[REDACTED]');
}
