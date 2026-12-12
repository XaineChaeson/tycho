// A trusted subscription must replace its raw choices without losing an explicit pin,
// treating a masked label as identity, or making account selection depend on location.
import { expect, test } from 'vitest';
import { projectRouterAccounts } from './project-router-accounts';
import type { Project, RouterCandidate } from './types';

const candidate = (id:string, refs:string[] = []): RouterCandidate => ({
  id, name:'Same name', executor:'codex', can_route:true, reason:null, machine_refs:refs, host_allowed:!refs.length,
});
const project = { router_candidates: [
  {...candidate('sub', ['a','b']), subscription:true, member_ids:['first','second']},
  candidate('first',['a']), candidate('second',['b']), candidate('other'), candidate('unknown'),
  {...candidate('worker'), can_route:false}, {...candidate('denied'), blocked_reason:'blocked'},
]} as Project;
const host = { placement_mode:'host', placement_machines:[] } as const;
test('deduplication depends only on Host membership, even before a machine is chosen', () => {
  const choices = projectRouterAccounts(project, {...host, placement_machines:[]});
  expect(choices.map(c=>c.id)).toEqual(['sub','other','unknown','denied']);
  expect(choices[0]?.reason).toBeNull();
  expect(choices.at(-1)?.reason).toEqual('blocked');
});
test('a saved physical pin or worker stays visible until expressly replaced', () => {
  const placement = {placement_mode:'machine' as const, placement_machines:['b']};
  const options = projectRouterAccounts(project,placement,'first');
  expect(options.find(c=>c.id==='first')?.reason).toBeTruthy();
  expect(options.find(c=>c.id==='sub')?.reason).toBeNull();
  expect(projectRouterAccounts(project,placement,'worker').find(c=>c.id==='worker')?.reason).toBeTruthy();
});

test('moving a target reuses unchanged candidate facts and never edits the project snapshot', () => {
  const options = projectRouterAccounts(project,{placement_mode:'machine',placement_machines:['b']},'first');
  expect(options[0]).toBe(project.router_candidates![0]);
  expect(options[1]).not.toBe(project.router_candidates![1]);
  expect(project.router_candidates![1]?.reason).toBeNull();
});
