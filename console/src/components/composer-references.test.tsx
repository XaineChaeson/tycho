import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect, useRef, useState } from 'react';
import { expect, test } from 'vitest';
import {
  ComposerReferenceMenu,
  ComposerReferenceTray,
  detectComposerReference,
  parseReferenceQuery,
  rankComposerReferences,
  type ComposerReferenceController,
  type ComposerReferenceMenuState,
} from '@/components/composer-references';
import {
  composerReferenceKey,
  MAX_MESSAGE_REFERENCES,
  type ComposerReference,
} from '@shared/composer-references.ts';
import { serve, type Handler } from '@/test/harness';
import type { ProjectFileSummary } from '@/lib/types';

const SKILL: ComposerReference = {
  kind: 'skill', id: 's1', slug: 'deploy-pipeline', title: 'Deploy pipeline', detail: '上线流程',
  origin: 'ledger', revision: 3, machine: null,
};
const SKILL_ZH: ComposerReference = {
  kind: 'skill', id: 'dir-release', slug: 'release-checklist', title: '发布检查清单', detail: '上线前核对',
  origin: 'directory', revision: null, machine: null,
};
const KNOWLEDGE: ComposerReference = {
  kind: 'knowledge', id: 'k1', revision: 2, title: '部署规范', detail: '上线时遵守',
  scope: 'project', loading: 'resident',
};
const KNOWLEDGE_NOTE: ComposerReference = {
  kind: 'knowledge', id: 'k2', revision: 1, title: 'Deploy notes', detail: 'deploy 备忘',
  scope: 'global', loading: 'on_demand',
};
const KNOWLEDGE_HANDBOOK: ComposerReference = {
  kind: 'knowledge', id: 'k3', revision: 1, title: '生产部署规范', detail: '',
  scope: 'project', loading: 'resident',
};
const WIKI: ComposerReference = {
  kind: 'wiki', vault_id: 'v1', vault: '工程 Wiki', page_id: 'w1', path: 'ops/deploy.md',
  title: '部署手册', detail: 'deploy runbook', commit: 'abc',
};
const TASK: ComposerReference = { kind: 'task', id: 't1', title: '部署到生产', state: 'running', detail: 't1' };
const TASK_TWO: ComposerReference = { kind: 'task', id: 't2', title: 'Refactor deploy script', state: 'waiting', detail: 't2' };
const MACHINE: ComposerReference = { kind: 'machine', id: 'm1', name: 'gpu-01', pool_id: 'pool-1', ephemeral: false, detail: '常驻' };
const POOL: ComposerReference = { kind: 'pool', id: 'pool-1', name: '弹性池', detail: '按需' };

const CATALOGUE = {
  project_id: 'p1',
  generated_at: '2026-11-05T00:00:00Z',
  skills: [SKILL, SKILL_ZH],
  knowledge: [KNOWLEDGE, KNOWLEDGE_NOTE, KNOWLEDGE_HANDBOOK],
  wiki_pages: [WIKI],
  tasks: [TASK, TASK_TWO],
  machines: [MACHINE],
  pools: [POOL],
};

// A second project's catalogue: it must never show while p1 is the project.
const OTHER_CATALOGUE = {
  project_id: 'p2',
  generated_at: '2026-11-05T00:00:00Z',
  skills: [{ ...SKILL, id: 'other-skill', title: '别的项目技能' }],
  knowledge: [], wiki_pages: [], tasks: [], machines: [], pools: [],
};

const FILE: ProjectFileSummary = {
  id: 'f1', project_id: 'p1', name: 'design-spec.md', mime: 'text/markdown', size: 2048,
  kind: 'doc', origin: 'owner', summary: null, message_id: null,
  created_at: '', updated_at: '', previewable: false, is_image: false,
};

const respond: Handler = (call) => {
  if (call.path === '/api/projects/p1/composer-references') return CATALOGUE;
  if (call.path === '/api/projects/p2/composer-references') return OTHER_CATALOGUE;
  if (call.path === '/api/projects/p1/files') return { files: [FILE] };
  if (call.path === '/api/accounts') {
    return {
      accounts: [{
        id: 'a1',
        name: 'claude-main',
        executor: 'claude',
        queued_tasks: 0,
        status: {
          active_runs: 1,
          max_runs: 3,
          rest: null,
          usage: [{ window: 'five_hour', used: 0.25, resets_at: null, at: '2026-11-05T00:00:00Z' }],
        },
      }],
    };
  }
  if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
  return undefined;
};

interface Spy {
  picks: ComposerReference[];
  files: ProjectFileSummary[];
  removals: ComposerReference[];
  usage: string[];
  states: ComposerReferenceMenuState[];
  applied: { value: string; caret: number }[];
}

interface HarnessProps {
  projectId?: string;
  initial?: string;
  composingFirst?: boolean;
  max?: number;
  seedPicked?: readonly ComposerReference[];
  withUsageAction?: boolean;
  withTray?: boolean;
  spies: Spy;
}

function Harness({
  projectId = 'p1',
  initial = '',
  composingFirst = false,
  max = MAX_MESSAGE_REFERENCES,
  seedPicked = [],
  withUsageAction = true,
  withTray = false,
  spies,
}: HarnessProps) {
  const [value, setValue] = useState(initial);
  const [caret, setCaret] = useState(initial.length);
  const [composing, setComposing] = useState(composingFirst);
  const [picked, setPicked] = useState<readonly ComposerReference[]>(seedPicked);
  const [submitted, setSubmitted] = useState<string[]>([]);
  const controller = useRef<ComposerReferenceController>({ open: false, activeOptionId: null, handleKeyDown: () => false });
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // A controlled textarea starts with the caret at 0 in jsdom; the trigger tests type at the end.
  useLayoutEffect(() => {
    inputRef.current?.setSelectionRange(initial.length, initial.length);
  }, [initial]);

  return (
    <div className="relative">
      <button type="button" data-testid="composing-toggle" onClick={() => setComposing((previous) => !previous)} />
      <ComposerReferenceMenu
        projectId={projectId}
        value={value}
        caret={caret}
        composing={composing}
        controllerRef={controller}
        picked={picked}
        max={max}
        onApply={(next, nextCaret) => {
          spies.applied.push({ value: next, caret: nextCaret });
          setValue(next);
          setCaret(nextCaret);
        }}
        onPick={(reference) => {
          spies.picks.push(reference);
          setPicked((previous) =>
            previous.some((item) => composerReferenceKey(item) === composerReferenceKey(reference))
              ? previous
              : [...previous, reference]);
        }}
        onPickFile={(file) => { spies.files.push(file); }}
        onUsageAction={withUsageAction ? (summary) => { spies.usage.push(summary); } : undefined}
        onStateChange={(state) => { spies.states.push(state); }}
      />
      {withTray ? (
        <ComposerReferenceTray
          references={picked}
          onRemove={(reference) => {
            spies.removals.push(reference);
            setPicked((previous) => previous.filter((item) => composerReferenceKey(item) !== composerReferenceKey(reference)));
          }}
        />
      ) : null}
      <textarea
        ref={inputRef}
        aria-label="输入框"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          setCaret(event.target.selectionStart ?? event.target.value.length);
        }}
        onKeyDown={(event) => {
          if (controller.current.handleKeyDown(event)) return;
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          setSubmitted((previous) => [...previous, value]);
        }}
      />
      <div data-testid="submitted">{submitted.join('|')}</div>
    </div>
  );
}

function mount(options: Omit<HarnessProps, 'spies'> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  serve(respond);
  const user = userEvent.setup();
  const spies: Spy = { picks: [], files: [], removals: [], usage: [], states: [], applied: [] };
  const view = render(
    <QueryClientProvider client={client}>
      <Harness {...options} spies={spies} />
    </QueryClientProvider>,
  );
  return { user, spies, ...view };
}

function input(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: '输入框' });
}

function optionLabels(): string[] {
  return screen
    .getAllByRole('option')
    .map((option) => option.querySelector('span')?.textContent ?? '');
}

function groupNames(): string[] {
  return screen.getAllByRole('group').map((group) => group.getAttribute('aria-label') ?? '');
}

test('@ opens every group in order, scoped to this project, and honours each category prefix', async () => {
  const { user } = mount();
  const box = input();
  await user.type(box, '@');

  await screen.findByRole('group', { name: '项目文件' });
  await screen.findByRole('group', { name: '知识' });
  expect(screen.getByRole('listbox', { name: '引用' })).toBeInTheDocument();
  expect(groupNames()).toEqual(['知识', 'Wiki 页面', '项目文件', '任务', '机器', '算力池']);
  expect(screen.queryByRole('group', { name: '技能' })).toBeNull();
  expect(screen.getByRole('listbox')).toHaveTextContent('design-spec.md');
  expect(screen.getByRole('listbox')).not.toHaveTextContent('别的项目技能');

  const prefixes: [string, string][] = [
    ['@wiki', 'Wiki 页面'],
    ['@task', '任务'],
    ['@file', '项目文件'],
    ['@machine', '机器'],
    ['@pool', '算力池'],
    ['@knowledge', '知识'],
  ];
  for (const [typed, group] of prefixes) {
    await user.clear(box);
    await user.type(box, typed);
    await screen.findByRole('group', { name: group });
    expect(groupNames()).toEqual([group]);
  }

  // `@skill` is the one prefix the plain `@` view does not show, because `$` and `/` own skills.
  await user.clear(box);
  await user.type(box, '@skill');
  await screen.findByRole('group', { name: '技能' });
  expect(groupNames()).toEqual(['技能']);
});

test('$ opens the skills menu alone, with no quick commands', async () => {
  const { user, spies } = mount();
  const box = input();
  await user.type(box, '$');
  await screen.findByRole('group', { name: '技能' });
  expect(groupNames()).toEqual(['技能']);
  expect(screen.getByRole('listbox')).toHaveTextContent('Deploy pipeline');
  expect(screen.queryByRole('option', { name: /\/usage/ })).toBeNull();

  await user.keyboard('{Enter}');
  expect(spies.picks).toEqual([SKILL]);
  expect(box).toHaveValue('');
});

test('a category prefix followed by a space still narrows to that one group', async () => {
  const { user } = mount();
  const box = input();
  await user.type(box, '@task 部署');
  await screen.findByRole('group', { name: '任务' });
  expect(groupNames()).toEqual(['任务']);
  expect(optionLabels()).toEqual(['部署到生产']);
});

test('@ 模糊搜命中中英文，排序把精确与前缀匹配排在前面', async () => {
  const { user } = mount();
  const box = input();

  await user.type(box, '@部署规范');
  await screen.findByRole('option', { name: /^部署规范/ });
  expect(optionLabels()).toEqual(['部署规范', '生产部署规范']);

  await user.clear(box);
  await user.type(box, '@deploy');
  await screen.findByRole('option', { name: /Deploy notes/ });
  const labels = optionLabels();
  // A title prefix beats a mere substring, and skills are reached through `/`, not `@`.
  expect(labels[0]).toBe('Deploy notes');
  expect(labels.indexOf('Refactor deploy script')).toBeGreaterThan(0);
  expect(labels).toContain('部署手册');
  expect(labels).not.toContain('Deploy pipeline');

  await user.clear(box);
  await user.type(box, '@部署');
  await screen.findByRole('option', { name: /^部署规范/ });
  expect(optionLabels()).toContain('生产部署规范');
});

test('ArrowDown + Enter picks the highlighted reference, clears the fragment and never sends', async () => {
  const { user, spies } = mount();
  const box = input();
  await user.type(box, '@');
  await screen.findByRole('option', { name: /^部署规范/ });

  await user.keyboard('{ArrowDown}{Enter}');
  expect(spies.picks).toEqual([KNOWLEDGE_NOTE]);
  expect(box).toHaveValue('');
  expect(screen.getByTestId('submitted')).toHaveTextContent('');
  expect(screen.queryByRole('listbox')).toBeNull();
});

test('Tab picks in place, leaving the surrounding text and adding no send', async () => {
  const { user, spies } = mount({ initial: '参考 @' });
  const box = input();
  await user.type(box, 'wiki');
  await screen.findByRole('option', { name: /部署手册/ });

  await user.keyboard('{Tab}');
  expect(spies.picks).toEqual([WIKI]);
  expect(box).toHaveValue('参考 ');
  expect(screen.getByTestId('submitted')).toHaveTextContent('');
});

test('Escape closes the menu, which does not reopen for that fragment and stops eating Enter', async () => {
  const { user, spies } = mount();
  const box = input();
  await user.type(box, '@wiki');
  await screen.findByRole('option', { name: /部署手册/ });

  await user.keyboard('{Escape}');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(spies.picks).toHaveLength(0);

  await user.keyboard('{Enter}');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByTestId('submitted')).toHaveTextContent('@wiki');
});

test('composing: no menu on @, and it opens once composing ends', async () => {
  const { user } = mount({ composingFirst: true });
  const box = input();
  await user.type(box, '@');
  expect(screen.queryByRole('listbox')).toBeNull();

  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
  expect(screen.getByTestId('submitted')).toHaveTextContent('');

  fireEvent.click(screen.getByTestId('composing-toggle'));
  await screen.findByRole('listbox', { name: '引用' });
  await user.type(box, 'wiki');
  await screen.findByRole('option', { name: /部署手册/ });
});

test('an Enter that is confirming an IME candidate neither picks nor sends', async () => {
  const { user, spies } = mount();
  const box = input();
  await user.type(box, '@wiki');
  await screen.findByRole('option', { name: /部署手册/ });

  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
  expect(spies.picks).toHaveLength(0);
  expect(screen.getByTestId('submitted')).toHaveTextContent('');
  expect(screen.getByRole('listbox', { name: '引用' })).toBeInTheDocument();
});

test('at the reference ceiling the menu says so and still hands the pick to the caller', async () => {
  const seeds: ComposerReference[] = Array.from({ length: MAX_MESSAGE_REFERENCES }, (_, index) => ({
    kind: 'knowledge', id: `seed-${index}`, revision: 1, title: `Seed ${index}`,
    detail: '', scope: 'global', loading: 'on_demand',
  }));
  const { user, spies } = mount({ seedPicked: seeds, max: MAX_MESSAGE_REFERENCES });
  const box = input();
  await user.type(box, '@');
  await screen.findByRole('option', { name: /^部署规范/ });

  expect(screen.getByText(/最多引用 16 项/)).toBeInTheDocument();
  await user.keyboard('{Enter}');
  // The ceiling belongs to the caller, which owns the message's references; the menu marks and
  // warns, then reports the pick so the caller can refuse it and say why.
  expect(spies.picks).toHaveLength(1);
  expect(box).toHaveValue('');
});

test('an already-picked reference is marked, and the caller keeps one chip', async () => {
  const { user, spies } = mount({ seedPicked: [KNOWLEDGE], withTray: true });
  const box = input();
  await user.type(box, '@knowledge');
  const picked = await screen.findByRole('option', { name: /^部署规范/ });
  expect(picked).toHaveAttribute('aria-disabled', 'true');

  await user.keyboard('{Enter}');
  expect(spies.picks).toEqual([KNOWLEDGE]);
  expect(within(screen.getByRole('list', { name: '本条消息的引用' })).getAllByRole('listitem')).toHaveLength(1);
});

test('onStateChange reports the open menu and its close, once per change', async () => {
  const { user, spies } = mount();
  const box = input();
  await user.type(box, '@');

  await waitFor(() => {
    const opened = spies.states.findLast((state) => state.open);
    expect(opened?.activeOptionId).not.toBeNull();
    expect(opened?.optionCount).toBeGreaterThan(0);
  });
  const listboxId = screen.getByRole('listbox', { name: '引用' }).id;
  expect(spies.states.findLast((state) => state.open)!.listboxId).toBe(listboxId);
  expect(spies.states.findLast((state) => state.open)!.optionCount).toBe(screen.getAllByRole('option').length);

  await user.keyboard('{Escape}');
  await waitFor(() => {
    expect(spies.states.at(-1)).toMatchObject({ open: false, activeOptionId: null, optionCount: 0 });
  });
});

test('/ lists skills and the two commands; /usage removes itself and reports through onUsageAction', async () => {
  const { user, spies } = mount();
  const box = input();
  await user.type(box, '/');
  await screen.findByRole('group', { name: '快捷命令' });
  await screen.findByRole('group', { name: '技能' });
  expect(groupNames()).toEqual(['技能', '快捷命令']);
  expect(screen.getByRole('listbox')).toHaveTextContent('Deploy pipeline');
  expect(screen.getByRole('option', { name: /\/usage/ })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: /\/status/ })).toBeInTheDocument();

  await user.clear(box);
  await user.type(box, '/usage');
  await screen.findByRole('option', { name: /\/usage/ });
  await user.keyboard('{Enter}');
  expect(spies.usage).toHaveLength(1);
  expect(spies.usage[0]).toContain('claude-main');
  expect(spies.applied.some((call) => call.value.includes('/usage'))).toBe(false);
  expect(box).toHaveValue('');
  expect(screen.getByTestId('submitted')).toHaveTextContent('');

  await user.clear(box);
  await user.type(box, '/status');
  await screen.findByRole('option', { name: /\/status/ });
  await user.keyboard('{Enter}');
  expect((box as HTMLTextAreaElement).value).toContain('请汇总当前项目进行中与待处理的工作状态');
  expect(spies.usage).toHaveLength(1);
});

test('/usage without a callback writes the summary into the body instead', async () => {
  const { user, spies } = mount({ withUsageAction: false });
  const box = input();
  await user.type(box, '/usage');
  await screen.findByRole('option', { name: /\/usage/ });
  await user.keyboard('{Enter}');
  expect((box as HTMLTextAreaElement).value).toContain('claude-main');
  expect(spies.usage).toHaveLength(0);
});

test('ComposerReferenceTray lists chips in group order and removes the one clicked', () => {
  const removed: ComposerReference[] = [];
  const view = render(<ComposerReferenceTray references={[TASK, SKILL]} onRemove={(reference) => removed.push(reference)} />);
  const list = screen.getByRole('list', { name: '本条消息的引用' });
  const chips = within(list).getAllByRole('listitem');
  expect(chips.map((chip) => chip.textContent)).toEqual(['Deploy pipeline', '部署到生产']);

  fireEvent.click(within(chips[0]!).getByRole('button', { name: '移除引用 Deploy pipeline' }));
  expect(removed).toEqual([SKILL]);
  expect(view.container).toBeInTheDocument();
});

test('ComposerReferenceTray renders nothing when there is nothing to show', () => {
  const view = render(<ComposerReferenceTray references={[]} onRemove={() => {}} />);
  expect(view.container).toBeEmptyDOMElement();
});

test('detectComposerReference keeps the trigger scan of the inline menu', () => {
  expect(detectComposerReference('请参考 @main', 9)).toEqual({ kind: '@', query: 'main', start: 4, end: 9 });
  expect(detectComposerReference('foo@bar', 7)).toBeNull();
  expect(detectComposerReference('/us', 3)).toEqual({ kind: '/', query: 'us', start: 0, end: 3 });
});

test('parseReferenceQuery reads the category prefixes and their Chinese aliases', () => {
  expect(parseReferenceQuery('@', 'file:报告')).toEqual({ category: 'file', text: '报告' });
  expect(parseReferenceQuery('@', 'file/报告')).toEqual({ category: 'file', text: '报告' });
  expect(parseReferenceQuery('@', '文件 ')).toEqual({ category: 'file', text: '' });
  expect(parseReferenceQuery('@', 'file')).toEqual({ category: 'file', text: '' });
  expect(parseReferenceQuery('@', 'wiki')).toEqual({ category: 'wiki', text: '' });
  expect(parseReferenceQuery('@', '知识库')).toEqual({ category: 'wiki', text: '' });
  expect(parseReferenceQuery('@', '知识')).toEqual({ category: 'knowledge', text: '' });
  expect(parseReferenceQuery('@', 'task:部署')).toEqual({ category: 'task', text: '部署' });
  expect(parseReferenceQuery('@', '节点')).toEqual({ category: 'machine', text: '' });
  expect(parseReferenceQuery('@', '弹性池')).toEqual({ category: 'pool', text: '' });
  expect(parseReferenceQuery('@', '技能')).toEqual({ category: 'skill', text: '' });
  // No prefix: the whole query is a global search, and a path is not read as a category.
  expect(parseReferenceQuery('@', '部署')).toEqual({ category: null, text: '部署' });
  expect(parseReferenceQuery('@', 'src/app.ts')).toEqual({ category: null, text: 'src/app.ts' });
  // The trigger character may be part of the string, as it is in the token.
  expect(parseReferenceQuery('@', '@task:部署')).toEqual({ category: 'task', text: '部署' });
  expect(parseReferenceQuery('$', 'deploy')).toEqual({ category: 'skill', text: 'deploy' });
  expect(parseReferenceQuery('/', 'usage')).toEqual({ category: null, text: 'usage' });
});

test('rankComposerReferences puts exact and prefix matches first and keeps code-point order', () => {
  const items = [
    { label: '生产部署规范', slug: 'handbook' },
    { label: 'x部署', slug: 'x' },
    { label: '部署规范', slug: 'spec' },
    { label: '无关条目', slug: 'other' },
  ];
  const ranked = rankComposerReferences(items, '部署');
  expect(ranked[0]!.label).toBe('部署规范');
  expect(ranked.map((item) => item.label)).toEqual(['部署规范', 'x部署', '生产部署规范']);

  expect(rankComposerReferences(items, '部署规范').map((item) => item.label))
    .toEqual(['部署规范', '生产部署规范']);
  // A slug prefix counts before a mere substring elsewhere.
  const bySlug = rankComposerReferences(
    [{ label: 'Handbook', slug: 'deploy/runbook' }, { label: 'Deploy notes', slug: 'note' }],
    'deploy',
  );
  expect(bySlug.map((item) => item.label)).toEqual(['Deploy notes', 'Handbook']);
  // A fuzzy subsequence still matches.
  expect(rankComposerReferences([{ label: 'deployment guide', slug: null }], 'dpg')).toHaveLength(1);
  // No query keeps the given order.
  expect(rankComposerReferences(items, '  ').map((item) => item.label)).toEqual(items.map((item) => item.label));
});
