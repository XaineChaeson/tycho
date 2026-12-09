// Aggregate the published page index without reading any page bodies.
import { wikiPathRoom } from '../shared/wiki.ts';

type Page = { path: string; title: string; loading?: string | undefined; status: string };
type Summary = { path: string; title: string; loading: string };
interface TreeNode {
  prefix: string;
  name: string;
  kind: 'dir' | 'file';
  depth: number;
  is_private_room: false;
  direct_pages: number;
  total_pages: number;
  active_count: number;
  resident_pages: number;
  resident_count: number;
  sample_titles: string[];
  pages: Summary[];
  children: TreeNode[];
}

export function wikiTree(vault: { id: string; name: string; published_commit: string | null }, pages: readonly Page[]) {
  const shared_tree: TreeNode[] = [];
  const directories = new Map<string, TreeNode>();
  const rooms = new Set<string>();
  let privatePages = 0;
  let total = 0;
  let deprecated = 0;
  for (const page of pages) {
    if (page.status === 'deprecated') {
      deprecated++;
      continue;
    }
    total++;
    const room = wikiPathRoom(page.path);
    if (room !== null) {
      rooms.add(room);
      privatePages++;
      continue;
    }
    const segments = page.path.split('/');
    let children = shared_tree;
    let prefix = '';
    let parent: TreeNode | undefined;
    const summary = { path: page.path, title: page.title, loading: page.loading ?? 'on_demand' };
    for (const [depth, name] of segments.entries()) {
      const file = depth === segments.length - 1;
      prefix += name + (file ? '' : '/');
      let node = directories.get(prefix);
      if (!node) {
        node = { prefix, name, depth, kind: file ? 'file' : 'dir', is_private_room: false, direct_pages: 0,
          total_pages: 0, resident_pages: 0, active_count: 0, resident_count: 0, sample_titles: [], pages: [], children: [] };
        children.push(node);
        if (!file) directories.set(prefix, node);
      }
      node.active_count = ++node.total_pages;
      if (summary.loading === 'resident') node.resident_count = ++node.resident_pages;
      if (node.sample_titles.length < 5) node.sample_titles.push(page.title);
      if (file) {
        node.pages.push(summary);
        node.direct_pages++;
        if (parent) {
          parent.direct_pages++;
          parent.pages.push(summary);
        }
      }
      parent = node;
      children = node.children;
    }
  }
  return { vault_id: vault.id, vault_name: vault.name, head_commit: vault.published_commit,
    total_active_pages: total, deprecated_count: deprecated, shared_tree,
    private_rooms_summary: { room_count: rooms.size, total_pages: privatePages,
      description: '每个智能体默认自动读写自身私有房间。授权目录树只列出共享页面。' } };
}
