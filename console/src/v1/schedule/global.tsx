import { useQueries, useQuery } from '@tanstack/react-query';
import { CalendarClock, ChevronRight, Menu, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { projectsQuery, triggersQuery } from '@/lib/queries';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { V1Badge, V1Button, V1Empty } from '../primitives';
import { byNext, localTime, scheduleItems, scheduleKinds, scheduleStatuses } from './items';

export function GlobalSchedulePage() {
  const {t,locale}=useI18n();
  const mobile=useV1MobileNav();
  const [params,setParams]=useSearchParams();
  const location=useLocation();
  const [choose,setChoose]=useState(false);
  const [agent,setAgent]=useState('');
  const projects=useQuery({...projectsQuery,retry:false});
  const visibleAgents=projects.data?.filter(project=>!project.archived_at) ?? [];
  const schedules=useQueries({queries:visibleAgents.map(project=>({...triggersQuery(project.id),retry:false}))});
  const failed=visibleAgents.filter((_,i)=>schedules[i]!.isError);
  const pending=projects.isPending || schedules.some(query=>query.isPending);
  const kind=scheduleKinds.find(k=>k===params.get('kind')) ?? 'all';
  const status=scheduleStatuses.find(s=>s===params.get('status')) ?? (params.get('status')==='all'?'all':'active');
  const items=schedules.flatMap((query,i)=>query.isError || !query.data ? [] :
    scheduleItems(query.data).map(item=>({...item,project:visibleAgents[i]!})))
    .filter(item=>(kind==='all' || kind===item.kind) && (status==='all' || status===item.status)).sort(byNext);
  const select='min-w-0 max-w-full rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1.5 text-xs text-[var(--fg-primary)]';
  function filter(key:string,value:string) {
    const next=new URLSearchParams(params);
    next.set(key,value);
    setParams(next,{replace:true});
  }
  return <section aria-label={t('schedule.global')} className="flex min-h-0 min-w-0 flex-1 flex-col">
    <header data-slot="v1-topbar" className="flex h-12 shrink-0 items-center gap-3 border-b border-[var(--border-subtle)] px-3 sm:px-5">
      <button type="button" onClick={mobile.openDrawer} aria-label={t('v1.shell.openNav')} className="shell:hidden"><Menu className="size-4" aria-hidden="true"/></button>
      <MobileQuotaButton/>
      <h1 className="flex-1 text-sm font-semibold">{t('schedule.title')}</h1>
      <V1Button size="xs" variant="primary" aria-expanded={choose} onClick={()=>setChoose(!choose)}>
        <Plus aria-hidden="true" className="size-3.5"/>{t('schedule.create')}</V1Button>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="w-full p-3 sm:p-5">
        {choose && <div className="mb-4 flex flex-wrap items-center gap-3 border-b border-[var(--border-subtle)] pb-3">
          <label className="flex min-w-0 max-w-full items-center gap-2 text-xs">{t('schedule.chooseAgent')}
            <select name="agent" value={agent} onChange={e=>setAgent(e.target.value)} className={select}>
              <option value="">{t('schedule.chooseAgent')}</option>{visibleAgents.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}
            </select></label>
          {agent && <Link className="text-xs font-medium underline" to={'/agents/'+encodeURIComponent(agent)+'/schedule?new=1'}
            state={{scheduleSearch:location.search}}>{t('schedule.create')}</Link>}
        </div>}
        <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
          <div><h2 className="text-lg font-semibold">{t('schedule.entries')}</h2>
            <p className="mt-1 text-xs text-[var(--fg-secondary)]">{t('schedule.local')} · {Intl.DateTimeFormat().resolvedOptions().timeZone}</p></div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs">{t('schedule.kind')}
              <select name="kind" value={kind} onChange={e=>filter('kind',e.target.value)} className={select}>
                <option value="all">{t('schedule.allKinds')}</option>
                {scheduleKinds.map(k=><option value={k} key={k}>{t('schedule.'+k)}</option>)}
              </select></label>
            <label className="flex items-center gap-1.5 text-xs">{t('schedule.status')}
              <select name="status" value={status} onChange={e=>filter('status',e.target.value)} className={select}>
                {['all',...scheduleStatuses].map(s=><option value={s} key={s}>{t('schedule.'+s)}</option>)}
              </select></label>
          </div>
        </div>
        {projects.error && <p role="alert" className="mb-2 text-sm text-[var(--state-failed)]">{projects.error.message}</p>}
        {failed.length>0 && <p role="alert" className="mb-2 text-sm text-[var(--state-failed)]">{t('schedule.partial',{names:failed.map(p=>p.name).join(' · ')})}</p>}
        {pending && <p role="status" className="py-2 text-sm">{t(items.length?'schedule.loadingPartial':'schedule.waiting')}</p>}
        {items.length>0 ? <ul aria-label={t('schedule.entries')} className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
          {items.map(item=>{
            const search=new URLSearchParams({kind:item.kind,status:item.status,[item.wake?'wake':'rule']:item.id});
            return <li key={item.project.id+':'+item.id}>
              <Link to={'/agents/'+encodeURIComponent(item.project.id)+'/schedule?'+search} state={{scheduleSearch:location.search}}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-2 py-3 hover:bg-[var(--surface-subtle)] sm:grid-cols-[minmax(12rem,2fr)_minmax(7rem,1fr)_minmax(8rem,1fr)_auto]">
                <span className="flex min-w-0 items-center gap-2"><CalendarClock className={item.at && item.status === 'active' ? 'size-4 shrink-0 text-[var(--state-review)]' : 'size-4 shrink-0 text-[var(--fg-secondary)]'} aria-hidden="true"/>
                  <span className="truncate text-sm font-semibold">{item.name}</span></span>
                <span className="min-w-0 text-xs wrap-anywhere text-[var(--fg-secondary)] max-sm:row-start-2">{item.project.name} · {t('schedule.'+item.kind)}</span>
                <span className="text-xs tabular-nums max-sm:col-span-2 max-sm:row-start-3">
                  {item.at?localTime(item.at,locale):t(item.kind==='event'?'schedule.noMoment':'schedule.missingTime')}</span>
                <span className="flex items-center gap-1 max-sm:col-start-2 max-sm:row-start-1">
                  <V1Badge tone={item.status==='active'?'success':'neutral'}>{t('schedule.'+item.status)}</V1Badge>
                  <ChevronRight aria-hidden="true" className="size-3.5"/></span>
              </Link>
            </li>;
          })}
        </ul> : !pending && !failed.length && !projects.error && <V1Empty title={t('schedule.empty')}/>}
      </div>
    </div>
  </section>;
}
