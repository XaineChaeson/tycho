import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Markdown } from '@/components/markdown';
import { Textarea } from '@/components/ui/input';
import { messageOf } from '@/lib/api';
import {
  preferencesQuery, preferenceOperationKey, rememberPreferenceDraft, savedPreferenceDraft,
  writePreferences, type PreferencePage,
} from '@/lib/assistant-preferences';
import { useI18n } from '@/lib/i18n';
import { makeWikiLinkResolver, wikiPageIndex } from '../wiki/wiki-link-resolver';
import { V1Button } from '../primitives';

type Edit = { base: PreferencePage; text: string; key: string };

function PreferenceBody({target, name}: {target:PreferencePage; name:string}) {
  const resolve = useMemo(() => makeWikiLinkResolver({
    index:wikiPageIndex(target.pages), vault:target.vaultId, commit:target.commit,
    agentId:target.projectId, names:new Map([[target.projectId, name]]),
  }), [target, name]);
  return <Markdown text={target.page?.body ?? ''} projectId={target.projectId} wikiLink={resolve}/>;
}

export function PreferencesSection({projectId, name, onDraftChange}: {projectId:string; name:string; onDraftChange?: (dirty: boolean) => void}) {
  const {t} = useI18n();
  const [vaultId, setVaultId] = useState<string>();
  const access = useQuery({...preferencesQuery(projectId, vaultId), retry:false});
  const target = access.data?.target;
  const pending = savedPreferenceDraft(projectId);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const writable = target?.writable && !target.pinned && target.page?.status !== 'deprecated';
  const begin = () => {
    if (!target) return;
    setEdit({base:target, text:pending ?? target.page?.body ?? '', key:preferenceOperationKey()});
    setError(''); setNotice(''); setComparing(Boolean(pending && target.page)); setConflict(false);
  };
  async function refreshBase() {
    setBusy(true);
    try {
      const result = await access.refetch({throwOnError:true});
      const next = result.data?.target;
      if (edit && next && edit.base.vaultId === next.vaultId) {
        setEdit({...edit, base:next, key:preferenceOperationKey()});
        setComparing(true); setConflict(false); setError('');
      } else if (edit) setError(t('proj.pref.changedVault'));
    } catch (reason) {setError(messageOf(reason));}
    finally {setBusy(false);}
  }
  async function save() {
    if (!edit || !writable || busy || conflict || target.vaultId !== edit.base.vaultId) return;
    setBusy(true); setError('');
    try {
      const result = await writePreferences(edit.base, edit.text, edit.key);
      rememberPreferenceDraft(projectId,null);
      onDraftChange?.(false);
      setNotice(t('proj.pref.saved',{rev:result.commit.slice(0,8)}));
      setEdit(null); setComparing(false);
      await access.refetch();
    } catch (reason) {
      const message = messageOf(reason);
      if (message.includes('stale_snapshot')) {setConflict(true); setError(t('proj.pref.conflict'));}
      else setError(message);
    } finally {setBusy(false);}
  }
  const problem = access.error?.message ?? access.data?.problem;
  return <section aria-labelledby="assistant-pref-title" className="min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="assistant-pref-title" className="text-sm font-semibold text-[var(--fg-primary)]">{t('proj.pref.title')}</h3>
      {!edit && writable && <V1Button size="xs" onClick={begin}>{t('common.edit')}</V1Button>}
    </div>
    <p className="mt-1 text-xs text-muted-foreground">{t('proj.pref.scope',{name})}</p>
    {access.isPending && <p role="status" className="mt-3 text-sm">{t('common.loading')}</p>}
    {problem && <div className="mt-3 grid justify-items-start gap-2 text-sm">
      <p role="status">{problem}</p>
      {access.data?.choices && <select aria-label={t('proj.pref.vault')} className="w-fit max-w-full rounded-[var(--radius-v1-sm)] border border-input p-1.5 text-xs"
        value={vaultId ?? ''} onChange={e=>setVaultId(e.target.value)}>
        <option value="">{t('proj.pref.vault')}</option>
        {access.data.choices.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}
      </select>}
      <div className="flex items-center gap-3"><Link to="/wiki?tab=access" className="text-primary underline">{t('proj.pref.wikiLink')}</Link>
        <V1Button size="xs" disabled={busy} onClick={()=>void refreshBase()}>{t('common.retry')}</V1Button></div>
    </div>}
    {target && <>
      {!edit && (target.page?.body
        ? <div className="my-3 text-sm leading-relaxed"><PreferenceBody target={target} name={name}/></div>
        : <p className="my-3 text-sm text-muted-foreground">{t('proj.pref.empty')}</p>)}
      <p className="mt-2 text-xs text-muted-foreground">{target.vaultName}{target.page && <> · {t('proj.pref.revision',{
        rev: target.page.mutation_version == null ? target.commit.slice(0,8) : target.page.mutation_version + ' · ' + target.commit.slice(0,8),
      })}</>}</p>
      {target.pinned && <p className="mt-2 text-xs">{t('proj.pref.pinned')}</p>}
      {!target.writable && <p className="mt-2 text-xs">{t('proj.pref.noVault')}</p>}
      {target.page?.status === 'deprecated' && <p className="mt-2 text-xs">{t('proj.pref.retired')}</p>}
    </>}
    {edit && <form aria-labelledby="assistant-pref-title" className="mt-3 grid gap-2" onSubmit={e=>{e.preventDefault();void save();}}>
      {comparing && (edit.base.page?.body
        ? <div className="rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2.5 text-sm"><PreferenceBody target={edit.base} name={name}/></div>
        : <p className="text-sm text-muted-foreground">{t('proj.pref.empty')}</p>)}
      <label htmlFor="assistant-pref-text" className="text-xs font-medium">{t('proj.pref.draft')}</label>
      <Textarea id="assistant-pref-text" name="preference" rows={5} className="max-h-80 resize-y" readOnly={busy}
        value={edit.text} onChange={e=>{
          setEdit({...edit,text:e.target.value,key:preferenceOperationKey()});
          rememberPreferenceDraft(projectId,e.target.value);
          onDraftChange?.(true);
        }}/>
      <div className="flex flex-wrap gap-2">
        <V1Button type="submit" size="xs" variant="primary" disabled={busy || conflict || !writable || target.vaultId !== edit.base.vaultId}>{t('common.save')}</V1Button>
        {conflict && <V1Button size="xs" disabled={busy} onClick={()=>void refreshBase()}>{t('proj.pref.readLatest')}</V1Button>}
        <V1Button size="xs" disabled={busy} onClick={()=>{setEdit(null);setConflict(false);setError('');rememberPreferenceDraft(projectId,null);onDraftChange?.(false);}}>{t('common.cancel')}</V1Button>
      </div>
    </form>}
    {!edit && pending !== null && <p className="mt-2 text-xs">{t('proj.pref.hasDraft')}</p>}
    {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    {notice && <p role="status" className="mt-2 text-xs">{notice}</p>}
  </section>;
}
