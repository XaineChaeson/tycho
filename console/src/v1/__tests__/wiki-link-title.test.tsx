// Guards against path labels, lost fragments, and HEAD titles leaking into frozen citations.
import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open, refusal } from '@/test/harness';
import '../wiki/index';

const room = '01M83XKGPWQM4Q44G9PSJ3S1HB';
const path = 'projects/' + room + '/prod-snapshots-and-tasks';
const section = '检查清单';
const base = {status:'active', loading:'resident', summary:'', review_after:null, locked_sections:[], commit_sha:'abcdef1234', backlinks:[], links:[]};
const target = {...base, page_id:'snapshots', path:path + '.md', title:'生产快照与任务', body:'## ' + section};
const source = {...base, page_id:'start', path:'start.md', title:'交接笔记',
  body:['[[snapshots]]', '[[' + path + ']]', '[[/' + path + '.md#' + section + ']]',
    '[[snapshots#检查清单|自定义名]]', '[[snapshots|snapshots]]', '[[' + path + '-old]]'].join('、'),
  links:[path, path + '-old'], backlinks:[path + '.md']};

test.each(['global', 'agent', 'historical'])('%s reader resolves titles, aliases, missing links and section navigation', async mode => {
  const agent = mode === 'agent';
  const frozen = mode === 'historical';
  const commit = frozen ? 'aaabbbcc' : base.commit_sha;
  const pages = [source, frozen ? {...target, title:'后来的标题'} : target];
  const vault = {id:'team', name:'资料库', effective_commit:base.commit_sha, resident:pages, on_demand_pages:[],
    effective_path_prefixes:[], write_path_prefixes:[]};
  const url = agent ? '/agents/' + room + '/wiki' : '/wiki';
  const {user} = open('#' + url + '?vault=team&page=start' + (frozen ? '&commit=' + commit : ''), call => {
    const projects = [{id:room, name:'TY-cluster', leads:[], sources:[]}];
    if (call.path === '/api/projects') return {projects};
    if (call.path === '/api/wiki') return {vaults:[vault], projects};
    if (call.path.endsWith('/collaboration')) return {wiki_vaults:[vault]};
    if (call.path.endsWith('/pages')) return {pages};
    if (call.path.includes('/page?')) {
      const params = new URL(call.path,'http://localhost').searchParams;
      if (agent) expect(params.get('project_id')).toBe(room);
      if (frozen || agent) expect(params.get('commit')).toBe(commit);
      const id = params.get('page_id');
      if (id === 'start') return source;
      if (id === target.page_id || id === target.path) return target;
      throw refusal('此版本没有该页',404);
    }
  });
  const article = within(await screen.findByRole('article'));
  expect(await article.findAllByRole('link',{name:target.title})).toHaveLength(2);
  const anchored = await article.findByRole('link',{name:target.title + ' · ' + section});
  const alias = article.getByRole('link',{name:'自定义名'});
  expect(alias.getAttribute('href')).toBe(anchored.getAttribute('href'));
  expect(article.getByRole('link',{name:'snapshots'})).toBeVisible();
  expect(article.getByText('TY-cluster / prod-snapshots-and-tasks-old').closest('a')).toBeNull();
  expect(screen.getByRole('article')).not.toHaveTextContent(room);
  const rail = within(screen.getByRole('complementary', {name:'页面信息'}));
  expect(await rail.findAllByRole('link',{name:target.title})).toHaveLength(2);
  await user.click(anchored);
  expect(await screen.findByRole('heading',{name:section})).toHaveFocus();
});
