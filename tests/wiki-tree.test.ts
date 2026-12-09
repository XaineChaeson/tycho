// Guard against counting nested or retired pages twice and exposing room paths in the grant picker.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wikiTree } from '../service/wiki-tree.ts';

test('tree counts direct and descendant pages separately and bounds title samples', () => {
  const page = (path: string, status = 'active', loading = 'on_demand') => ({ path, title: path, status, loading });
  const vault = { id: 'v', name: '库', published_commit: null };
  const empty = wikiTree(vault, []);
  assert.deepEqual(empty.shared_tree, []);
  assert.equal(empty.total_active_pages, 0);
  const tree = wikiTree(vault, [page('index.md'), page('env/root.md'), page('env/n/x.md', 'active', 'resident'),
    ...Array.from({length: 6}, (_, i) => page('env/n/' + i + '.md')), page('env/gone.md', 'deprecated'),
    page('projects/room/secret.md'), page('projects/readme.md')]);
  assert.equal(tree.total_active_pages, 11);
  assert.equal(tree.deprecated_count, 1);
  const env = tree.shared_tree.find(n => n.prefix === 'env/')!;
  assert.deepEqual([env.depth, env.direct_pages, env.total_pages, env.resident_pages, env.sample_titles.length], [0, 1, 8, 1, 5]);
  const nested = env.children.find(n => n.prefix === 'env/n/')!;
  assert.deepEqual([nested.depth, nested.direct_pages, nested.active_count, nested.resident_count], [1, 7, 7, 1]);
  assert.deepEqual(env.pages.map(p => p.path), ['env/root.md']);
  assert.equal(tree.shared_tree.find(n => n.prefix === 'index.md')!.kind, 'file');
  assert.equal(tree.private_rooms_summary.room_count, 1);
  assert.ok(!JSON.stringify(tree).includes('secret.md'));
});
