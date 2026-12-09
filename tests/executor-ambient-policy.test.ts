// 防的是：宿主交互式配置静默进入无人值守的一轮或一条回答。具体是三件事——
//   1. 执行器私有配置（Codex Desktop 写下的 `service_tier = "ultrafast"`、机器 `.claude/settings.json`
//      导出的 `MAX_THINKING_TOKENS` 之类）经"其实没有隔离"的入口（机器自有登录、API key、resume、
//      负责人桥、临时追问）生效，账上多花钱而没人看得出来；
//   2. 四个执行器里有人没在 `Adapter.ambient` 里表态，于是各入口各写一份剥离名单与中性参数，
//      改一处漏一处；
//   3. 显式档位被中性参数吞掉（写死的 "default" 反压过操作者自己写的 service_tier），
//      或者剥离顺手把机器自己的登录/代理变量也拿掉（ANTHROPIC_BASE_URL、CODEX_API_KEY…）。
// 依据：tests/fixtures/codex/0.172.0（config/read 的 origins、schema 原文、类型报错），
// tests/fixtures/dsh/0.2.2-rc.1/line（0.2.2-rc.5 的 --dump-config 补测）。
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { applyAmbientEnv } from '../adapters/ambient.ts';
import { claudeAmbientEnv } from '../adapters/claude.ts';
import { codexAdapter, codexAmbientArgs, codexCredentialStoreArgs } from '../adapters/codex.ts';
import { encodeCodexOAuthLease, normalizedConfigToml } from '../adapters/codex-auth.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import { geminiAdapter } from '../adapters/gemini.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { workerEnv } from '../node/watch.ts';
import { runSideAsk } from '../service/side-ask.ts';
import { setup, until } from './session-host-fixture.ts';

const AMBIENT = [...codexAmbientArgs()];
const CLAUDE_STRIPPED = ['ANTHROPIC_MODEL', 'MAX_THINKING_TOKENS', 'CLAUDE_EFFORT', 'ANTHROPIC_BEDROCK_SERVICE_TIER'];
// What a machine's own login and proxy travel in, and what none of this may take away.
const CLAUDE_KEPT = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

function tempDir(t: { after(fn: () => void | Promise<void>): void }, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tycho-${name}-`));
  // A round this test started may still be holding the directory (its own working directory, or a
  // handle Windows settles a moment later): try again instead of failing the test on cleanup.
  t.after(async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        await sleep(50);
      }
    }
  });
  return dir;
}

async function waitFrom<T>(read: () => T | undefined, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await sleep(20);
  }
}

function dumpOf(path: string): { argv: string[]; env: Record<string, string> } {
  return JSON.parse(readFileSync(path, 'utf8')) as { argv: string[]; env: Record<string, string> };
}

// Where a block of arguments starts, word for word: `indexOf` takes one value, not a list.
function indexOfBlock(argv: readonly string[], block: readonly string[]): number {
  return argv.findIndex((_, at) => block.every((word, offset) => argv[at + offset] === word));
}

// A stand-in for any of these commands that records how it was started, then plays whichever
// shape the caller needs. Every case below reads its own dump, so the stand-in never has to be
// more faithful than the switch under test.
const DUMP = `
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
// A polling reader treats the final name as evidence that the complete JSON is ready.
const pending = process.env.AMBIENT_DUMP + '.' + process.pid + '.tmp';
writeFileSync(pending, JSON.stringify({ argv, env: { ...process.env } }));
renameSync(pending, process.env.AMBIENT_DUMP);
const mode = process.env.AMBIENT_MODE ?? 'exit';
if (mode === 'app-server') {
  createInterface({ input: process.stdin }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.id === undefined) return;
    let result = {};
    if (m.method === 'thread/start' || m.method === 'thread/resume') result = { thread: { id: 'ambient-thread' } };
    if (m.method === 'config/read') result = { config: { mcp_servers: {} } };
    if (m.method === 'mcpServerStatus/list') result = { data: [] };
    process.stdout.write(JSON.stringify({ id: m.id, result }) + '\\n');
  });
} else if (mode === 'answer') {
  process.stdout.write('环境探针的回答\\n');
} else if (mode === 'claude') {
  const out = process.env.AMBIENT_ANSWER;
  if (out) appendFileSync(out, '');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: '环境探针的回答' }) + '\\n');
} else if (mode === 'play-claude') {
  await import(process.env.AMBIENT_PLAY_MODULE);
}
`;

// The npm cmd-shim signature node/launch.ts recognizes, so a lead turn finds this `claude` on PATH.
// The stand-in beside it is named as it is written, so the shim never carries a second copy.
function writeShim(dir: string, name: string, script: string): void {
  if (process.platform === 'win32') {
    writeFileSync(join(dir, `${name}.cmd`), [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      ')',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relative(dir, script)}" %*`,
      '',
    ].join('\r\n'));
  } else {
    const sh = join(dir, name);
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    chmodSync(sh, 0o755);
  }
}

// 一份 0.172.0 的 chats 租约：托管登录一侧用它走 cli_auth_credentials_store="file" 那条路。
// 租约里本来就没有 refresh_token（下发到机器上的那份从不带）。
function codexLease(tag: string): string {
  const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const jwt = (payload: Record<string, unknown>): string => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig_ambient_123456`;
  const exp = 1_800_000_000;
  return encodeCodexOAuthLease({
    id_token: jwt({ email: 'ambient.owner@example.com', sub: `user_${tag}`, exp }),
    access_token: jwt({ sub: `user_${tag}`, exp, jti: `acc_${tag}` }),
    account_id: 'acct_ambient',
    last_refresh: new Date((exp - 3600) * 1000).toISOString(),
  });
}

test('每个执行器都声明了非空的 ambient 与 pinned，没有任何一个含糊过关', () => {
  const seen = Object.entries(ADAPTERS);
  assert.deepEqual(seen.map(([name]) => name).sort(), ['claude', 'codex', 'dsh', 'gemini']);
  for (const [name, adapter] of seen) {
    assert.ok(adapter.ambient !== undefined && adapter.ambient !== null, `${name} 声明了 ambient`);
    assert.ok(Array.isArray(adapter.ambient.pinned) && adapter.ambient.pinned.length > 0, `${name} 的 pinned 是一份非空声明`);
    for (const line of adapter.ambient.pinned) {
      assert.ok(typeof line === 'string' && line.trim() !== '', `${name} 的 pinned 每一条都是话`);
    }
    // 声明里出现的参数必须真的由这一处给出：环境剥离是键值对，命令行参数是字符串数组。
    for (const [key, value] of Object.entries(adapter.ambient.env ?? {})) {
      assert.ok(value === null || typeof value === 'string', `${name} 的 ambient.env.${key} 只能是 null 或字符串`);
    }
    for (const arg of adapter.ambient.speedNeutralArgs ?? []) assert.equal(typeof arg, 'string', `${name} 的中性参数是词`);
  }
});

test('applyAmbientEnv：null 按大小写不敏感剥离，字符串是这一轮的基线，调用方后写的仍然胜出', () => {
  const policy = { env: { MAX_THINKING_TOKENS: null, ANTHROPIC_MODEL: null, TYCHO_TEST_BASELINE: 'from-policy' }, pinned: ['x'] };
  const base = {
    PATH: '/usr/bin',
    Max_Thinking_Tokens: '20000',
    anthropic_model: 'host-model',
    TYCHO_TEST_BASELINE: 'from-host',
    ANTHROPIC_API_KEY: 'sk-machine-own',
  };
  const applied = applyAmbientEnv(base, policy);
  assert.deepEqual(Object.keys(applied).sort(), ['ANTHROPIC_API_KEY', 'PATH', 'TYCHO_TEST_BASELINE']);
  assert.equal(applied.TYCHO_TEST_BASELINE, 'from-policy', '字符串是 tycho 给出的基线，压过机器自己的同名值');
  assert.equal(applied.ANTHROPIC_API_KEY, 'sk-machine-own', '没有声明的名字一个也不动');
  // A managed credential and a line's own variables are put in after the baseline, so nothing here
  // can take them away.
  const withCredential = { ...applied, CLAUDE_CODE_OAUTH_TOKEN: 'managed', TYCHO_TEST_BASELINE: 'caller' };
  assert.equal(withCredential.CLAUDE_CODE_OAUTH_TOKEN, 'managed');
  assert.equal(withCredential.TYCHO_TEST_BASELINE, 'caller', '调用方后写的胜出');
  // Windows reads mixed-case spellings as the same variable, which is why removal is folded.
  assert.equal(applyAmbientEnv({ Path: 'C:\\', Max_Thinking_Tokens: '1' }, policy).Max_Thinking_Tokens, undefined);
  // No declaration at all is a copy, not a filter.
  assert.deepEqual(applyAmbientEnv({ A: '1' }), { A: '1' });
});

test('Claude 的环境基线：剥掉静默改写模型/强度/计费的宿主变量，留下机器自己的登录与线路', () => {
  const base: Record<string, string> = { PATH: '/usr/bin' };
  for (const name of CLAUDE_STRIPPED) base[name] = 'host-value';
  for (const name of CLAUDE_KEPT) base[name] = 'machine-value';
  base.Max_Thinking_Tokens = '20000';
  const env = claudeAmbientEnv(base);
  for (const name of CLAUDE_STRIPPED) assert.equal(env[name], undefined, name);
  assert.equal(env.Max_Thinking_Tokens, undefined, '大小写不敏感');
  for (const name of CLAUDE_KEPT) assert.equal(env[name], 'machine-value', name);
});

test('Codex：launch 与 resume 都把中性速度参数放在档位 -c 之前，档位里显式写了就后写胜出', () => {
  const turn = { prompt: '做事', workdir: '/work', tier: { kind: 'content' as const, text: 'model="m"\n' } };
  for (const argv of [codexAdapter.launch(turn).argv, codexAdapter.resume({ ...turn, sessionRef: 'thr-1' }).argv]) {
    assert.deepEqual(argv.slice(3, 3 + AMBIENT.length), AMBIENT, '紧跟 --json 之后就是中性参数');
    const tierAt = argv.indexOf('-c', 3 + AMBIENT.length);
    assert.ok(tierAt > 2, '档位跟在后面');
  }
  const explicit = codexAdapter.launch({ ...turn, tier: { kind: 'content', text: 'service_tier="priority"\n' } }).argv;
  const neutral = explicit.indexOf('service_tier="default"');
  const wanted = explicit.indexOf('service_tier="priority"');
  assert.ok(neutral >= 0 && wanted > neutral, '显式的 service_tier 写在后面，不被中性参数吞掉');
  // 机器自有登录照旧：env 里不设 CODEX_HOME，也不把凭据换掉。
  assert.deepEqual(codexAdapter.launch(turn).env, {});
  assert.deepEqual(codexAdapter.resume({ ...turn, sessionRef: 'thr-1' }).env, {});
});

test('Codex 的托管登录参数只有一处：file 与 api-key 两种存储', () => {
  assert.deepEqual(codexCredentialStoreArgs('file'), ['-c', 'cli_auth_credentials_store="file"']);
  assert.deepEqual(codexCredentialStoreArgs('api-key'), ['-c', 'model_provider="openai"', '-c', 'cli_auth_credentials_store="ephemeral"']);
});

test('Codex 负责人桥：托管与机器自有登录都注入中性参数，托管另有凭据存储参数', async (t) => {
  const dir = tempDir(t, 'ambient-bridge');
  const fake = join(dir, 'app-server.mjs');
  writeFileSync(fake, DUMP);
  const dump = join(dir, 'dump.json');
  const config = join(dir, 'config.json');
  // argv 的形状与会话主机给桥的一模一样：命令 + 它自己的前缀参数。
  writeFileSync(config, JSON.stringify({ argv: [process.execPath, fake], prompt: '', tools: [], mcp: { command: 'proxy', args: [], env: {} } }));

  // 机器自有登录：没有托管目录，就没有凭据参数。
  {
    writeFileSync(config, JSON.stringify({ argv: [process.execPath, fake], prompt: '', tools: [], mcp: { command: 'proxy', args: [], env: {} } }));
    const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], {
      env: { ...process.env, AMBIENT_DUMP: dump, AMBIENT_MODE: 'app-server', CODEX_API_KEY: '', CODEX_HOME: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.resume(); child.stderr.resume();
    const seen = await waitFrom(() => (existsSync(dump) ? dumpOf(dump) : undefined), '桥起了 app-server');
    child.stdin.end(); await waitFrom(() => (child.exitCode !== null ? true : undefined), '桥退出', 10_000);
    assert.deepEqual(seen.argv.slice(1), AMBIENT, '机器自有登录只有中性参数，没有凭据参数');
  }

  // 托管登录（api key）：凭据参数写在中性参数之后，两者都在 app-server 之后。
  {
    rmSync(dump, { force: true });
    writeFileSync(config, JSON.stringify({ argv: [process.execPath, fake], prompt: '', tools: [], mcp: { command: 'proxy', args: [], env: {} }, managedHome: join(dir, 'home') }));
    const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], {
      env: { ...process.env, AMBIENT_DUMP: dump, AMBIENT_MODE: 'app-server', CODEX_API_KEY: 'managed-ambient-key', CODEX_HOME: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.resume(); child.stderr.resume();
    const seen = await waitFrom(() => (existsSync(dump) ? dumpOf(dump) : undefined), '桥起了托管的 app-server');
    child.stdin.end(); await waitFrom(() => (child.exitCode !== null ? true : undefined), '桥退出', 10_000);
    assert.deepEqual(seen.argv, ['app-server', ...AMBIENT, ...codexCredentialStoreArgs('api-key')], '中性参数在前，凭据参数在后');
  }
});

test('Side Ask 的 Codex 分支：托管与本机都先中性参数，托管另把凭据存储说明白', async (t) => {
  const dir = tempDir(t, 'ambient-side-codex');
  const fake = join(dir, 'codex.mjs');
  writeFileSync(fake, DUMP);
  const dump = join(dir, 'dump.json');
  const context = { projectName: 'p', recentMessages: [], recentTasks: [] };
  const input = { question: '一句' };
  const run = async (token?: string): Promise<string[]> => {
    rmSync(dump, { force: true });
    process.env.AMBIENT_DUMP = dump;
    process.env.AMBIENT_MODE = 'answer';
    const answer = await runSideAsk(
      { claude: [process.execPath, fake], executor: 'codex', ...(token === undefined ? {} : { token }), tier: { kind: 'content', text: 'model="m"\n' } },
      context,
      input,
      { timeoutMs: 20_000 },
    );
    assert.equal(answer.answer, '环境探针的回答');
    return dumpOf(dump).argv;
  };

  const machineOwn = await run();
  assert.deepEqual(machineOwn.slice(0, 2), ['exec', '--sandbox'], '以 exec 起');
  const neutralAt = indexOfBlock(machineOwn, AMBIENT);
  assert.ok(neutralAt > 0, '中性参数在');
  assert.deepEqual(machineOwn.slice(neutralAt, neutralAt + AMBIENT.length), AMBIENT);
  assert.ok(!machineOwn.includes('cli_auth_credentials_store="file"'), '机器自有登录不加凭据存储参数');
  assert.ok(machineOwn.indexOf('-m') > neutralAt, '档位（-m）在中性参数之后');

  const managed = await run(codexLease('side'));
  const managedAt = indexOfBlock(managed, AMBIENT);
  assert.deepEqual(managed.slice(managedAt), [...AMBIENT, ...codexCredentialStoreArgs('file'), '-m', 'm', '-'], '托管的凭据存储紧跟在后面，档位再往后');
});

test('Side Ask 的 Claude 分支不再裸继承：宿主变量剥掉，机器自己的认证线路留下', async (t) => {
  const dir = tempDir(t, 'ambient-side-claude');
  const fake = join(dir, 'claude.mjs');
  writeFileSync(fake, DUMP);
  const dump = join(dir, 'dump.json');
  process.env.AMBIENT_DUMP = dump;
  process.env.AMBIENT_MODE = 'answer';
  process.env.AMBIENT_MAX_THINKING_TOKENS = '';
  process.env.MAX_THINKING_TOKENS = '20000';
  process.env.ANTHROPIC_MODEL = 'host-model';
  process.env.ANTHROPIC_API_KEY = 'sk-machine-own';
  try {
    const answer = await runSideAsk(
      { claude: [process.execPath, fake], executor: 'claude', tier: { kind: 'content', text: '{}' } },
      { projectName: 'p', recentMessages: [], recentTasks: [] },
      { question: '一句' },
      { timeoutMs: 20_000 },
    );
    assert.equal(answer.answer, '环境探针的回答');
    const { env } = dumpOf(dump);
    assert.equal(env.MAX_THINKING_TOKENS, undefined, '宿主的思考预算不进来');
    assert.equal(env.ANTHROPIC_MODEL, undefined, '宿主的模型名不进来');
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-machine-own', '机器自己的线路留下');
    assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1', '这一轮该有的仍然有');
  } finally {
    for (const name of ['MAX_THINKING_TOKENS', 'ANTHROPIC_MODEL', 'ANTHROPIC_API_KEY', 'AMBIENT_MAX_THINKING_TOKENS']) delete process.env[name];
    delete process.env.AMBIENT_MODE;
  }
});

test('会话主机的 Claude 负责人：宿主导出的模型与思考预算不到它手上，账号令牌仍然到手', async (t) => {
  const dir = tempDir(t, 'ambient-router');
  const wrapper = join(dir, 'claude-wrapper.mjs');
  writeFileSync(wrapper, DUMP);
  const dump = join(dir, 'dump.json');
  const { host, send } = setup(t, {
    AMBIENT_DUMP: dump,
    AMBIENT_MODE: 'play-claude',
    AMBIENT_PLAY_MODULE: pathToFileURL(join(import.meta.dirname, 'fake-claude.mjs')).href,
    Max_Thinking_Tokens: '20000',
    ANTHROPIC_MODEL: 'host-model',
    ANTHROPIC_BEDROCK_SERVICE_TIER: 'flex',
    ANTHROPIC_API_KEY: 'sk-machine-own',
  }, { claude: [process.execPath, wrapper] });
  await host.start(1);
  // The Router is started for the first message it is given, as it is in the service.
  send('你好');
  const seen = await waitFrom(() => (existsSync(dump) ? dumpOf(dump) : undefined), '负责人进程起了');
  const names = Object.keys(seen.env).map((name) => name.toLowerCase());
  for (const name of ['max_thinking_tokens', 'anthropic_model', 'anthropic_bedrock_service_tier']) {
    assert.ok(!names.includes(name), `${name} 不进来`);
  }
  assert.equal(seen.env.ANTHROPIC_API_KEY, 'sk-machine-own', '机器自己的线路留下');
  assert.ok((seen.env.TYCHO_ROUTER_MARKER ?? '') !== '', '这一轮的标记仍在');
  await host.stop();
});

test('机器上的负责人回合：Claude 一样按声明剥环境，并按共用的形状拼参数', async (t) => {
  const dir = tempDir(t, 'ambient-lead');
  const binDir = join(dir, 'bin');
  const workDir = join(dir, 'work');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const impl = join(binDir, 'claude-impl.mjs');
  writeFileSync(impl, DUMP);
  writeShim(binDir, 'claude', impl);
  const dump = join(dir, 'dump.json');
  const dataDir = join(dir, 'node-data');
  const nodeDir = join(process.execPath, '..');
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
  const nextPath = `${binDir}${process.platform === 'win32' ? ';' : ':'}${nodeDir}${process.platform === 'win32' ? ';' : ':'}${process.env[pathKey] ?? ''}`;
  const mgr = createLeadTurnManager({
    dataDir,
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => ({
      ...process.env,
      [pathKey]: nextPath,
      PATHEXT: '.CMD;.EXE;.BAT;.COM',
      AMBIENT_DUMP: dump,
      AMBIENT_MODE: 'claude',
      Max_Thinking_Tokens: '20000',
      ANTHROPIC_MODEL: 'host-model',
      CLAUDE_CODE_OAUTH_TOKEN: 'machine-own-token',
    }),
  });
  const started = await mgr.start({
    id: 'cmd-ambient',
    kind: 'lead_turn_start',
    turn_id: 'turn-ambient',
    project_id: 'p1',
    lead_id: 'l1',
    marker: 'ambient-marker',
    executor: 'claude',
    local_access: 'readonly',
    cwd: workDir,
    system_prompt: 'sys',
    input_text: 'first',
    tools_names: [],
    timeout_ms: 20_000,
  }, { tools_token: 'tools-token', credential_env: 'CLAUDE_CODE_OAUTH_TOKEN', credential_value: 'account-token' });
  assert.equal(started.started, true);
  const seen = await waitFrom(() => (existsSync(dump) ? dumpOf(dump) : undefined), `负责人回合起了 claude（${JSON.stringify(mgr.status('turn-ambient'))}）`);
  const names = Object.keys(seen.env).map((name) => name.toLowerCase());
  assert.ok(!names.includes('max_thinking_tokens') && !names.includes('anthropic_model'), '宿主变量不进来');
  assert.equal(seen.env.CLAUDE_CODE_OAUTH_TOKEN, 'account-token', '账号的令牌盖过机器自己的');
  // The one shape both a Host Router and this turn are started with (adapters/claude.ts).
  assert.equal(seen.argv[seen.argv.indexOf('--settings') + 1], join(dataDir, 'lead-turns', 'tier-turn-ambient.json'));
  assert.deepEqual(seen.argv.slice(-2), ['--session-id', 'ambient-marker']);
  assert.equal(seen.argv[seen.argv.indexOf('--disallowedTools') + 1], 'Bash,Edit,Write,NotebookEdit', '只读的一轮说清不许动什么');
  assert.equal(seen.argv[seen.argv.indexOf('--append-system-prompt') + 1], 'sys');
});

test('normalizedConfigToml 按小节剥离：顶层与小节里的速度档都去掉，别的小节同名键留下', () => {
  const text = [
    '# 桌面端写下的，不进无人值守的一轮',
    'service_tier = "ultrafast"',
    'model = "gpt-5.2-codex"',
    'features.fast_mode = true',
    'features.ultrafast_mode = true',
    'cli_auth_credentials_store = "keyring"',
    '',
    '[features]',
    'fast_mode = true',
    'ultrafast_mode = true',
    'memories = true',
    '',
    '[desktop]',
    'service_tier = "keep-nested"',
    'max_output_tokens = 32000',
    '',
    '[notes]',
    'text = """',
    'service_tier = "inside a value"',
    '"""',
    'after = "kept"',
    '',
  ].join('\n');
  const cleaned = normalizedConfigToml(text);
  assert.ok(!cleaned.includes('service_tier = "ultrafast"'), '顶层 service_tier 去掉');
  assert.ok(!cleaned.includes('features.fast_mode') && !cleaned.includes('features.ultrafast_mode'), '顶层点路径去掉');
  assert.ok(!cleaned.includes('fast_mode = true') && !cleaned.includes('ultrafast_mode = true'), '[features] 小节里的去掉');
  assert.match(cleaned, /^model = "gpt-5\.2-codex"$/m, '别的键照旧');
  assert.match(cleaned, /^memories = true$/m, '[features] 里别的键照旧');
  assert.match(cleaned, /\[desktop\]\nservice_tier = "keep-nested"/, '别的小节里的同名键不误删');
  assert.match(cleaned, /max_output_tokens = 32000/, '别的小节的别的键不误删');
  assert.match(cleaned, /# 桌面端写下的，不进无人值守的一轮/, '注释照旧');
  assert.match(cleaned, /service_tier = "inside a value"/, '多行值里的同名行不是键');
  assert.match(cleaned, /^after = "kept"$/m, '多行值之后的键仍然算顶层');
  assert.equal(cleaned.match(/cli_auth_credentials_store = "file"/g)?.length, 1, '凭据存储改成文件');
  assert.doesNotMatch(cleaned, /keyring/);
});

test('Codex 的实录：宿主 ultrafast 被会话层压成 default，值类型错了整个命令起不来', () => {
  const fixture = (name: string): any => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'codex', '0.172.0', 'ambient', name), 'utf8'));
  const user = fixture('user-layer.json');
  const flags = fixture('session-flags.json');
  assert.equal(user.result.config.service_tier, 'ultrafast');
  assert.equal(user.result.origins.service_tier.name.type, 'user');
  assert.equal(flags.result.config.service_tier, 'default');
  assert.equal(flags.result.origins.service_tier.name.type, 'sessionFlags');
  assert.deepEqual([user.result.config.features.fast_mode, user.result.config.features.ultrafast_mode], [true, true]);
  assert.deepEqual([flags.result.config.features.fast_mode, flags.result.config.features.ultrafast_mode], [false, false]);
  assert.equal(flags.result.origins['features.fast_mode'].name.type, 'sessionFlags');
  // The same name in another section is another key, and neither run touches it.
  assert.equal(user.result.config.desktop.service_tier, 'keep-nested');
  assert.equal(flags.result.config.desktop.service_tier, 'keep-nested');
  const typeError = fixture('service-tier-type-error.json');
  assert.equal(typeError.error.code, -32600);
  assert.match(typeError.error.message, /invalid type: integer `0`, expected a string\nin `service_tier`/);
  // An unknown feature passed as a `-c` value changes nothing, so an older CLI is safe.
  assert.equal(fixture('unknown-feature-accepted.json').error, undefined);
  const schema = fixture('generate-json-schema.json');
  assert.match(schema.turnStart.value.description, /Use "default" for standard speed\./);
  assert.deepEqual(schema.sessionFlagsLayerSource.value.properties.type.enum, ['sessionFlags']);
});

test('Gemini：声明了隔离配置目录，档位自写 modelProvider 被拦，Side Ask 托管分支注入 gemini', async (t) => {
  const arg = geminiAdapter.ambient.configDirArg!;
  assert.deepEqual(arg('C:\\isolated'), ['--gemini-dir', 'C:\\isolated']);
  assert.match(geminiAdapter.checkTier!({ kind: 'content', text: '{"modelProvider":"gemini"}' })!, /modelProvider/);
  assert.equal(geminiAdapter.checkTier!({ kind: 'content', text: '{"model":"m","effort":"high"}' }), undefined);
  // 没有速度/计费档参数可钉，就不编一个出来（实测 1.5.24 的 --help 只有 --effort）。
  assert.equal(geminiAdapter.ambient.speedNeutralArgs, undefined);

  const dir = tempDir(t, 'ambient-side-gemini');
  const fake = join(dir, 'agy.mjs');
  // The settings file is written into the work directory the answer's process is started in, so the
  // stand-in records it from its own cwd.
  writeFileSync(fake, `
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const files = readdirSync(process.cwd()).filter((name) => name === 'tier.json');
writeFileSync(process.env.AMBIENT_DUMP, JSON.stringify({ argv: process.argv.slice(2), settings: files.length === 0 ? null : JSON.parse(readFileSync('tier.json', 'utf8')) }));
process.stdout.write(JSON.stringify({ response: '环境探针的回答' }) + '\\n');
`);
  const dump = join(dir, 'dump.json');
  process.env.AMBIENT_DUMP = dump;
  const managed = await runSideAsk(
    { claude: [process.execPath, fake], executor: 'gemini', token: 'AIza-managed-key', tier: { kind: 'content', text: '{"model":"m","effort":"high"}' } },
    { projectName: 'p', recentMessages: [], recentTasks: [] },
    { question: '一句' },
    { timeoutMs: 20_000 },
  );
  assert.equal(managed.answer, '环境探针的回答');
  const seen = dumpOf(dump) as unknown as { argv: string[]; settings: Record<string, unknown> | null };
  assert.deepEqual(seen.settings, { model: 'm', modelProvider: 'gemini' }, '托管账号的档位里有 provider，且没有 effort');
  assert.deepEqual(seen.argv.slice(seen.argv.indexOf('--effort')), ['--effort', 'high'], '强度走命令行');
});

test('dsh：诚实地说明钉不住什么，并且把机器 profile 禁用的线路打开', () => {
  assert.ok(dshAdapter.ambient.pinned.length > 0);
  assert.equal(dshAdapter.ambient.env, undefined, '不为机器自有登录强设 DSH_HOME');
  assert.equal(dshAdapter.ambient.speedNeutralArgs, undefined, '一次执行只有一个 profile 与若干 --patch 层');
  assert.equal(dshAdapter.ambient.configDirArg, undefined);
  // 0.2.2-rc.5 实测：下层写了 disabled: true，只写 config: 的 patch 打不开它；两条线路都得自己说 false。
  const custom = dshAdapter.provider!.config({ line: 'custom', api: 'openai-completions', baseURL: 'http://127.0.0.1:1/v1', models: [{ id: 'm' }] });
  const official = dshAdapter.provider!.config({ line: 'official' });
  assert.match(custom.text, /- id: llm-pi-ai\n  disabled: false\n  config:/);
  assert.match(official.text, /- id: llm-deepseek\n  disabled: false\n  config:/);
});

test('看住 watch 的一轮：Worker 的环境先按适配器剥离，再放主机的 env 与本轮的凭据', () => {
  const inherited = {
    PATH: '/usr/bin',
    Max_Thinking_Tokens: '20000',
    ANTHROPIC_MODEL: 'host-model',
    CLAUDE_CODE_OAUTH_TOKEN: 'host-token',
  };
  const options = { env: { A: '1' }, credentialVariable: 'CLAUDE_CODE_OAUTH_TOKEN', credential: 'account-token' };
  const env = workerEnv(inherited, options, 'r-ambient', undefined, undefined, false, ADAPTERS.claude!.ambient);
  assert.equal(env.Max_Thinking_Tokens, undefined, '宿主导出的思考预算不进 Worker');
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.A, '1', '主机下发的 env 仍然进来');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'account-token', '本轮的凭据盖过机器自己的');
  assert.equal(env.PATH, '/usr/bin');
  // 显式下发的线路变量（凭据之外的那些）不会被剥离名单误伤。
  const line = workerEnv({ GOOGLE_GEMINI_BASE_URL: 'http://host' }, { env: {}, credentialVariable: null }, 'r-line', undefined, undefined, false, { pinned: ['x'] });
  assert.equal(line.GOOGLE_GEMINI_BASE_URL, 'http://host');
});
