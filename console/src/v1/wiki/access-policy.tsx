import { useWikiCopy } from './wiki-copy';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { messageOf, patch } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { WikiVaultSummary } from '@/lib/types';
import { type WikiDefaultAccess } from '@shared/wiki.ts';
import { V1Button } from '../primitives';
import { AllShared, parseDraft, ScopeFields } from './access-fields';
import { changeLevel, noScope, readPayload, type AccessNode } from './access-model';
import { PermissionTree } from './access-tree';

export function DefaultPolicy({vault,nodes,onMutated}: {
  vault:WikiVaultSummary; nodes:AccessNode[] | undefined; onMutated:() => Promise<void>;
}) {
  const {t} = useI18n();
  const copy = useWikiCopy();
  const initial = {mode:vault.default_access, all:!vault.default_path_prefixes.length, read:vault.default_path_prefixes.join(', ')};
  const [edits, setEdits] = useState<typeof initial | null>(null);
  const draft = edits ?? initial;
  const {scope,error} = parseDraft(draft.all,draft.read);
  const [treeError,setTreeError] = useState('');
  const save = useMutation({mutationFn:async () => {
    if (!scope) return;
    await patch('/api/wiki/vaults/' + encodeURIComponent(vault.id),{
      default_access:draft.mode,
      default_path_prefixes: draft.mode === 'all_projects' ? readPayload(scope) : vault.default_path_prefixes,
    });
    await onMutated();
    setEdits(null);
  }});
  const update = (next: Partial<typeof draft>) => {save.reset(); setTreeError(''); setEdits({...draft,...next});};
  const isDirty = Boolean(edits) && JSON.stringify(initial) !== JSON.stringify(draft);
  return <section className="permission-policy" aria-label={t('v1b3.wiki.accessPolicyTitle')}>
    <div className="permission-policy-head">
      <div><h2>{t('v1b3.wiki.accessPolicyTitle')}</h2>
        <p className="permission-meta mt-1">{copy('at.policyHint')}</p></div>
      <div className="permission-options" role="radiogroup" inert={save.isPending} aria-label={t('v1b3.wiki.accessPolicyTitle')}>
        {(['granted_only','all_projects'] as WikiDefaultAccess[]).map(mode => <label key={mode}>
          <input type="radio" name="vault-default" checked={draft.mode === mode} onChange={() => update({mode})} />
          <span>{t(mode === 'granted_only' ? 'v1b3.wiki.accessGrantedOnly' : 'v1b3.wiki.accessAllAgents')}</span>
        </label>)}
      </div>
    </div>
    {draft.mode === 'all_projects' && <details inert={save.isPending}>
      <summary>{copy('at.defaultRange')} · {scope?.all ? copy('at.all') : copy('at.rangeCount',{count:scope?.read.filter(p => !p.startsWith('projects/{project_slug}/')).length ?? '—'})}</summary>
      <div className="mt-3">
        <AllShared all={scope?.all ?? draft.all} onChange={all => update({all,read:scope?.all && !scope.read.length ? '' : draft.read})} />
        {nodes && scope && <PermissionTree nodes={nodes} scope={scope} base={noScope} effective={scope} policy
          onChange={(prefix,level) => { try {
            const next = changeLevel(scope,noScope,prefix,level);
            update({read:next.read.join(', ')});
          } catch (err) {setTreeError(messageOf(err));} }} />}
        <details className="permission-advanced"><summary>{copy('at.advanced')}</summary>
          <ScopeFields title={t('v1b3.wiki.accessDefaultPrefixes')} value={draft.read} onChange={read => update({read,all:false})} />
        </details>
      </div>
    </details>}
    {(error || treeError || save.error) && <p role="alert" className="permission-msg">{error || treeError || messageOf(save.error)}</p>}
    {isDirty && <div className="permission-inline mt-3"><span className="permission-meta">{copy('at.dirty')}</span>
      <V1Button size="sm" variant="primary" disabled={save.isPending || !scope} onClick={() => save.mutate()}>{copy('at.savePolicy')}</V1Button>
      <V1Button size="sm" disabled={save.isPending} onClick={() => {setEdits(null); setTreeError(''); save.reset();}}>{copy('at.reset')}</V1Button>
    </div>}
  </section>;
}
