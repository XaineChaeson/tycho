// A Worker as this machine runs one, for the tests about the node channel: the executor's
// own ndjson, a receipt at the end, and whatever the test asked for before that.
//
//   TYCHO_FAKE_SLEEP_MS   stay up this long before answering (a round to stop or restart)
//   TYCHO_FAKE_WAIT_FILE  wait for this file to appear (a round that runs until told)
//   TYCHO_FAKE_EXIT       the exit code (0 when unset)
//   TYCHO_FAKE_TOUCH      write this file once the round is under way
//   TYCHO_FAKE_LEAK       start this process and leave it running (a round with residue)
//   TYCHO_FAKE_ENV_FILE   write this Worker's whole environment there (what reached its hands)
//   TYCHO_FAKE_PROBE_DIR  list the file names in this directory while the round runs, into
//                         TYCHO_FAKE_PROBE_FILE (null when the directory is not there)
//   TYCHO_FAKE_PROC_ENV   write the environment of the process that started this one there, as
//                         this machine lets it be read (`/proc/<ppid>/environ` on Linux; a
//                         `read: false` elsewhere)
//   TYCHO_FAKE_RECEIPT    JSON fields added to the receipt (what a skill reports, e.g. destroyed_machines)
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';

const sleepMs = Number(process.env.TYCHO_FAKE_SLEEP_MS ?? '0');
const waitFile = process.env.TYCHO_FAKE_WAIT_FILE;
const exitCode = Number(process.env.TYCHO_FAKE_EXIT ?? '0');
const touch = process.env.TYCHO_FAKE_TOUCH;
const leak = process.env.TYCHO_FAKE_LEAK;
const envFile = process.env.TYCHO_FAKE_ENV_FILE;
const probeDir = process.env.TYCHO_FAKE_PROBE_DIR;
const probeFile = process.env.TYCHO_FAKE_PROBE_FILE;
const procEnvFile = process.env.TYCHO_FAKE_PROC_ENV;
const receiptExtra = JSON.parse(process.env.TYCHO_FAKE_RECEIPT ?? '{}');

const line = (value) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

line({ type: 'system', subtype: 'init', session_id: 'node-session' });
if (touch) {
  // Readers treat existence as readiness, including when replacing an earlier marker.
  const pending = join(dirname(touch), `.worker-${randomUUID()}.tmp`);
  const fd = openSync(pending, 'wx');
  let gate;
  try {
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    // Concurrent MoveFileEx replacements can fail with EPERM. Serialize just the
    // rename in guard.ts's disposable cache, never in a workspace or Host ledger.
    const cache = process.env.TYCHO_TEST_CACHE;
    if (process.platform === 'win32' && cache) {
      const { DatabaseSync } = await import('node:sqlite');
      gate = new DatabaseSync(join(cache, 'fake-touch.sqlite'));
      gate.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE');
    }
    renameSync(pending, touch);
  } catch (error) {
    unlinkSync(pending);
    throw error;
  } finally {
    gate?.close();
  }
}
if (envFile) writeFileSync(envFile, JSON.stringify(process.env));
if (probeDir && probeFile) {
  let names = null;
  try {
    names = readdirSync(probeDir);
  } catch {
    names = null;
  }
  writeFileSync(probeFile, `${JSON.stringify({ dir: probeDir, names })}\n`);
}
if (procEnvFile) {
  // What the process that started this one carries in its own environment: on Linux that is
  // `/proc/<ppid>/environ`, readable by any process of the same user — this one included.
  let text = null;
  try {
    text = readFileSync(`/proc/${process.ppid}/environ`, 'utf8');
  } catch {
    text = null;
  }
  writeFileSync(procEnvFile, `${JSON.stringify({ read: text !== null, text })}\n`);
}
if (leak) {
  // In the Worker's own group, not one of its own: what a stop reaches is the group.
  const child = spawn(process.execPath, [join(import.meta.dirname, 'fake-leak.mjs'), leak], { stdio: 'ignore', windowsHide: true });
  child.unref();
}
line({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '在做' } },
});
if (sleepMs > 0) await sleep(sleepMs);
if (waitFile) {
  const deadline = Date.now() + 90_000;
  while (!existsSync(waitFile) && Date.now() < deadline) await sleep(50);
}
line({
  type: 'result',
  is_error: exitCode !== 0,
  session_id: 'node-session',
  result: `做完了\n\`\`\`receipt\n${JSON.stringify({ status: exitCode === 0 ? 'done' : 'failed', summary: '节点上这一轮跑完了', artifacts: [{ kind: 'commit', ref: 'c0ffee' }, { kind: 'report', ref: 'report.md' }], ...receiptExtra })}\n\`\`\``,
  usage: { input_tokens: 1, output_tokens: 2 },
});
process.exit(exitCode);
