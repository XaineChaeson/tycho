// Guards the revision boundary between the authorized directory and links in a frozen page.
import { test } from 'vitest';
import { screen } from '@testing-library/react';
import { open, refusal } from '@/test/harness';

test('frozen agent links use their own commit, while a current directory selection uses the authorized revision', async () => {
  const agent = 'agent-a';
  const then = 'bbcccccc';
  const now = 'aabbccdd';
  const entry = {path:'env/live.md',page_id:'live',title:'今天新建的页面',status:'active',summary:'新的内容',loading:'resident',review_after:null};
  const {user} = open('#/agents/' + agent + '/wiki?vault=team&page=old&commit=' + then, call => {
    if (call.path === '/api/projects') return {projects:[{id:agent,name:'值班助手',leads:[],sources:[]}]};
    if (call.path.endsWith('/collaboration')) return {wiki_vaults:[{id:'team',name:'记忆库',effective_commit:now,resident:[entry],on_demand_pages:[],effective_path_prefixes:[],write_path_prefixes:[]}]};
    if (call.path.startsWith('/api/wiki/vaults/team/page?')) {
      const q = new URL(call.path,'http://localhost').searchParams;
      const id = q.get('page_id');
      const rev = q.get('commit');
      const base = {...entry,body:'正文', path:'env/' + id + '.md', page_id:id, commit_sha:rev, backlinks:[], links:[], locked_sections:[]};
      if (rev === now && id === 'live') return base;
      if (rev === then && id === 'old') return {...base,title:'历史笔记',body:'[[removed|当时的引用]]',links:['removed']};
      if (rev === then && id === 'removed') return {...base,title:'已归档文章'};
      throw refusal('此版本没有该页',404);
    }
    return undefined;
  });
  await screen.findByRole('heading', {name:'历史笔记'});
  await user.click(screen.getByRole('link', {name:'当时的引用'}));
  await screen.findByRole('heading', {name:'已归档文章'});
  await user.click(screen.getByRole('button', {name:/今天新建的页面/}));
  await screen.findByRole('heading', {name:'今天新建的页面'});
});
