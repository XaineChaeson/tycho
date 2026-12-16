// Only a live Run can add the skill reader to its own knowledge endpoint.
import { isExternalSnapshot, runOnMachine, type Snapshot } from '../runner/snapshot.ts';
import type { Ledger, RunRow } from './ledger.ts';
import type { RunKnowledgeSession } from './run-knowledge-auth.ts';
import { readSkill, skillMaterials, skillReader } from './skill-material.ts';
import type { Args } from './tool-schema.ts';

// Staging may span a new poll, replacement, edit or revocation. A frozen native
// package or reader cannot be silently replaced by a different version at launch.
export function workerSkillStartIssue(ledger: Ledger, run: RunRow, machineId: string, supported: boolean) {
  if (!supported) return '机器已无法核实本轮团队技能入口，请按当前能力重新派发。';
  const changed = '本轮团队技能授权或版本已变，请重新派发。';
  const machine = ledger.getMachine(machineId);
  if (!machine || !runOnMachine(run, machine) || run.state === 'ended') return changed;
  const snapshot = JSON.parse(run.snapshot_json) as Snapshot;
  const citations = snapshot.round_skills?.citations;
  if (!citations?.length || isExternalSnapshot(snapshot)) return changed;
  const projectId = ledger.getTask(run.task_id).project_id;
  const current = new Set(Array.from(skillMaterials(ledger, { projectId, machineId, machineUid: machine.uid }), m => 'skill:' + m.version));
  return citations.every(c => current.has(c)) ? null : changed;
}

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
