import { useWikiCopy } from './wiki-copy';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { del, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { AgentIdentity, WikiVaultSummary } from '@/lib/types';
import { V1Button, V1ConfirmDialog, humanizeDisplayPath } from '../primitives';
import { AllShared, parseDraft, ScopeFields } from './access-fields';
import { changeLevel, countCoverage, effectiveScope, grantScope, noScope, policyScope, readPayload, type AccessTree } from './access-model';
import { PermissionTree } from './access-tree';

export interface AccessAgent {id:string; name:string; identity?: AgentIdentity | null}
export interface GrantDraft {all:boolean; read:string; write:string; pin:string; create:boolean}
export function AccessEditor({vault,agent,tree,onMutated,edits,setEdits}: {
  vault:WikiVaultSummary; agent:AccessAgent; tree:AccessTree | undefined; onMutated:() => Promise<void>;
  edits: GrantDraft | undefined; setEdits:(draft:GrantDraft | null) => void;
}) {
  const {t} = useI18n();
  const copy = useWikiCopy();
  const grant = vault.grants.find(g => g.project_id === agent.id);
  const saved = grantScope(grant);
  const initial = {all:saved.all, read:saved.read.join(', '), write:saved.write.join(', '), pin:grant?.pinned_commit ?? '', create:false};
  const [confirm,setConfirm] = useState(false);
  const [treeError,setTreeError] = useState('');
  const draft = edits ?? initial;
  const parsed = parseDraft(draft.all,draft.read,draft.write,saved);
  const base = effectiveScope(policyScope(vault),noScope,agent.id);
  const effective = parsed.scope && effectiveScope(base,parsed.scope,agent.id);
  const dirty = Boolean(edits) && JSON.stringify(initial) !== JSON.stringify(draft);
  const mounted = Boolean(grant) || vault.default_access === 'all_projects' || dirty;
  const pinnedElsewhere = draft.pin.trim() && draft.pin.trim() !== tree?.head_commit;
  const counts = tree && effective && countCoverage(tree.shared_tree,effective);
  const endpoint = '/api/wiki/vaults/' + encodeURIComponent(vault.id) + '/grants';
  const save = useMutation({mutationKey:['wiki-grant',vault.id], mutationFn:async (action:'save'|'remove') => {
    if (action === 'remove') await del(endpoint + '/' + encodeURIComponent(agent.id));
    else if (parsed.scope) await post(endpoint,{
      project_id:agent.id, path_prefixes:readPayload(parsed.scope), write_path_prefixes:parsed.scope.write,
      pinned_commit:draft.pin.trim() || null,
    });
    await onMutated();
    setEdits(null); setConfirm(false);
  }});
  const update = (patch:Partial<typeof initial>) => {
    save.reset();
    setTreeError('');
    const next = {...draft,...patch};
    setEdits(JSON.stringify(initial) === JSON.stringify(next) ? null : next);
  };
  const ranges = (items:string[]) => items.length ? items.map(humanizeDisplayPath).join(' · ') : copy('at.noShared');
  return <>
    <section className="permission-col" aria-label={copy('at.matrix')} inert={save.isPending}>
      <div className="permission-column-heading flex-none"><h3>{copy('at.matrix')}</h3>
        <span className="permission-meta">{humanizeDisplayPath(agent.name)}</span></div>
      <p className="permission-meta mb-3 flex-none">{copy('at.matrixHint')}</p>
      <div className="flex-none">
        <AllShared all={parsed.scope?.all ?? draft.all}
          onChange={all => update({all,read:parsed.scope?.all && !parsed.scope.read.length ? '' : draft.read})} />
      </div>
      {tree && parsed.scope && effective && <PermissionTree nodes={tree.shared_tree}
        scope={parsed.scope} base={base} effective={effective}
        onChange={(prefix,level) => {
          try {
            const next = changeLevel(parsed.scope,base,prefix,level);
            update({read:next.read.join(', '),write:next.write.join(', ')});
          } catch (err) {setTreeError(humanizeDisplayPath(messageOf(err)));}
        }} />}
      <details className="permission-advanced">
        <summary>{copy('at.advanced')}</summary>
        <ScopeFields title={t('v1b3.wiki.accessPinnedCommit')} value={draft.pin} onChange={pin => update({pin})} />
        <ScopeFields title={t('v1b3.wiki.accessReadPrefixes')} value={draft.read} onChange={read => update({read,all:false})} />
        <ScopeFields title={t('v1b3.wiki.accessWritePrefixes')} value={draft.write} onChange={write => update({write})} />
      </details>
      {(treeError || parsed.error) && <p role="alert" className="permission-msg flex-none">{humanizeDisplayPath(treeError || parsed.error || '')}</p>}
    </section>
    <section className="permission-preview" aria-label={copy('at.preview')}>
      <h3>{copy('at.preview')}</h3>
      <dl>
        <div><dt>{copy('at.readRange')}</dt><dd>{effective ? effective.all ? copy('at.all') : ranges(effective.read) : '—'}</dd></div>
        <div><dt>{copy('at.writeRange')}</dt><dd>{effective ? ranges(effective.write) : '—'}</dd></div>
        <div><dt>{copy('at.coverage')}</dt><dd>{counts ? copy('at.stats',counts) : '—'}</dd></div>
      </dl>
      <p className="permission-meta">{copy(pinnedElsewhere ? 'at.pinCoverageHint' : 'at.coverageHint')}</p>
      <p className="permission-meta mt-2">{copy(mounted ? 'at.room' : 'at.unmounted')}</p>
      <details className="mt-3"><summary>{copy('at.scopeRules')}</summary><p className="permission-meta mt-2">{copy('at.scopeExplanation')}</p></details>
      <footer>
        <p role="status" className="permission-meta">{dirty ? copy('at.dirty') : save.isSuccess ? t('v1b3.wiki.accessSaved') : copy(grant ? 'at.explicit' : 'at.following')}</p>
        <div className="permission-inline mt-2">
          <V1Button size="sm" variant="primary" onClick={() => save.mutate('save')} disabled={save.isPending || !parsed.scope || !dirty}>
            {t(save.isPending ? 'common.saving' : 'v1b3.wiki.accessSaveGrant')}</V1Button>
          <V1Button size="sm" disabled={!dirty || save.isPending}
            onClick={() => {setEdits(null); setTreeError(''); save.reset();}}>{copy('at.reset')}</V1Button>
        </div>
        <div className="mt-2">
          {grant ? <V1Button variant="ghost" size="xs" disabled={save.isPending} onClick={() => setConfirm(true)}>{copy('at.remove')}</V1Button> :
            !dirty && <V1Button variant="ghost" size="xs" onClick={() => update({create:true})}>{copy('at.add')}</V1Button>}
        </div>
        {save.error && <p role="alert" className="permission-msg">{messageOf(save.error)}</p>}
      </footer>
    </section>
    <V1ConfirmDialog open={confirm} title={t('v1b3.wiki.accessRevokeTitle',{name:humanizeDisplayPath(agent.name)})}
      description={t('v1b3.wiki.accessRevokeDesc')} confirmLabel={t('v1b3.wiki.accessRevokeConfirm')}
      destructive busy={save.isPending} error={save.error ? messageOf(save.error) : null}
      onConfirm={() => save.mutate('remove')} onClose={() => setConfirm(false)} />
  </>;
}
