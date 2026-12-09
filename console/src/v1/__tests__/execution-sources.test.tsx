// Neither a pending/failed task listing nor a pending/failed history page can prove execution is empty.
import { screen, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { deferred, open, refusal } from '@/test/harness';

for (const scope of ['dispatch','agents/p1/work']) {
  for (const blocked of ['history','tasks']) {
    test(scope+' waits for '+blocked+' and keeps a 503 distinct from an empty ledger', async () => {
      const response = deferred();
      const {reads,waiting} = open('#/'+scope+'?view=timeline&window=all',({path}) => {
        if (path === '/api/projects') return {projects:[{id:'p1',name:'研究',sources:[],leads:[]}]};
        if (path === '/api/tasks?top=1') return blocked === 'tasks' ? response.promise : {tasks:[],children:[]};
        if (path.startsWith('/api/tasks/ended?')) return blocked === 'history' ? response.promise : {works:[],children:[],next:null,total:0};
      });
      await waitFor(() => expect(reads.some(p => p.startsWith('/api/tasks/ended?')) && reads.includes('/api/tasks?top=1')).toBe(true));
      expect(waiting()).toBeGreaterThan(0);
      expect(screen.queryByText('尚无执行记录')).toBeNull();
      response.reject(refusal('暂时无法读取轮次',503));
      await screen.findByText(/暂时无法读取轮次/);
      expect(screen.queryByText('尚无执行记录')).toBeNull();
      expect(reads.some(p => p.endsWith('/triggers'))).toBe(false);
    });
  }
}
