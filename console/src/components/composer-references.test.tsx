import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react';
import { expect, test, vi } from 'vitest';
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
  emptyComposerReferenceTally,
  MAX_MESSAGE_REFERENCES,
  type ComposerReference,
  type ComposerReferenceCatalogue,
  type ComposerSkillRef,
  type ComposerWikiRef,
} from '@shared/composer-references.ts';
import { deferred, holdClock, pass, serve, type Call, type Handler } from '@/test/harness';
import { WIKI_LOADING_LABELS } from '@shared/wiki.ts';
import type { ProjectFileSummary } from '@/lib/types';

// The shared union still carries the retired `knowledge` member so a message written before the
// cutover parses; nothing the console itself offers is one any more.
type LiveRef = Exclude<ComposerReference, { kind: 'knowledge' }>;

const SKILL: ComposerReference = {
  kind: 'skill', id: 'host:deploy-pipeline', ref_id: 'dir-deploy-pipeline', slug: 'deploy-pipeline',
  title: 'Deploy pipeline', detail: '上线流程', origin: 'directory', revision: 3, machine_id: null,
};
const SKILL_ZH: ComposerReference = {
  kind: 'skill', id: 'host:release-checklist', ref_id: 'dir-release-checklist', slug: 'release-checklist', title: '发布检查清单',
  detail: '上线前核对', origin: 'directory', revision: null, machine_id: null,
};
// Plenty of skills, so a bare `/` has a seventh and beyond: the browse used to stop at six.
const FILLER_SKILLS: LiveRef[] = ['build', 'lint', 'docs', 'migrate', 'package', 'scan', 'triage', 'verify']
  .map((slug, index) => ({
    kind: 'skill', id: `host:${slug}`, ref_id: `dir-${slug}`, slug, title: `Extra skill ${index + 1}`,
    detail: `第 ${index + 1} 个技能`, origin: 'directory', revision: 1, machine_id: null,
  }));
// Two machines carrying one skill of the same name and note: only the machine tells them apart.
const MACHINE_SKILL_ONE: ComposerReference = {
  kind: 'skill', id: 'machine:m1:deploy', ref_id: null, slug: 'deploy', title: 'Deploy pipeline',
  detail: '上线流程', origin: 'machine', revision: null, machine_id: 'm1',
};
const MACHINE_SKILL_TWO: ComposerReference = {
  ...MACHINE_SKILL_ONE, id: 'machine:m2:deploy', machine_id: 'm2',
};
// The Wiki group's pages, as the service sends them: the loading says whether the whole text
// rides in every round that sees the page or only its title and when-to-use.
const WIKI: ComposerWikiRef = {
  kind: 'wiki', vault_id: 'v1', vault: '工程 Wiki', page_id: 'w1', path: 'ops/deploy.md',
  title: '部署手册', detail: 'deploy runbook', loading: 'on_demand', commit: 'abc', indexed_commit: 'abc',
};
const WIKI_GUIDE: ComposerWikiRef = {
  kind: 'wiki', vault_id: 'v1', vault: '工程 Wiki', page_id: 'w-guide', path: 'ops/deploy-guide.md',
  title: '部署规范', detail: '上线时遵守', loading: 'resident', commit: 'abc', indexed_commit: 'abc',
};
const WIKI_NOTE: ComposerWikiRef = {
  kind: 'wiki', vault_id: 'v1', vault: '工程 Wiki', page_id: 'w-note', path: 'ops/deploy-notes.md',
  title: 'Deploy notes', detail: 'deploy 备忘', loading: 'on_demand', commit: 'abc', indexed_commit: 'abc',
};
const WIKI_HANDBOOK: ComposerWikiRef = {
  kind: 'wiki', vault_id: 'v1', vault: '工程 Wiki', page_id: 'w-handbook', path: 'ops/handbook.md',
  title: '生产部署规范', detail: '', loading: 'resident', commit: 'abc', indexed_commit: 'abc',
};
const TASK: ComposerReference = { kind: 'task', id: 't1', title: '部署到生产', state: 'running', detail: 't1' };
const TASK_TWO: ComposerReference = { kind: 'task', id: 't2', title: 'Refactor deploy script', state: 'waiting', detail: 't2' };
const MACHINE: ComposerReference = { kind: 'machine', id: 'm1', name: 'gpu-01', pool_id: 'pool-1', ephemeral: false, detail: '常驻' };
const POOL: ComposerReference = { kind: 'pool', id: 'pool-1', name: '弹性池', detail: '按需' };

// The catalogue one project holds, as the service's five groups of one page. Wiki pages keep
// their own type because the service pages that group per vault, and the mock below reads each
// page's `vault_id`.
interface CatalogueGroups {
  skills: LiveRef[];
  wiki_pages: ComposerWikiRef[];
  tasks: LiveRef[];
  machines: LiveRef[];
  pools: LiveRef[];
}

const FULL: CatalogueGroups = {
  skills: [SKILL, SKILL_ZH, ...FILLER_SKILLS],
  wiki_pages: [WIKI, WIKI_GUIDE, WIKI_NOTE, WIKI_HANDBOOK],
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
  has_more: emptyComposerReferenceTally(),
};

const FILE: ProjectFileSummary = {
  id: 'f1', project_id: 'p1', name: 'design-spec.md', mime: 'text/markdown', size: 2048,
  kind: 'doc', origin: 'owner', summary: null, message_id: null,
  created_at: '', updated_at: '', previewable: false, is_image: false, is_ephemeral: false,
};

const ACCOUNTS = {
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

// The text one group's row is matched on, standing in for whatever the service really searches.
function searchable(reference: LiveRef): string {
  switch (reference.kind) {
    case 'skill': return `${reference.title} ${reference.slug ?? ''} ${reference.detail}`;
    case 'wiki': return `${reference.title} ${reference.path} ${reference.detail}`;
    case 'task': return `${reference.title} ${reference.state} ${reference.detail}`;
    case 'machine': return `${reference.name} ${reference.detail}`;
    case 'pool': return `${reference.name} ${reference.detail}`;
  }
}

// The group a `scope` token names, in the mock's own vocabulary. `context` is the alias for the
// four `@` groups that are not skills (files are not a catalogue group); no scope at all means
// every group, which is what an older caller gets and what the client asked for before it learned
// to narrow.
const SCOPE_GROUPS: Record<string, (keyof CatalogueGroups)[]> = {
  skills: ['skills'],
  wiki: ['wiki_pages'],
  task: ['tasks'],
  machine: ['machines'],
  pool: ['pools'],
  context: ['wiki_pages', 'tasks', 'machines', 'pools'],
};

function askedGroups(params: URLSearchParams): Set<keyof CatalogueGroups> | null {
  const tokens = (params.get('scope') ?? '').split(',').map((token) => token.trim()).filter(Boolean);
  if (tokens.length === 0) return null;
  const groups = new Set<keyof CatalogueGroups>();
  for (const token of tokens) for (const group of SCOPE_GROUPS[token] ?? []) groups.add(group);
  return groups;
}

// The service's side of the read as the brief writes it: `q` filters every group before the cap
// is applied (`offset` skips that many rows of each group's own order, after the filter),
// `has_more` says per group whether the cap left something out, and `scope` leaves out the groups
// the caller did not ask for — with none of the groups it left out in the answer at all.
function catalogueService(groups: CatalogueGroups, caps: { browse: number; search: number } = { browse: 60, search: 60 }): Handler {
  const one = (rows: LiveRef[], needle: string, offset: number, cap: number) => {
    const matched = needle === '' ? rows : rows.filter((row) => searchable(row).toLowerCase().includes(needle));
    return { rows: matched.slice(offset, offset + cap), more: matched.length > offset + cap };
  };
  return (call: Call) => {
    const [path, search] = splitPath(call.path);
    if (path === '/api/projects/p1/composer-references') {
      const params = new URLSearchParams(search);
      const needle = (params.get('q') ?? '').trim().toLowerCase();
      const offset = Number(params.get('offset') ?? '0');
      const cap = needle === '' ? caps.browse : caps.search;
      const wanted = askedGroups(params);
      const of = (group: keyof CatalogueGroups, rows: LiveRef[]) =>
        (wanted === null || wanted.has(group) ? one(rows, needle, offset, cap) : { rows: [] as LiveRef[], more: false });
      const skills = of('skills', groups.skills);
      const tasks = of('tasks', groups.tasks);
      const machines = of('machines', groups.machines);
      const pools = of('pools', groups.pools);
      // A Wiki group is paged per vault on the service: a project may be granted several, and each
      // one skips `offset` of its own rows. This is why the menu asks this group for no next page.
      const wiki: { rows: LiveRef[]; more: boolean } = { rows: [], more: false };
      if (wanted === null || wanted.has('wiki_pages')) {
        for (const vault of [...new Set(groups.wiki_pages.map((page) => page.vault_id))]) {
          const rows = groups.wiki_pages.filter((page) => page.vault_id === vault);
          const page = one(rows, needle, offset, cap);
          wiki.rows.push(...page.rows);
          if (page.more) wiki.more = true;
        }
      }
      return {
        project_id: 'p1',
        generated_at: '2026-11-05T00:00:00Z',
        skills: skills.rows,
        // The catalogue still carries the group so an older message keeps its shape; the Wiki is
        // the only knowledge store, so it is always empty.
        knowledge: [],
        wiki_pages: wiki.rows,
        tasks: tasks.rows,
        machines: machines.rows,
        pools: pools.rows,
        has_more: {
          skills: skills.more,
          knowledge: false,
          wiki_pages: wiki.more,
          tasks: tasks.more,
          machines: machines.more,
          pools: pools.more,
        },
      };
    }
    if (path === '/api/projects/p2/composer-references') return OTHER_CATALOGUE;
    if (path === '/api/projects/p1/files') return { files: [FILE] };
    if (path === '/api/accounts') return ACCOUNTS;
    if (path === '/api/machines') return { machines: [], pools: [], invites: [] };
    return undefined;
  };
}

function splitPath(path: string): [string, string] {
  const at = path.indexOf('?');
  return at === -1 ? [path, ''] : [path.slice(0, at), path.slice(at + 1)];
}

const respond: Handler = catalogueService(FULL);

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
  controllerOut?: MutableRefObject<ComposerReferenceController>;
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
  controllerOut,
  spies,
}: HarnessProps) {
  const [value, setValue] = useState(initial);
  const [caret, setCaret] = useState(initial.length);
  const [composing, setComposing] = useState(composingFirst);
  const [picked, setPicked] = useState<readonly ComposerReference[]>(seedPicked);
  const [submitted, setSubmitted] = useState<string[]>([]);
  const ownController = useRef<ComposerReferenceController>({ open: false, activeOptionId: null, handleKeyDown: () => false });
  const controller = controllerOut ?? ownController;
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

function mount(options: Omit<HarnessProps, 'spies'> = {}, handler: Handler = respond) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const service = serve(handler);
  const user = userEvent.setup();
  const spies: Spy = { picks: [], files: [], removals: [], usage: [], states: [], applied: [] };
  const view = render(
    <QueryClientProvider client={client}>
      <Harness {...options} spies={spies} />
    </QueryClientProvider>,
  );
  return { user, spies, service, ...view };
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

// The menu has stopped waiting: the search word it was given has gone to the service and come
// back. A test that presses Enter or Tab right after a search word must wait for this, because an
// open menu that is still loading keeps those two keys for itself (task 4).
async function settled(spies: Spy): Promise<void> {
  await waitFor(() => expect(spies.states.at(-1)).toMatchObject({ open: true, loading: false }));
}

// What a keydown looks like to the controller, for the assertions that call it directly.
function keyEvent(key: string): KeyboardEvent<HTMLTextAreaElement> {
  return {
    key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, keyCode: 0,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent<HTMLTextAreaElement>;
}

test('@ opens the five groups in order, scoped to this project, and honours each category prefix', async () => {
  const { user } = mount();
  const box = input();
  await user.type(box, '@');

  await screen.findByRole('group', { name: '项目文件' });
  await screen.findByRole('group', { name: '知识 / Wiki' });
  expect(screen.getByRole('listbox', { name: '引用' })).toBeInTheDocument();
  expect(groupNames()).toEqual(['知识 / Wiki', '项目文件', '任务', '机器', '算力池']);
  expect(screen.queryByRole('group', { name: '技能' })).toBeNull();
  expect(screen.getByRole('listbox')).toHaveTextContent('design-spec.md');
  expect(screen.getByRole('listbox')).not.toHaveTextContent('别的项目技能');

  const prefixes: [string, string][] = [
    ['@wiki', '知识 / Wiki'],
    ['@task', '任务'],
    ['@file', '项目文件'],
    ['@machine', '机器'],
    ['@pool', '算力池'],
  ];
  for (const [typed, group] of prefixes) {
    await user.clear(box);
    await user.type(box, typed);
    await screen.findByRole('group', { name: group });
    expect(groupNames()).toEqual([group]);
  }

  // Every word that used to name the ledger's knowledge group opens the one Wiki group now.
  for (const typed of ['@知识', '@knowledge', '@知识库', '@wiki']) {
    await user.clear(box);
    await user.type(box, typed);
    await screen.findByRole('group', { name: '知识 / Wiki' });
    expect(groupNames()).toEqual(['知识 / Wiki']);
  }
  // There is no separate knowledge group left for any of them to open.
  expect(screen.queryByRole('group', { name: /^知识$/ })).toBeNull();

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
  expect(spies.picks).toEqual([WIKI_GUIDE]);
  expect(box).toHaveValue('');
  expect(screen.getByTestId('submitted')).toHaveTextContent('');
  expect(screen.queryByRole('listbox')).toBeNull();
});

test('Tab picks in place, leaving the surrounding text and adding no send', async () => {
  const { user, spies } = mount({ initial: '参考 @' });
  const box = input();
  await user.type(box, 'wiki');
  await screen.findByRole('option', { name: /部署手册/ });
  // The search word has to have been asked of the service and answered: a menu still loading is
  // the one thing that takes Tab for itself.
  await settled(spies);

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

test('an Enter while the menu is still waiting for its candidates is taken by the menu, never sent', async () => {
  // A read that is held back by hand: the menu is open, its list is empty, and nothing may be
  // sent as prose in the meantime — the owner's `@task` is a half-typed reference, not a message.
  const held = deferred<unknown>();
  const holding: Handler = (call) => (
    call.path.startsWith('/api/projects/p1/composer-references') ? held.promise : respond(call)
  );
  const controller: MutableRefObject<ComposerReferenceController> = {
    current: { open: false, activeOptionId: null, handleKeyDown: () => false },
  };
  const { user, spies } = mount({ controllerOut: controller }, holding);
  const box = input();
  await user.type(box, '@task');
  await screen.findByRole('listbox', { name: '引用' });
  expect(screen.queryAllByRole('option')).toHaveLength(0);
  expect(spies.states.at(-1)).toMatchObject({ open: true, loading: true });

  // The controller itself says so: Enter (and Tab, as its peer) is consumed, not passed on.
  const enter = keyEvent('Enter');
  expect(controller.current.handleKeyDown(enter)).toBe(true);
  expect(enter.preventDefault).toHaveBeenCalled();
  const tab = keyEvent('Tab');
  expect(controller.current.handleKeyDown(tab)).toBe(true);
  expect(tab.preventDefault).toHaveBeenCalled();

  // Through the box, the same thing: no send, no pick, no insertion.
  await user.keyboard('{Enter}');
  expect(screen.getByTestId('submitted')).toHaveTextContent('');
  expect(spies.applied).toEqual([]);
  expect(spies.picks).toEqual([]);
  expect(box).toHaveValue('@task');

  // Once the answer is in, the menu shows its candidates and the loading state is over.
  await act(async () => {
    held.resolve({
      project_id: 'p1',
      generated_at: '2026-11-05T00:00:00Z',
      skills: FULL.skills,
      knowledge: [],
      wiki_pages: FULL.wiki_pages,
      tasks: FULL.tasks,
      machines: FULL.machines,
      pools: FULL.pools,
      has_more: emptyComposerReferenceTally(),
    });
  });
  await screen.findByRole('group', { name: '任务' });
  await waitFor(() => expect(spies.states.at(-1)).toMatchObject({ open: true, loading: false }));
  await user.keyboard('{Enter}');
  expect(spies.picks).toEqual([TASK]);
});

test('an Enter while a search word is still on its way is the menu\'s, not the stale rows\'', async () => {
  // The browsed rows are on screen when a search word is typed, and they stay there while its
  // answer is on the way. Enter must not take one of them then: that would add a reference the
  // owner never chose — and letting the key through would send the half-typed word as prose.
  holdClock();
  try {
    const { spies } = mount();
    const box = input();
    fireEvent.change(box, { target: { value: '@' } });
    await act(async () => { await pass(0); });
    const browsed = screen.getAllByRole('option').length;
    expect(browsed).toBeGreaterThan(0);

    fireEvent.change(box, { target: { value: '@部署' } });
    expect(spies.states.at(-1)).toMatchObject({ open: true, settled: false });
    // Rows are still on screen — the previous page, narrowed by the word — so what keeps Enter
    // from taking one is that this list is not the answer to what was typed, not that it is empty.
    expect(screen.getAllByRole('option').length).toBeGreaterThan(0);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(spies.picks).toEqual([]);
    expect(screen.getByTestId('submitted')).toHaveTextContent('');
    expect(box).toHaveValue('@部署');

    // Once the word's answer is in, the same Enter takes what the search found.
    await act(async () => { await pass(250); });
    await waitFor(() => expect(spies.states.at(-1)).toMatchObject({ settled: true }));
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(spies.picks).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test('an Enter on a settled list is the list\'s, even while another read is still coming', async () => {
  // `/` also reads the accounts for its two quick commands, and that read can outlast the
  // catalogue's. The rows on screen already answer this fragment, so Enter must take them: only a
  // list that does *not* answer what was typed may swallow the key.
  const heldAccounts = deferred<unknown>();
  const holding: Handler = (call) => (call.path === '/api/accounts' ? heldAccounts.promise : respond(call));
  const { user, spies } = mount({}, holding);
  const box = input();
  await user.type(box, '/');
  await screen.findByRole('group', { name: '技能' });
  await waitFor(() => expect(spies.states.at(-1)).toMatchObject({ open: true, loading: true, settled: true }));

  await user.keyboard('{Enter}');
  expect(spies.picks).toEqual([SKILL]);
  expect(spies.applied).toHaveLength(1);
  expect(screen.getByTestId('submitted')).toHaveTextContent('');
});

test('an Enter while the file list is still coming waits for it, and takes the file once it is in', async () => {
  // `@file` is answered by the project's file read alone, and that read can come back after the
  // catalogue's — or, as here, be the only read this fragment makes. Until it is in, the list on
  // screen is not this fragment's answer: Enter may neither take a row nor send `@file` as prose.
  const held = deferred<unknown>();
  const holding: Handler = (call) => (call.path === '/api/projects/p1/files' ? held.promise : respond(call));
  const { user, spies } = mount({}, holding);
  const box = input();
  await user.type(box, '@file');
  await screen.findByRole('listbox', { name: '引用' });
  expect(screen.queryAllByRole('option')).toHaveLength(0);
  await waitFor(() => expect(spies.states.at(-1)).toMatchObject({ open: true, loading: true, settled: false }));

  // Nothing is chosen and nothing is sent: the key is the popup's while it waits.
  await user.keyboard('{Enter}');
  expect(screen.getByTestId('submitted')).toHaveTextContent('');
  expect(spies.applied).toEqual([]);
  expect(spies.picks).toEqual([]);
  expect(spies.files).toEqual([]);
  expect(box).toHaveValue('@file');

  // The file's answer arrives, the same Enter lands on the list, and the pick clears the fragment.
  await act(async () => { held.resolve({ files: [FILE] }); });
  await screen.findByRole('option', { name: /design-spec\.md/ });
  await waitFor(() => expect(spies.states.at(-1)).toMatchObject({ open: true, loading: false, settled: true }));
  await user.keyboard('{Enter}');
  expect(spies.files).toEqual([FILE]);
  expect(spies.picks).toEqual([]);
  expect(box).toHaveValue('');
});

test('at the reference ceiling the menu says so and still hands the pick to the caller', async () => {
  const seeds: ComposerReference[] = Array.from({ length: MAX_MESSAGE_REFERENCES }, (_, index) => ({
    kind: 'wiki', vault_id: 'v1', vault: '工程 Wiki', page_id: `seed-${index}`, path: `seeds/${index}.md`,
    title: `Seed ${index}`, detail: '', loading: 'on_demand', commit: null, indexed_commit: null,
  }));
  const { user, spies } = mount({ seedPicked: seeds, max: MAX_MESSAGE_REFERENCES });
  const box = input();
  await user.type(box, '@');
  await screen.findByRole('option', { name: /^部署手册/ });

  expect(screen.getByText(/最多引用 16 项/)).toBeInTheDocument();
  await user.keyboard('{Enter}');
  // The ceiling belongs to the caller, which owns the message's references; the menu marks and
  // warns, then reports the pick so the caller can refuse it and say why.
  expect(spies.picks).toEqual([WIKI]);
  expect(box).toHaveValue('');
});

test('an already-picked reference is marked, and the caller keeps one chip', async () => {
  const { user, spies } = mount({ seedPicked: [WIKI], withTray: true });
  const box = input();
  await user.type(box, '@wiki');
  const picked = await screen.findByRole('option', { name: /^部署手册/ });
  expect(picked).toHaveAttribute('aria-disabled', 'true');

  await user.keyboard('{Enter}');
  expect(spies.picks).toEqual([WIKI]);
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
  await settled(spies);
  await user.keyboard('{Enter}');
  expect(spies.usage).toHaveLength(1);
  expect(spies.usage[0]).toContain('claude-main');
  expect(spies.applied.some((call) => call.value.includes('/usage'))).toBe(false);
  expect(box).toHaveValue('');
  expect(screen.getByTestId('submitted')).toHaveTextContent('');

  await user.clear(box);
  await user.type(box, '/status');
  await screen.findByRole('option', { name: /\/status/ });
  await settled(spies);
  await user.keyboard('{Enter}');
  expect((box as HTMLTextAreaElement).value).toContain('请汇总当前项目进行中与待处理的工作状态');
  expect(spies.usage).toHaveLength(1);
});

test('/usage without a callback writes the summary into the body instead', async () => {
  const { user, spies } = mount({ withUsageAction: false });
  const box = input();
  await user.type(box, '/usage');
  await screen.findByRole('option', { name: /\/usage/ });
  await settled(spies);
  await user.keyboard('{Enter}');
  expect((box as HTMLTextAreaElement).value).toContain('claude-main');
  expect(spies.usage).toHaveLength(0);
});

test('/ browses every skill of the page the service answered with, past the six a preview stopped at', async () => {
  const { user } = mount();
  const box = input();
  await user.type(box, '/');

  const group = await screen.findByRole('group', { name: '技能' });
  const skills = within(group).getAllByRole('option');
  // Every skill of that page, the seventh and beyond included: the panel does not cap what the
  // service sent, because doing so would make the offset it asks the next page at skip rows.
  expect(skills).toHaveLength(FULL.skills.length);
  expect(skills.length).toBeGreaterThan(6);
  expect(within(group).getByRole('option', { name: /Extra skill 8/ })).toBeInTheDocument();
  // The service kept nothing back here, so there is no next page to offer.
  expect(screen.queryByRole('option', { name: /继续加载/ })).toBeNull();

  // The arrows walk past the sixth onto the seventh, and the highlight is the row they name.
  await user.click(box);
  for (let step = 0; step < 6; step += 1) await user.keyboard('{ArrowDown}');
  const selected = screen.getAllByRole('option').find((option) => option.getAttribute('aria-selected') === 'true');
  expect(selected).toBe(skills[6]);
  expect(selected).toHaveAccessibleName(/Extra skill 5/);

  // And on to the very end, where the quick commands are.
  await user.keyboard('{End}');
  expect(screen.getAllByRole('option').at(-1)).toHaveAttribute('aria-selected', 'true');
  expect(screen.getAllByRole('option').at(-1)).toHaveAccessibleName(/\/status/);
});

test('a skill row keeps its slug and its note readable on a narrow screen', async () => {
  const { user } = mount();
  await user.type(input(), '/');
  const row = await screen.findByRole('option', { name: /发布检查清单/ });

  // The slug and the note sit on the row's own narrow line, which `sm` does not hide: below
  // the breakpoint they move under the title rather than being dropped.
  const narrow = row.querySelector<HTMLElement>('[data-option-note]');
  expect(narrow).not.toBeNull();
  expect(narrow).toHaveClass('sm:hidden');
  expect(narrow!.textContent).toContain('release-checklist');
  expect(narrow!.textContent).toContain('上线前核对');
  expect(within(narrow!).getByTitle('上线前核对')).toBeInTheDocument();
  // The title keeps its full text for the case where the row truncates it.
  expect(within(row).getByTitle('发布检查清单')).toBeInTheDocument();
  // A screen reader hears all three from one name, not from fragments.
  expect(row).toHaveAccessibleName('发布检查清单 · 技能 · release-checklist · 上线前核对');
});

test('a wiki row says whether the page rides in every round or is read on demand', async () => {
  const { user } = mount();
  await user.type(input(), '@wiki');

  // The Wiki is the one knowledge store, and a page's loading decides what picking it costs:
  // a resident page's whole text rides in every round, an on-demand one only its title.
  const resident = await screen.findByRole('option', { name: /^部署规范/ });
  expect(within(resident).getByText(WIKI_LOADING_LABELS.resident)).toBeInTheDocument();
  // The badge sits beside the kind's own badge, not in place of it.
  expect(within(resident).getByText('Wiki')).toBeInTheDocument();
  const onDemand = screen.getByRole('option', { name: /^部署手册/ });
  expect(within(onDemand).getByText(WIKI_LOADING_LABELS.on_demand)).toBeInTheDocument();
});

test('two machines\' same-named skills are two rows and two chips, each marked with its machine', async () => {
  const oneMachine = { ...FULL, skills: [MACHINE_SKILL_ONE, MACHINE_SKILL_TWO] };
  const { user, spies } = mount({ withTray: true }, catalogueService(oneMachine));

  await user.type(input(), '$');
  const group = await screen.findByRole('group', { name: '技能' });
  const rows = within(group).getAllByRole('option');
  expect(rows).toHaveLength(2);
  // The visible name carries the machine, and the machine is also a marker of its own on the row,
  // so two skills of one name and one note are never the same row to look at.
  expect(rows[0]).toHaveTextContent('Deploy pipeline · m1');
  expect(rows[1]).toHaveTextContent('Deploy pipeline · m2');
  expect(within(rows[0]!).getByText('m1')).toBeInTheDocument();
  expect(within(rows[1]!).getByText('m2')).toBeInTheDocument();
  // A screen reader hears which machine, not just the title both rows share.
  expect(rows[0]).toHaveAccessibleName('Deploy pipeline · m1 · 技能 · deploy · 上线流程');
  expect(rows[1]).toHaveAccessibleName('Deploy pipeline · m2 · 技能 · deploy · 上线流程');

  // Pick the first, then the second: the tray keeps them apart the same way.
  await user.keyboard('{Enter}');
  expect(spies.picks).toEqual([MACHINE_SKILL_ONE]);
  await user.type(input(), '$');
  await screen.findByRole('option', { name: /Deploy pipeline · m2/ });
  await user.keyboard('{ArrowDown}{Enter}');
  expect(spies.picks).toEqual([MACHINE_SKILL_ONE, MACHINE_SKILL_TWO]);

  const chips = within(screen.getByRole('list', { name: '本条消息的引用' })).getAllByRole('listitem');
  expect(chips).toHaveLength(2);
  expect(chips[0]).toHaveTextContent('Deploy pipeline · m1');
  expect(chips[1]).toHaveTextContent('Deploy pipeline · m2');
  expect(within(chips[0]!).getByRole('button', { name: '移除引用 Deploy pipeline · m1' })).toBeInTheDocument();
  expect(within(chips[1]!).getByRole('button', { name: '移除引用 Deploy pipeline · m2' })).toBeInTheDocument();
});

test('a search word goes to the service as q=, once, after the typing pauses', async () => {
  holdClock();
  try {
    const { service } = mount();
    const asked = (): string[] =>
      service.reads.filter((path) => path.startsWith('/api/projects/p1/composer-references'));

    // One whole word arrives at once, as a paste does; the trigger is recognised at its end.
    fireEvent.change(input(), { target: { value: '/deploy' } });
    expect(screen.getByRole('listbox', { name: '引用' })).toBeInTheDocument();
    // Nothing has been asked of the service yet — not even the browse page the word makes
    // pointless: the menu waits for the typing to pause.
    expect(asked()).toEqual([]);

    await pass(100);
    expect(asked()).toEqual([]);
    await pass(150);
    expect(asked()).toEqual(['/api/projects/p1/composer-references?q=deploy&scope=skills']);

    // And it is asked once: going on does not send the same word again.
    await pass(500);
    expect(asked()).toEqual(['/api/projects/p1/composer-references?q=deploy&scope=skills']);
  } finally {
    vi.useRealTimers();
  }
});

test('each trigger asks the catalogue for the one scope it browses, and @file asks it nothing', async () => {
  // The service answers only the groups `scope` names, so a caller that asked for the wrong ones
  // would be handed rows it cannot show — and a caller that asked for `@file` anything at all
  // would pay for a read nothing renders. The scopes: skills for `/` and `$`, the one category an
  // `@` prefix names (knowledge words included, because they name the Wiki), and the `context`
  // alias for the four catalogue groups a bare `@` browses.
  const answers: ComposerReferenceCatalogue[] = [];
  const record: Handler = (call) => {
    const answer = respond(call);
    if (call.path.startsWith('/api/projects/p1/composer-references')) answers.push(answer as ComposerReferenceCatalogue);
    return answer;
  };
  const { user, service } = mount({}, record);
  const box = input();
  const asks = (): string[] => service.reads.filter((path) => path.startsWith('/api/projects/p1/composer-references'));
  const lastScope = (): string | null => new URLSearchParams(splitPath(asks().at(-1)!)[1]).get('scope');

  await user.type(box, '/');
  await screen.findByRole('group', { name: '技能' });
  await waitFor(() => expect(lastScope()).toBe('skills'));
  // Skills alone: no Wiki, task, machine or pool group came back at all.
  const forSlash = answers.at(-1)!;
  expect(forSlash.skills.length).toBeGreaterThan(0);
  expect([forSlash.knowledge, forSlash.wiki_pages, forSlash.tasks, forSlash.machines, forSlash.pools])
    .toEqual([[], [], [], [], []]);

  await user.clear(box);
  await user.type(box, '@');
  await screen.findByRole('group', { name: '知识 / Wiki' });
  await waitFor(() => expect(lastScope()).toBe('context'));

  // A knowledge word is a Wiki prefix now, and asks for the Wiki group's own scope.
  await user.clear(box);
  await user.type(box, '@knowledge');
  await waitFor(() => expect(lastScope()).toBe('wiki'));

  await user.clear(box);
  await user.type(box, '@task 整理');
  await waitFor(() => expect(lastScope()).toBe('task'));
  await waitFor(() => expect(new URLSearchParams(splitPath(asks().at(-1)!)[1]).get('q')).toBe('整理'));

  // `@file`'s rows come from the file read; the catalogue is never asked for them. Typed in one
  // go, so no intermediate word (a bare `@`, say) is what asked for anything.
  const before = asks().length;
  await user.clear(box);
  fireEvent.change(box, { target: { value: '@file' } });
  await screen.findByRole('option', { name: /design-spec\.md/ });
  expect(asks()).toHaveLength(before);
});

const MANY_SKILLS: ComposerSkillRef[] = Array.from({ length: 10 }, (_, index) => ({
  kind: 'skill', id: `host:many-${index}`, ref_id: `dir-many-${index}`, slug: `many-${index}`,
  title: `Many skill ${index}`, detail: '', origin: 'directory', revision: 1, machine_id: null,
}));
// The service's page is six rows here, as a real browse cap would be: ten skills are two pages,
// and the seventh only ever arrives because the menu asked for it.
const PAGED = catalogueService(
  { skills: MANY_SKILLS, wiki_pages: [], tasks: [], machines: [], pools: [] },
  { browse: 6, search: 6 },
);

test('a group the service kept rows back for offers 继续加载, and the page it asks for is appended', async () => {
  const { user, service } = mount({}, PAGED);
  await user.type(input(), '/');
  const group = await screen.findByRole('group', { name: '技能' });
  // The page the service sent, then the row that asks for the next one.
  expect(within(group).getAllByRole('option').map((option) => option.querySelector('span')?.textContent))
    .toEqual([...MANY_SKILLS.slice(0, 6).map((skill) => skill.title), '继续加载…']);

  const more = within(group).getByRole('option', { name: '继续加载… · 技能' });
  await user.click(more);

  // The next page is asked for at the offset the menu has already shown, and appended after it.
  await waitFor(() => expect(service.reads).toContain('/api/projects/p1/composer-references?offset=6&scope=skills'));
  await waitFor(() => expect(within(screen.getByRole('group', { name: '技能' })).getAllByRole('option')).toHaveLength(10));
  const rows = within(screen.getByRole('group', { name: '技能' })).getAllByRole('option');
  expect(rows.map((option) => option.querySelector('span')?.textContent))
    .toEqual(MANY_SKILLS.map((skill) => skill.title));
  // The service kept nothing more back after that page, so the row is gone.
  expect(screen.queryByRole('option', { name: /继续加载/ })).toBeNull();
});

const BULK_SKILLS: ComposerSkillRef[] = Array.from({ length: 300 }, (_, index) => ({
  kind: 'skill', id: `host:bulk-${index}`, ref_id: `dir-bulk-${index}`,
  slug: index === 200 ? 'perf-299' : `bulk-${index}`,
  title: index === 200 ? 'perf-299' : `Bulk skill ${index}`,
  detail: '', origin: 'directory', revision: 1, machine_id: null,
}));
// A browse page of 200, so the 201st skill is one the menu never sees until it is searched for.
const BULK = catalogueService(
  { skills: BULK_SKILLS, wiki_pages: [], tasks: [], machines: [], pools: [] },
  { browse: 200, search: 60 },
);

test('a skill past the browse cap is still found by searching for it, and can be picked', async () => {
  const { user, spies } = mount({}, BULK);
  const box = input();
  await user.type(box, '/');
  const group = await screen.findByRole('group', { name: '技能' });
  expect(within(group).getAllByRole('option')).toHaveLength(201);
  expect(screen.queryByRole('option', { name: /perf-299/ })).toBeNull();

  await user.clear(box);
  await user.type(box, '/perf-299');
  const found = await screen.findByRole('option', { name: /perf-299/ });
  await settled(spies);
  await user.keyboard('{Enter}');
  expect(found).toHaveAccessibleName(/perf-299/);
  expect(spies.picks).toEqual([BULK_SKILLS[200]]);
  expect(spies.applied.some((call) => call.value.includes('perf-299'))).toBe(false);
});

test('a search word that clears gives up the page the last browse stopped at', async () => {
  // The remembered offset belongs to the word it was browsed under. Coming back to a browse from
  // a search used to reuse it: the menu asked for the 200th row of a word whose first page it had
  // never shown, and only the tail of the list came back. Every word change — clearing included —
  // starts again at the first page, while a "load more" under the same word is left alone.
  holdClock();
  try {
    const { service } = mount({}, BULK);
    const box = input();
    const asked = (): string[] =>
      service.reads.filter((path) => path.startsWith('/api/projects/p1/composer-references'));
    const skills = () => within(screen.getByRole('group', { name: '技能' })).getAllByRole('option');

    fireEvent.change(box, { target: { value: '/' } });
    await act(async () => { await pass(0); });
    expect(skills()).toHaveLength(201);

    // A "load more" under this word is the same word's next page: it is asked at the offset the
    // menu has already shown, and appended.
    fireEvent.click(within(screen.getByRole('group', { name: '技能' })).getByRole('option', { name: '继续加载… · 技能' }));
    await act(async () => { await pass(0); });
    await waitFor(() => expect(skills()).toHaveLength(300));
    expect(asked()).toContain('/api/projects/p1/composer-references?offset=200&scope=skills');

    fireEvent.change(box, { target: { value: '/perf-299' } });
    await act(async () => { await pass(250); });
    await waitFor(() => expect(skills()).toHaveLength(1));

    // Clearing the word goes back to the browse — at its first page, not at the 200th row.
    const before = asked().length;
    fireEvent.change(box, { target: { value: '/' } });
    await act(async () => { await pass(0); });
    const after = asked().slice(before);
    expect(after).toContain('/api/projects/p1/composer-references?scope=skills');
    expect(after).not.toContain('/api/projects/p1/composer-references?offset=200&scope=skills');
    await waitFor(() => expect(skills()).toHaveLength(201));
  } finally {
    vi.useRealTimers();
  }
});

function wikiPage(vault: string, name: string): ComposerWikiRef {
  return {
    kind: 'wiki', vault_id: vault, vault: `${vault} 库`, page_id: `${vault}-${name}`,
    path: `ops/${name}.md`, title: name, detail: '', loading: 'on_demand', commit: 'abc', indexed_commit: 'abc',
  };
}
const WIKI_ZETA = wikiPage('v2', 'zeta');
// A project granted two Wiki vaults, each with rows past a browse page of two.
const TWO_VAULTS = catalogueService(
  {
    ...FULL,
    wiki_pages: [
      wikiPage('v1', 'alpha'), wikiPage('v1', 'beta'), wikiPage('v1', 'gamma'),
      WIKI_ZETA, wikiPage('v2', 'delta'), wikiPage('v2', 'epsilon'),
    ],
  },
  { browse: 2, search: 60 },
);

test('the Wiki group is reached by name, not by a next page one flat offset cannot ask for', async () => {
  const { user, spies } = mount({}, TWO_VAULTS);
  const box = input();
  await user.type(box, '@');

  // Wiki: the service pages each vault on its own offset, so what this menu can count (one flat
  // number of shown rows) is no vault's offset — two rows from each vault on show, and no row
  // offering a page that would skip the rest of either.
  const wiki = within(await screen.findByRole('group', { name: '知识 / Wiki' }));
  expect(wiki.getAllByRole('option')).toHaveLength(4);
  expect(wiki.queryByRole('option', { name: /继续加载/ })).toBeNull();

  // What the page left out is still reachable: a search word filters every vault before its cap.
  await user.clear(box);
  await user.type(box, '@wiki zeta');
  await screen.findByRole('option', { name: /zeta/ });
  await settled(spies);
  await user.keyboard('{Enter}');
  expect(spies.picks).toEqual([WIKI_ZETA]);
  expect(box).toHaveValue('');
});

test('the arrows scroll the highlighted choice into the menu\'s own view', async () => {
  const { user } = mount();
  const box = input();
  await user.type(box, '/');
  await screen.findByRole('group', { name: '技能' });
  const options = screen.getAllByRole('option');
  const scroll = vi.mocked(Element.prototype.scrollIntoView);
  scroll.mockClear();

  await user.click(box);
  await user.keyboard('{ArrowDown}');
  expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
  expect(scroll.mock.contexts.at(-1)).toBe(options[1]);

  await user.keyboard('{End}');
  expect(scroll.mock.contexts.at(-1)).toBe(options.at(-1));
});

test('a composer near the top opens the menu below itself, and back above when there is room', async () => {
  const { user } = mount();
  const box = input();
  const anchor = box.parentElement!;
  const rect = (top: number, bottom: number): DOMRect => ({
    top, bottom, left: 0, right: 375, width: 375, height: bottom - top, x: 0, y: top,
    toJSON: () => ({}),
  }) as DOMRect;
  // A tall composer sitting at the top of the viewport: nothing above it, and 162px below.
  const measured = vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(rect(10, 600));

  await user.type(box, '/');
  await screen.findByRole('group', { name: '技能' });
  const panel = screen.getByRole('listbox', { name: '引用' });
  expect(panel).toHaveClass('top-full');
  expect(panel).not.toHaveClass('bottom-full');
  // The list takes what is left of that space (768 - 600 - 6 - 64), under the `max-h-56` cap.
  const list = panel.querySelector<HTMLElement>('.overflow-y-auto')!;
  expect(Number.parseInt(list.style.maxHeight, 10)).toBe(98);

  // The page moves: now there is room above and almost none below, so it opens upward again.
  measured.mockReturnValue(rect(600, 700));
  fireEvent(window, new Event('resize'));
  await waitFor(() => expect(panel).toHaveClass('bottom-full'));
  expect(panel).not.toHaveClass('top-full');
  expect(Number.parseInt(list.style.maxHeight, 10)).toBe(224);
});

test('the menu is announced as one single-choice list, each option as one readable name', async () => {
  const { user } = mount({ seedPicked: [WIKI] });
  const box = input();
  await user.type(box, '@wiki');

  const listbox = await screen.findByRole('listbox', { name: '引用' });
  expect(listbox).toHaveAttribute('aria-multiselectable', 'false');
  expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(['知识 / Wiki']);

  const picked = screen.getByRole('option', { name: /^部署手册/ });
  expect(picked.id).not.toBe('');
  expect(picked).toHaveAttribute('aria-selected', 'true');
  expect(picked).toHaveAttribute('aria-disabled', 'true');
  // One name, the page's loading included: the badge is drawn on the row, and a reader hears the
  // button by this name rather than by its fragments.
  expect(picked).toHaveAccessibleName(`部署手册 · Wiki · deploy runbook · ${WIKI_LOADING_LABELS.on_demand} · 已引用`);

  // A menu with nothing to show still speaks its state. Empty is not the same as settled: the
  // live region may still be saying the search is going, so this waits for "no match".
  await user.clear(box);
  await user.type(box, '@wiki 不存在的条目');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('没有匹配的引用'));
  expect(screen.queryAllByRole('option')).toHaveLength(0);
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
  // Every word that used to name the ledger's knowledge group names the Wiki group now.
  expect(parseReferenceQuery('@', '知识')).toEqual({ category: 'wiki', text: '' });
  expect(parseReferenceQuery('@', 'knowledge')).toEqual({ category: 'wiki', text: '' });
  expect(parseReferenceQuery('@', 'wikis')).toEqual({ category: 'wiki', text: '' });
  expect(parseReferenceQuery('@', 'wiki页面')).toEqual({ category: 'wiki', text: '' });
  expect(parseReferenceQuery('@', 'wiki页')).toEqual({ category: 'wiki', text: '' });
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
  expect(rankComposerReferences([{ label: 'Manual', detail: 'deployment guide' }], 'dpg')).toHaveLength(1);
  expect(rankComposerReferences([{ label: 'deployment guide', slug: null }], 'dpg')).toHaveLength(1);
  // No query keeps the given order.
  expect(rankComposerReferences(items, '  ').map((item) => item.label)).toEqual(items.map((item) => item.label));
});

test('changing a paged task prefix to machines opens the first machine page', async () => {
  const { service, user } = mount({}, catalogueService(FULL, { browse: 1, search: 10 }));
  fireEvent.change(input(), { target: { value: '@task' } });
  await user.click(await screen.findByRole('option', { name: /继续加载/ }));
  await waitFor(() => expect(service.reads).toContain('/api/projects/p1/composer-references?offset=1&scope=task'));
  fireEvent.change(input(), { target: { value: '@machine' } });
  await screen.findByRole('option', { name: /gpu-01/ });
  expect(service.reads).toContain('/api/projects/p1/composer-references?scope=machine');
  expect(service.reads).not.toContain('/api/projects/p1/composer-references?offset=1&scope=machine');
});
