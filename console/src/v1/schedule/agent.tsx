import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CalendarClock, ChevronRight, Clock, Plus, Radio } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { tasksQuery, triggersQuery } from '@/lib/queries';
import { ScheduledWikiRun } from '../wiki/run-history.tsx';
import { buildScheduleTimeline, cloneDraftOf, draftOf, emptyDraft, fireLine, triggerBody, type TriggerDraft } from '@/lib/triggers';
import type { Trigger, TriggersPage } from '@/lib/types';
import { V1Badge, V1Button, V1ConfirmDialog, V1Empty } from '../primitives.tsx';
import { DayBand } from './day-band';
import { cadence, localTime, nextTimes, ruleItem, scheduleItems, scheduleKinds, scheduleStatuses, type Kind, type ScheduleItem } from './items';
import { RuleForm } from './rule-form';

export function AgentSchedulePage({projectId}:{projectId:string}) {
  const {t} = useI18n();
  const query = useQuery({...triggersQuery(projectId),retry:false});
  if (query.error) return <p role="alert" className="p-4">{messageOf(query.error)}</p>;
  if (!query.data) return <p role="status" className="p-4">{t('schedule.waiting')}</p>;
  return <Schedule key={projectId} projectId={projectId} page={query.data}/>;
}

function Schedule({projectId,page}:{projectId:string;page:TriggersPage}) {
  const {t,locale} = useI18n();
  const client=useQueryClient();
  const location=useLocation();
  const [params,setParams]=useSearchParams();
  const [editor,setEditor]=useState<{id:string|null;draft:TriggerDraft}|null>(null);
  const [remove,setRemove]=useState<ScheduleItem[]|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const items=scheduleItems(page);
  const focusId=params.get('rule') ?? params.get('wake');
  const target=focusId ? items.find(item=>item.id===focusId) : undefined;
  const kind=target?.kind ?? scheduleKinds.find(k=>k===params.get('kind')) ?? 'schedule';
  const status=target?.status ?? scheduleStatuses.find(s=>s===params.get('status')) ?? 'active';
  const visible=items.filter(item=>item.kind===kind && (kind==='wakes' || item.status===status));
  const selected=target ?? (focusId ? undefined : visible[0]);
  const ended=items.filter(item=>item.kind===kind && item.status==='ended');
  const next=items.find(item=>item.status==='active' && item.at);
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timeline=buildScheduleTimeline(page.triggers,page.recent,zone,Date.now(),page.scheduled_tasks);
  const issueCount=page.triggers.filter(rule=>rule.problem || rule.next_error).length;
  const isNew=params.get('new')==='1';
  const editing=editor ?? (isNew ? {id:null,draft:{...emptyDraft(page.zone),source:kind==='event'?'event' as const:'schedule' as const}} : null);
  const back=location.state?.scheduleSearch;
  function view(kind:Kind, status:string, item?:ScheduleItem) {
    const search=new URLSearchParams(params);
    for(const key of ['rule','wake','new']) search.delete(key);
    search.set('kind',kind);
    search.set('status',status);
    if(item) search.set(item.wake?'wake':'rule',item.id);
    setEditor(null);
    setError(null);
    setParams(search,{replace:true,state:location.state});
  }
  function cancel() { view(kind,status,target); }
  async function act<T,>(action:()=>Promise<T>,wake=false) {
    if(busy) return;
    setBusy(true);
    setError(null);
    try { return await action(); } catch(err) {setError(messageOf(err));}
    finally {
      await client.invalidateQueries({queryKey:triggersQuery(projectId).queryKey});
      if(wake) await client.invalidateQueries({queryKey:tasksQuery.queryKey});
      setBusy(false);
    }
  }
  async function save(draft:TriggerDraft) {
    if(!editing) return;
    const saved=await act(()=>editing.id
      ? put<{trigger:Trigger}>('/api/triggers/'+encodeURIComponent(editing.id),triggerBody(draft))
      : post<{trigger:Trigger}>('/api/projects/'+encodeURIComponent(projectId)+'/triggers',triggerBody(draft)));
    if(saved) {
      const item=ruleItem(saved.trigger);
      view(item.kind,item.status,item);
    }
  }
  async function confirmRemove() {
    if(!remove) return;
    const ok=await act(async()=>{
      for(const item of remove) await del('/api/triggers/'+encodeURIComponent(item.id));
      return true;
    });
    setRemove(null);
    if(ok) view(kind,status);
  }
  function create() {
    setEditor({id:null,draft:{...emptyDraft(page.zone),source:kind==='event'?'event':'schedule'}});
    setError(null);
  }
  const rule=selected?.rule;
  const wake=selected?.wake;
  return <section aria-label={t('schedule.title')} className="@container/schedule min-h-0 min-w-0 flex-1 overflow-y-auto">
    <div className="w-full p-3 sm:p-5">
      {typeof back==='string' && <Link className="mb-2 inline-flex items-center gap-1 text-xs hover:underline" to={'/schedule'+back}>
        <ArrowLeft className="size-3" aria-hidden="true"/>{t('schedule.back')}</Link>}
      <header className="mb-4 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
          <h2 className="text-lg font-semibold">{t('schedule.title')}</h2>
          <p className="col-span-2 row-start-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--fg-secondary)]">
            <span>{t('schedule.countActive',{count:items.filter(i=>i.status==='active').length})}</span>
            <span>{next?.at ? t('schedule.next')+' '+localTime(next.at,locale) : t('schedule.noNext')}</span>
            <span>{t('proj.trig.statIssues',{count:issueCount})}</span>
          </p>
        {!editing && <V1Button variant="primary" onClick={create}><Plus className="size-3.5" aria-hidden="true"/>{t('schedule.create')}</V1Button>}
      </header>
      {editing
        ? <RuleForm key={editing.id ?? 'new'} projectId={projectId} id={editing.id} initial={editing.draft}
          data={page} busy={busy} error={error} onCancel={cancel} onSave={save}/>
        : <>
          <DayBand timeline={timeline} onSelect={node=>{
            const hit=items.find(i=>i.id===(node.taskId ?? node.id));
            if(hit) view(hit.kind,hit.status,hit);
          }}/>
          <div className="my-3 flex flex-wrap items-center justify-between gap-2">
            <div role="group" aria-label={t('schedule.kind')} className="flex items-center gap-1">
              {scheduleKinds.map(k=><V1Button key={k} size="xs" variant={k===kind?'primary':'ghost'} aria-pressed={kind===k}
                onClick={()=>view(k,'active')}>{t('schedule.'+k)}</V1Button>)}
            </div>
            {kind!=='wakes' && <label className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">{t('schedule.status')}
              <select name="status" className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1 text-[var(--fg-primary)]"
                value={status} onChange={e=>view(kind,e.target.value)}>
                {scheduleStatuses.map(s=><option key={s} value={s}>{t('schedule.'+s)}</option>)}
              </select></label>}
          </div>
          {error && <p role="alert" className="py-2 text-sm text-[var(--state-failed)]">{error}</p>}
          {focusId && !target && <p role="status" className="py-2 text-sm">{t('schedule.notFound')}</p>}
          {visible.length===0 ? <V1Empty title={t('schedule.empty')}/> :
            <div className="grid min-w-0 gap-3 @min-[720px]/schedule:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @min-[720px]/schedule:gap-6">
              <div className="min-w-0">
                <ul className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                  {visible.map(item=>{
                    const Icon=item.kind==='event'?Radio:item.wake?CalendarClock:Clock;
                    return <li key={item.id}><button type="button" aria-pressed={item.id===selected?.id}
                      onClick={()=>view(item.kind,item.status,item)}
                      className="flex w-full items-center gap-2 px-2 py-2.5 text-left hover:bg-[var(--surface-subtle)] aria-pressed:bg-[var(--surface-muted)]">
                      <Icon className="size-4 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true"/>
                      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{item.name}</span>
                        <span className="mt-0.5 block truncate text-xs text-[var(--fg-secondary)]">
                          {item.at?localTime(item.at,locale):item.rule?cadence(item.rule,locale):t('schedule.missingTime')}</span></span>
                      <ChevronRight className="size-3.5 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true"/>
                    </button></li>;
                  })}
                </ul>
                {status==='ended' && ended.length>0 && <V1Button className="mt-2" size="xs" onClick={()=>setRemove(ended)}>{t('proj.trig.clearEndedBtn',{count:ended.length})}</V1Button>}
              </div>
              {selected && <article className="min-w-0 border-t border-[var(--border-subtle)] py-3 wrap-anywhere [&_p]:max-w-[60rem]" aria-label={t('schedule.ruleDetail')}>
                <header className="flex flex-wrap items-center gap-2"><h3 className="break-words text-base font-semibold">{selected.name}</h3>
                  <V1Badge tone={selected.status==='active'?'success':'neutral'}>{t('schedule.'+selected.status)}</V1Badge></header>
                {rule && <>
                  <p className="my-2 break-words text-sm">{cadence(rule,locale)}</p>
                  <p className="whitespace-pre-wrap break-words text-sm text-[var(--fg-secondary)]">{rule.instruction}</p>
                  {(rule.next_error || rule.problem) && <p className="mt-2 text-xs text-[var(--state-failed)]">{rule.next_error ?? rule.problem?.text}</p>}
                  {rule.rejected && <p className="mt-2 text-xs">{t('proj.trig.rejectedPrefix',rule.rejected)}</p>}
                  {rule.schedule && <div className="my-4">
                    <h4 className="mb-1 text-xs font-medium">{t('w2.schedule.next')} · {zone}</h4>
                    <Forecast rule={rule} locale={locale}/></div>}
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <V1Button size="xs" disabled={busy} onClick={()=>setEditor({id:rule.id,draft:draftOf(rule)})}>{t('common.edit')}</V1Button>
                    <V1Button size="xs" disabled={busy} onClick={()=>setEditor({id:null,draft:cloneDraftOf(rule,page.zone)})}>{t('proj.trig.cloneBtn')}</V1Button>
                    {!rule.ended && <V1Button size="xs" disabled={busy} onClick={()=>void act(()=>post('/api/triggers/'+encodeURIComponent(rule.id)+'/enabled',{enabled:!rule.enabled}))}>
                      {t(rule.enabled?'proj.trig.disableBtn':'proj.trig.enableBtn')}</V1Button>}
                    <V1Button size="xs" disabled={busy} variant="ghost" onClick={()=>setRemove([selected])}>{t('v1.timeline.drawerDelete')}</V1Button>
                  </div></>}
                {wake && <>
                  <p className="mt-2 text-sm">{localTime(wake.wake_at,locale)} · {zone}</p>
                  <p className="my-2 whitespace-pre-wrap break-words text-sm text-[var(--fg-secondary)]">{wake.reason}</p>
                  <div className="flex flex-wrap gap-2">
                    <V1Button size="sm" disabled={busy} onClick={()=>void act(()=>post('/api/tasks/'+encodeURIComponent(wake.id)+'/continue',{note:t('schedule.wakeNow'),...(wake.worker_model_version===undefined?{}:{expected_model_version:wake.worker_model_version})}),true)}>{t('schedule.wakeNow')}</V1Button>
                    <V1Button size="sm" disabled={busy} onClick={()=>void act(()=>post('/api/tasks/'+encodeURIComponent(wake.id)+'/hold',{reason:''}),true)}>{t('schedule.hold')}</V1Button>
                  </div></>}
              </article>}
            </div>}
            {page.recent.length>0 && <details className="mt-4 border-t border-[var(--border-subtle)] py-3 text-xs"><summary>{t('schedule.history')} · {page.recent.length}</summary>
              <ul className="mt-2 divide-y divide-[var(--border-subtle)]">{page.recent.map(fire=><li key={fire.id} className="min-w-0 py-2">
                <div className="flex flex-wrap justify-between gap-2"><span>{fire.trigger_name}</span><span>{fireLine(fire)} · {localTime(fire.scheduled_at ?? fire.created_at,locale)}</span></div>
                {fire.trigger_id && <ScheduledWikiRun project={projectId} fire={fire.id}/>}</li>)}</ul></details>}
        </>}
    </div>
    <V1ConfirmDialog open={remove!==null} destructive busy={busy} error={error}
      title={remove?.length===1?t('v1.timeline.drawerConfirmDeleteTitle'):t('proj.trig.clearEndedTitle',{count:remove?.length??0})}
      description={remove?.length===1?t('v1.timeline.drawerConfirmDeleteDesc',{name:remove[0]!.name}):t('proj.trig.clearEndedDesc')}
      confirmLabel={t('v1.timeline.drawerConfirmDeleteBtn')} onConfirm={confirmRemove} onClose={()=>setRemove(null)}/>
  </section>;
}

function Forecast({rule,locale}:{rule:NonNullable<ScheduleItem['rule']>;locale:string}) {
  const {t}=useI18n();
  try {
    const dates=nextTimes(rule);
    return dates.length ? <ol className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-[var(--fg-secondary)]">
      {dates.map(date=><li key={date.getTime()}><time dateTime={date.toISOString()}>{localTime(date,locale)}</time></li>)}</ol>
      : <p className="text-xs text-[var(--fg-secondary)]">{t('w2.schedule.none')}</p>;
  } catch(error) { return <p role="status" className="text-xs">{messageOf(error)}</p>; }
}
