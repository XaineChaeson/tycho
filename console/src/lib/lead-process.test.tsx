// Guards unified Harness public process projection and UI across Worker and Local/Remote Leads:
// canonical ordering (A -> Read -> progress -> api_retry -> B -> Read ok -> C -> F), standalone
// progress without fabricating tools, usage/quota not splitting consecutive text, stable disclosure
// ids across ToolLine <-> ToolGroup transitions for concurrent same-name tools, out-of-order seq
// gap detection & REST catch-up, on-demand native result loading, auth revocation cache clearing,
// and honest history_missing notice without duplicating final reply F.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { LeadProcessEvent, LeadProcessResultRead, LeadProcessSnapshot } from '@shared/lead-process.ts';
import { clearDisclosureMemory } from '@/components/bits';
import { RouterTrajectory } from '@/components/router-trajectory';
import { SiteRows } from '@/components/run-site';
import { I18nProvider } from '@/lib/i18n';
import { RouterActivity } from '@/v1/chat/router-activity';
import {
  activeSiteStatus,
  appendSequencedLeadStep,
  mergeLeadProcessSnapshot,
  projectLeadProcessSite,
} from './lead-process.ts';
import { projectSite } from './timeline.ts';
import type { NormalizedEvent } from './types.ts';

afterEach(() => {
  vi.restoreAllMocks();
  clearDisclosureMemory();
});

function canonicalEvents(): NormalizedEvent[] {
  return [
    { kind: 'text', text: '公开片段 A' },
    { kind: 'tool.start', id: 'tu_read_1', category: 'read', name: 'Read', title: 'synthetic/demo.txt', input: '{"file_path":"synthetic/demo.txt"}', paths: ['synthetic/demo.txt'] },
    { kind: 'tool.progress', id: 'tu_read_1', name: 'Read', text: '读取合成样本', elapsedSeconds: 1.5 },
    { kind: 'diagnostic', level: 'recovering', message: 'overloaded', attempt: 2, maxRetries: 3 },
    { kind: 'text', text: '公开片段 B' },
    { kind: 'tool.end', id: 'tu_read_1', isError: false },
    { kind: 'text', text: '公开片段 C' },
  ];
}

function wrapUi(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider>
        <MemoryRouter>{node}</MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('unified Harness public process projection', () => {
  test('Worker and Lead produce the exact same row order for the canonical sequence and never duplicate F', () => {
    const raw = canonicalEvents();
    const workerSite = projectSite(raw, true);
    const leadItems: LeadProcessEvent[] = raw.map((event, seq) => ({
      seq,
      event,
      source: 'native',
      ...(event.kind === 'tool.end' ? { has_output: true as const, output_bytes: 24 } : {}),
    }));
    const leadDistinctFinal = projectLeadProcessSite(leadItems, { ended: true, finalReplyText: '单独终稿 F' });
    expect(workerSite.rows.map((r) => r.kind)).toEqual(['text', 'tool', 'text', 'text']);
    expect(leadDistinctFinal.rows.map((r) => r.kind)).toEqual(['text', 'tool', 'text', 'text']);
    expect((leadDistinctFinal.rows[0] as { text: string }).text).toBe('公开片段 A');
    expect((leadDistinctFinal.rows[2] as { text: string }).text).toBe('公开片段 B');
    expect((leadDistinctFinal.rows[3] as { text: string }).text).toBe('公开片段 C');
    expect(leadDistinctFinal.diagnostics).toEqual([{ level: 'recovering', message: 'overloaded', count: 1 }]);
    expect((leadDistinctFinal.rows[1] as { hasOutput?: boolean }).hasOutput).toBe(true);

    // When final reply F equals trailing C, suppress the duplicate trailing text row.
    const leadSameFinal = projectLeadProcessSite(leadItems, { ended: true, finalReplyText: '公开片段 C' });
    expect(leadSameFinal.rows.map((r) => r.kind)).toEqual(['text', 'tool', 'text']);
  });

  test('standalone tool.progress renders honestly without fabricating a tool and binds cleanly if late tool.start arrives', () => {
    const orphan = projectSite([
      { kind: 'tool.progress', text: '等待上游队列', elapsedSeconds: 2 },
    ], false);
    expect(orphan.calls).toBe(0);
    expect(orphan.rows).toEqual([{ kind: 'progress', text: '等待上游队列', elapsedSeconds: 2 }]);
    expect(activeSiteStatus(orphan).activeProgress?.text).toBe('等待上游队列');

    // Late tool.start with matching id absorbs the prior progress row without duplicating.
    const lateBound = projectSite([
      { kind: 'tool.progress', id: 'tu_late', name: 'Read', text: '准备中', elapsedSeconds: 1 },
      { kind: 'tool.start', id: 'tu_late', category: 'read', name: 'Read', title: 'synthetic/late.txt' },
    ], false);
    expect(lateBound.calls).toBe(1);
    expect(lateBound.rows).toHaveLength(1);
    expect(lateBound.rows[0]?.kind).toBe('tool');
    expect((lateBound.rows[0] as { progress?: { text?: string } }).progress?.text).toBe('准备中');
  });

  test('usage and quota frames never split consecutive text paragraphs', () => {
    const site = projectSite([
      { kind: 'text', text: '前半段' },
      { kind: 'usage', usage: [{ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }] },
      { kind: 'quota', window: '5h', used: 0.2, resetsAt: null },
      { kind: 'text', text: '后半段' },
    ], false);
    expect(site.rows).toEqual([{ kind: 'text', text: '前半段后半段' }]);
  });

  test('out-of-order seq sets hasGap and reconciles cleanly with REST snapshot without duplicates', () => {
    const scope = { message_id: 'm1', project_id: 'p1', lead_id: null };
    let st = appendSequencedLeadStep(undefined, 0, { ...scope, seq: 0, source: 'native', event: { kind: 'text', text: 'A' } });
    expect(st.hasGap).toBe(false);
    st = appendSequencedLeadStep(st, 0, { ...scope, seq: 2, source: 'native', event: { kind: 'text', text: 'B' } });
    expect(st.hasGap).toBe(true);
    // Duplicate frame is ignored
    st = appendSequencedLeadStep(st, 0, { ...scope, seq: 2, source: 'native', event: { kind: 'text', text: 'B' } });
    expect(st.sequenced).toHaveLength(2);

    const snap: LeadProcessSnapshot = {
      message_id: 'm1',
      turn_message_id: 'm1',
      available: true,
      persisted: false,
      first_seq: 0,
      next_seq: 3,
      dropped: 0,
      ended: false,
      final_reply_present: false,
      events: [
        { seq: 0, source: 'native', event: { kind: 'text', text: 'A' } },
        { seq: 1, source: 'native', event: { kind: 'tool.start', id: 'r1', category: 'read', name: 'Read', title: 'x.txt' } },
        { seq: 2, source: 'native', event: { kind: 'text', text: 'B' } },
      ],
    };
    const merged = mergeLeadProcessSnapshot(st, snap);
    expect(merged.events.map((e) => e.seq)).toEqual([0, 1, 2]);

    // Legacy unsequenced fallback deduplicates repeated tool.start counts by event id.
    const dup = { ...scope, event: { kind: 'tool.start' as const, id: 'dup-1', category: 'read' as const, name: 'Read', title: 'a.txt' } };
    let legacy = appendSequencedLeadStep(undefined, 0, dup);
    legacy = appendSequencedLeadStep(legacy, 0, dup);
    expect(legacy.count).toBe(1);
  });

  test('concurrent same-name Read tools preserve disclosure state across ToolLine -> ToolGroup transition', async () => {
    const user = userEvent.setup();
    const oneRead: NormalizedEvent[] = [
      { kind: 'tool.start', id: 'tu_r1', category: 'read', name: 'Read', title: 'synthetic/one.txt', input: '{"file_path":"synthetic/one.txt"}' },
    ];
    const { rerender } = wrapUi(<SiteRows site={projectSite(oneRead, false)} id="site-concurrent" />);
    const firstSummary = screen.getByText('synthetic/one.txt');
    await user.click(firstSummary);
    expect(firstSummary.closest('details')?.open).toBe(true);

    // Second concurrent Read arrives -> folds into ToolGroup, but first tool's disclosure id stays stable!
    const twoReads: NormalizedEvent[] = [
      ...oneRead,
      { kind: 'tool.start', id: 'tu_r2', category: 'read', name: 'Read', title: 'synthetic/two.txt', input: '{"file_path":"synthetic/two.txt"}' },
    ];
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <MemoryRouter>
            <SiteRows site={projectSite(twoReads, false)} id="site-concurrent" />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );
    const groupSummaryEl = document.querySelector('[data-group] > details > summary') as HTMLElement;
    await user.click(groupSummaryEl);
    const r1AfterGroup = screen.getByText('synthetic/one.txt').closest('details');
    expect(r1AfterGroup?.open).toBe(true);
  });

  test('RouterActivity shows retry status and RouterTrajectory loads native output on demand & reports history_missing / 403 revocation', async () => {
    const user = userEvent.setup();
    const scope = { message_id: 'm-live', project_id: 'p1', lead_id: null };
    const retryingState = appendSequencedLeadStep(undefined, 0, {
      ...scope,
      seq: 0,
      source: 'native',
      event: { kind: 'diagnostic', level: 'recovering', message: 'overloaded', attempt: 2, maxRetries: 3 },
    });
    let revokeOutputs = false;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/m-gap/process')) {
        const snap: LeadProcessSnapshot = {
          message_id: 'm-gap',
          turn_message_id: 'm-gap',
          available: true,
          persisted: false,
          first_seq: 0,
          next_seq: 2,
          dropped: 0,
          ended: false,
          final_reply_present: false,
          events: [
            { seq: 0, source: 'native', event: { kind: 'text', text: '缺帧补齐 A' } },
            { seq: 1, source: 'native', event: { kind: 'tool.start', id: 'tu_gap', category: 'read', name: 'Read', title: 'synthetic/gap.txt' } },
          ],
        };
        return new Response(JSON.stringify(snap), { status: 200 });
      }
      if (url.includes('/m-settled/trajectory')) {
        return new Response(JSON.stringify({ message_id: 'm-settled', turn_message_id: 'm-settled', exchanges: [], calls: [], next_call: null }), { status: 200 });
      }
      if (url.includes('/m-settled/process?call=tu_read_1')) {
        if (revokeOutputs) {
          return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
        }
        const body: LeadProcessResultRead = {
          message_id: 'm-settled',
          call_id: 'tu_read_1',
          source: 'native',
          available: true,
          output: { text: 'ON_DEMAND_SYNTHETIC_OUTPUT' },
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (url.includes('/m-settled/process')) {
        const snap: LeadProcessSnapshot = {
          message_id: 'm-settled',
          turn_message_id: 'm-settled',
          available: true,
          persisted: false,
          first_seq: 0,
          next_seq: 7,
          dropped: 0,
          ended: true,
          final_reply_present: true,
          events: canonicalEvents().map((event, seq) => ({
            seq,
            event,
            source: 'native',
            ...(event.kind === 'tool.end' ? { has_output: true as const, output_bytes: 26 } : {}),
          })),
        };
        return new Response(JSON.stringify(snap), { status: 200 });
      }
      if (url.includes('/m-legacy/trajectory')) {
        return new Response(JSON.stringify({ message_id: 'm-legacy', turn_message_id: 'm-legacy', exchanges: [], calls: [], next_call: null }), { status: 200 });
      }
      if (url.includes('/m-legacy/process')) {
        const snap: LeadProcessSnapshot = {
          message_id: 'm-legacy',
          turn_message_id: 'm-legacy',
          available: false,
          persisted: false,
          reason: 'history_missing',
          first_seq: 0,
          next_seq: 0,
          dropped: 0,
          ended: true,
          final_reply_present: true,
          events: [],
        };
        return new Response(JSON.stringify(snap), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
    });

    // 1. Live RouterActivity surfaces retry 2/3 and triggers /process catch-up when hasGap is true.
    const liveView = wrapUi(<RouterActivity messageId="m-live" steps={retryingState} count={0} since={null} />);
    expect(screen.getByRole('button', { name: /受阻重试中（2\/3）/ })).toBeInTheDocument();
    liveView.unmount();

    const gapScope = { message_id: 'm-gap', project_id: 'p1', lead_id: null };
    const gappedState = appendSequencedLeadStep(
      appendSequencedLeadStep(undefined, 0, { ...gapScope, seq: 0, source: 'native', event: { kind: 'text', text: '缺帧补齐 A' } }),
      0,
      { ...gapScope, seq: 2, source: 'native', event: { kind: 'text', text: '缺帧后' } },
    );
    expect(gappedState.hasGap).toBe(true);
    const gapView = wrapUi(<RouterActivity messageId="m-gap" steps={gappedState} count={0} since={null} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/messages/m-gap/process', expect.objectContaining({ cache: 'no-store' })));
    await waitFor(() => expect(screen.getByRole('button', { name: /synthetic\/gap\.txt/ })).toBeInTheDocument());
    gapView.unmount();

    // 2. Settled RouterTrajectory renders ordered process & loads native output only when expanded.
    const settledView = wrapUi(
      <RouterTrajectory
        messageId="m-settled"
        process={{ count: 7, tool_count: 1, available: true }}
        finalReplyText="单独终稿 F"
      />,
    );
    await user.click(screen.getByRole('button', { name: /执行 1 步/ }));
    await waitFor(() => expect(screen.getByText('公开片段 A')).toBeInTheDocument());
    expect(screen.getByText('公开片段 B')).toBeInTheDocument();
    expect(screen.getByText('公开片段 C')).toBeInTheDocument();
    expect(screen.queryByText('ON_DEMAND_SYNTHETIC_OUTPUT')).not.toBeInTheDocument();
    // Clicking Read tool fetches output on demand!
    await user.click(screen.getByText('synthetic/demo.txt'));
    await waitFor(() => expect(screen.getByText('ON_DEMAND_SYNTHETIC_OUTPUT')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith('/api/messages/m-settled/process?call=tu_read_1', expect.objectContaining({ cache: 'no-store' }));
    // Dismiss sheet via Escape keyboard interaction, then reopen with 403 revocation -> clears output & shows denial with no retry loop.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('公开片段 A')).not.toBeInTheDocument());
    revokeOutputs = true;
    const callCountBeforeRevoke = fetchMock.mock.calls.filter(([u]) => String(u).includes('call=tu_read_1')).length;
    await user.click(screen.getByRole('button', { name: /执行 1 步/ }));
    await waitFor(() => expect(screen.getByText(/当前会话无权读取该回合过程详情/)).toBeInTheDocument());
    expect(screen.queryByText('ON_DEMAND_SYNTHETIC_OUTPUT')).not.toBeInTheDocument();
    const callCountAfterRevoke = fetchMock.mock.calls.filter(([u]) => String(u).includes('call=tu_read_1')).length;
    expect(callCountAfterRevoke).toBe(callCountBeforeRevoke + 1);
    await user.keyboard('{Escape}');
    settledView.unmount();

    // 3. Legacy turn without persisted process shows honest notice without fabricating events.
    const legacyView = wrapUi(
      <RouterTrajectory
        messageId="m-legacy"
        steps={{ count: 1, started_at: null, finished_at: null }}
        finalReplyText="旧终稿"
      />,
    );
    await user.click(screen.getByRole('button', { name: /执行 1 步/ }));
    await waitFor(() => expect(screen.getByText(/未持久化或已清理/)).toBeInTheDocument());
    legacyView.unmount();
  });

  test('WP1 attempt_seq boundary resets stream, coalesces text_delta in place, polls incrementally with ?after&attempt, and purges cached live steps & headline on 403 revocation', async () => {
    // 1. Pure stream reducer: attempt_seq jump resets ring cleanly & drops stale older attempt frames; coalesced text updates in place.
    const scope = { message_id: 'm-att', project_id: 'p1', lead_id: null };
    let state = appendSequencedLeadStep(undefined, 0, {
      ...scope,
      seq: 0,
      attempt_seq: 1,
      source: 'native',
      event: { kind: 'tool.start', id: 'old_t1', category: 'read', name: 'Read', title: 'old/attempt1.txt' },
    });
    expect(state.attemptSeq).toBe(1);
    // Advance to attempt 2 -> old_t1 must be completely purged!
    state = appendSequencedLeadStep(state, 1, {
      ...scope,
      seq: 0,
      attempt_seq: 2,
      source: 'native',
      event: { kind: 'tool.start', id: 'new_t2', category: 'read', name: 'Read', title: 'new/attempt2.txt' },
    });
    expect(state.attemptSeq).toBe(2);
    expect(state.sequenced.map((x) => x.event.kind === 'tool.start' ? x.event.id : '')).toEqual(['new_t2']);
    // Late stale frame from attempt 1 must be ignored.
    const afterStale = appendSequencedLeadStep(state, 1, {
      ...scope,
      seq: 1,
      attempt_seq: 1,
      source: 'native',
      event: { kind: 'tool.end', id: 'old_t1', isError: false },
    });
    expect(afterStale).toBe(state);
    // Coalesced text_delta updates the same seq in place without shifting sequence numbers.
    state = appendSequencedLeadStep(state, 1, {
      ...scope,
      seq: 1,
      attempt_seq: 2,
      source: 'native',
      event: { kind: 'text', text: 'chunk-0' },
    });
    state = appendSequencedLeadStep(state, 1, {
      ...scope,
      seq: 1,
      attempt_seq: 2,
      coalesced: true,
      source: 'native',
      event: { kind: 'text', text: 'chunk-0 chunk-1' },
    });
    expect(state.sequenced).toHaveLength(2);
    expect(state.sequenced[1]?.event).toEqual({ kind: 'text', text: 'chunk-0 chunk-1' });
    expect(state.hasGap).toBe(false);

    // 2. Revocation cache purge: 403 on live /process invokes onRevoked AND masks collapsed headline (never leaking cached tool title).
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/messages/m-revoke/process')) {
        return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
      }
      return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
    });

    const user = userEvent.setup();
    let revokedCalls = 0;
    const liveWithTool = appendSequencedLeadStep(undefined, 0, {
      message_id: 'm-revoke',
      project_id: 'p1',
      lead_id: null,
      seq: 0,
      attempt_seq: 1,
      source: 'native',
      event: { kind: 'tool.start', id: 'secret_t', category: 'read', name: 'Read', title: 'secret/private-file.md' },
    });
    const view = wrapUi(
      <RouterActivity
        messageId="m-revoke"
        steps={liveWithTool}
        count={1}
        since={null}
        onRevoked={() => { revokedCalls += 1; }}
      />,
    );
    // Before expanding, cached tool title is visible.
    expect(screen.getByRole('button', { name: /secret\/private-file\.md/ })).toBeInTheDocument();
    // Expand -> 403 arrives -> onRevoked fires and both drawer AND collapsed button stop showing secret/private-file.md!
    await user.click(screen.getByRole('button', { name: /secret\/private-file\.md/ }));
    await waitFor(() => expect(screen.getByText(/当前会话无权读取该回合过程详情/)).toBeInTheDocument());
    expect(revokedCalls).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/secret\/private-file\.md/)).not.toBeInTheDocument();
    // Collapse -> headline MUST remain masked ("当前无权查看执行过程"), NEVER resurrecting cached tool title!
    await user.click(screen.getByRole('button', { name: /当前无权查看执行过程/ }));
    expect(screen.queryByText(/secret\/private-file\.md/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /当前无权查看执行过程/ })).toBeInTheDocument();
    view.unmount();

    // 3. Incremental ?after=<last_seq>&attempt=<attempt_seq> cursor merges delta cleanly on live poll.
    fetchMock.mockReset();
    let pollCalls = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/messages/m-inc/trajectory')) {
        return new Response(JSON.stringify({ message_id: 'm-inc', turn_message_id: 'm-inc', calls: [], exchanges: [], total: 0, next_cursor: null }), { status: 200 });
      }
      if (url.includes('/api/messages/m-inc/process')) {
        pollCalls += 1;
        if (pollCalls === 1) {
          const snap: LeadProcessSnapshot = {
            message_id: 'm-inc',
            turn_message_id: 'm-inc',
            available: true,
            persisted: false,
            attempt_seq: 2,
            first_seq: 0,
            next_seq: 1,
            last_seq: 0,
            dropped: 0,
            ended: false,
            final_reply_present: false,
            events: [{ seq: 0, attempt_seq: 2, source: 'native', event: { kind: 'text', text: '增量首段' } }],
          };
          return new Response(JSON.stringify(snap), { status: 200 });
        }
        const delta: LeadProcessSnapshot = {
          message_id: 'm-inc',
          turn_message_id: 'm-inc',
          available: true,
          persisted: false,
          attempt_seq: 2,
          first_seq: 0,
          next_seq: 2,
          last_seq: 1,
          dropped: 0,
          ended: true,
          final_reply_present: true,
          events: [{ seq: 1, attempt_seq: 2, source: 'native', event: { kind: 'text', text: '增量续段' } }],
        };
        return new Response(JSON.stringify(delta), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const incView = wrapUi(<RouterActivity messageId="m-inc" count={0} since={null} open />);
    await waitFor(() => expect(screen.getByText('增量首段')).toBeInTheDocument());
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/messages/m-inc/process?after=0&attempt=2'))).toBe(true), { timeout: 3000 });
    await waitFor(() => expect(screen.getByText(/增量首段.*增量续段/)).toBeInTheDocument());
    incView.unmount();
  });
});

test('a later tool retires the progress headline, and settled progress no longer looks live', () => {
  const site = projectSite([
    { kind: 'tool.progress', text: '先查日志' },
    { kind: 'tool.start', id: 'c1', category: 'run', name: 'Bash', title: 'git log' },
    { kind: 'tool.end', id: 'c1', isError: false },
  ], false);
  expect(activeSiteStatus(site).activeProgress).toBeUndefined();
  const view = wrapUi(<SiteRows site={site} id="history" ended />);
  const progress = view.container.querySelector('[data-progress]');
  expect(progress).toHaveTextContent('进度：先查日志');
  expect(progress).not.toHaveTextContent('进行中');
});
