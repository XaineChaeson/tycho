import { useIsMutating, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ProjectMark } from '@/components/bits';
import { api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { WikiVaultSummary } from '@/lib/types';
import { V1Badge, V1Button, humanizeDisplayPath } from '../primitives';
import { AccessEditor, type AccessAgent, type GrantDraft } from './access-editor';
import { effectiveScope, grantScope, policyScope, type AccessTree } from './access-model';
import { DefaultPolicy } from './access-policy';
import { useWikiCopy } from './wiki-copy';
import './access-layout.css';

interface AccessProps {
  vault: WikiVaultSummary;
  agents: readonly AccessAgent[];
  onMutated: () => Promise<void>;
}

export function WikiAccessPane({vault,agents,onMutated}: AccessProps) {
  const {t} = useI18n();
  const copy = useWikiCopy();
  const [selected,setSelected] = useState('');
  const [drafts,setDrafts] = useState<Record<string,GrantDraft>>({});
  const active = agents.find(a => a.id === selected) ?? agents[0];
  const saving = useIsMutating({mutationKey:['wiki-grant',vault.id]}) > 0;
  const tree = useQuery({
    queryKey:[PAGE,'v1-wiki-access-tree',vault.id,vault.published_commit],
    queryFn:({signal}) => api<AccessTree>('/api/wiki/vaults/' + encodeURIComponent(vault.id) + '/tree',{signal}),
    retry:false,
  });
  const base = policyScope(vault);
  return <div data-slot="v1-wiki-access" className="permission-shell min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] wide:flex wide:flex-col wide:overflow-hidden">
    <div className="permission-workspace">
      <DefaultPolicy vault={vault} nodes={tree.data?.shared_tree} onMutated={onMutated} />
      <h2 className="mt-5 flex-none">{t('v1b3.wiki.accessGrantsTitle')}</h2>
      {tree.isPending && <p role="status" className="permission-meta flex-none">{copy('at.treeLoad')}</p>}
      {tree.error && <p role="alert" className="permission-msg flex-none">{copy('at.treeFailed')} · {humanizeDisplayPath(messageOf(tree.error))}{' '}
        <V1Button size="xs" onClick={() => void tree.refetch()}>{copy('at.retry')}</V1Button></p>}
      <div className="permission-columns">
        <section className="permission-col" aria-label={copy('at.agents')}>
          <div className="permission-column-heading flex-none"><h3>{copy('at.agents')}</h3><V1Badge>{agents.length}</V1Badge></div>
          <div className="permission-list">
            {agents.map(agent => {
              const grant = vault.grants.find(g => g.project_id === agent.id);
              const scope = effectiveScope(base,grantScope(grant),agent.id);
              const name = humanizeDisplayPath(agent.name);
              const summary = scope.write.length ? copy('at.writeCount',{count:scope.write.length}) :
                scope.all ? copy('at.readAll') : scope.read.length ? copy('at.readCount',{count:scope.read.length}) : copy('at.noShared');
              return <button type="button" className="permission-agent" key={agent.id}
                disabled={saving} aria-pressed={agent.id === active?.id} onClick={() => setSelected(agent.id)}>
                <ProjectMark id={agent.id} name={name} identity={agent.identity} /><span className="min-w-0"><strong>{name}</strong>
                  <span className="permission-meta">{summary}{drafts[agent.id] && <> · {copy('at.dirty')}</>}</span></span>
              </button>;
            })}
          </div>
        </section>
        {active ? <AccessEditor key={active.id} vault={vault} agent={active} tree={tree.data} onMutated={onMutated}
          edits={drafts[active.id]} setEdits={draft => setDrafts(previous => {
            const next = {...previous};
            if (draft) next[active.id] = draft; else delete next[active.id];
            return next;
          })} />
          : <p className="permission-meta">{copy('at.noAgents')}</p>}
      </div>
    </div>
  </div>;
}
