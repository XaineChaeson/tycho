// Drivers own their tool restrictions and ambient login policy. The host owns the
// only child process, timeout, working directory, redaction and output limits.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeCodexOAuthLease, formatCodexAuthFile, isCodexOAuthLease, isCodexOAuthSecret, writeCodexAuthHome } from './codex-auth.ts';
import { codexRouterEnv } from './codex-env.ts';
import { codexSettings, type Tier } from './tier.ts';
import { LeadRouteError, type LeadRoute } from '../shared/lead-route.ts';

export interface SideAskLaunchContext {
  workDir: string;
  prompt: string;
  secret?: string;
  baseUrl?: string;
  // Validated non-secret v1 managed route projection. Mandatory for drivers declaring
  // `provider.leadRouteV1` (mutually exclusive with `baseUrl`); undeclared drivers reject it.
  route?: LeadRoute;
  expectedStamp?: LeadRoute['stamp'];
  tier?: Tier;
}

export interface SideAskDriver {
  buildLaunch(context: SideAskLaunchContext): { command?: string; args: string[]; env: NodeJS.ProcessEnv; stdin?: string };
  parseOutput(stdout: string, workDir: string): string;
}

function extractGeminiJsonAnswer(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ['response', 'result', 'text', 'output']) {
      if (typeof parsed[key] === 'string' && parsed[key]!.trim() !== '') return parsed[key]!.trim();
    }
    if (parsed.command && typeof parsed.command === 'object') {
      const resp = (parsed.command as Record<string, unknown>).response;
      if (typeof resp === 'string' && resp.trim() !== '') return resp.trim();
    }
  } catch {
    // Fall back to plain stdout if non-JSON.
  }
  return trimmed;
}

function parseJsonTier(text: string | undefined): Record<string, unknown> {
  if (!text?.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function codexSideAsk(
  ambientArgs: () => readonly string[],
  storeArgs: (way: 'api-key' | 'file') => string[],
): SideAskDriver {
  return {
    buildLaunch({ workDir, prompt, tier, secret, route }) {
      if (route !== undefined) throw new LeadRouteError('route_unexpected');
      const outPath = join(workDir, 'last-message.txt');
      const env = codexRouterEnv({ ...process.env }, secret);
      let credentialArgs: string[] = [];
      if (secret && (isCodexOAuthLease(secret) || isCodexOAuthSecret(secret))) {
        const lease = decodeCodexOAuthLease(secret);
        if (!lease) throw new Error('Codex 登录凭据无效');
        const codexHome = join(workDir, 'codex-home');
        mkdirSync(codexHome, { recursive: true, mode: 0o700 });
        writeCodexAuthHome(codexHome, formatCodexAuthFile(lease, false));
        env.CODEX_HOME = codexHome;
        delete env.CODEX_API_KEY;
        delete env.OPENAI_API_KEY;
        credentialArgs = storeArgs('file');
      } else if (secret) {
        // A managed API key is handed over the same way a Router's managed login is: the key in
        // the environment, and the store the CLI must read instead of the machine's own.
        env.OPENAI_API_KEY = secret;
        credentialArgs = storeArgs('api-key');
      }
      const tierPairs = codexSettings(tier?.text ?? '');
      const readTierVal = (key: string): string | undefined => {
        const raw = tierPairs.find((item) => item.key.trim() === key)?.value.trim();
        if (!raw) return undefined;
        try { return JSON.parse(raw) as string; } catch { return raw; }
      };
      const model = readTierVal('model');
      const args = [
        'exec',
        '--sandbox', 'read-only',
        '--skip-git-repo-check',
        '--ephemeral',
        '-o', outPath,
        // Before this executor's own tier, which is what a later `-c` for the same key wins over:
        // the host's interactive speed and billing settings never reach this answer
        // (adapters/codex.ts).
        ...ambientArgs(),
        ...credentialArgs,
        ...(model ? ['-m', model] : []),
        '-',
      ];
      return { args, env, stdin: prompt };
    },
    parseOutput(stdout, workDir) {
      const outPath = join(workDir, 'last-message.txt');
      const fileText = existsSync(outPath) ? readFileSync(outPath, 'utf8').trim() : '';
      return fileText || stdout.trim();
    },
  };
}

export const geminiSideAsk: SideAskDriver = {
  buildLaunch({ workDir, prompt, tier, secret, baseUrl, route }) {
    if (route !== undefined) throw new LeadRouteError('route_unexpected');
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(CODEX_.*|OPENAI_API_KEY|ANTHROPIC_.*|CLAUDE.*|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL)$/i.test(k)),
    );
    if (secret) env.GEMINI_API_KEY = secret;
    if (baseUrl) env.GOOGLE_GEMINI_BASE_URL = baseUrl;
    const tierObj = parseJsonTier(tier?.text);
    const model = typeof tierObj.model === 'string' && tierObj.model.trim() !== '' ? tierObj.model.trim() : undefined;
    const effort = typeof tierObj.effort === 'string' && tierObj.effort.trim() !== '' ? tierObj.effort.trim() : undefined;
    // The account's own key is what this answer runs as: the settings file names the provider, the
    // same way a dispatched round's snapshot does (runner/snapshot.ts) — a managed account never
    // silently falls back to this machine's login. Effort travels on the command line, since the
    // CLI validates and refuses it inside `--settings`.
    const settings: Record<string, string> = {};
    if (model) settings.model = model;
    if (secret) settings.modelProvider = 'gemini';
    let settingsPath: string | undefined;
    if (Object.keys(settings).length > 0) {
      settingsPath = join(workDir, 'tier.json');
      writeFileSync(settingsPath, JSON.stringify(settings), 'utf8');
    }
    const args = [
      '-p', prompt,
      '--output-format', 'json',
      '--mode', 'plan',
      ...(settingsPath ? ['--settings', settingsPath] : []),
      ...(effort ? ['--effort', effort] : []),
    ];
    return { args, env };
  },
  parseOutput: extractGeminiJsonAnswer,
};

export function claudeSideAsk(ambient: (base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv): SideAskDriver {
  return {
    buildLaunch({ prompt, tier, secret, route }) {
      if (route !== undefined) throw new LeadRouteError('route_unexpected');
      // Claude Code one-shot tool-free read-only answer. The executor's declaration is the baseline:
      // what the machine's interactive setup exported is not this answer's (adapters/claude.ts).
      const env: NodeJS.ProcessEnv = ambient({ ...process.env, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
      if (secret) env.CLAUDE_CODE_OAUTH_TOKEN = secret;
      const tierObj = parseJsonTier(tier?.text);
      const model = typeof tierObj.model === 'string' && tierObj.model.trim() !== '' ? tierObj.model.trim() : undefined;
      const args = [
        '-p', prompt,
        '--output-format', 'text',
        '--tools', '',
        '--no-session-persistence',
        ...(model ? ['--model', model] : []),
      ];
      return { args, env };
    },
    parseOutput: text => text.trim(),
  };
}
