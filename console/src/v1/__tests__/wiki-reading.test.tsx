// A Wiki outline must open the exact rendered heading at the selected revision, including repeated titles.
import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open } from '@/test/harness';

test('outline links keep the requested page and commit, skip code fences, and resolve duplicate formatted headings', async () => {
  const commit = 'abcdef123456';
  const page = {
    page_id: 'sample', path: 'sample.md', title: '规范', status: 'active', loading: 'on_demand', commit_sha: commit,
    owner: 'human', scope: 'global', links: [], backlinks: [], locked_sections: [],
    body: '# 规范\n\n## 同名 `命令`\n\n~~~\n## 代码示例\n~~~\n\n同名 **命令**\n----------\n\n正文。',
  };
  const { user } = open('#/wiki?vault=team&page=sample&commit=' + commit, call => {
    if (call.path === '/api/wiki') return { vaults: [{ id: 'team', name: '团队资料', is_default: true }], projects: [] };
    if (call.path === '/api/wiki/vaults/team/pages') return { pages: [page] };
    if (call.path.startsWith('/api/wiki/vaults/team/page?')) return page;
  });
  const toc = await screen.findByRole('navigation', { name: '页面大纲目录' });
  const links = within(toc).getAllByRole('link', { name: '同名 命令' });
  const headings = screen.getAllByRole('heading', { name: '同名 命令' });
  expect(links).toHaveLength(2);
  expect(within(toc).queryByText('代码示例')).toBeNull();
  expect(headings[0].id).not.toBe(headings[1].id);
  for (const [index, link] of links.entries()) {
    expect(link.getAttribute('href')).toBe('#/wiki?vault=team&page=sample&commit=' + commit + '#' + headings[index].id);
  }
  await user.click(links[1]);
  expect(window.location.hash).toContain('commit=' + commit + '#' + headings[1].id);
  expect(headings[1]).toHaveFocus();
});
