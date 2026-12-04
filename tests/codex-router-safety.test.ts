// Guards Codex Router secret env scrubbing: the selected managed credential is the only one the
// Codex bridge is handed, and none of the ambient vendor keys survive.
import { test } from 'node:test';
import { deepStrictEqual } from 'node:assert/strict';

test('Codex 托管账号只向 app-server 传所选密钥', async () => {
  const { codexRouterEnv } = await import('../service/codex-router-safety.ts');
  const env = codexRouterEnv({ CODEX_API_KEY: 'personal', OPENAI_API_KEY: 'other', ANTHROPIC_API_KEY: 'other', PATH: '/bin' }, 'managed');
  deepStrictEqual(env, { PATH: '/bin', CODEX_API_KEY: 'managed' });
});
