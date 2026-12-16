// Only a live Run can add the skill reader to its own knowledge endpoint.
import { isExternalSnapshot, runOnMachine, type Snapshot } from '../runner/snapshot.ts';
import type { Ledger } from './ledger.ts';
import type { RunKnowledgeSession } from './run-knowledge-auth.ts';
import { readSkill, skillReader } from './skill-material.ts';
import type { Args } from './tool-schema.ts';

export function workerSkillTools(ledger: Ledger, session: RunKnowledgeSession, viaMachineId: string) {
  const { runId, taskId, projectId } = session;
  if (!ledger.hasRun(runId)) return [];
  const run = ledger.getRun(runId);
  if (!run?.machine_id || run.state === 'ended' || run.task_id !== taskId ||
      (viaMachineId && run.machine_id !== viaMachineId) || !ledger.hasTask(taskId) ||
      ledger.getTask(taskId).project_id !== projectId) return [];
  const snapshot: Snapshot = JSON.parse(run.snapshot_json);
  const skills = snapshot.round_skills;
  if (!skills?.reader || !skills.citations || isExternalSnapshot(snapshot)) return [];
  const machine = ledger.getMachine(run.machine_id);
  if (!machine || !runOnMachine(run, machine)) return [];
  const target = { projectId, machineId: machine.id, machineUid: machine.uid };
  const citations = skills.citations.filter(value => skills.sections.includes(value.slice('skill:'.length)));
  return [{ ...skillReader, grant: 'read' as const, run: (args: Args) => readSkill(ledger, target, citations, args) }];
}
