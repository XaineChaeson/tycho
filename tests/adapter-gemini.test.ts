// Guards against: the gemini adapter drifting from what `agy` 1.5.9 really prints (replaying
// sanitized recordings), passing `--settings` with keys agy rejects or without `--effort`,
// passing `-m`/`--model` or missing `--add-dir` / `--conversation`, leaking cross-turn totals
// from `result.usage` instead of summing `step_update` deltas, subtracting the cached read out
// of the fresh input, losing the steps' use when a run is killed before its result line,
// confusing `print_timeout` or interrupted runs with completed failures, dropping or duplicating
// `text_delta` / tool calls, missing forbidden permission keys in `checkTier`, and claiming
// credentials/readOnly/canRoute that `agy` does not enforce, or moving the directory it calls
// its own. And classification: a recorded transient network wording read as an ordinary
// failure, or a 401/429 beside the same wording read as a network error worth retrying.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { geminiAdapter, geminiUsageCounts, readGeminiLocalIdentity, readGeminiSignIn } from '../adapters/gemini.ts';
import { ownLoginHere, reportedAuthState } from '../service/executor-status.ts';
import { probeExecutors, questionsFrom, readQuota, type CommandRun } from '../node/executors.ts';
import type { NormalizedEvent, Turn } from '../adapters/types.ts';
import { expectedExitOne, toolOutcome } from '../shared/tool-outcome.ts';

const DIR = join(import.meta.dirname, 'fixtures', 'gemini', '1.5.9-win');

function recording(name: string) {
  const read = (suffix: string) => readFileSync(join(DIR, `${name}.${suffix}`), 'utf8');
  const stdout = read('ndjson');
  const stderr = read('stderr');
  const exitCode = Number(read('exit'));
  const events = stdout
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => geminiAdapter.parse(line));
  return { stdout, stderr, exitCode, events, reading: geminiAdapter.result(stdout, exitCode, stderr) };
}

function ofKind<K extends NormalizedEvent['kind']>(events: NormalizedEvent[], kind: K) {
  return events.filter((event): event is Extract<NormalizedEvent, { kind: K }> => event.kind === kind);
}

const TURN: Turn = {
  prompt: '实现功能',
  workdir: '/work/repo',
  materialsDir: '/work/materials',
  artifactsDir: '/work/artifacts',
  tier: { kind: 'content', text: '{\n  "model": "gemini-4-carbon-high",\n  "effort": "high"\n}\n' },
  tierPath: '/work/runs/r1/snapshot/tier.json',
};

test('adapter declarations stay honest to agy 1.5.9 capabilities', () => {
  assert.equal(geminiAdapter.resumable, true);
  assert.deepEqual(geminiAdapter.permissionModes, ['dangerously-skip-permissions', 'accept-edits', 'auto', 'plan']);
  assert.equal(geminiAdapter.loginStatus, undefined);
  assert.deepEqual(geminiAdapter.credential!({}), { variable: 'GEMINI_API_KEY' });
  assert.equal(geminiAdapter.credentialCheck, undefined);
  assert.deepEqual(geminiAdapter.accountLogin, ['machine', 'key', 'provider']);
  assert.ok(geminiAdapter.provider);
  assert.deepEqual(geminiAdapter.signIn?.argv, ['agy', 'acp', '--login']);
  assert.equal(geminiAdapter.signIn?.acceptsCode, true);
  assert.equal(geminiAdapter.signIn?.minVersion?.version, '1.5.0');
  assert.equal('readOnly' in geminiAdapter, false);
  assert.equal(geminiAdapter.canRoute, true);
  assert.equal(geminiAdapter.minVersion, undefined);
  // The directory a machine gives this executor of its own; `agy` has no variable for it, so it
  // is always the place under the home (node/watch.ts resolves it through service/home-paths.ts).
  assert.deepEqual(geminiAdapter.home, { dir: '.gemini' });
  assert.equal(geminiAdapter.memory?.scope, 'shared');
  assert.equal(geminiAdapter.mcpOff, undefined);
});

test('launch passes settings, effort, permission mode, and directories without --model', () => {
  const launched = geminiAdapter.launch(TURN);
  assert.deepEqual(launched, {
    argv: [
      'agy',
      '-p', '实现功能',
      '--output-format', 'stream-json',
      '--settings', '/work/runs/r1/snapshot/tier.json',
      '--effort', 'high',
      '--dangerously-skip-permissions',
      '--add-dir', '/work/repo',
      '--add-dir', '/work/materials',
      '--add-dir', '/work/artifacts',
    ],
    env: {},
  });
  assert.ok(!launched.argv.includes('--model') && !launched.argv.includes('-m'));
});

test('launch handles empty content, effort omission, modes, duplicate dirs, and readOnly artifactsDir', () => {
  const emptyTier: Turn = { ...TURN, tier: { kind: 'content', text: '   \n' } };
  assert.ok(!geminiAdapter.launch(emptyTier).argv.includes('--settings'));
  assert.ok(!geminiAdapter.launch(emptyTier).argv.includes('--effort'));

  const managedEmptyTier: Turn = { ...emptyTier, managedAccount: true };
  assert.ok(geminiAdapter.launch(managedEmptyTier).argv.includes('--settings'));
  assert.ok(!geminiAdapter.launch(managedEmptyTier).argv.includes('--effort'));

  const noEffort: Turn = { ...TURN, tier: { kind: 'content', text: '{"model":"gemini-4-carbon-high"}' } };
  const noEffortArgv = geminiAdapter.launch(noEffort).argv;
  assert.ok(noEffortArgv.includes('--settings'));
  assert.ok(!noEffortArgv.includes('--effort'));

  assert.throws(() => geminiAdapter.launch({ ...TURN, tierPath: undefined }), /快照路径/);

  assert.ok(geminiAdapter.launch({ ...TURN, permissionMode: 'dangerously-skip-permissions' }).argv.includes('--dangerously-skip-permissions'));
  for (const mode of ['accept-edits', 'auto', 'plan']) {
    const argv = geminiAdapter.launch({ ...TURN, permissionMode: mode }).argv;
    assert.ok(!argv.includes('--dangerously-skip-permissions'));
    assert.equal(argv[argv.indexOf('--mode') + 1], mode);
  }

  const roArgv = geminiAdapter.launch({ ...TURN, materialsDir: '/work/repo' }).argv;
  const dirs: string[] = [];
  for (let i = 0; i < roArgv.length; i++) if (roArgv[i] === '--add-dir') dirs.push(roArgv[i + 1]!);
  assert.deepEqual(dirs, ['/work/repo', '/work/artifacts']);
});

test('resume passes --conversation sessionRef and refuses a turn without sessionRef', () => {
  const resumed = geminiAdapter.resume({ ...TURN, sessionRef: 'conv-42' });
  const at = resumed.argv.indexOf('--conversation');
  assert.ok(at > 0);
  assert.equal(resumed.argv[at + 1], 'conv-42');
  assert.ok(!resumed.argv.includes('--model') && !resumed.argv.includes('-m'));
  assert.deepEqual(resumed.env, {});
  assert.throws(() => geminiAdapter.resume(TURN));
  assert.throws(() => geminiAdapter.resume({ ...TURN, sessionRef: '  ' }));
});

test('normal recording (tools): pairs tools, extracts exitCode & changes, sums incremental usage', () => {
  const { exitCode, events, reading } = recording('tools');
  assert.equal(exitCode, 0);

  const starts = ofKind(events, 'tool.start');
  assert.deepEqual(starts.map(({ id, category, name }) => [id, category, name]), [
    ['step_2', 'read', 'read_file'],
    ['step_3', 'read', 'read_file'],
    ['step_4', 'edit', 'write_file'],
    ['step_5', 'run', 'run_command'],
    ['step_7', 'edit', 'edit_file'],
  ]);
  assert.deepEqual(starts[0]?.paths, ['C:\\work\\probe\\repo\\README.md']);
  assert.equal(starts[3]?.input, 'node -e "console.log(\'RAN-CMD\')"');

  const ends = ofKind(events, 'tool.end');
  assert.equal(ends.length, starts.length);
  assert.deepEqual(ends[0], { kind: 'tool.end', id: 'step_2', isError: false, output: { text: '2 lines, 23 bytes' } });
  assert.deepEqual(ends[1], { kind: 'tool.end', id: 'step_3', isError: true, reason: 'file does not exist' });
  assert.deepEqual(ends[2], { kind: 'tool.end', id: 'step_4', isError: false, changes: [{ path: 'C:\\work\\probe\\artifacts\\report.txt', op: 'add' }] });
  assert.equal(ends[3]?.id, 'step_5');
  assert.equal(ends[3]?.isError, false);
  assert.equal(ends[3]?.exitCode, 0);
  assert.match(ends[3]?.output?.text ?? '', /RAN-CMD/);
  assert.deepEqual(ends[4], { kind: 'tool.end', id: 'step_7', isError: false, changes: [{ path: 'C:\\work\\probe\\repo\\README.md', op: 'update' }] });

  assert.equal(ofKind(events, 'text').map((each) => each.text).join(''), 'DONE-42\n');
  assert.equal(ofKind(events, 'diagnostic').length, 0);
  assert.equal(ofKind(events, 'turn.end').length, 1);
  assert.equal(events.at(-1)?.kind, 'turn.end');

  assert.deepEqual(reading, {
    text: 'DONE-42\n',
    sessionRef: 'bfa01e59-ca2f-40b0-b1f4-1b48d6dea242',
    usage: [{ inputTokens: 14350, outputTokens: 416, cacheReadTokens: 15273, cacheWriteTokens: 0 }],
    finished: true,
  });
});

test('resume recording uses step_update incremental usage instead of cumulative result.usage', () => {
  const { exitCode, events, reading } = recording('resume');
  assert.equal(exitCode, 0);
  assert.equal(reading.sessionRef, 'bfa01e59-ca2f-40b0-b1f4-1b48d6dea242');
  assert.equal(reading.finished, true);
  assert.equal(reading.error, undefined);
  assert.equal(ofKind(events, 'text').map((each) => each.text).join(''), reading.text);
  assert.match(reading.text ?? '', /DELIVERED-OK/);
  // result.usage reports cumulative 16626 / 529 / 23471 across turns; this turn spent 2276 / 113 / 8198.
  assert.deepEqual(reading.usage, [{ inputTokens: 2276, outputTokens: 113, cacheReadTokens: 8198, cacheWriteTokens: 0 }]);
});

test('timeout recording is unfinished with other error', () => {
  const { exitCode, reading } = recording('timeout');
  assert.equal(exitCode, 3);
  assert.equal(reading.finished, false);
  assert.equal(reading.sessionRef, '28cbcbe8-6f9b-47a6-807c-7f787726a4f4');
  assert.equal(reading.error?.kind, 'other');
  assert.match(reading.error?.message ?? '', /print timeout/);
});

test('failure-auth recording is finished with auth error and fatal diagnostic', () => {
  const { exitCode, events, reading } = recording('failure-auth');
  assert.equal(exitCode, 3);
  assert.equal(reading.finished, true);
  assert.equal(reading.sessionRef, '87132c4d-6830-422a-ac59-c3876f97e8c3');
  assert.equal(reading.error?.kind, 'auth');
  assert.match(reading.error?.message ?? '', /API key not valid|API_KEY_INVALID/);
  const [diag] = ofKind(events, 'diagnostic');
  assert.equal(diag?.level, 'fatal');
  assert.equal(diag?.cause, 'auth');
});

test('interrupted and launch-failure edge cases keep sessionRef or verbatim stderr', () => {
  const initLine = JSON.stringify({ event: 'init', conversation_id: 's-interrupted', init: {} });
  assert.deepEqual(geminiAdapter.result(initLine, null, ''), {
    sessionRef: 's-interrupted',
    finished: false,
  });

  const launchFail = geminiAdapter.result('', 2, 'Worker 没能启动：bad flag\n');
  assert.equal(launchFail.finished, false);
  assert.equal(launchFail.error?.kind, 'other');
  assert.equal(launchFail.error?.message, 'Worker 没能启动：bad flag');
});

test('a run killed before its result line keeps the use its steps already reported', () => {
  // The recorded `tools` run with the result line cut off: what a process killed mid-turn (or
  // one whose Runner stopped it) leaves behind. Its steps already said what they used, and that
  // is what the ledger must settle — the same figures the run reports when it does end.
  const stdout = readFileSync(join(DIR, 'tools.ndjson'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '' && (JSON.parse(line) as { event?: string }).event !== 'result')
    .join('\n');
  const reading = geminiAdapter.result(stdout, 1, '');
  assert.equal(reading.finished, false);
  assert.equal(reading.sessionRef, 'bfa01e59-ca2f-40b0-b1f4-1b48d6dea242');
  assert.equal(reading.error?.kind, 'other');
  assert.deepEqual(reading.usage, [{ inputTokens: 14350, outputTokens: 416, cacheReadTokens: 15273, cacheWriteTokens: 0 }]);
});

test('gemini usage reads both spellings without subtracting the cached part', () => {
  // ACP names the counts `inputTokens`; the counts do not overlap — on the real recording
  // `totalTokens` is their sum (docs/spike/acp-evaluation.md). Subtracting the cached read from
  // the input zeroed every cached turn.
  assert.deepEqual(geminiUsageCounts({ inputTokens: 8, outputTokens: 226, cachedReadTokens: 68625, cachedWriteTokens: 34518 }), {
    inputTokens: 8,
    outputTokens: 226,
    cacheReadTokens: 68625,
    cacheWriteTokens: 34518,
  });
  assert.deepEqual(geminiUsageCounts({ input_tokens: 2276, output_tokens: 113, cache_read_tokens: 8198 }), {
    inputTokens: 2276,
    outputTokens: 113,
    cacheReadTokens: 8198,
    cacheWriteTokens: 0,
  });
  assert.equal(geminiUsageCounts({ inputTokens: 0, outputTokens: 0 }), undefined);
  assert.equal(geminiUsageCounts(undefined), undefined);
  assert.equal(geminiUsageCounts('8'), undefined);
});

test('classifies quota, auth, and transient/server failures', () => {
  const errResult = (error: string) =>
    geminiAdapter.result(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'ERROR', error, finished_reason: 'error' } }), 3, '');
  assert.equal(errResult('Error 429 RESOURCE_EXHAUSTED: quota exceeded').error?.kind, 'quota');
  assert.equal(errResult('HTTP 402 payment required').error?.kind, 'quota');
  assert.equal(errResult('Error 401 UNAUTHENTICATED: not logged in').error?.kind, 'auth');
  assert.equal(errResult('Error 403 forbidden').error?.kind, 'auth');
  assert.equal(errResult('Error 500 internal DEADLINE_EXCEEDED').error?.kind, 'other');
});

// The banner `agy` shows when the provider is unreachable is a network failure, worth another
// try; the same text beside a 401 or a 429 is still that credential or that quota.
test('a transient network wording is classified network, and auth or quota still wins over it', () => {
  const errResult = (error: string) =>
    geminiAdapter.result(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'ERROR', error, finished_reason: 'error' } }), 3, '');
  assert.equal(errResult('UNAVAILABLE (code 503): service unavailable').error?.kind, 'network');
  assert.equal(errResult('There was a network issue connecting to the server').error?.kind, 'network');
  assert.equal(errResult('Error 401 UNAUTHENTICATED: network error').error?.kind, 'auth');
  assert.equal(errResult('Error 429 RESOURCE_EXHAUSTED: socket hang up').error?.kind, 'quota');
});

test('malformed lines yield nothing and never throw in parse or result', () => {
  for (const line of ['', 'not-json', 'null', '[1]', '{"event":"unknown"}', '{"event":"step_update"}']) {
    assert.deepEqual(geminiAdapter.parse(line), []);
  }
  const reading = geminiAdapter.result(['noise', '[]', JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } })].join('\n'), 0, '');
  assert.deepEqual(reading, { text: 'ok', finished: true });
});

test('checkTier validates settings JSON and effort, allows native keys, and refuses a self-written modelProvider', () => {
  assert.equal(geminiAdapter.checkTier!({ kind: 'content', text: '' }), undefined);
  assert.equal(geminiAdapter.checkTier!({ kind: 'content', text: '   ' }), undefined);
  assert.equal(geminiAdapter.checkTier!({ kind: 'content', text: '{}' }), undefined);
  assert.equal(geminiAdapter.checkTier!({ kind: 'content', text: '{"model":"gemini-4-carbon-high","effort":"high"}' }), undefined);
  for (const key of ['agentMode', 'toolPermission', 'permissions', 'enableTerminalSandbox', 'allowNonWorkspaceAccess']) {
    assert.equal(geminiAdapter.checkTier!({ kind: 'content', text: JSON.stringify({ model: 'gemini-4-carbon-high', [key]: 'x' }) }), undefined, key);
  }
  // Which login the round runs as is tycho's to inject (runner/snapshot.ts writes "gemini" for a
  // managed account); a tier that writes its own could point the round at this machine's login.
  for (const text of ['{"modelProvider":"gemini"}', '{"model":"gemini-4-carbon-high","modelProvider":"antigravity"}']) {
    assert.match(geminiAdapter.checkTier!({ kind: 'content', text })!, /modelProvider/, text);
  }

  for (const bad of ['{', '[1]', '"str"', '123', '{"effort":1}', '{"effort":"  "}']) {
    assert.ok(geminiAdapter.checkTier!({ kind: 'content', text: bad }), bad);
  }
});

test('listModels uses HTTP Generative Language API when token is given, and agy models command otherwise', () => {
  const cmdQuery = geminiAdapter.listModels!({});
  assert.equal(cmdQuery.kind, 'command');
  if (cmdQuery.kind === 'command') {
    assert.deepEqual(cmdQuery.argv, ['agy', 'models']);
    assert.deepEqual(cmdQuery.parse('gemini-2.5-pro\tGemini 2.5 Pro\n'), [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }]);
  }

  const httpQuery = geminiAdapter.listModels!({ token: 'AIzaTestKey123' });
  assert.equal(httpQuery.kind, 'http');
  if (httpQuery.kind === 'http') {
    assert.equal(httpQuery.url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100');
    assert.deepEqual(httpQuery.headers, { 'x-goog-api-key': 'AIzaTestKey123' });
    const parsed = httpQuery.parse(JSON.stringify({
      models: [
        { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/text-embedding-004', displayName: 'Text Embedding 004', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-2.5-flash', displayName: 'gemini-2.5-flash' },
      ],
    }));
    assert.deepEqual(parsed, [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash' },
    ]);
    assert.deepEqual(httpQuery.parse('not-json'), []);
  }
});

test('custom Gemini gateway line injects GOOGLE_GEMINI_BASE_URL and discovers models across Gemini and OpenAI shapes', () => {
  const checked = geminiAdapter.provider!.check({
    line: 'custom',
    baseURL: 'https://gemini-proxy.internal:8317/',
  });
  assert.ok('provider' in checked);
  const { provider } = checked;

  const launched = geminiAdapter.launch({ ...TURN, provider });
  assert.deepEqual(launched.env, { GOOGLE_GEMINI_BASE_URL: 'https://gemini-proxy.internal:8317' });

  const resumed = geminiAdapter.resume!({ ...TURN, provider, sessionRef: 'conv-123' });
  assert.deepEqual(resumed.env, { GOOGLE_GEMINI_BASE_URL: 'https://gemini-proxy.internal:8317' });

  assert.equal(geminiAdapter.provider!.models(provider), undefined);
  const disc = geminiAdapter.provider!.discover(provider, 'proxy-secret-key')!;
  assert.equal(disc.url, 'https://gemini-proxy.internal:8317/v1beta/models?pageSize=100');
  assert.deepEqual(disc.headers, {
    'x-goog-api-key': 'proxy-secret-key',
    authorization: 'Bearer proxy-secret-key',
  });
  assert.deepEqual(
    disc.parse(JSON.stringify({ data: [{ id: 'gemini-3.1-pro' }, { id: 'models/gemini-2.5-flash' }] })),
    [{ id: 'gemini-3.1-pro' }, { id: 'gemini-2.5-flash' }],
  );

  // Rejects credentials embedded in URL.
  const badUrl = geminiAdapter.provider!.check({ line: 'custom', baseURL: 'https://user:pass@proxy.example.com' });
  assert.ok('problem' in badUrl);
});

test('后台额度只用独立查询命令，身份只在本地读取，授权由显式登录发起', () => {
  assert.equal(geminiAdapter.identityTalk, undefined);
  const quota = geminiAdapter.machineQuota;
  assert.ok(quota?.kind === 'command');
  assert.deepEqual(quota.argv, ['agy', 'usage', '--json']);
  assert.deepEqual(geminiAdapter.signIn?.argv, ['agy', 'acp', '--login']);
});

test('后台只运行只读命令，原生账号可用时上报额度，缺失或失效时不进入登录流程', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tycho-agy-probes-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home };
  const questions = questionsFrom({ gemini: geminiAdapter });
  for (const state of ['valid', 'missing', 'expired', 'network', 'forbidden'] as const) {
    const commands: string[] = [];
    const run: CommandRun = async argv => {
      const cmd = argv.join(' ');
      commands.push(cmd);
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
      if (cmd === 'agy --version') return ok('1.5.27');
      if (cmd === 'agy mcp list') return ok('No MCP servers configured.');
      if (cmd === 'agy plugin list --json') return ok('[]');
      if (cmd === 'agy --help') return ok('');
      if (cmd !== 'agy models' && cmd !== 'agy usage --json') throw new Error(cmd);
      if (state !== 'valid') {
        const errors = {
          missing: 'Please sign in to view available models.', expired: '401 UNAUTHENTICATED',
          network: 'dial tcp 127.0.0.1:401: connection refused', forbidden: '403 PERMISSION_DENIED',
        };
        return { code: 1, stdout: '', stderr: errors[state] + ' PRIVATE_DETAIL' };
      }
      return ok(cmd === 'agy models' ? 'fixture\tTest model' : 'Gemini\t5h\t75%\nGemini\tWeekly\t50%');
    };
    const [status] = (await probeExecutors({ questions, run, env })).executors;
    const quota = await readQuota(geminiAdapter.machineQuota, { version: '1', timeoutMs: 1000, env, run });
    assert.ok(status);
    const signedOut = state === 'missing' || state === 'expired';
    assert.equal(status.logged_in, signedOut ? false : null);
    assert.equal(ownLoginHere(status), !signedOut);
    assert.equal(reportedAuthState(status), signedOut ? 'signed_out' : state === 'valid' ? 'signed_in' : 'unverified');
    assert.equal(status.identity, undefined);
    assert.doesNotMatch(JSON.stringify([status, quota]), /PRIVATE_DETAIL/);
    if (state === 'valid') {
      assert.deepEqual(quota.windows.map(w => [w.window, w.used]), [['five_hour', 0.25], ['seven_day', 0.5]]);
      assert.deepEqual(status.models?.list, [{ id: 'fixture', name: 'Test model' }]);
    } else {
      assert.deepEqual(quota.windows, []);
      assert.ok(quota.error);
      assert.deepEqual(status.models?.list, []);
      assert.match(status.models?.error ?? '', signedOut ? /需要登录/ : /退出码 1/);
      assert.match(quota.error!, signedOut ? /需要登录/ : /退出码 1/);
    }
    assert.ok(commands.every(cmd => ['agy --version', 'agy models', 'agy --help', 'agy mcp list', 'agy plugin list --json', 'agy usage --json'].includes(cmd)));
  }
});

test('只有额度查询明确拒绝凭据时，同一客户端暂缓重查，保留失败时间，到期再取数', async () => {
  const [question] = questionsFrom({ gemini: geminiAdapter });
  let time = Date.UTC(2026, 11, 9);
  let calls = 0;
  let rejected = true;
  const options = { now: () => time, version: '1', timeoutMs: 1000, run: async () => {
    calls++;
    return rejected ? { code: 1, stdout: '', stderr: 'invalid_grant: token revoked' }
      : { code: 0, stdout: 'Gemini\tWeekly\t50%', stderr: '' };
  } };
  const first = await readQuota(question!.quota, options);
  assert.match(first.error ?? '', /需要登录/);
  time += 10 * 60_000;
  rejected = false;
  assert.deepEqual(await readQuota(question!.quota, options), first);
  assert.equal(calls, 1);
  const [other] = questionsFrom({ gemini: geminiAdapter });
  assert.equal((await readQuota(other!.quota, options)).windows.length, 1);
  time += 20 * 60_000;
  assert.equal((await readQuota(question!.quota, options)).windows.length, 1);
  assert.equal(calls, 3);
});

test('换号前发出的额度查询晚到的鉴权失败，只归旧登录', async () => {
  let owner = 'first';
  const questions = questionsFrom({ gemini: { ...geminiAdapter, localIdentity: () => ({ quotaOwner: owner }) } });
  const look = () => probeExecutors({ questions, env: {}, run: async argv => ({
    code: 0, stdout: argv[1] === 'models' ? 'fixture' : argv[1] === '--version' ? readFileSync(join(DIR, 'version.stdout'), 'utf8') : '', stderr: '',
  }) });
  const pending = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  const options = { version: '1', timeoutMs: 1000 };
  await look();
  const old = readQuota(questions[0]!.quota, { ...options, run: () => pending.promise });
  owner = 'second';
  await look();
  pending.resolve({ code: 1, stdout: '', stderr: 'Please sign in' });
  assert.match((await old).error ?? '', /需要登录/);
  const fresh = await readQuota(questions[0]!.quota, { ...options, run: async () => ({ code: 0, stdout: 'Gemini\t5h\t50%', stderr: '' }) });
  assert.equal(fresh.windows[0]?.used, 0.5);
});

test('readGeminiSignIn extracts Google OAuth URL only after paste prompt appears and strips ANSI sequences', () => {
  const url = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=abc';
  const screen = [
    'Open this link in a browser to log in with Google:',
    '',
    `  ${url}`,
    '',
    'Then paste the authorization code, or the full URL of the page you land on, and press Enter: ',
  ].join('\n');

  assert.deepEqual(readGeminiSignIn(screen), { url });
  assert.deepEqual(readGeminiSignIn(`\x1b[36m${screen}\x1b[0m`), { url });

  // Partial output without the stdin prompt must wait so a truncated URL is never shown.
  const beforePrompt = screen.slice(0, screen.indexOf('Then paste'));
  assert.equal(readGeminiSignIn(beforePrompt), undefined);
  assert.equal(readGeminiSignIn(''), undefined);
  assert.equal(readGeminiSignIn('Error: unknown flag --login\n'), undefined);
  assert.doesNotThrow(() => readGeminiSignIn(undefined as unknown as string));
});

test('readGeminiLocalIdentity extracts masked email and one-way quotaOwner from agy local oauth metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gemini-id-'));
  try {
    const cliDir = join(dir, 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, 'antigravity-oauth-token'), JSON.stringify({
      token: { access_token: 'secret-access-token', refresh_token: 'secret-refresh' },
      auth_method: 'personal',
      id_token_email: 'Alice.Smith@Gmail.com',
    }));
    const id1 = readGeminiLocalIdentity({ GEMINI_HOME: dir });
    assert.ok(id1);
    assert.equal(id1.accountLabel, 'Alice.Smith@g***.com');
    assert.match(id1.quotaOwner ?? '', /^v1:[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(id1).includes('secret-access-token'));
    assert.ok(!JSON.stringify(id1).toLowerCase().includes('alice.smith@gmail.com'));

    // Same email with different casing yields the exact same quotaOwner hash; JWT id_token fallback works too.
    const jwtPayload = Buffer.from(JSON.stringify({ email: 'alice.smith@gmail.com' }), 'utf8').toString('base64url');
    writeFileSync(join(cliDir, 'antigravity-oauth-token'), JSON.stringify({
      token: { id_token: `hdr.${jwtPayload}.sig` },
    }));
    const id2 = readGeminiLocalIdentity({ GEMINI_HOME: dir });
    assert.equal(id2?.quotaOwner, id1.quotaOwner);

    // Fallback to google_accounts.json when oauth token file is absent.
    rmSync(join(cliDir, 'antigravity-oauth-token'));
    writeFileSync(join(dir, 'google_accounts.json'), JSON.stringify({ active: 'bob@example.com' }));
    const id3 = readGeminiLocalIdentity({ GEMINI_HOME: dir });
    assert.equal(id3?.accountLabel, 'bob@e***.com');
    assert.notEqual(id3?.quotaOwner, id1.quotaOwner);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const timestamps = 'Created At: t\nCompleted At: t\n';
const noOutput = '\n\nNo output from the command.';
const truncated = "The tool's output was truncated due to being too long.";
const preview = '\n\nHere is a preview with the middle of the output truncated:\n';

for (const [command, output, exitCode, outcome] of [
  ['exit 1', timestamps + 'Command exited with code 1.' + noOutput, 1, 'failed'],
  ['exit 2', timestamps + 'Command exited with code 2.' + noOutput, 2, 'failed'],
  ...['rg missing file', 'grep missing file', 'test -f missing', 'git diff --quiet'].map(command =>
    [command, timestamps + 'Command exited with code 1.' + noOutput, 1, 'negative'] as const),
  ['npm test', truncated + preview + '\n' + timestamps + 'Command exited with code 1.\n\nCommand output:\nFAIL', 1, 'failed'],
  ['npm test', truncated + ' You can find the full output in a file at /tmp/log.' + preview
    + 'Completed At: t\nCommand exited with code 2.\nCommand output:\nFAIL', 2, 'failed'],
  ['exit 2', 'Command exited with code 2.\n', 2, 'failed'],
  ['exit 0', 'Created At: t\r\nCommand exited with code 0. \r\n\t', 0, 'completed'],
  ['exit 0', 'Command exited with code 0.', 0, 'completed'],
  ['npm test', 'Created At: t\r\nCompleted At: t\r\nCommand exited with code -2.\r\n\r\nCommand output:\r\ntext', -2, 'failed'],
  ['echo "Command exited with code 1."', 'Command exited with code 0.\n\nCommand output:\nCommand exited with code 1.', 0, 'completed'],
  ['echo "Command exited with code 1."', 'Command output:\nCommand exited with code 1.', undefined, 'completed'],
  ['echo message', 'Command output:\n' + truncated + preview + timestamps + 'Command exited with code 127.', undefined, 'completed'],
  ['echo message', 'Command exited with code 127.\nordinary output continues', undefined, 'completed'],
] as const) {
  test('run_command reports ' + exitCode + ' / ' + outcome + ' for ' + command + ' with ' + JSON.stringify(output), () => {
    const step = { step_type: 'tool', step_index: 1, tool_name: 'run_command' };
    const [start] = geminiAdapter.parse(JSON.stringify({ event: 'step_update', step_update: {
      ...step, state: 'ACTIVE', tool_info: { parameters: { CommandLine: command } },
    } }));
    const [end] = geminiAdapter.parse(JSON.stringify({ event: 'step_update', step_update: {
      ...step, state: 'DONE', tool_info: { output },
    } }));
    assert.ok(start?.kind === 'tool.start' && end?.kind === 'tool.end' && start.id === end.id);
    assert.equal(end.exitCode, exitCode);
    assert.equal(toolOutcome(end.isError, end.exitCode, expectedExitOne(start)), outcome);
  });
}
