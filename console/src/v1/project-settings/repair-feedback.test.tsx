// A target disappearing during refresh must not erase the outcome or attach it to a new registration.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { test, expect, vi } from 'vitest';
import { accountsQuery, executorUpdatesQuery } from '@/lib/queries';
import type { Machine, Project } from '@/lib/types';
import { deferred, holdClock, pass, refusal, serve, type Handler } from '@/test/harness';
import { ACCOUNTS_PAGE, nodeMachine } from '@/test/logins';
import { RouterFields } from './router-account-field';

const run = '/api/executors/updates/run';
const plan = {key:'a'.repeat(64),method:'npm-tycho-local',resources:null};
function machine(id:string): Machine {
  const m = nodeMachine(id,{connected:true,capabilities:{lead_turns:true},executors:{
    at:'2026-12-01T00:00:00Z',fresh:true,executors:[{executor:'codex',installed:false,logged_in:null,version:null,update_supported:true,update_plan:plan}],
  }});
  return {...m,node:{...m.node,release:null}};
}
const fleet = {admission:{host_block:null,unverified_by_machine:{}},active_by_key:{}};
const account = {id:'managed',name:'旧权限下的登录',executor:'codex',machine_refs:[],can_route:true};
function form(handler: Handler, machines=[machine('one')], subscription=false) {
  const client = new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
  const page = {...ACCOUNTS_PAGE,machines,account_logins:{codex:[{way:'machine',available:true}]}};
  client.setQueryData(accountsQuery.queryKey,page);
  client.setQueryData(executorUpdatesQuery.queryKey,fleet);
  const {calls} = serve(c=>handler(c) ?? (c.path==='/api/executors/updates'?fleet:undefined));
  const refs=machines.map(m=>m.id);
  const draw = (allowed=true, current=machines, ids=refs, project='p', lead?:string) => {
    const agent = {id:project,login_mode:'all',machines:[],router_candidates:!allowed ? [] : [subscription
      ? {...account,subscription:true,member_ids:['peer'],machine_refs:['peer']} : account],
      router_inheritance:allowed ? { [lead?'lead':'router']:{account:account.id,source:'global',tier:'standard'} } : {}};
    return <QueryClientProvider client={client}><RouterFields agent={agent as unknown as Project} lead={lead}
      machines={current} placement={{placement_mode:'machine',placement_machines:ids,offline_policy:'fallback_host',local_access:'readonly'}}
      account={null} tier={null} disabled={false} edit={()=>{}} onChange={()=>{}}/></QueryClientProvider>;
  };
  const view=render(draw(), {wrapper:({children})=><div data-slot="v1-agent-settings">{children}</div>});
  const user=userEvent.setup();
  const click=async(index=0)=>user.click((await screen.findAllByRole('button',{name:subscription?'安装并授权':'安装 Harness'}))[index]!);
  return {client,click,calls,update:(...args:Parameters<typeof draw>)=>view.rerender(draw(...args))};
}
test.each(['400','empty','unknown'])('outcome survives loss of inherited login: %s',async mode=>{
  const reply=deferred();
  const f=form(c=>c.path===run?reply.promise:undefined);
  await f.click();
  f.update(false);
  if(mode==='empty')reply.resolve({queued:[]});
  else reply.reject(mode==='400'?refusal('denied'):new Error('lost'));
  const text=mode==='unknown'?/安装请求是否送达/:/未获准安装/;
  expect(await screen.findByText(text)).toBeVisible();
  expect(screen.getByText(text)).toHaveFocus();
  expect(screen.queryByText(/旧权限下的登录/)).toBeNull();
  expect(screen.getAllByText(text)).toHaveLength(1);
  expect(f.calls.map(c=>c.path)).toEqual([run]);
});
test('empty receipt for a replaced registration never describes the new machine',async()=>{
  const f=form(c=>c.path===run?{queued:[]}:undefined);
  await f.click();
  await screen.findByText(/未获准安装/);
  f.update(true,[{...machine('one'),uid:'next'}]);
  expect(await screen.findByText(/登记已变/)).toHaveTextContent(/重新核对/);
  expect(screen.getByRole('button',{name:'安装 Harness'})).toBeEnabled();
  expect(f.calls).toHaveLength(1);
});
test.each(['target','project','lead'])('late response cannot escape the editor: %s',async change=>{
  holdClock();
  const reply=deferred();
  const f=form(c=>c.path===run?reply.promise:undefined);
  await f.click();
  f.update(false,undefined,change==='target'?[]:undefined,change==='project'?'next':'p',change==='lead'?'next':undefined);
  f.update(false);
  reply.resolve({queued:[]});
  await pass();
  expect(screen.queryByText(/未获准安装|安装请求是否送达/)).toBeNull();
});
test('parallel installations keep independent outcomes in reverse order',async()=>{
  const a=deferred(),b=deferred();
  const f=form(c=>c.path===run?((c.body as {machine_ids:string[]}).machine_ids[0]==='one'?a:b).promise:undefined,[machine('one'),machine('two')]);
  await f.click();
  await f.click();
  f.update(false);
  b.resolve({queued:[]});
  a.reject(new Error('lost'));
  expect(await screen.findByText(/未获准安装/)).toHaveTextContent('#2');
  expect(await screen.findByText(/安装请求是否送达/)).toHaveTextContent('#1');
  expect(f.calls).toHaveLength(2);
});
test('successful installation followed by revoked permission is not a successful sign-in',async()=>{
  const m=machine('one');
  const job={id:'job',machine_id:'one',machine_uid:m.uid,node_id:m.node.node_id,executor:'codex',trigger:'manual',
    install_project:'p',before_version:null,plan,method:plan.method,updated:true,after_version:'1.2',state:'succeeded',finished_at:'later'};
  const f=form(c=>c.path===run?{queued:[job]}:undefined,[m],true);
  await f.click();
  f.client.setQueryData(executorUpdatesQuery.queryKey,{...fleet,active_by_key:{'one/codex':job},jobs:[job]});
  f.update(false);
  expect(await screen.findByText(/已安装.*授权/)).toBeVisible();
  await waitFor(()=>expect(f.calls.map(c=>c.path)).toEqual([run]));
});
test('a temporary loss cannot drop the receipt or take focus from another control',async()=>{
  const reply=deferred();
  const f=form(c=>c.path===run?reply.promise:undefined);
  await f.click();
  const box=screen.getByRole('checkbox');
  box.focus();
  f.update(false);
  f.update(true);
  reply.resolve({queued:[]});
  expect(await screen.findByText(/未获准安装/)).toBeVisible();
  expect(box).toHaveFocus();
});
test('retry after a remount supersedes a late refusal on the same machine',async()=>{
  const first=deferred();
  let count=0;
  const f=form(c=>c.path===run?(++count===1?first.promise:Promise.reject(new Error('lost'))):undefined);
  await f.click();
  f.update(false);
  f.update(true);
  await f.click();
  await screen.findByText(/安装请求是否送达/);
  f.update(false);
  first.resolve({queued:[]});
  await waitFor(()=>expect(f.client.isMutating()).toBe(0));
  expect(screen.getAllByText(/安装请求是否送达/)).toHaveLength(1);
  expect(screen.queryByText(/未获准安装/)).toBeNull();
  expect(count).toBe(2);
});
test('a job for another registration cannot prove a successful installation',async()=>{
  const m=machine('one');
  const job={id:'job',machine_id:'one',machine_uid:'someone-else',node_id:m.node.node_id,executor:'codex',trigger:'manual',
    install_project:'p',before_version:null,plan,method:plan.method,updated:true,state:'succeeded'};
  const f=form(c=>c.path===run?{queued:[job]}:undefined,[m],true);
  await f.click();
  f.client.setQueryData(executorUpdatesQuery.queryKey,{...fleet,active_by_key:{'one/codex':job},jobs:[job]});
  f.update(false);
  expect(await screen.findByText(/安装请求是否送达/)).toBeVisible();
  expect(screen.queryByText(/原机已安装/)).toBeNull();
});

// Fake only viewport observations. Browser coverage checks the actual scroll and focus boundaries.
function clippedResults() {
  const active = new Set<Element>();
  vi.stubGlobal('IntersectionObserver', class {
    element?: Element;
    notify: (entries: {intersectionRatio:number;intersectionRect:{height:number}}[]) => void;
    constructor(notify: (entries: {intersectionRatio:number;intersectionRect:{height:number}}[]) => void) { this.notify=notify; }
    observe(element:Element) {
      this.element=element;
      active.add(element);
      this.notify([{intersectionRatio:0.04,intersectionRect:{height:4}}]);
    }
    disconnect() { if (this.element) active.delete(this.element); }
    takeRecords() { return []; }
  });
  return active;
}

test('two lost targets return in receipt order without announcing an unknown outcome as a failure', async()=>{
  const active=clippedResults();
  const a=deferred(), b=deferred();
  const f=form(c=>c.path===run?((c.body as {machine_ids:string[]}).machine_ids[0]==='one'?a:b).promise:undefined,
    [machine('one'),machine('two')]);
  await f.click();
  await f.click();
  f.update(false);
  expect(screen.queryByRole('button',{name:'查看本次结果'})).toBeNull();
  b.resolve({queued:[]});
  const second=await screen.findByText(/未获准安装/);
  const back=await screen.findByRole('button',{name:'查看本次结果'});
  a.reject(new Error('lost'));
  const first=await screen.findByText(/安装请求是否送达/);
  await waitFor(()=>expect(active.size).toBe(2));
  expect(screen.getAllByRole('button',{name:'查看本次结果'})).toHaveLength(1);
  expect(screen.queryByText('查看安装失败的机器')).toBeNull();
  const user=userEvent.setup();
  await user.click(back);
  expect(second).toHaveFocus();
  await user.click(screen.getByRole('button',{name:'查看本次结果'}));
  expect(first).toHaveFocus();
  expect(screen.queryByText('查看本次结果')).toBeNull();
  expect(active.size).toBe(0);
  expect(f.calls.map(c=>c.path)).toEqual([run,run]);
});

test('removing a target clears its unseen result and observer even if the same target returns', async()=>{
  const active=clippedResults();
  const f=form(c=>c.path===run?{queued:[]}:undefined);
  await f.click();
  await screen.findByText(/未获准安装/);
  f.update(false);
  await screen.findByRole('button',{name:'查看本次结果'});
  f.update(false,undefined,[]);
  f.update(false);
  expect(screen.queryByText('查看本次结果')).toBeNull();
  expect(active.size).toBe(0);
  expect(f.calls).toHaveLength(1);
});
