// Read-only display of pre-v60 Run snapshots.
import { t } from './i18n.ts';
const PERMISSION_IDS = ['read', 'write'] as const;
export type PermissionId = (typeof PERMISSION_IDS)[number];
const DELIVERABLE_IDS = ['commit', 'report', 'verdict'] as const;
export type DeliverableId = (typeof DELIVERABLE_IDS)[number];
export const isPermissionId = (value: unknown): value is PermissionId => (PERMISSION_IDS as readonly unknown[]).includes(value);
export const isDeliverableId = (value: unknown): value is DeliverableId => (DELIVERABLE_IDS as readonly unknown[]).includes(value);
export interface HistoricalRole {
  id: string;
  name: string;
  // What it is for, and when not to use it.
  description: string;
  default_tier: string;
  permission: PermissionId;
  deliverable: DeliverableId;
  needs_review: boolean;
}

export type TierSource = 'default' | 'override' | 'escalated' | 'reviewed';
// `reviewed`: a review Task whose tier comes from the round it reviews (roles-and-tiers.md
// §11.5), rather than from its own role's default.
const READ_ONLY_LAYER_IDS = ['tools', 'filesystem', 'contract'] as const;
export type RecordedLayer = (typeof READ_ONLY_LAYER_IDS)[number];
export const isRecordedLayer = (value: unknown): value is RecordedLayer => (READ_ONLY_LAYER_IDS as readonly unknown[]).includes(value);

// How one round was actually run, as its snapshot records it: read-only by the executor's
// declared way — its arguments and the layer they reach — or writable, the way a Worker runs
// with the machine as its boundary. A snapshot from before step 4 has none: it ran writable.
export type HistoricalAccess = { permission: 'read'; layer: RecordedLayer; args: string[] } | { permission: 'write' };
// What a read-only round found of a folder source's directory, read only
// (docs/design/code-sources.md §8.1, §8.2): the commit HEAD names and `git status --porcelain`
// before the Worker and again after it. It is information, never a verdict: a folder is not
// tycho's, other work and the owner may be changing it, so a difference says nothing about the
// round the way a changed repository checkout does. `why` is there when the folder could not be
// read (it is not a git repository, or git failed), and `changed` then means nothing.
export interface FolderChange {
  changed: boolean;
  why?: string;
}

// What became of a read-only round's code (§5): there was none to check; it is as it was; it was
// changed, and how; or it could not be told, and why. The machine's watch finds it out
// (node/code-check.ts); the settlement takes its word, or "cannot check" where it gave none
// that holds. Only the first two let the round's result be taken — and for a folder source
// "no code" is the machine's honest answer, with what it read of the folder beside it.
export type CodeCheck =
  | { result: 'no-code'; folder_change?: FolderChange }
  | { result: 'same' }
  | { result: 'changed'; changes: string[] }
  | { result: 'unverifiable'; why: string };
export const codeCheckAdopted = (check: CodeCheck): boolean => check.result === 'same' || check.result === 'no-code';
// What a check's words go into — the Run's error, the Task's reason, a push — is shown as one
// stretch, so a long list of changes is cut here and nowhere else, and says it was cut.
const CODE_CHECK_TEXT_MAX = 1000;
export function codeCheckText(check: CodeCheck): string {
  const text = ((): string => {
    switch (check.result) {
      case 'same': return t('sh.roles.codeCheck.same');
      case 'no-code': return t('sh.roles.codeCheck.noCode', { folderChange: folderChangeText(check.folder_change) });
      case 'changed': return t('sh.roles.codeCheck.changed', { changes: check.changes.join(t('sh.semicolonSep')) });
      case 'unverifiable': return t('sh.roles.codeCheck.unverifiable', { why: check.why });
    }
  })();
  return text.length > CODE_CHECK_TEXT_MAX ? `${text.slice(0, CODE_CHECK_TEXT_MAX)}${t('sh.roles.codeCheck.truncated')}` : text;
}

// What the folder's own reading adds to a round that had no code of tycho's to check (§8.2):
// only ever information, so it is said beside the check and never instead of it.
function folderChangeText(change: FolderChange | undefined): string {
  if (change === undefined) return '';
  if (change.why !== undefined) return t('sh.roles.codeCheck.folderUnknown', { why: change.why });
  return change.changed ? t('sh.roles.codeCheck.folderChanged') : t('sh.roles.codeCheck.folderUnchanged');
}
