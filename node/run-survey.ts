import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { NodePollRequest } from '../shared/node-protocol.ts';
import type { HostProcesses } from './hostprocess.ts';
import { aliveOf, boxOf, UNOWNED_RUN, scanRuns, runState, stoppedExit } from './runbox.ts';
import { machineScope } from './runbox.ts';

// How many rounds this machine still has something to answer for: alive, or not readable at
// all. A round whose ending is recorded is over, and does not keep a version swap waiting.
// Rounds of another machine identity sharing the data directory have no evidence here and are
// not this machine's to wait for (nodes.md §1.4, §7).
type RunSummary = NodePollRequest['runs'][number];

export async function surveyLocalRuns(dataDir: string, procs: HostProcesses) {
  const runs: RunSummary[] = [];
  let workers = 0;
  let unknown = 0;
  let unowned = 0;
  const machine = machineScope(dataDir);
  for await (const held of scanRuns(dataDir)) {
    const box = boxOf(dataDir, held.relative, machine);
    try { await lstat(join(box.runDir, 'started')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const state = await runState(box, procs);
    if (state.unknown === UNOWNED_RUN) {
      if (stoppedExit(box)) runs.push({ task_id: held.task_id, run_id: held.run_id, alive: null });
      unowned++;
      continue;
    }
    const { alive } = aliveOf(state);
    if (state.launcher_alive || alive === null) unknown++;
    else if (alive) workers++;
    runs.push({ task_id: held.task_id, run_id: held.run_id, alive });
  }
  return { runs, workers, unknown, unowned };
}

export async function busyRuns(dataDir: string, procs: HostProcesses): Promise<number> {
  const survey = await surveyLocalRuns(dataDir, procs);
  return survey.workers + survey.unknown;
}

// What this machine has running, said to the host with every poll. A round whose processes
// cannot be read is said as unknown: how many rounds this machine holds is its history, not
// its load (nodes.md §4.3).
export async function surveyRuns(dataDir: string, procs: HostProcesses, backend?: { aliveRuns(): Promise<RunSummary[]> }) {
  if (!backend) return surveyLocalRuns(dataDir, procs);
  const runs = await backend.aliveRuns();
  return { runs, workers: runs.filter(run => run.alive === true).length,
    unknown: runs.filter(run => run.alive === null).length, unowned: 0 };
}
