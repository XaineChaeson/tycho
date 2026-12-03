// Guards the publication-set identity file and the Run sources derived from it
// (docs/design/knowledge-publisher-ownership.md): `service/host-instance-id.ts` keeps the
// identity a data directory already has, at the name `global-entry-publisher`, in the 32-hex
// format it has always been in. Every Run's `snapshot.output_capture.source` is a digest of
// this id together with the Run, the Task and the machine, so it is the only way to recompute,
// later, which Node holds which bytes.
//
// What this file is here to catch:
//   - the identity file renamed or reformatted while the global entry mechanism went away: the
//     id of a data directory is what history Runs were sealed under, and a second name or a new
//     shape would leave their `output_capture.source` impossible to verify,
//   - a repeated or concurrent call minting a second identity (two processes each writing their
//     own file, and the loser's id winning): the id must be the one on disk, whoever asks,
//   - a damaged file replaced, rewritten or deleted instead of reported: the owner restores it
//     from the backup of the original publisher, and anything written meanwhile destroys that,
//   - the publication-set identity taken for a service identity: it must not turn on project
//     ownership (`project-home`),
//   - `output_capture.source` no longer a function of the identity, the Run, the Task and the
//     machine,
//   - a rehosted Run keeping the source of the machine it left: the Node it was taken off could
//     still be asked to release or claim those bytes.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { hostInstanceId } from '../service/host-instance-id.ts';
import { outputSource } from '../service/capture-result.ts';
import { fixture, holdMachine, memoryLogins, testMachine, USER } from './helpers.ts';

const FILE = 'global-entry-publisher';
const HEX32 = /^[0-9a-f]{32}$/;
const MODULE = pathToFileURL(join(import.meta.dirname, '..', 'service', 'host-instance-id.ts')).href;

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-host-id-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function idOf(dir: string): string {
  const held = hostInstanceId(dir);
  if ('id' in held) return held.id;
  assert.fail(`应当是 { id }：${JSON.stringify(held)}`);
}

function problemOf(dir: string): string {
  const held = hostInstanceId(dir);
  if ('problem' in held) return held.problem;
  assert.fail(`应当是 { problem }：${JSON.stringify(held)}`);
}

// One other process asking for the same identity, as a restarted service or a node client does:
// it answers in a file of its own, so nothing here depends on reading its pipes.
async function idInAnotherProcess(dataDir: string, out: string): Promise<{ id?: string; problem?: string }> {
  const code = "import {writeFileSync} from 'node:fs';\n"
    + 'const {hostInstanceId} = await import(process.env.TYCHO_CHILD_MODULE);\n'
    + 'writeFileSync(process.env.TYCHO_CHILD_OUT, JSON.stringify(hostInstanceId(process.env.TYCHO_CHILD_DIR)));\n';
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, TYCHO_CHILD_MODULE: MODULE, TYCHO_CHILD_DIR: dataDir, TYCHO_CHILD_OUT: out },
  });
  const code0 = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (value) => resolve(value ?? -1));
  });
  assert.equal(code0, 0, `子进程退出码 ${code0}：${JSON.stringify({ dataDir, out })}`);
  return JSON.parse(readFileSync(out, 'utf8')) as { id?: string; problem?: string };
}

test('首次调用在数据目录里建出发布身份文件：名字不变、32 位十六进制、普通文件、大小与权限可核', (t) => {
  const dataDir = join(scratch(t), 'data');
  const id = idOf(dataDir);
  assert.match(id, HEX32);
  const file = join(dataDir, FILE);
  assert.equal(lstatSync(file).isFile(), true, '是可核实的普通文件');
  assert.equal(lstatSync(file).isSymbolicLink(), false);
  assert.equal(statSync(file).size, 33, '32 位十六进制加一个换行');
  assert.equal(readFileSync(file, 'utf8'), `${id}\n`, '文件里就是那个 id');
  // Windows has no mode of its own: it derives one from the directory's ACL, so the mode the
  // write asked for can only be read back on the systems that keep one.
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dataDir), [FILE], '没有留下写一半的临时文件');
  assert.equal(lstatSync(dataDir).isDirectory(), true);
  // The publication set has its own identity; it does not enable project ownership.
  assert.throws(() => lstatSync(join(dataDir, 'project-home')), '发布集合身份不是项目归属的服务身份');
});

test('同一数据目录反复调用是同一个 id，且不重写文件；跨进程并发也只得到那一个', async (t) => {
  const root = scratch(t);
  const dataDir = join(root, 'data');
  const first = idOf(dataDir);
  assert.equal(idOf(dataDir), first);
  const existing = await idInAnotherProcess(dataDir, join(root, 'answer-existing.json'));
  assert.equal(existing.id, first, '已经有的身份照旧给出来');
  assert.equal(readFileSync(join(dataDir, FILE), 'utf8'), `${first}\n`, '反复调用不重写文件');
  assert.deepEqual(readdirSync(dataDir), [FILE]);

  // A data directory nobody has made yet: several processes at once. Exactly one identity is
  // written, and every process reads that one.
  const raceDir = join(root, 'race');
  const answers = await Promise.all(Array.from({ length: 4 }, (_, index) => idInAnotherProcess(raceDir, join(root, `answer-race-${index}.json`))));
  const ids = answers.map((answer) => answer.id);
  for (const id of ids) assert.match(id ?? '', HEX32);
  assert.deepEqual([...new Set(ids)], [ids[0]], '并发调用只认一个身份');
  assert.equal(readFileSync(join(raceDir, FILE), 'utf8'), `${ids[0]}\n`, '磁盘上就是那个身份');
  assert.deepEqual(readdirSync(raceDir), [FILE], '没有留下写一半的临时文件');
});

test('文件损坏如实报 problem、说清是哪个文件与怎么恢复，原文件一个字节都不动', (t) => {
  const root = scratch(t);
  const damaged: [string, string][] = [
    ['空文件', ''],
    ['不是十六进制', 'not-a-publisher-id\n'],
    ['少一位', `${'a'.repeat(31)}\n`],
    ['多一位', `${'a'.repeat(33)}\n`],
    ['大写十六进制', `${'A'.repeat(32)}\n`],
    ['两行', `${'a'.repeat(32)}\n${'b'.repeat(32)}\n`],
    ['超过 64 字节', `${'a'.repeat(80)}\n`],
  ];
  for (const [name, bytes] of damaged) {
    const dataDir = join(root, name);
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, FILE);
    writeFileSync(file, bytes);
    const problem = problemOf(dataDir);
    assert.match(problem, /无法核实全局知识发布方/, name);
    assert.ok(problem.includes(file), `${name}: 说清是哪个文件`);
    assert.match(problem, /备份/, `${name}: 告诉主人从备份恢复，不生成新 ID`);
    assert.equal(readFileSync(file, 'utf8'), bytes, `${name}: 原文件没动`);
    assert.deepEqual(readdirSync(dataDir), [FILE], `${name}: 没有留下临时文件`);
  }

  // The name is taken by a directory: not an identity either, and nothing of it is touched.
  const asDirectory = join(root, 'directory');
  mkdirSync(join(asDirectory, FILE), { recursive: true });
  const problem = problemOf(asDirectory);
  assert.match(problem, /无法核实全局知识发布方/);
  assert.equal(lstatSync(join(asDirectory, FILE)).isDirectory(), true, '原来那个目录还在');
  assert.deepEqual(readdirSync(join(asDirectory, FILE)), [], '它里面一个字没写');
});

test('Run 的 output_capture.source 由这个身份派生：同一 Run 重算得同一个值，改派到别的机器后跟着变', (t) => {
  const f = fixture(t);
  holdMachine(f.ledger, testMachine('h2'));
  const login = { id: 'move-account', name: 'move-account', executor: 'claude', tiers: f.login.login.tiers };
  memoryLogins({ move: login }, f.ledger);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 'move', goal: 'move', acceptance: '测试通过', loginId: login.id }, USER);
  f.ledger.queueTask(task.id, USER);
  const run = f.ledger.createRun(task.id, { ...f.login, login }, USER);

  // The identity the Run was sealed under is the one in this data directory, at its own name.
  const identity = idOf(f.dir);
  const sourceOf = (machineUid: string, nodeId: string): string => outputSource(identity, run.id, task.id, machineUid, nodeId);
  const held = JSON.parse(run.snapshot_json) as { output_capture: { version: number; source: string }; machine_uid: string };
  assert.match(held.output_capture.source, /^[0-9a-f]{64}$/);
  assert.equal(held.output_capture.source, sourceOf(held.machine_uid, run.node_id!), '来源是身份、Run、Task 和机器的函数');
  // The file itself still holds that id, so a service that reads the identity again recomputes
  // the same source for this Run, for as long as that Node still holds its bytes.
  assert.equal(readFileSync(join(f.dir, FILE), 'utf8').trim(), identity);
  assert.equal(held.output_capture.source, outputSource(idOf(f.dir), run.id, task.id, held.machine_uid, run.node_id!), '重新读身份后同一 Run 上稳定');

  // Rehosting before anything started gives the new machine a source of its own: the machine
  // that is no longer this Run's cannot be the one that releases these bytes.
  const moved = f.ledger.rehostRun(run.id, f.ledger.getMachine('h2')!);
  const after = JSON.parse(moved.snapshot_json) as { output_capture: { version: number; source: string }; machine_uid: string };
  assert.notEqual(after.machine_uid, held.machine_uid);
  assert.notEqual(after.output_capture.source, held.output_capture.source, '换了机器，旧来源不再代表这一轮');
  assert.equal(after.output_capture.source, sourceOf(after.machine_uid, moved.node_id!));
  assert.equal(after.output_capture.version, 1);
});
