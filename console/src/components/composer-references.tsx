// What the console's chat box offers while the owner types `/` or `@`: the project's skills and
// quick commands, and the knowledge, wiki pages, files, tasks, machines and pools an `@` names.
// A pick turns into a chip (the caller renders it) or, for a project file, an attachment, so the
// body keeps no text for it — a reference travels in the message's attachments payload
// (shared/composer-references.ts). The trigger scan and the text replacement are imported from the
// inline menu this replaces rather than written a second time.
import { useQuery } from '@tanstack/react-query';
import { BookOpen, Boxes, Check, FileText, Library, ListTodo, Monitor, Sparkles, Terminal, X } from 'lucide-react';
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  composerReferenceKey,
  composerReferenceName,
  type ComposerReference,
} from '@shared/composer-references.ts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatFileSize } from '@/components/project-files';
import {
  detectComposerTrigger,
  formatAccountUsageSummary,
  replaceTriggerText,
  type ComposerTriggerKind,
  type DetectedTrigger,
} from '@/components/composer-triggers';
import { useI18n, type I18nContextValue } from '@/lib/i18n';
import { accountsQuery, composerReferencesQuery, projectFilesQuery } from '@/lib/queries';
import type { ProjectFileSummary } from '@/lib/types';
import { cn } from '@/lib/utils';

// The vocabulary an `@` prefix is written in: the six reference kinds plus project files, which
// are a category of their own in the menu but never a `ComposerReference`.
export type ComposerRefCategory = 'skill' | 'knowledge' | 'wiki' | 'file' | 'task' | 'machine' | 'pool';

export interface ParsedReferenceQuery {
  category: ComposerRefCategory | null;
  text: string;
}

// `@file`, `@files` and `@文件` all mean the file group; the same for every other group. A prefix
// is only honoured when the word before the separator is one of these, so `@src/app.ts` searches
// for that path instead of reading `src` as a category. The Chinese words are matcher vocabulary,
// not copy: nothing here is shown.
const CATEGORY_ALIASES: Record<string, ComposerRefCategory> = {
  file: 'file', files: 'file', '文件': 'file', // i18n-ignore
  wiki: 'wiki', wikis: 'wiki', 'wiki页面': 'wiki', 'wiki页': 'wiki', '知识库': 'wiki', // i18n-ignore
  task: 'task', tasks: 'task', '任务': 'task', // i18n-ignore
  machine: 'machine', machines: 'machine', '机器': 'machine', '节点': 'machine', // i18n-ignore
  pool: 'pool', pools: 'pool', '池': 'pool', '算力池': 'pool', '弹性池': 'pool', // i18n-ignore
  knowledge: 'knowledge', '知识': 'knowledge', // i18n-ignore
  skill: 'skill', skills: 'skill', '技能': 'skill', // i18n-ignore
};

// `file:报告`, `file/报告` and a bare `file` all name the file group. A bare `@file` lists every
// file rather than searching for one called "file"; a file that really is named `file` is reached
// with `@file:` or by another word of its name — a deliberate trade for a short prefix.
export function parseReferenceQuery(kind: ComposerTriggerKind, rawQuery: string): ParsedReferenceQuery {
  const trimmed = rawQuery.trim();
  const query = trimmed.startsWith(kind) ? trimmed.slice(kind.length).trim() : trimmed;
  // `$` only ever names skills, and `/` mixes skills with commands, so neither resolves a prefix
  // vocabulary; only `@` carries one.
  if (kind === '$') return { category: 'skill', text: query };
  if (kind === '/') return { category: null, text: query };
  const separator = query.search(/[:/\s]/);
  const head = (separator === -1 ? query : query.slice(0, separator)).toLowerCase();
  const category: ComposerRefCategory | undefined = CATEGORY_ALIASES[head];
  if (category === undefined) return { category: null, text: query };
  return { category, text: separator === -1 ? '' : query.slice(separator + 1).trim() };
}

// The trigger scan, which is still the inline menu's: the word under the caret, and only when that
// word begins with `$`, `@` or `/`.
export function detectComposerReference(text: string, caret: number): DetectedTrigger | null {
  return detectComposerTrigger(text, caret);
}

// What the menu acts on. `detectComposerReference` only ever sees one whitespace-free token, but
// the owner also types `@task 整理` — a category prefix, a space, then the word to search for. When
// the word under the caret is not itself a trigger, the category prefix just before it is taken
// instead. The exported scan above keeps its old semantics; only the menu reads this.
function referenceTrigger(text: string, caret: number): DetectedTrigger | null {
  const direct = detectComposerReference(text, caret);
  if (direct) return direct;
  const clamped = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, clamped);
  let wordStart = clamped;
  while (wordStart > 0 && !/\s/.test(before[wordStart - 1]!)) wordStart -= 1;
  if (wordStart === 0) return null;
  let wordEnd = wordStart;
  while (wordEnd > 0 && /\s/.test(before[wordEnd - 1]!)) wordEnd -= 1;
  let start = wordEnd;
  while (start > 0 && !/\s/.test(before[start - 1]!)) start -= 1;
  if (start === wordEnd) return null;
  const character = before[start];
  // Only `@` has a prefix vocabulary; `$` and `/` are single words.
  if (character !== '@') return null;
  const parsed = parseReferenceQuery(character, before.slice(start + 1, wordEnd));
  if (parsed.category === null || parsed.text !== '') return null;
  return { kind: character, query: before.slice(start + 1, clamped), start, end: clamped };
}

export interface ComposerRankableItem {
  label: string;
  slug?: string | null;
  detail?: string;
}

// Code-point order, so the same title always sorts to the same place on any machine.
function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const one = left[index]!.codePointAt(0)!;
    const other = right[index]!.codePointAt(0)!;
    if (one !== other) return one - other;
  }
  return left.length - right.length;
}

function isSubsequence(text: string, query: string): boolean {
  let at = 0;
  for (const character of text) {
    if (character === query[at]) at += 1;
    if (at === query.length) return true;
  }
  return at === query.length;
}

// Lower is better; null means the item does not match. Exact slug or title first, then a title
// prefix, then a slug prefix, then any substring, then a fuzzy subsequence — Chinese included,
// by substring, with no pinyin table.
function matchScore(item: ComposerRankableItem, query: string): number | null {
  const label = item.label.toLowerCase();
  const slug = (item.slug ?? '').toLowerCase();
  const detail = (item.detail ?? '').toLowerCase();
  if (label === query || (slug !== '' && slug === query)) return 0;
  if (label.startsWith(query)) return 1;
  if (slug !== '' && slug.startsWith(query)) return 2;
  if (label.includes(query) || (slug !== '' && slug.includes(query)) || detail.includes(query)) return 3;
  if (isSubsequence(label, query) || (slug !== '' && isSubsequence(slug, query))) return 4;
  return null;
}

export function rankComposerReferences<T extends ComposerRankableItem>(items: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...items];
  return items
    .map((item, index) => ({ item, index, score: matchScore(item, needle) }))
    .filter((row): row is { item: T; index: number; score: number } => row.score !== null)
    .sort((left, right) =>
      left.score - right.score
      || compareCodePoints(left.item.label, right.item.label)
      || left.index - right.index)
    .map((row) => row.item);
}

// How many of one group a browse shows, and how many results one search may carry. A skill
// browse — a bare `/` or `$` — carries the search ceiling rather than the preview: the project's
// own catalogue is what bounds it, and the owner has to be able to reach every skill it holds.
const GROUP_PREVIEW = 6;
const MATCH_LIMIT = 60;

// Where the panel stands and how much of it the viewport can hold. The menu opens upward when
// there is room above the composer and flips below it when there is not; either way the list
// takes what the measured space allows, between a floor of a few rows and `max-h-56`.
const MENU_GAP_PX = 6;
const MENU_CHROME_PX = 64;
const MENU_MIN_PX = 96;
const MENU_MAX_PX = 224;

export type ComposerOptionKind = ComposerRefCategory | 'command';

const OPTION_ICONS = {
  skill: Sparkles,
  knowledge: BookOpen,
  wiki: Library,
  file: FileText,
  task: ListTodo,
  machine: Monitor,
  pool: Boxes,
  command: Terminal,
} as const;

const KIND_BADGE_KEYS: Record<ComposerOptionKind, string> = {
  skill: 'proj.composer.kindSkill',
  knowledge: 'proj.composer.kindKnowledge',
  wiki: 'proj.composer.kindWiki',
  file: 'proj.composer.kindFile',
  task: 'proj.composer.kindTask',
  machine: 'proj.composer.kindMachine',
  pool: 'proj.composer.kindPool',
  command: 'proj.composer.kindCommand',
};

const GROUP_KEYS: Record<ComposerOptionKind, string> = {
  skill: 'proj.composer.groupSkills',
  knowledge: 'proj.composer.groupKnowledge',
  wiki: 'proj.composer.groupWiki',
  file: 'proj.composer.groupFiles',
  task: 'proj.composer.groupTasks',
  machine: 'proj.composer.groupMachines',
  pool: 'proj.composer.groupPools',
  command: 'proj.composer.groupCommands',
};

// The chips of one message, in the order the groups appear.
const REFERENCE_ORDER: Record<ComposerReference['kind'], number> = {
  skill: 0, knowledge: 1, wiki: 2, task: 3, machine: 4, pool: 5,
};

function referenceDetail(reference: ComposerReference): string {
  if (reference.kind === 'wiki') return reference.detail || reference.path;
  if (reference.kind === 'machine') return reference.detail || (reference.pool_id ?? '');
  if (reference.kind === 'task') return reference.detail || reference.state;
  return reference.detail;
}

// What a row shows beside its title. A skill has a slug only when it lives in a directory that
// names it — the host's own, or a machine's. A ledger entry's identity is a ULID, which is exact
// but unreadable: showing it would push the one-line note out of a 375px row and tell the owner
// nothing they can use, so it stays in the accessible name and the chip's tooltip instead.
function referenceSlug(reference: ComposerReference): string | null {
  switch (reference.kind) {
    case 'skill': return reference.slug;
    case 'knowledge': return reference.id;
    case 'wiki': return reference.path;
    case 'task': return reference.id;
    case 'machine': return reference.id;
    case 'pool': return reference.id;
  }
}

interface ComposerOption {
  key: string;
  category: ComposerOptionKind;
  label: string;
  slug: string | null;
  detail: string;
  reference: ComposerReference | null;
  file: ProjectFileSummary | null;
  command: 'usage' | 'status' | null;
}

interface ComposerSection {
  key: string;
  // The group a titled section shows; null for a flat, already-ranked result list.
  labelKey: string | null;
  entries: ComposerOption[];
}

function optionFromReference(reference: ComposerReference): ComposerOption {
  return {
    key: composerReferenceKey(reference),
    category: reference.kind,
    label: composerReferenceName(reference),
    slug: referenceSlug(reference),
    detail: referenceDetail(reference),
    reference,
    file: null,
    command: null,
  };
}

function optionFromFile(file: ProjectFileSummary): ComposerOption {
  return {
    key: `file:${file.id}`,
    category: 'file',
    label: file.name,
    slug: file.name,
    detail: formatFileSize(file.size),
    reference: null,
    file,
    command: null,
  };
}

function commandMatches(command: ComposerOption, query: string): boolean {
  if (query === '') return true;
  const needle = query.toLowerCase();
  return command.label.slice(1).toLowerCase().includes(needle)
    || (command.slug ?? '').toLowerCase().includes(needle)
    || command.detail.toLowerCase().includes(needle);
}

// What a screen reader hears for one choice, in one name: the thing, what kind of thing it is,
// the directory name a skill is known by when that says more than its title, the one-line note,
// and whether the message already carries it. Assembled here so the row's fragments are read
// as one choice rather than a pile of text.
function optionAriaLabel(option: ComposerOption, showsSlug: boolean, alreadyPicked: boolean, t: I18nContextValue['t']): string {
  const parts = [option.label, t(KIND_BADGE_KEYS[option.category])];
  if (showsSlug && option.slug !== null) parts.push(option.slug);
  // A ledger skill has no slug, and the row no longer prints its ULID: the exact id a Task's
  // `skill_ids` takes is said here instead, where it costs the row no width.
  if (option.reference?.kind === 'skill' && option.slug === null && option.reference.ref_id !== null) {
    parts.push(`skill_id=${option.reference.ref_id}`);
  }
  if (option.detail !== '') parts.push(option.detail);
  if (alreadyPicked) parts.push(t('proj.composer.refPickedAria'));
  return parts.join(' · ');
}

// Whether a row shows the slug beside its title. Only a skill is named by one: for the other
// kinds the slug is the entry's own id, which the row would only be reciting.
function optionShowsSlug(option: ComposerOption): boolean {
  return option.category === 'skill' && option.slug !== null && option.slug !== option.label;
}

export interface ComposerReferenceController {
  open: boolean;
  /** The option the arrows currently sit on, for the textarea's aria-activedescendant. */
  activeOptionId: string | null;
  handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean;
}

/** What the caller needs to put on the textarea: whether the menu is open, what it points at,
 * and how many choices it offers. */
export interface ComposerReferenceMenuState {
  open: boolean;
  activeOptionId: string | null;
  listboxId: string;
  optionCount: number;
}

export interface ComposerReferenceMenuProps {
  projectId: string | null;
  value: string;
  caret: number;
  disabled?: boolean;
  /** IME composing: no menu, no trigger recognition, no key taken. */
  composing?: boolean;
  controllerRef?: MutableRefObject<ComposerReferenceController>;
  /** The references already on the message (not files), to mark and to spare a second add. */
  picked: readonly ComposerReference[];
  /** How many references one message may carry (the caller passes MAX_MESSAGE_REFERENCES). */
  max: number;
  onApply: (nextValue: string, nextCaret: number) => void;
  onPick: (reference: ComposerReference) => void;
  onPickFile: (file: ProjectFileSummary) => void;
  onUsageAction?: (summary: string) => void;
  onStateChange?: (state: ComposerReferenceMenuState) => void;
}

function MenuNotice({ children }: { children: ReactNode }): ReactElement {
  return <div className="px-3 py-2 text-xs text-muted-foreground">{children}</div>;
}

export function ComposerReferenceMenu({
  projectId,
  value,
  caret,
  disabled = false,
  composing = false,
  controllerRef,
  picked,
  max,
  onApply,
  onPick,
  onPickFile,
  onUsageAction,
  onStateChange,
}: ComposerReferenceMenuProps): ReactElement | null {
  const { t } = useI18n();
  const listboxId = useId();
  const [dismissKey, setDismissKey] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  // While an IME is composing, a trigger is neither recognised nor a key taken.
  const detected = useMemo(
    () => (disabled || composing ? null : referenceTrigger(value, caret)),
    [disabled, composing, value, caret],
  );
  // `$` and `/` offer skills, `@` the context references; anything else is prose.
  const trigger = detected
    && (detected.kind === '@' || detected.kind === '/' || detected.kind === '$')
    ? detected
    : null;
  // Escape forgets this fragment (`start:kind`) until the text or caret leaves it.
  const currentKey = trigger ? `${trigger.start}:${trigger.kind}` : null;
  const isDismissed = currentKey !== null && currentKey === dismissKey;
  const activeTrigger = isDismissed ? null : trigger;
  const activeKind = activeTrigger?.kind ?? null;

  useEffect(() => {
    if (currentKey === null) setDismissKey(null);
    setActiveIndex(0);
  }, [currentKey, trigger?.query]);

  // Only fetched while the trigger that needs them is open; never retried on a refusal.
  const catalogue = useQuery({
    ...composerReferencesQuery(projectId ?? '__none__'),
    enabled: Boolean(projectId) && (activeKind === '@' || activeKind === '/' || activeKind === '$'),
    retry: false,
  });
  const projectFiles = useQuery({
    ...projectFilesQuery(projectId ?? '__none__'),
    enabled: Boolean(projectId) && activeKind === '@',
    retry: false,
  });
  const accounts = useQuery({
    ...accountsQuery,
    enabled: activeKind === '/',
    retry: false,
  });

  const sections = useMemo<ComposerSection[]>(() => {
    if (!activeTrigger) return [];
    const data = catalogue.data;
    const referencesOf = (category: Exclude<ComposerRefCategory, 'file'>): ComposerReference[] => {
      if (!data) return [];
      switch (category) {
        case 'skill': return data.skills;
        case 'knowledge': return data.knowledge;
        case 'wiki': return data.wiki_pages;
        case 'task': return data.tasks;
        case 'machine': return data.machines;
        case 'pool': return data.pools;
      }
    };
    const optionsOf = (category: ComposerRefCategory): ComposerOption[] =>
      category === 'file'
        ? (projectFiles.data?.files ?? []).map(optionFromFile)
        : referencesOf(category).map(optionFromReference);

    const groups: ComposerSection[] = [];
    if (activeTrigger.kind === '/' || activeTrigger.kind === '$') {
      // `$` and `/` both name skills; their prefix carries no category, so `parseReferenceQuery`
      // only strips the trigger word and hands back the search text. Every skill the service sent
      // is offered — the catalogue is where the bound lives, and one cap in one place is what
      // keeps the box from offering less than the service is willing to name.
      const query = parseReferenceQuery(activeTrigger.kind, activeTrigger.query).text;
      const skills = rankComposerReferences(optionsOf('skill'), query);
      if (skills.length > 0) groups.push({ key: 'skills', labelKey: GROUP_KEYS.skill, entries: skills });
      // The quick commands belong to `/` alone; `$` is the skills trigger and nothing else.
      if (activeTrigger.kind === '$') return groups;
      const commandOptions: ComposerOption[] = [
        {
          key: 'command:usage',
          category: 'command',
          label: '/usage',
          slug: 'usage',
          detail: accounts.data
            ? t('proj.composer.cmdUsageDetailCount', { count: accounts.data.accounts.length })
            : t('proj.composer.cmdUsageDetailDefault'),
          reference: null,
          file: null,
          command: 'usage',
        },
        {
          key: 'command:status',
          category: 'command',
          label: '/status',
          slug: 'status',
          detail: t('proj.composer.cmdStatusDetail'),
          reference: null,
          file: null,
          command: 'status',
        },
      ];
      const commands = commandOptions.filter((command) => commandMatches(command, query));
      if (commands.length > 0) groups.push({ key: 'commands', labelKey: GROUP_KEYS.command, entries: commands });
      return groups;
    }

    const parsed = parseReferenceQuery('@', activeTrigger.query);
    const categories: ComposerRefCategory[] = parsed.category
      ? [parsed.category]
      : ['knowledge', 'wiki', 'file', 'task', 'machine', 'pool'];
    // A word to search for is ranked across every category at once, so the best match is first
    // wherever it lives; a bare prefix, or no prefix at all, browses the groups in order.
    if (parsed.text !== '') {
      const matches = rankComposerReferences(categories.flatMap(optionsOf), parsed.text).slice(0, MATCH_LIMIT);
      return matches.length > 0
        ? [{ key: 'matches', labelKey: parsed.category ? GROUP_KEYS[parsed.category] : null, entries: matches }]
        : [];
    }
    for (const category of categories) {
      const entries = optionsOf(category).slice(0, GROUP_PREVIEW);
      if (entries.length > 0) groups.push({ key: category, labelKey: GROUP_KEYS[category], entries });
    }
    return groups;
  }, [activeTrigger, catalogue.data, projectFiles.data, accounts.data, t]);

  const options = useMemo(() => sections.flatMap((section) => section.entries), [sections]);
  const optionIndexes = useMemo(
    () => new Map(options.map((option, index) => [option.key, index] as const)),
    [options],
  );
  const pickedKeys = useMemo(() => new Set(picked.map(composerReferenceKey)), [picked]);
  const atCapacity = picked.length >= max;
  const safeIndex = options.length > 0 ? activeIndex % options.length : 0;
  const isOpen = activeTrigger !== null;
  const activeOptionId = isOpen && options.length > 0 ? `${listboxId}-option-${safeIndex}` : null;
  const failure = queryFailure(catalogue) ?? queryFailure(projectFiles) ?? queryFailure(accounts);
  const loading = isOpen && options.length === 0
    && (catalogue.isLoading || (activeKind === '@' && projectFiles.isLoading) || (activeKind === '/' && accounts.isLoading));

  // The list the highlights move through, and the panel the viewport is measured around.
  const listRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [spaceAbove, setSpaceAbove] = useState<number | null>(null);
  const [spaceBelow, setSpaceBelow] = useState<number | null>(null);

  // The highlighted choice follows the arrows into view. `block: 'nearest'` leaves the page
  // where it is whenever the menu's own list can hold the row.
  useEffect(() => {
    if (activeOptionId === null) return;
    const list = listRef.current;
    if (!list) return;
    const option = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'))
      .find((each) => each.id === activeOptionId);
    option?.scrollIntoView({ block: 'nearest' });
  }, [activeOptionId]);

  // How much room the viewport leaves above and below the composer the menu belongs to, taken
  // when the menu opens and again whenever the page moves or is resized.
  useEffect(() => {
    if (!isOpen) {
      setSpaceAbove(null);
      setSpaceBelow(null);
      return;
    }
    const measure = (): void => {
      const anchor = panelRef.current?.parentElement;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      setSpaceAbove(rect.top - MENU_GAP_PX);
      setSpaceBelow(window.innerHeight - rect.bottom - MENU_GAP_PX);
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [isOpen]);

  // Not enough room above for a usable panel, and more below: the menu flips under the box.
  const opensBelow = spaceAbove !== null && spaceBelow !== null
    && spaceAbove < MENU_MIN_PX + MENU_CHROME_PX && spaceBelow > spaceAbove;
  const openingSpace = opensBelow ? spaceBelow : spaceAbove;
  const listMaxHeight = openingSpace === null
    ? null
    : Math.max(MENU_MIN_PX, Math.min(MENU_MAX_PX, openingSpace - MENU_CHROME_PX));

  function confirm(option: ComposerOption): void {
    if (!activeTrigger) return;
    const cleared = replaceTriggerText(value, activeTrigger, '');
    if (option.command === 'usage') {
      const summary = formatAccountUsageSummary(accounts.data);
      if (onUsageAction) {
        onApply(cleared.text, cleared.caret);
        onUsageAction(summary);
      } else {
        const inserted = replaceTriggerText(value, activeTrigger, `${summary} `);
        onApply(inserted.text, inserted.caret);
      }
      return;
    }
    if (option.command === 'status') {
      const inserted = replaceTriggerText(value, activeTrigger, t('proj.composer.cmdStatusInsert'));
      onApply(inserted.text, inserted.caret);
      return;
    }
    if (option.file) {
      onApply(cleared.text, cleared.caret);
      onPickFile(option.file);
      return;
    }
    if (option.reference) {
      // Dedupe and the ceiling belong to the caller, which holds the message's references; the
      // menu only marks what is on the message and warns while the message is full.
      onApply(cleared.text, cleared.caret);
      onPick(option.reference);
    }
  }

  // Published at commit time (not during render) so modified shortcuts keep working.
  useLayoutEffect(() => {
    if (!controllerRef) return;
    controllerRef.current = {
      open: isOpen,
      activeOptionId,
      handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || composing) return false;
        if (!isOpen) return false;
        if (event.key === 'Escape') {
          event.preventDefault();
          if (currentKey) setDismissKey(currentKey);
          return true;
        }
        if (options.length === 0) return false;
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setActiveIndex((previous) => (previous + 1) % options.length);
          return true;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setActiveIndex((previous) => (previous - 1 + options.length) % options.length);
          return true;
        }
        if (event.key === 'Home') {
          event.preventDefault();
          setActiveIndex(0);
          return true;
        }
        if (event.key === 'End') {
          event.preventDefault();
          setActiveIndex(options.length - 1);
          return true;
        }
        if (
          (event.key === 'Enter' || event.key === 'Tab')
          && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
        ) {
          const option = options[safeIndex];
          if (!option) return false;
          event.preventDefault();
          confirm(option);
          return true;
        }
        return false;
      },
    };
  });

  // One call per real change, never per render: the caller sets state from it.
  const lastState = useRef<ComposerReferenceMenuState | null>(null);
  useEffect(() => {
    if (!onStateChange) return;
    const next: ComposerReferenceMenuState = {
      open: isOpen,
      activeOptionId,
      listboxId,
      optionCount: isOpen ? options.length : 0,
    };
    const previous = lastState.current;
    if (
      previous
      && previous.open === next.open
      && previous.activeOptionId === next.activeOptionId
      && previous.listboxId === next.listboxId
      && previous.optionCount === next.optionCount
    ) return;
    lastState.current = next;
    onStateChange(next);
  }, [onStateChange, isOpen, activeOptionId, listboxId, options.length]);

  if (!activeTrigger) return null;

  function renderOption(option: ComposerOption): ReactElement {
    const index = optionIndexes.get(option.key) ?? 0;
    const selected = index === safeIndex;
    const alreadyPicked = option.reference !== null && pickedKeys.has(option.key);
    const unavailable = alreadyPicked || (atCapacity && option.reference !== null);
    const Icon = OPTION_ICONS[option.category];
    const showsSlug = optionShowsSlug(option);
    const hasNote = showsSlug || option.detail !== '';
    return (
      <button
        key={option.key}
        id={`${listboxId}-option-${index}`}
        type="button"
        role="option"
        aria-selected={selected}
        aria-disabled={unavailable || undefined}
        aria-label={optionAriaLabel(option, showsSlug, alreadyPicked, t)}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => setActiveIndex(index)}
        onClick={() => confirm(option)}
        className={cn(
          'flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-1.5 text-left text-xs transition-colors',
          selected ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
          unavailable && 'opacity-60',
        )}
      >
        <Icon className="size-3.5 flex-none self-start text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-semibold text-foreground" title={option.label}>{option.label}</span>
        {showsSlug ? (
          <span className="hidden min-w-0 max-w-[35%] flex-none truncate font-mono text-2xs text-faint sm:inline">{option.slug}</span>
        ) : null}
        {option.detail !== '' ? (
          <span title={option.detail} className="hidden min-w-0 max-w-[45%] flex-none truncate text-2xs text-faint sm:inline">{option.detail}</span>
        ) : null}
        {alreadyPicked ? <Check className="size-3.5 flex-none text-success-foreground" aria-hidden="true" /> : null}
        <Badge tone="plain" className="flex-none text-2xs">{t(KIND_BADGE_KEYS[option.category])}</Badge>
        {hasNote ? (
          // Narrow rows hold the slug and the note on their own line under the title, truncated
          // and with the note's full text in `title`, so a 375px screen still reads both.
          <span data-option-note className="flex min-w-0 basis-full items-baseline gap-1.5 pl-[22px] sm:hidden">
            {showsSlug ? <span className="max-w-[60%] flex-none truncate font-mono text-2xs text-faint">{option.slug}</span> : null}
            {option.detail !== '' ? (
              <span title={option.detail} className="min-w-0 truncate text-2xs text-faint">{option.detail}</span>
            ) : null}
          </span>
        ) : null}
      </button>
    );
  }

  function renderSection(section: ComposerSection): ReactElement {
    const entries = section.entries.map((option) => renderOption(option));
    if (!section.labelKey) return <Fragment key={section.key}>{entries}</Fragment>;
    return (
      <div key={section.key} role="group" aria-label={t(section.labelKey)}>
        <div className="bg-muted/40 px-3 py-1 text-2xs text-muted-foreground">{t(section.labelKey)}</div>
        {entries}
      </div>
    );
  }

  const liveText = options.length > 0
    ? t('proj.composer.refResultCount', { count: options.length })
    : failure
      ? t('proj.composer.refFailed', { reason: failure })
      : loading
        ? t('proj.composer.refLoading')
        : t('proj.composer.refEmpty');

  return (
    <div
      id={listboxId}
      ref={panelRef}
      role="listbox"
      aria-label={t('proj.composer.refTitle')}
      aria-multiselectable="false"
      className={cn(
        'absolute right-0 left-0 z-30 overflow-hidden rounded-xl border border-border-strong bg-raised shadow-dialog',
        opensBelow ? 'top-full mt-1.5' : 'bottom-full mb-1.5',
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {t(activeTrigger.kind === '@' ? 'proj.composer.refContextHint' : 'proj.composer.refSkillHint')}
        </span>
        <span className="hidden flex-none sm:inline">{t('proj.composer.refNavHint')}</span>
      </div>
      <div
        ref={listRef}
        className="max-h-56 overflow-y-auto py-1"
        style={listMaxHeight === null ? undefined : { maxHeight: `${listMaxHeight}px` }}
      >
        {options.length > 0
          ? sections.map((section) => renderSection(section))
          : failure
            ? <MenuNotice>{t('proj.composer.refFailed', { reason: failure })}</MenuNotice>
            : loading
              ? <MenuNotice>{t('proj.composer.refLoading')}</MenuNotice>
              : <MenuNotice>{t('proj.composer.refEmpty')}</MenuNotice>}
      </div>
      {atCapacity ? (
        <div className="border-t border-border/60 bg-muted/40 px-3 py-1 text-2xs text-muted-foreground">
          {t('proj.composer.refTooMany', { max })}
        </div>
      ) : null}
      {/* One live region for every state the menu can be in, the empty ones included: a read
          that failed, one still going, and no match at all are all said here. */}
      <div aria-live="polite" role="status" className="sr-only">{liveText}</div>
    </div>
  );
}

export interface ComposerReferenceTrayProps {
  references: readonly ComposerReference[];
  disabled?: boolean;
  onRemove: (reference: ComposerReference) => void;
}

export function ComposerReferenceTray({
  references,
  disabled = false,
  onRemove,
}: ComposerReferenceTrayProps): ReactElement | null {
  const { t } = useI18n();
  const ordered = useMemo(
    () => references
      .map((reference, index) => ({ reference, index }))
      .sort((left, right) =>
        REFERENCE_ORDER[left.reference.kind] - REFERENCE_ORDER[right.reference.kind]
        || left.index - right.index)
      .map((row) => row.reference),
    [references],
  );
  if (references.length === 0) return null;
  return (
    <ul
      aria-label={t('proj.composer.refChipsLabel')}
      className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-3 pt-2 pb-1.5"
    >
      {ordered.map((reference) => {
        const Icon = OPTION_ICONS[reference.kind];
        const name = composerReferenceName(reference);
        return (
          <li
            key={composerReferenceKey(reference)}
            className="inline-flex max-w-[240px] items-center gap-1 rounded-lg border border-border bg-muted/60 py-0.5 pr-1 pl-2 text-xs"
          >
            <Icon className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 truncate font-medium text-foreground" title={name}>{name}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-5 flex-none rounded-md"
              disabled={disabled}
              aria-label={t('proj.composer.removeRefAria', { name })}
              onClick={() => onRemove(reference)}
            >
              <X className="size-3" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

// The reason a read failed, or null while it has not. A menu with something to show ignores it.
function queryFailure(query: { isError: boolean; error: unknown }): string | null {
  if (!query.isError) return null;
  return query.error instanceof Error ? query.error.message : String(query.error);
}
