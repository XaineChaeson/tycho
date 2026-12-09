// Guards probe cleanup against a live group member or an incomplete procfs view.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { linuxGroupTerminated } from '../node/hostprocess.ts';

test('only dead members in a complete procfs view prove the group has stopped', async t => {
  const proc = mkdtempSync(join(tmpdir(), 'probe-proc-'));
  t.after(() => rmSync(proc, { recursive: true, force: true }));
  const write = (file: string, text: string) => writeFileSync(join(proc, file), text);
  for (const entry of ['self', '31', '32', '90']) mkdirSync(join(proc, entry));
  const mount = '21 1 0:3 / /proc rw - proc proc rw';
  const stat = (pid: number, group: number, state: string, threads = 1) =>
    pid + ' (command ) name) ' + [state, 1, group, ...Array(14).fill(0), threads, 0, 0].join(' ');
  write('self/mountinfo', mount);
  write('self/status', 'NSpid:\t' + process.pid + '\n');
  write('31/stat', stat(31, 31, 'Z'));
  write('32/stat', stat(32, 31, 'X'));
  write('90/stat', stat(90, 90, 'S'));
  assert.equal(await linuxGroupTerminated(31, proc), true);
  assert.equal(await linuxGroupTerminated(88, proc), false);
  write('32/stat', stat(32, 31, 'S'));
  assert.equal(await linuxGroupTerminated(31, proc), false);
  write('32/stat', stat(32, 31, 'Z', 2));
  for (const tid of ['32', '42']) mkdirSync(join(proc, '32/task', tid), { recursive: true });
  write('32/task/32/stat', stat(32, 31, 'Z', 2));
  write('32/task/42/stat', stat(42, 31, 'S', 2));
  assert.equal(await linuxGroupTerminated(31, proc), false);
  write('32/task/42/stat', stat(42, 31, 'X', 2));
  assert.equal(await linuxGroupTerminated(31, proc), true);
  write('32/stat', stat(32, 31, 'X'));
  write('self/mountinfo', mount + ',hidepid=2');
  assert.equal(await linuxGroupTerminated(31, proc), false);
  write('self/mountinfo', mount);
  write('self/status', 'NSpid:\t345\t' + process.pid + '\n');
  assert.equal(await linuxGroupTerminated(31, proc), false);
  write('self/status', 'NSpid:\t' + process.pid + '\n');
  rmSync(join(proc, '90/stat'));
  assert.equal(await linuxGroupTerminated(31, proc), false);
});
