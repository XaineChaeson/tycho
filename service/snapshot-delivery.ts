// Scope is recomputed on every GET, including a damaged-cache retry. The snapshot
// still supplies every authorized byte and the final order, even for a reference.
import { skillMaterials } from './skill-material.ts';
import { createHash } from 'node:crypto';
import { isExternalSnapshot, type Snapshot } from '../runner/snapshot.ts';
import { snapshotReply } from '../runner/snapshot-transfer.ts';
import type { NodeSnapshot } from '../shared/node-protocol.ts';
import type { DirectorySkill } from '../shared/skill-catalog.ts';
import type { Ledger, MachineRecord, RunRow } from './ledger.ts';
import { HttpError } from './http-response.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function materialGrant(project: string, lead: string | null | undefined, skills: readonly DirectorySkill[], vaults: Snapshot['wiki_vaults']) {
  return hash([project, lead, skills.map(skill => [skill.slug, skill.binding, skill.sha256]),
    (vaults ?? []).map(v => [v.vault_id, v.path_prefixes ?? []])]);
}

export function transferScope(run: Pick<RunRow, 'task_id' | 'login_id' | 'node_id'>, uid: string, snapshot: Snapshot) {
  return hash([run.task_id, uid, run.node_id, run.login_id, snapshot.executor, snapshot.login_version,
    snapshot.credential_ref, snapshot.quota_generation, snapshot.login?.permission_mode, snapshot.workspace, snapshot.source, snapshot.material_grant,
    snapshot.policy?.origin, snapshot.policy?.pause_epoch, snapshot.policy?.breaker_generation]);
}

export function authorizedSnapshot(ledger: Ledger, run: RunRow, node: MachineRecord, pack: NodeSnapshot, offer?: string) {
  const snapshot = JSON.parse(run.snapshot_json) as Snapshot;
  if (!snapshot.material_grant || isExternalSnapshot(snapshot)) return pack;
  const task = ledger.getTask(run.task_id);
  const project = task.project_id;
  const deny = () => new HttpError(409, '这一轮的材料授权已变，不能继续取快照');
  if (!project || task.revision !== run.task_revision || !['launching', 'running'].includes(run.state) || !run.login_id ||
    (snapshot.credential_ref ?? null) !== ledger.accountCredentialRef(run.login_id) ||
    !ledger.launchAuthorized(task.id, run.login_id, node, snapshot)) throw deny();
  ledger.policy.verifyRunPauseEpoch(run);
  const grants = ledger.wiki.projectVaultGrants(project);
  const vaults = (snapshot.wiki_vaults ?? []).map(v => {
    const grant = grants.find(g => g.id === v.vault_id);
    if (!grant || (grant.grant.pinned_commit && grant.grant.pinned_commit !== v.commit)) throw deny();
    return { ...v, path_prefixes: grant.effective_path_prefixes };
  });
  if (snapshot.material_grant !== materialGrant(project, task.lead_id, [...skillMaterials(ledger, {projectId:project,machineId:node.id,machineUid:node.uid})].map(m => m.entry), vaults)) throw deny();
  for (const file of snapshot.project_files ?? []) {
    const current = ledger.getProjectFile(project, file.id);
    if (!current || (file.sha256 && current.sha256 !== file.sha256)) throw deny();
  }
  return snapshotReply(pack, offer, transferScope(run, node.uid, snapshot));
}
