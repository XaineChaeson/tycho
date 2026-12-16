// Guards the projection's own budget, code-point section boundaries, exact copy, and machine-specific executor queries.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open } from '@/test/harness';

const project = 'context-lab';
const raw = '规则🌙\n交接笔记';
const perspectives = (machine: string | null, executor: string | null) => ({
  role: machine ? 'worker' : 'lead', machine_id: machine, machine_label: machine ? '研究机' : null,
  placement: machine ? 'machine' : 'host', executor, available_machines: [{ id: 'desk', label: '研究机', connected: true }],
  available_executors: [{ id: 'codex', installed: true }, { id: 'gemini', installed: null }],
});
const fixture = (worker: boolean, executor: string | null) => {
  const layers = [
    { kind: 'charter', label: '身份与职责', preview_text: '规则🌙\n', chars: 4, bytes: 11, pct: 47.8, items: [] },
    { kind: 'resident_wiki', label: '常驻 Wiki 正文', preview_text: '交接笔记', chars: 4, bytes: 12, pct: 52.2,
      items: [{ path: 'env/notes.md', vault_id: 'team', title: '值班记录', commit: 'aa123456', mode: 'resident', chars: 4, body: '交接笔记' }] },
    { kind: 'skills', label: '适用技能', preview_text: '', chars: 0, bytes: 0, pct: 0, items: worker
      ? [{ slug: 'review', name: '复核手册', exposure: 'round_snapshot', effective_mode: 'snapshot_file', source_name: '技能仓库', snapshot_bytes: 343 }] : [] },
  ];
  return { project: {name:'研究助手'}, role: worker ? 'worker' : 'router', perspective: perspectives(worker ? 'desk' : null, executor ?? 'codex'),
    delivery: worker ? {wiki_mcp_planned:false, wiki_snapshot_files:1} : {cold_bytes:23, unchanged_resume_bytes:0, deferred_pages:12},
    budget: { total_chars: 8, total_bytes: 23, budget_bytes: 512, budgeted_bytes: 12, est_tokens: 8, used_ratio: 12 / 512 },
    layers, assembled_prompt_preview: raw, sections: [
      { kind: 'charter', label: '身份与职责', start_char: 0, end_char: 4 },
      { kind: 'resident_wiki', label: '常驻 Wiki 正文', start_char: 4, end_char: 8 },
    ], limit_label: 'router.materialKb', diagnostics: [], native_sync: [], text: '旧版片段' };
};

test('reads real layer sizes, retains Unicode boundaries, copies only the exact assembled input and selects a worker executor', async () => {
  const { user, reads } = open('#/agents/' + project + '/wiki', call => {
    if (call.path === '/api/projects') return { projects: [{ id: project, name: '研究助手', leads: [], sources: [], logins: [], machines: [] }] };
    if (call.path.endsWith('/collaboration')) return { wiki_vaults: [], machines: [] };
    if (call.path.includes('/context-preview?')) {
      const q = new URL(call.path, 'http://localhost').searchParams;
      return fixture(q.get('role') === 'worker', q.get('executor'));
    }
    return undefined;
  });
  const reader = await screen.findByRole('button', {name: '完整组装 Prompt 原文'});
  expect(screen.getByRole('link', {name: '值班记录'})).toHaveAttribute('href', expect.stringContaining('commit=aa123456'));
  expect(screen.getByText(/12 页按需读取/)).toBeInTheDocument();
  await user.click(reader);
  const sheet = await screen.findByRole('dialog', {name: '完整组装 Prompt 原文'});
  expect(within(sheet).getByText('规则🌙')).toBeInTheDocument();
  await user.type(within(sheet).getByRole('searchbox', {name: '搜索原文'}), '交接');
  expect(sheet.querySelector('mark')?.textContent).toBe('交接');
  await user.click(within(sheet).getByRole('button', {name: /复制原文/}));
  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(raw));
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('button', {name:'Worker'}));
  const select = await screen.findByRole('combobox', {name: '执行器'});
  await user.selectOptions(select, 'gemini');
  await waitFor(() => expect(reads.some(p => p.includes('role=worker') && p.includes('executor=gemini'))).toBe(true));
  expect(await screen.findByText(/未安排 Wiki 工具/)).toBeInTheDocument();
  expect(await screen.findByText('复核手册')).toBeInTheDocument();
  expect(screen.getByText(/343 B/)).toBeInTheDocument();
});
