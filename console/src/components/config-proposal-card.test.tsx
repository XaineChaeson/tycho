// Config proposal cards must present structured Before -> After diffs without raw JSON dumps
// or bare 26-char ULIDs, and settled proposals must collapse into compact read-only summary cards.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import type { ConfigProposalRecord } from '@/lib/types';
import { parseProposalDiff } from './config-proposal-diff';
import { ConfigProposalCard } from './config-proposal-card';

const BARE_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

function makeProposal(patch: Partial<ConfigProposalRecord> = {}): ConfigProposalRecord {
  return {
    id: '01M99PROP00000000000000001',
    created_at: '2026-12-09T08:00:00Z',
    scope: 'global',
    project_id: '01M99PROJ00000000000000001',
    project_name: '发布值班',
    proposer: 'router',
    reason: '近 24 小时排队峰值增加，建议提高单机最大并行会话数以缩短等待。',
    status: 'pending',
    summary: '调整全局参数「单机最大并行会话数」',
    before_text: '4 并行/机',
    after_text: '8 并行/机',
    decided_at: null,
    decided_by: null,
    decision_note: null,
    ...patch,
  };
}

describe('parseProposalDiff', () => {
  test('parses dispatch priority slots (P1 / P2 / off) into structured lane rows', () => {
    const rows = parseProposalDiff(makeProposal({
      summary: '调整全局「standard」档位派发槽位',
      before_text: 'P1:[主力 Codex, 主力 Claude] · P2:[备用 Gemini] · 停用:[旧账号]',
      after_text: 'P1:[主力 Claude, 主力 Codex] · P2:[备用 Gemini, 夜间池]',
    }));
    expect(rows.map((r) => ({ key: r.labelKey, before: r.before, after: r.after, changed: r.changed }))).toEqual([
      { key: 'wave2e.card.diffSlotP1', before: '主力 Codex, 主力 Claude', after: '主力 Claude, 主力 Codex', changed: true },
      { key: 'wave2e.card.diffSlotP2', before: '备用 Gemini', after: '备用 Gemini, 夜间池', changed: true },
      { key: 'wave2e.card.diffSlotOff', before: '旧账号', after: '', changed: true },
    ]);
  });

  test('parses project router binding into separate account and tier diff rows', () => {
    const rows = parseProposalDiff(makeProposal({
      scope: 'project',
      summary: '调整项目「发布值班」的负责人绑定',
      before_text: '主力 Claude (standard)',
      after_text: '主力 Codex (light)',
    }));
    expect(rows.map((r) => ({ key: r.labelKey, before: r.before, after: r.after }))).toEqual([
      { key: 'wave2e.card.diffRouterAccount', before: '主力 Claude', after: '主力 Codex' },
      { key: 'wave2e.card.diffRouterTier', before: 'standard', after: 'light' },
    ]);
  });

  test('parses JSON objects key-by-key instead of dumping raw JSON', () => {
    const rows = parseProposalDiff(makeProposal({
      summary: '调整批量运行参数',
      before_text: JSON.stringify({ maxRunsPerMachine: 4, idleTimeoutMin: 15 }),
      after_text: JSON.stringify({ maxRunsPerMachine: 8, idleTimeoutMin: 15 }),
    }));
    expect(rows).toEqual([
      expect.objectContaining({ label: 'maxRunsPerMachine', before: '4', after: '8', changed: true }),
    ]);
  });

  test('scrubs bare 26-char ULIDs from summary, values, and project machines diff', () => {
    const rows = parseProposalDiff(makeProposal({
      scope: 'project',
      summary: '加入项目「发布值班」的机器「01M99MAC000000000000000099」',
      before_text: 'XaineMBPM5.local',
      after_text: 'XaineMBPM5.local、01M99MAC000000000000000099',
    }));
    expect(rows[0]!.labelKey).toBe('wave2e.card.diffMachinesField');
    expect(rows[0]!.after).not.toMatch(BARE_ULID_RE);
    expect(rows[0]!.after).toContain('#0099');
  });
});

describe('ConfigProposalCard', () => {
  test('renders structured Before -> After diff, reason, scope note, and zero bare ULIDs for pending proposals', async () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <ConfigProposalCard
        proposal={makeProposal({
          summary: '调整全局参数「单机最大并行会话数」01M99MAC000000000000000077',
          reason: '针对节点 01M99MAC000000000000000077 排队增长做扩容。',
        })}
        onApprove={onApprove}
        onReject={onReject}
      />,
    );

    expect(container.textContent).not.toMatch(BARE_ULID_RE);
    expect(container.textContent).not.toContain('项目');
    expect(screen.getByText('单机最大并行会话数')).toBeVisible();
    expect(screen.getByText('4 并行/机')).toBeVisible();
    expect(screen.getByText('8 并行/机')).toBeVisible();
    expect(screen.getByText(/排队增长做扩容/)).toBeVisible();
    expect(screen.getByText(/全局生效/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: '批准并生效' }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '拒绝' }));
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  test.each([
    { diff: [{ field: 'tier', label: '档位', before: 'light', after: 'standard' }], preview: '优先选择 node_a' },
    { diff: [], preview: '轻量 → node_b' },
  ])('settled preview renders plain text: $preview', ({diff, preview}) => {
    const {container} = render(<ConfigProposalCard proposal={makeProposal({
      status: 'applied', diff, reason: '**优先选择** `node_a`',
      before_text: '**轻量**', after_text: '`node_b`',
    })}/>);
    expect(container.querySelector('.action-disclosure-excerpt')).toHaveTextContent(preview);
  });

  test('settled proposal card defaults to a compact collapsible summary with zero active decision buttons', async () => {
    const user = userEvent.setup();
    const onRevert = vi.fn();
    const { container } = render(
      <ConfigProposalCard
        proposal={makeProposal({
          status: 'applied',
          decided_at: '2026-12-09T09:15:00Z',
          decision_note: '核对无误后放行',
        })}
        onRevert={onRevert}
      />,
    );

    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
    expect(screen.getByText('已批准生效')).toBeVisible();
    expect(screen.queryByRole('button', { name: '批准并生效' })).toBeNull();
    expect(screen.queryByRole('button', { name: '拒绝' })).toBeNull();

    // Expanding reveals the full structured diff, decision note, and optional revert action.
    await user.click(container.querySelector('summary')!);
    expect(details).toHaveAttribute('open');
    const panel = within(details!);
    expect(panel.getByText('核对无误后放行')).toBeVisible();
    expect(panel.getByText(/已生效，可随时一键回滚/)).toBeVisible();
    expect(panel.queryByText(/批准后即时生效/)).toBeNull();
    await user.click(panel.getByRole('button', { name: '一键回滚' }));
    expect(onRevert).toHaveBeenCalledTimes(1);
  });

  test('applied proposal card without revert capability omits misleading one-click revert copy', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ConfigProposalCard
        proposal={makeProposal({
          status: 'applied',
          decided_at: '2026-12-09T09:15:00Z',
          decided_by: 'owner',
        })}
      />,
    );
    const details = container.querySelector('details')!;
    await user.click(container.querySelector('summary')!);
    const panel = within(details);
    expect(panel.getByText(/变更已生效/)).toBeVisible();
    expect(panel.queryByText(/一键回滚/)).toBeNull();
    expect(panel.queryByText(/批准后即时生效/)).toBeNull();
  });

  test('manually rejected proposal card shows 已拒绝 and never shows apply or revert copy', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ConfigProposalCard
        proposal={makeProposal({
          status: 'rejected',
          decided_by: 'console',
          decided_at: '2026-12-09T09:15:00Z',
          decision_note: '暂不调整并发上限',
        })}
      />,
    );
    expect(screen.getByText('已拒绝')).toBeVisible();
    expect(screen.queryByText('已失效')).toBeNull();
    const details = container.querySelector('details')!;
    expect(details).not.toHaveAttribute('open');
    await user.click(container.querySelector('summary')!);
    const panel = within(details);
    expect(panel.getByText('暂不调整并发上限')).toBeVisible();
    expect(panel.queryByText(/即时生效/)).toBeNull();
    expect(panel.queryByText(/一键回滚/)).toBeNull();
    expect(panel.queryByRole('button')).toBeNull();
    expect(panel.queryByRole('textbox')).toBeNull();
  });

  test('system auto-expired proposal card shows neutral 已失效 badge and expired copy without 已拒绝 or revert copy', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ConfigProposalCard
        proposal={makeProposal({
          status: 'rejected',
          decided_by: 'system',
          decided_at: '2026-12-09T09:20:00Z',
          decision_note: '配置已有更新，本提案已过时自动关闭',
        })}
      />,
    );
    expect(screen.getByText('已失效')).toBeVisible();
    expect(screen.queryByText('已拒绝')).toBeNull();
    const details = container.querySelector('details')!;
    expect(details).not.toHaveAttribute('open');
    await user.click(container.querySelector('summary')!);
    const panel = within(details);
    expect(panel.getByText('配置已变更，提案已失效')).toBeVisible();
    expect(panel.queryByText(/即时生效/)).toBeNull();
    expect(panel.queryByText(/一键回滚/)).toBeNull();
    expect(panel.queryByRole('button')).toBeNull();
  });
});

test('a direct change exposes its authoritative diff and undo only when reversible', async () => {
  const user = userEvent.setup();
  const undo = vi.fn();
  const proposal = makeProposal({ status: 'direct_applied', risk_level: 'L0', rollback_mode: 'snapshot',
    diff: [{ field: 'limit', label: '并行上限', before: 4, after: 8 }] });
  const view = render(<ConfigProposalCard proposal={proposal} onRevert={undo}/>);
  expect(screen.getByText('L0')).toBeVisible();
  await user.click(view.container.querySelector('summary')!);
  expect(screen.getByText('并行上限')).toBeVisible();
  await user.click(screen.getByRole('button'));
  expect(undo).toHaveBeenCalledOnce();
  view.rerender(<ConfigProposalCard proposal={{...proposal, rollback_mode:'none'}} onRevert={undo}/>);
  expect(screen.queryByRole('button')).toBeNull();
});
