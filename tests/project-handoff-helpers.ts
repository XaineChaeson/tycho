// What a handoff test starts from: a paused source project that ended one Task with a formal
// report, kept a review binding as history, and registered one binary file. Project knowledge is
// not a handoff material any more — it lives in the Git Wiki and travels by its published set, so
// the bundle holds the ledger's own rows and the registered files (service/project-handoff-files.ts).
import './guard.ts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { openLedger } from '../service/ledger.ts';
import { createProjectHome } from '../service/project-home.ts';
import { createAcceptor } from '../service/accept.ts';
import { registrationDir } from '../service/releases.ts';
import { holdMachine, MACHINE, LOGIN, USER } from './helpers.ts';

const sha = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');

export async function materialProject(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tycho-handoff-materials-'));
  const opened: { close(): void }[] = [];
  t.after(() => { for (const value of opened.reverse()) value.close(); rmSync(root, { recursive: true, force: true }); });
  const a = join(root, 'office'), b = join(root, 'home'), c = join(root, 'third');
  const ah = createProjectHome(a), bh = createProjectHome(b), ch = createProjectHome(c); opened.push(ah, bh, ch);
  const s = openLedger(join(a, 'ledger.db'), { projectHome: ah }), target = openLedger(join(b, 'ledger.db'), { projectHome: bh }), third = openLedger(join(c, 'ledger.db'), { projectHome: ch }); opened.push(s, target, third);
  s.setWhitelist({ console: ['user'] }, USER);
  const p = s.createProject({ name: '实用非空交接样条', loginMode: 'all' }, USER);
  holdMachine(s, MACHINE);
  const login = { id: 'account', name: 'synthetic', executor: 'claude', tiers: LOGIN.login.tiers };
  s.putAccount(login, USER, 'synthetic-ref');
  const task = s.createTask({ projectId: p, title: '完成的报告', goal: '核对正式报告与登记文件', acceptance: '正式正文和证据齐全' }, USER);
  s.queueTask(task.id, USER);
  const snap = { ...LOGIN.snapshot, brief: '实际样条原输入' };
  const run = s.createRun(task.id, { ...LOGIN, login, machine: s.getMachine(MACHINE.id)!, snapshot: snap }, USER);
  s.markRunRunning(run.id);
  const receipt = { status: 'done', summary: '完成', artifacts: [{ kind: 'report', ref: '最后一条消息' }, { kind: 'file', ref: 'artifacts/evidence.bin' }] };
  // The source round holds a node output custody record; a handoff must never carry it.
  s.settleRun(run.id, 0, receipt, { finalReply: '按登记文件完成的正式报告', outputProcessed: true });
  const custody = s.getRun(run.id).capture_result_json;
  const binary = Buffer.alloc(256 * 1024, 0xa5); binary[0] = 0; binary[1] = 0xff;
  const file = { name: 'evidence.bin', bytes: binary.length, sha256: sha(binary) };
  const acceptor = createAcceptor({ ledger: s, dataDir: a, runner: { fetchArtifacts: async (_run, into) => { mkdirSync(into, { recursive: true }); writeFileSync(join(into, file.name), binary); return { files: [file], problem: null }; } } });
  const registered = await acceptor.register(task.id);
  assert.deepEqual(s.artifactsOfRun(run.id)?.registration?.files, [file]);
  assert.equal(sha(readFileSync(join(registrationDir(a, run.id, registered.registration), file.name))), file.sha256);
  const review = s.createTask({ projectId: p, title: '独立审阅', goal: '审阅原报告和证据', reviewOf: { taskId: task.id, ...registered } }, USER);
  // Keep the real review binding as history without running any model.
  s.abandonTask(review.id, '样条只核对交接闭包，不执行模型', USER);
  s.acceptTask(task.id, 'Owner已核对样条报告与登记文件', { actor: 'console' }, { withoutReview: true });

  return {
    root, a, b, c, ah, bh, ch, s, target, third, p, task, run, review, file, binary, registered, acceptor, custody,
    ready() { s.pushTick(new Date('2099-01-01')); for (const row of s.outbox.takeDue(new Date('2099-01-01'))) s.outbox.markSent(row.id); s.setProjectPaused(p, true, USER); s.close(); target.close(); third.close(); opened.splice(opened.indexOf(s), 3); },
  };
}
