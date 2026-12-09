// What the console's chat box offers while the owner types `/` or `@`: the project's skills and
// quick commands, and the Wiki pages, files, tasks, machines and pools an `@` names.
// A pick turns into a chip (the caller renders it) or, for a project file, an attachment, so the
// body keeps no text for it — a reference travels in the message's attachments payload
// (shared/composer-references.ts). The trigger scan and the text replacement are imported from the
// inline menu this replaces rather than written a second time.
import { useQuery } from '@tanstack/react-query';
import { Boxes, Check, ChevronDown, FileText, Library, ListTodo, Monitor, Sparkles, Terminal, X } from 'lucide-react';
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
  composerReferenceDisplayName,
  composerReferenceKey,
  composerReferenceMatches,
  composerReferenceMatchesQuery,
  emptyComposerReferenceTally,
  type ComposerReference,
  type LiveComposerReference,
  type ComposerReferenceTally,
  type ComposerReferenceCatalogue,
} from '@shared/composer-references.ts';
import { WIKI_LOADING_LABELS } from '@shared/wiki.ts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { fileDetail, fileTitle, imageThumbnail, canAttachCatalogFile } from '@/lib/file-reference';
import { useRecentFileOptions } from '@/hooks/use-recent-file-options';
import {
  detectComposerTrigger,
  formatAccountUsageSummary,
  replaceTriggerText,
  type ComposerTriggerKind,
  type DetectedTrigger,
} from '@/components/composer-triggers';
import { useI18n, type I18nContextValue } from '@/lib/i18n';
import { accountsQuery, composerReferencesQuery } from '@/lib/queries';
import type { ProjectFileCatalogItem } from '@/v1/types';
import { cn } from '@/lib/utils';

// The vocabulary an `@` prefix is written in: the reference kinds the console still has, plus
// project files, which are a category of their own in the menu but never a `ComposerReference`.
// There is no `knowledge` here: the Wiki is the one knowledge store, and the shared union keeps
// that member only so a message written before the cutover still parses.
export type ComposerRefCategory = 'skill' | 'wiki' | 'file' | 'task' | 'machine' | 'pool';

// A reference the menu and the tray draw: everything but the retired knowledge kind.

function isLiveComposerReference(reference: ComposerReference): reference is LiveComposerReference {
  return reference.kind !== 'knowledge';
}

export interface ParsedReferenceQuery {
  category: ComposerRefCategory | null;
  text: string;
}

// `@file`, `@files` and `@文件` all mean the file group; the same for every other group. A prefix
// is only honoured when the word before the separator is one of these, so `@src/app.ts` searches
// for that path instead of reading `src` as a category. The Chinese words are matcher vocabulary,
// not copy: nothing here is shown. Every word that used to name the ledger's knowledge group names
// the Wiki group now.
const CATEGORY_ALIASES: Record<string, ComposerRefCategory> = {
  file: 'file', files: 'file', '文件': 'file', // i18n-ignore
  knowledge: 'wiki', '知识': 'wiki', '知识库': 'wiki', 'wiki': 'wiki', 'wikis': 'wiki', 'wiki页面': 'wiki', 'wiki页': 'wiki', // i18n-ignore
  task: 'task', tasks: 'task', '任务': 'task', // i18n-ignore
  machine: 'machine', machines: 'machine', '机器': 'machine', '节点': 'machine', // i18n-ignore
  pool: 'pool', pools: 'pool', '池': 'pool', '算力池': 'pool', '弹性池': 'pool', // i18n-ignore
  skill: 'skill', skills: 'skill', '技能': 'skill', // i18n-ignore
};

// The `?scope=` group one `@` prefix names, so the service answers only the groups the fragment on
// screen can show. Files are absent on purpose: they are not a catalogue group at all (they come
// from the project file catalogue), so a fragment that names only files asks the catalogue nothing.
const CATEGORY_SCOPE: Record<ComposerRefCategory, string | null> = {
  skill: 'skills',
  wiki: 'wiki',
  task: 'task',
  machine: 'machine',
  pool: 'pool',
  file: null,
};

// What a bare `@` browses — and an `@` search word with no prefix, which is ranked across every
// group at once: the service's alias for the four catalogue groups a bare `@` browses. Files are
// not one of them (they come from the project's own file read).
const CONTEXT_SCOPE = 'context';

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
  reference?: ComposerReference | null;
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

// Lower is better; null means the item does not match. Exact slug or title first, then a title
// prefix, then a slug prefix, then any substring, then a fuzzy subsequence — Chinese included,
// by substring, with no pinyin table.
function matchScore(item: ComposerRankableItem, query: string): number | null {
  const label = item.label.toLowerCase();
  const slug = (item.slug ?? '').toLowerCase();
  const detail = (item.detail ?? '').toLowerCase();
  if (item.reference && !composerReferenceMatchesQuery(item.reference, query)) return null;
  if (label === query || (slug !== '' && slug === query)) return 0;
  if (label.startsWith(query)) return 1;
  if (slug !== '' && slug.startsWith(query)) return 2;
  if (label.includes(query) || (slug !== '' && slug.includes(query)) || detail.includes(query)) return 3;
  if (item.reference || [label, slug, detail].some((field) => composerReferenceMatches(field, query))) return 4;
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

// How long a search word waits after the last keystroke before it is asked of the service, and
// how many files a browse shows. 200ms is the usual typing pause — long enough that a word is one
// request rather than one per character, short enough that the list still feels like it is
// answering as the owner types. A browse carries no search word, so it is asked at once: there is
// nothing to coalesce, and the panel should not wait for a pause that will never come.
const SEARCH_DEBOUNCE_MS = 200;
// A bare trigger shows recent files; a search asks the complete project catalogue.
const FILE_PREVIEW = 6;
// How many results one search may carry. The service has already filtered by `q`; this only keeps
// the panel's own list bounded when a broad word matches across every group at once.
const MATCH_LIMIT = 60;

// The catalogue's groups, in the menu's own category vocabulary. `wiki` is the one group whose
// name differs between the two ("Wiki 页面" / `wiki_pages`).
type ComposerCatalogueGroup = Exclude<ComposerRefCategory, 'file'>;

// One group of the reference page the service answered.
function referencesOf(data: ComposerReferenceCatalogue, group: ComposerCatalogueGroup): LiveComposerReference[] {
  switch (group) {
    case 'skill': return data.skills;
    case 'wiki': return data.wiki_pages;
    case 'task': return data.tasks;
    case 'machine': return data.machines;
    case 'pool': return data.pools;
  }
}

// Whether the service said it kept rows of one group back.
function tallyOf(tally: ComposerReferenceTally, group: ComposerCatalogueGroup): boolean {
  switch (group) {
    case 'skill': return tally.skills;
    case 'wiki': return tally.wiki_pages;
    case 'task': return tally.tasks;
    case 'machine': return tally.machines;
    case 'pool': return tally.pools;
  }
}

function withTally(tally: ComposerReferenceTally, group: ComposerCatalogueGroup, value: boolean): ComposerReferenceTally {
  switch (group) {
    case 'skill': return { ...tally, skills: value };
    case 'wiki': return { ...tally, wiki_pages: value };
    case 'task': return { ...tally, tasks: value };
    case 'machine': return { ...tally, machines: value };
    case 'pool': return { ...tally, pools: value };
  }
}

// What the menu has gathered of one project's catalogue: the pages it has seen, which search word
// they answer, and which groups the service says have more. A page asks for one group by name
// (`loadMore`) because the service applies `offset` to every group at once: the rows the other
// groups answer with there are not the continuation of what this menu shows, so they are dropped.
interface LoadedCatalogue {
  key: string;
  groups: Record<ComposerCatalogueGroup, LiveComposerReference[]>;
  hasMore: ComposerReferenceTally;
}

interface CataloguePage {
  projectId: string;
  q: string;
  offset: number;
  group: ComposerCatalogueGroup | null;
  // Which trigger asked for this page. `q` alone does not tell two triggers apart — a bare `/`
  // and a bare `@` both have none — and a page opened by one of them (a "load more" of the skills
  // group, say) is not the page the other should be answered with: every group but that one would
  // come back empty at that offset and the menu would look as if the project had nothing.
  key: string;
}

// The page a changed search word starts from: the offset the last word was browsed to does not
// belong to this one — it may not even have that many rows — so the remembered page is given up
// for the first. Same object when it is already the first page, so nothing re-renders for a word
// the menu is about to redraw anyway.
function firstCataloguePage(previous: CataloguePage): CataloguePage {
  return previous.offset === 0 && previous.group === null
    ? previous
    : { ...previous, offset: 0, group: null };
}

function groupsOf(data: ComposerReferenceCatalogue): Record<ComposerCatalogueGroup, LiveComposerReference[]> {
  return {
    skill: [...data.skills],
    wiki: [...data.wiki_pages],
    task: [...data.tasks],
    machine: [...data.machines],
    pool: [...data.pools],
  };
}

// The page the service sent, minus anything that group already shows: reading the same page again
// (a refetch) appends nothing, so the appended order stays the service's own and one group reads
// as a single stable list.
function appendNew(shown: readonly LiveComposerReference[], page: readonly LiveComposerReference[]): LiveComposerReference[] {
  const seen = new Set(shown.map(composerReferenceKey));
  const added = page.filter((reference) => !seen.has(composerReferenceKey(reference)));
  return [...shown, ...added];
}

// One answer folded into what is shown. A first page — a browse, or the first page of a new search
// word — replaces everything, because that answer is the whole of what this search word offers.
// A later page only ever adds to the group it was asked for, and only that group's `has_more` is
// taken from it: the service's tally for the others is about rows this menu is not showing.
function nextCatalogue(previous: LoadedCatalogue | null, page: CataloguePage, data: ComposerReferenceCatalogue): LoadedCatalogue {
  if (!previous || previous.key !== page.key || page.group === null) {
    return {
      key: page.key,
      groups: groupsOf(data),
      hasMore: { ...emptyComposerReferenceTally(), ...data.has_more },
    };
  }
  const group = page.group;
  return {
    key: page.key,
    groups: { ...previous.groups, [group]: appendNew(previous.groups[group], referencesOf(data, group)) },
    hasMore: withTally(previous.hasMore, group, tallyOf(data.has_more, group)),
  };
}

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
  wiki: Library,
  file: FileText,
  task: ListTodo,
  machine: Monitor,
  pool: Boxes,
  command: Terminal,
} as const;

const KIND_BADGE_KEYS: Record<ComposerOptionKind, string> = {
  skill: 'proj.composer.kindSkill',
  wiki: 'proj.composer.kindWiki',
  file: 'proj.composer.kindFile',
  task: 'proj.composer.kindTask',
  machine: 'proj.composer.kindMachine',
  pool: 'proj.composer.kindPool',
  command: 'proj.composer.kindCommand',
};

const GROUP_KEYS: Record<ComposerOptionKind, string> = {
  skill: 'proj.composer.groupSkills',
  wiki: 'proj.composer.groupWiki',
  file: 'proj.composer.groupFiles',
  task: 'proj.composer.groupTasks',
  machine: 'proj.composer.groupMachines',
  pool: 'proj.composer.groupPools',
  command: 'proj.composer.groupCommands',
};

// The chips of one message, in the order the groups appear.
const REFERENCE_ORDER: Record<LiveComposerReference['kind'], number> = {
  skill: 0, wiki: 1, task: 2, machine: 3, pool: 4,
};

function referenceDetail(reference: ComposerReference): string {
  if (reference.kind === 'wiki') return reference.detail || reference.path;
  if (reference.kind === 'machine') return reference.detail || (reference.pool_id ?? '');
  if (reference.kind === 'task') return reference.detail || reference.state;
  return reference.detail;
}

// What a row shows beside its title. Only a skill has a slug of its own, and every skill the
// service offers now lives in a directory that names it — the host's own, or a machine's.
function referenceSlug(reference: LiveComposerReference): string | null {
  switch (reference.kind) {
    case 'skill': return reference.slug;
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
  file: ProjectFileCatalogItem | null;
  command: 'usage' | 'status' | null;
  // The next page of one group, when the service said it kept rows back: this row asks for it
  // rather than choosing anything. `offset` is how many rows of that group the menu already shows.
  loadMore: { group: ComposerCatalogueGroup; offset: number } | null;
}

interface ComposerSection {
  key: string;
  // The group a titled section shows; null for a flat, already-ranked result list.
  labelKey: string | null;
  entries: ComposerOption[];
}

function optionFromReference(reference: LiveComposerReference): ComposerOption {
  return {
    key: composerReferenceKey(reference),
    category: reference.kind,
    // A skill that exists only on one machine says which machine, on the row and on the chip:
    // two machines' skills of one name are two different things (composerReferenceDisplayName).
    label: composerReferenceDisplayName(reference),
    slug: referenceSlug(reference),
    detail: referenceDetail(reference),
    reference,
    file: null,
    command: null,
    loadMore: null,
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
  // The "load more" row names its group, so two groups offering it are two choices a reader can
  // tell apart rather than two rows with one name.
  if (option.loadMore) return `${option.label} · ${t(KIND_BADGE_KEYS[option.category])}`;
  const parts = [option.label, t(KIND_BADGE_KEYS[option.category])];
  if (showsSlug && option.slug !== null) parts.push(option.slug);
  if (option.detail !== '') parts.push(option.detail);
  // A Wiki page's loading is drawn as its own badge, and said here too: a screen reader hears a
  // button by this name, not by its fragments, so the badge would otherwise go unheard.
  const loading = wikiLoadingLabel(option);
  if (loading !== null) parts.push(loading);
  if (alreadyPicked) parts.push(t('proj.composer.refPickedAria'));
  return parts.join(' · ');
}

// Whether a page rides in every round that sees it (`resident`) or only as its title and
// when-to-use (`on_demand`), so the owner sees the cost before picking. Null for every other kind
// and for a shape written before the field existed.
function wikiLoadingLabel(option: ComposerOption): string | null {
  const reference = option.reference;
  return reference?.kind === 'wiki' && reference.loading !== null
    ? WIKI_LOADING_LABELS[reference.loading]
    : null;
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
 * how many choices it offers, and whether those choices are all in yet. */
export interface ComposerReferenceMenuState {
  open: boolean;
  activeOptionId: string | null;
  listboxId: string;
  optionCount: number;
  /** The menu is open but its candidates are not all in: the first read of this fragment has not
   * answered, or a debounced search word has not come back. While this is true the menu takes
   * Enter and Tab itself, so the half-typed trigger word is never sent as prose; a caller that
   * announces state uses it to say that the list is still coming. */
  loading: boolean;
  /** The rows on screen are the answer to the fragment being typed: not a previous fragment's
   * answer kept up while a search is in flight. Until this is true, Enter and Tab belong to the
   * popup — taking a row would add what the owner did not choose. A caller announcing state says
   * the popup is busy while it is false. */
  settled: boolean;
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
  onPickFile: (file: ProjectFileCatalogItem) => Promise<boolean> | void;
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
  const choosing = useRef(false);
  // The page of the catalogue the menu has asked for, and what it has gathered so far. Escape
  // and the search word are the menu's other two remembrances; all three survive a close, so
  // reopening a trigger shows what was already gathered instead of asking again from scratch.
  const [page, setPage] = useState<CataloguePage>({ projectId: '__none__', q: '', offset: 0, group: null, key: '' });
  const [stored, setLoaded] = useState<LoadedCatalogue | null>(null);
  const [debouncedText, setDebouncedText] = useState('');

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
  // The word the service is asked to filter by, and the category prefix it was written with: for
  // `@` the text behind a category prefix, for `$` and `/` the whole trigger word. A bare trigger
  // has none, which is a browse.
  const parsed = useMemo(
    () => (activeTrigger ? parseReferenceQuery(activeTrigger.kind, activeTrigger.query) : null),
    [activeTrigger],
  );
  const searchText = parsed?.text ?? '';

  useEffect(() => {
    if (currentKey === null) setDismissKey(null);
    setActiveIndex(0);
    choosing.current = false;
  }, [projectId, currentKey, trigger?.query]);

  // A search word waits for the typing to pause; clearing it (back to a browse) takes effect at
  // once, so backspacing out of a search redraws the groups without a 200ms gap. The remembered
  // page is given up in the same update as the word: a page belongs to the word it was asked
  // under, so a word that changed — cleared included — starts again at the first page instead of
  // at the offset the last word was browsed to. It rides with the word rather than in an effect of
  // its own because such an effect runs a commit later, after the page at that stale offset has
  // already been asked for once.
  useEffect(() => {
    if (searchText === '') {
      setDebouncedText('');
      setPage(firstCataloguePage);
      return;
    }
    if (searchText === debouncedText) return;
    const timer = setTimeout(() => {
      setDebouncedText(searchText);
      setPage(firstCataloguePage);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchText, debouncedText]);

  const projectKey = projectId ?? '__none__';
  // The page a trigger would ask for right now: the one already gathered, unless the search word,
  // the project or the trigger itself changed under it, in which case the first page of the new
  // one. The trigger is part of the identity because a page gathered for one of them (the skills
  // group's next page, say) is not an answer for another: at that offset every other group is
  // empty, and the menu would show a project with nothing in it.
  const parsedCategory = activeKind === '@' ? parsed?.category ?? null : null;
  const key = JSON.stringify([projectKey, activeKind, parsedCategory, debouncedText]);
  const request: CataloguePage = page.key === key ? page : { projectId: projectKey, q: debouncedText, offset: 0, group: null, key };
  if (page.key !== key) setPage(request);
  const loaded = stored?.key === key ? stored : null;
  // A debounced word that has not gone out yet is a read still coming, exactly as one in flight is.
  const searchPending = searchText !== debouncedText;

  // The category prefix an `@` fragment was written with, and what the fragment can therefore
  // show. A fragment that names only files (`@file`) asks the catalogue nothing: its rows come
  // from the file read, and a catalogue page for it would only be a request nothing renders. A
  // fragment that may land on a file — a bare `@`, or a search word with no prefix, which is
  // ranked across every group — is not this fragment's answer until that file read is in.
  const filesOnly = activeKind === '@' && parsedCategory === 'file';
  const filesAnswer = Boolean(projectId) && activeKind === '@' && (parsedCategory === null || parsedCategory === 'file');
  // Which groups this trigger needs: `/` and `$` name skills, an `@` prefix names its one group,
  // and a bare `@` (or an unprefixed `@` word) browses the context alias of the other five. The
  // service's own browse limit is per group, so asking for less never hides a row this fragment
  // could show.
  const scope = activeKind === null || filesOnly
    ? undefined
    : activeKind === '@'
      ? (parsedCategory === null ? CONTEXT_SCOPE : CATEGORY_SCOPE[parsedCategory] ?? undefined)
      : 'skills';
  // Whether this fragment has a catalogue read of its own to wait for. `@file` does not: no
  // catalogue answer belongs to it, so its pending query is not a read still coming.
  const catalogueRead = Boolean(projectId) && activeKind !== null && !filesOnly;

  // Only fetched while the trigger that needs it is open; never retried on a refusal. A search
  // word still waiting for its pause asks for nothing yet: the browse page it would ask for first
  // is a request the word on the way makes pointless.
  const catalogue = useQuery({
    ...composerReferencesQuery(projectKey, { q: request.q, offset: request.offset, scope }),
    enabled: catalogueRead && !searchPending,
    retry: false,
  });
  const projectFiles = useRecentFileOptions(projectKey, debouncedText, filesAnswer && !searchPending);
  const accounts = useQuery({
    ...accountsQuery,
    enabled: activeKind === '/',
    retry: false,
  });

  // Each answer is folded into what is shown: a first page replaces it, a "load more" page only
  // adds to its own group. The previous answer stays on screen while the next is asked for, so a
  // keystroke never blanks the list.
  useEffect(() => {
    const data = catalogue.data;
    if (!data) return;
    setLoaded((previous) => nextCatalogue(previous, request, data));
  }, [catalogue.data, request.projectId, request.q, request.offset, request.group, request.key]);

  const sections = useMemo<ComposerSection[]>(() => {
    if (!activeTrigger) return [];
    const shown = (category: ComposerCatalogueGroup): LiveComposerReference[] => loaded?.groups[category] ?? [];
    const fileOption = (file: ProjectFileCatalogItem): ComposerOption => ({
      key: file.id, category: 'file', label: fileTitle(file), slug: file.name, detail: fileDetail(file),
      reference: null, file, command: null, loadMore: null,
    });
    const optionsOf = (category: ComposerRefCategory): ComposerOption[] =>
      category === 'file'
        ? projectFiles.data.filter(canAttachCatalogFile).map(fileOption)
        : shown(category).map(optionFromReference);
    // The row that asks for the next page of one group. It is offered only where a group's own
    // prefix is on show — a browse, not a search across groups — because `offset` counts rows of
    // the group's own order, which a ranked search result no longer is.
    //
    // Two groups are never offered it. Project files answer with the whole list, so there is no
    // page to ask for. The Wiki group is offered search instead of a next page: one project may be
    // granted several vaults and the service skips `offset` **per vault**, while the only number
    // this menu can count is one flat count of shown rows — with two vaults holding rows, that
    // number is neither vault's own offset and the page asked at it would skip rows. `?q=` filters
    // every vault before its cap, so a page the browse cap left out is still reachable by name: a
    // way in that cannot lose a row is worth more than a button that can.
    const moreOf = (category: ComposerRefCategory, count: number): ComposerOption[] => {
      if (category === 'file' || category === 'wiki') return [];
      if (searchText !== '' || loaded === null || count === 0 || !tallyOf(loaded.hasMore, category)) return [];
      return [{
        key: `more:${category}:${count}`,
        category,
        label: t('proj.composer.refLoadMore'),
        slug: null,
        detail: '',
        reference: null,
        file: null,
        command: null,
        loadMore: { group: category, offset: count },
      }];
    };

    const groups: ComposerSection[] = [];
    if (activeTrigger.kind === '/' || activeTrigger.kind === '$') {
      // `$` and `/` both name skills; their prefix carries no category, so `parseReferenceQuery`
      // only strips the trigger word and hands back the search text. Every skill the page the
      // service answered with holds is offered, and when it says it kept more back, the row at the
      // end of the group asks for them.
      const skills = rankComposerReferences(optionsOf('skill'), searchText);
      const more = moreOf('skill', shown('skill').length);
      if (skills.length > 0 || more.length > 0) {
        groups.push({ key: 'skills', labelKey: GROUP_KEYS.skill, entries: [...skills, ...more] });
      }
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
          loadMore: null,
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
          loadMore: null,
        },
      ];
      const commands = commandOptions.filter((command) => commandMatches(command, searchText));
      if (commands.length > 0) groups.push({ key: 'commands', labelKey: GROUP_KEYS.command, entries: commands });
      return groups;
    }

    const prefix = parsed?.category ?? null;
    const categories: ComposerRefCategory[] = prefix
      ? [prefix]
      : ['file', 'wiki', 'task', 'machine', 'pool'];
    // A word to search for is ranked across every category at once, so the best match is first
    // wherever it lives; a bare prefix, or no prefix at all, browses the groups in order.
    if (searchText !== '') {
      const matches = rankComposerReferences(categories.flatMap(optionsOf), searchText).slice(0, MATCH_LIMIT);
      return matches.length > 0
        ? [{ key: 'matches', labelKey: prefix ? GROUP_KEYS[prefix] : null, entries: matches }]
        : [];
    }
    for (const category of categories) {
      // Files are capped here because their read has no paging; the catalogue's own groups are
      // shown as far as the page they arrived on, and a group the service kept rows back for
      // grows by asking for the next page rather than by showing less than it holds.
      const entries = optionsOf(category);
      const preview = category === 'file' ? entries.slice(0, FILE_PREVIEW) : entries;
      const more = moreOf(category, preview.length);
      if (preview.length > 0 || more.length > 0) {
        groups.push({ key: category, labelKey: GROUP_KEYS[category], entries: [...preview, ...more] });
      }
    }
    return groups;
  }, [activeTrigger, searchText, parsed, loaded, projectFiles.data, accounts.data, t]);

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
  // Not "nothing to show" but "not all in": a first read that has not answered, a debounced search
  // word that has not gone out, or one of the menu's other reads still coming. What is already on
  // screen stays there while this is true — the previous answer is better than a blank list.
  const loading = isOpen && (
    searchPending
    || (catalogueRead && catalogue.isPending)
    || (filesAnswer && projectFiles.isPending)
    || (activeKind === '/' && accounts.isPending)
  );
  // The rows on screen answer the fragment being typed only once that fragment's own reads have
  // come back. While a search word is waiting for its pause, or its answer is on the way, the
  // list holds whatever was asked before — so it is not this list that Enter may act on. A
  // fragment that may land on a project file waits for the file read the same way: the catalogue
  // can be back while the file list is still coming, and a file picked from a half-filled list is
  // not the pick the owner saw. A fragment that names another category (`@task 整理`) does not
  // wait for the file read: the files are not rows it could take, and waiting would eat an Enter
  // that has a task to take.
  const settled = !searchPending
    && !(catalogueRead && catalogue.isPending)
    && !(filesAnswer && projectFiles.isPending);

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

  async function confirm(option: ComposerOption): Promise<void> {
    if (!activeTrigger) return;
    // The next page of a group: nothing is chosen and nothing is inserted — the trigger word
    // stays in the box, and the answer is appended to the group this row sits at the end of.
    if (option.loadMore) {
      setPage({ projectId: projectKey, q: request.q, offset: option.loadMore.offset, group: option.loadMore.group, key });
      return;
    }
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
      if (await onPickFile(option.file) !== false) onApply(cleared.text, cleared.caret);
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
        const plainKey = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
        if (plainKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp') && (options.length > 0 || !settled)) {
          event.preventDefault();
          choosing.current = true;
          const step = event.key === 'ArrowDown' ? 1 : -1;
          if (options.length > 0) setActiveIndex((previous) => (previous + step + options.length) % options.length);
          return true;
        }
        if (!settled && plainKey && (event.key === 'Enter' || event.key === 'Tab')) {
          // Stale rows cannot be picked. Only an owner who moved into the list is holding Enter
          // for a candidate; Tab can always move focus out while the current answers load.
          if (event.key === 'Tab' || !choosing.current) return false;
          event.preventDefault();
          return true;
        }
        if (options.length === 0) return false;
        if (event.key === 'Home') {
          event.preventDefault();
          setActiveIndex(0);
          choosing.current = true;
          return true;
        }
        if (event.key === 'End') {
          event.preventDefault();
          setActiveIndex(options.length - 1);
          choosing.current = true;
          return true;
        }
        if (
          (event.key === 'Enter' || event.key === 'Tab')
          && plainKey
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

  // One call per real change, published synchronously before paint so combobox aria-expanded/aria-busy never lags a frame.
  const lastState = useRef<ComposerReferenceMenuState | null>(null);
  useLayoutEffect(() => {
    if (!onStateChange) return;
    const next: ComposerReferenceMenuState = {
      open: isOpen,
      activeOptionId,
      listboxId,
      optionCount: isOpen ? options.length : 0,
      loading,
      settled,
    };
    const previous = lastState.current;
    if (
      previous
      && previous.open === next.open
      && previous.activeOptionId === next.activeOptionId
      && previous.listboxId === next.listboxId
      && previous.optionCount === next.optionCount
      && previous.loading === next.loading
      && previous.settled === next.settled
    ) return;
    lastState.current = next;
    onStateChange(next);
  }, [onStateChange, isOpen, activeOptionId, listboxId, options.length, loading, settled]);

  if (!activeTrigger) return null;

  function renderOption(option: ComposerOption): ReactElement {
    const index = optionIndexes.get(option.key) ?? 0;
    const selected = index === safeIndex;
    const alreadyPicked = option.reference !== null && pickedKeys.has(option.key);
    const unavailable = alreadyPicked || (atCapacity && option.reference !== null);
    const Icon = option.loadMore ? ChevronDown : OPTION_ICONS[option.category];
    const showsSlug = optionShowsSlug(option);
    const hasNote = showsSlug || option.detail !== '';
    const loading = wikiLoadingLabel(option);
    // A skill that lives only on one machine is marked with that machine on the row itself, not
    // only in the name: at 375px the marker is still there, and it is what tells two machines'
    // same-title skills apart.
    const machineId = option.reference?.kind === 'skill' ? option.reference.machine_id : null;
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
        {option.file && imageThumbnail(option.file)
          ? <img alt="" src={imageThumbnail(option.file)} width={32} height={32} loading="lazy" className="size-8 shrink-0 rounded object-cover" />
          : <Icon className="size-3.5 flex-none self-start text-muted-foreground" aria-hidden="true" />}
        <span className="min-w-0 flex-1 truncate font-semibold text-foreground" title={option.label}>{option.label}</span>
        {machineId !== null ? (
          <Badge tone="plain" className="flex-none text-2xs" title={machineId}>
            <Monitor className="size-3" aria-hidden="true" />
            <span className="min-w-0 truncate">{machineId}</span>
          </Badge>
        ) : null}
        {showsSlug ? (
          <span className="hidden min-w-0 max-w-[35%] flex-none truncate font-mono text-2xs text-faint sm:inline">{option.slug}</span>
        ) : null}
        {option.detail !== '' ? (
          <span title={option.detail} className="hidden min-w-0 max-w-[45%] flex-none truncate text-2xs text-faint sm:inline">{option.detail}</span>
        ) : null}
        {alreadyPicked ? <Check className="size-3.5 flex-none text-success-foreground" aria-hidden="true" /> : null}
        {loading !== null ? <Badge tone="plain" className="flex-none text-2xs">{loading}</Badge> : null}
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
        'absolute start-0 z-30 w-full max-w-md overflow-hidden rounded-xl border border-border-strong bg-raised shadow-dialog',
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
  // The tray draws what the menu can still offer. A message written before the cutover may carry a
  // knowledge reference — the shared union keeps that shape so it parses — but it names a store the
  // console no longer has, so it is not drawn as one of ours.
  const shown = useMemo(() => references.filter(isLiveComposerReference), [references]);
  const ordered = useMemo(
    () => shown
      .map((reference, index) => ({ reference, index }))
      .sort((left, right) =>
        REFERENCE_ORDER[left.reference.kind] - REFERENCE_ORDER[right.reference.kind]
        || left.index - right.index)
      .map((row) => row.reference),
    [shown],
  );
  if (ordered.length === 0) return null;
  return (
    <ul
      aria-label={t('proj.composer.refChipsLabel')}
      className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-3 pt-2 pb-1.5"
    >
      {ordered.map((reference) => {
        const Icon = OPTION_ICONS[reference.kind];
        // The chip names the thing the same way the menu did, machine included: what the owner
        // picked stays distinguishable from another machine's skill of the same name after the
        // fact, which is the only place the choice can still be checked.
        const name = composerReferenceDisplayName(reference);
        return (
          <li
            key={composerReferenceKey(reference)}
            className="inline-flex max-w-[240px] items-center gap-1 rounded-lg border border-border bg-muted/60 py-0.5 pr-1 pl-2 text-xs"
          >
            <Icon className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
            {reference.kind === 'skill' && reference.origin === 'directory' && reference.slug
                ? <a className="min-w-0 truncate font-medium text-foreground hover:underline" href={`#/skills?skill=${encodeURIComponent(reference.slug)}`} title={name}>{name}</a>
                : <span className="min-w-0 truncate font-medium text-foreground" title={name}>{name}</span>}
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
