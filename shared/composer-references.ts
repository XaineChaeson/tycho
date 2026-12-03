// What the console's chat box attaches to a message: the skills the owner picked with `/`,
// and the knowledge, Wiki pages, tasks, machines and pools picked with `@`. One shape is
// written into the message's attachments payload, read back for the conversation's badges, and
// rendered into the inbound message a Lead session receives, so an identifier is derived once
// and spelled the same everywhere.
//
// Project files are deliberately not one of these. A file that is part of a message *is* an
// attachment, whether it arrived by the attach button, a drop, or an `@` pick: the ledger has
// one place for it (`attachment_ids`), every reader already resolves it, and the Lead already
// receives its `file_id`, mime and size in the attachment section. A second representation
// here would only be a copy that can drift.

export const COMPOSER_REF_KINDS = ['skill', 'knowledge', 'wiki', 'task', 'machine', 'pool'] as const;
export type ComposerRefKind = (typeof COMPOSER_REF_KINDS)[number];

// How many references one message may carry. Enough for a brief that names a handful of skills,
// its knowledge and the machines it belongs on; bounded so the Lead's turn stays readable and
// the completion read stays cheap.
export const MAX_MESSAGE_REFERENCES = 16;

export type ComposerSkillOrigin = 'ledger' | 'directory' | 'machine';

export interface ComposerSkillRef {
  kind: 'skill';
  // This catalogue entry's own identity, unique per origin and machine:
  // `ledger:<entry id>`, `host:<slug>` or `machine:<machine id>:<slug>`. Two machines that each
  // carry a skill of the same slug are two entries, not one.
  id: string;
  // What a Task's `skill_ids` takes, when this skill is one the *host* can name: a ledger
  // entry's id, or `dir-<slug>` for a skill in the host's own directory. Null for a skill that
  // exists only on one machine, which no `skill_ids` can name: offering one would be offering
  // an id that `create_task` refuses (docs/design/knowledge-and-skills.md §3).
  ref_id: string | null;
  // The directory name a skill is known by; null for a ledger entry.
  slug: string | null;
  title: string;
  detail: string;
  origin: ComposerSkillOrigin;
  // A ledger entry's revision; null for a directory or machine-local skill.
  revision: number | null;
  // The machine whose own skill directory this came from, by the id a Task's `machine_id`
  // takes; null for a ledger entry or a host directory skill.
  machine_id: string | null;
}

export interface ComposerKnowledgeRef {
  kind: 'knowledge';
  id: string;
  revision: number;
  title: string;
  detail: string;
  scope: 'global' | 'project';
  loading: 'resident' | 'on_demand';
}

export interface ComposerWikiRef {
  kind: 'wiki';
  vault_id: string;
  vault: string;
  page_id: string;
  path: string;
  title: string;
  detail: string;
  summary?: string;
  // Whether the page's whole text rides in every round that sees it (`resident`) or only its
  // title and when-to-use (`on_demand`). Picking a resident page costs every round, so the menu
  // says which one it is before the owner picks. Null for a shape written before it existed.
  loading: 'resident' | 'on_demand' | null;
  // The commit this project reads this page at: its grant's pinned commit, or the vault's
  // published one. This is what a read through the project resolves to.
  commit: string | null;
  // The commit the page's own indexed rows came from. It differs from `commit` when the
  // project reads at a pin older than what the index holds, and the difference is said aloud
  // rather than one number standing for both.
  indexed_commit: string | null;
}

export interface ComposerTaskRef {
  kind: 'task';
  id: string;
  title: string;
  state: string;
  detail: string;
}

export interface ComposerMachineRef {
  kind: 'machine';
  // The registration a Task's `machine_id` takes.
  id: string;
  name: string;
  pool_id: string | null;
  ephemeral: boolean;
  detail: string;
}

export interface ComposerPoolRef {
  kind: 'pool';
  id: string;
  name: string;
  detail: string;
}

export type ComposerReference =
  | ComposerSkillRef
  | ComposerKnowledgeRef
  | ComposerWikiRef
  | ComposerTaskRef
  | ComposerMachineRef
  | ComposerPoolRef;

export interface ComposerReferences {
  skills: ComposerSkillRef[];
  knowledge: ComposerKnowledgeRef[];
  wiki_pages: ComposerWikiRef[];
  tasks: ComposerTaskRef[];
  machines: ComposerMachineRef[];
  pools: ComposerPoolRef[];
}

// What `GET /api/projects/:id/composer-references` answers: everything the box may offer for one
// project and nothing of any other, plus which groups the service held rows back from. A box that
// is told "there is more" can offer to load it instead of pretending it has shown everything
// (`?offset=` asks for the next slice).
export interface ComposerReferenceTally {
  skills: boolean;
  knowledge: boolean;
  wiki_pages: boolean;
  tasks: boolean;
  machines: boolean;
  pools: boolean;
}

export interface ComposerReferenceCatalogue extends ComposerReferences {
  project_id: string;
  generated_at: string;
  has_more: ComposerReferenceTally;
}

export function emptyComposerReferenceTally(): ComposerReferenceTally {
  return { skills: false, knowledge: false, wiki_pages: false, tasks: false, machines: false, pools: false };
}

export function emptyComposerReferences(): ComposerReferences {
  return { skills: [], knowledge: [], wiki_pages: [], tasks: [], machines: [], pools: [] };
}

// Whether one search word names a thing. A plain substring counts, and so do the word's letters
// appearing in order with anything between them: `dpg` names `deployment guide`. One
// implementation, because the service filters by `?q=` and the console ranks what came back — if
// they matched differently, a query could return nothing and still highlight something.
export function composerReferenceMatches(text: string, query: string): boolean {
  const word = query.trim().toLowerCase();
  if (word === '') return true;
  const haystack = text.toLowerCase();
  if (haystack.includes(word)) return true;
  const needle = [...word];
  let at = 0;
  for (const character of haystack) {
    if (character === needle[at]) at += 1;
    if (at === needle.length) return true;
  }
  return false;
}

export function composerReferenceSearchFields(ref: ComposerReference): readonly (string | null | undefined)[] {
  switch (ref.kind) {
    case 'wiki': return [ref.title, ref.path, ref.summary];
    case 'skill': return [ref.title, ref.slug, ref.detail];
    case 'knowledge':
    case 'task': return [ref.title, ref.id, ref.detail];
    case 'machine':
    case 'pool': return [ref.name, ref.id, ref.detail];
  }
}

export function composerReferenceMatchesQuery(ref: ComposerReference, query: string): boolean {
  return composerReferenceSearchFields(ref).some((field) => typeof field === 'string' && composerReferenceMatches(field, query));
}

// One identity per reference, so the same thing picked twice is one chip and one line. A
// knowledge entry is identified by the revision the owner picked, not by "whatever is in force
// now": two revisions of one entry are two references, and the Lead is told which one was meant.
export function composerReferenceKey(reference: ComposerReference): string {
  switch (reference.kind) {
    case 'skill': return `skill:${reference.id}`;
    case 'knowledge': return `knowledge:${reference.id}@${reference.revision}`;
    case 'wiki': return `wiki:${reference.vault_id}/${reference.page_id}`;
    case 'task': return `task:${reference.id}`;
    case 'machine': return `machine:${reference.id}`;
    case 'pool': return `pool:${reference.id}`;
  }
}

// What the owner sees on the chip and the Lead may quote back.
export function composerReferenceName(reference: ComposerReference): string {
  switch (reference.kind) {
    case 'skill': return reference.title;
    case 'knowledge': return reference.title;
    case 'wiki': return reference.title;
    case 'task': return reference.title;
    case 'machine': return reference.name;
    case 'pool': return reference.name;
  }
}

// What a menu row and a chip show. A skill that exists only on one machine is not the skill of
// the same name elsewhere, so its machine travels with it everywhere the owner reads the name —
// two machines' same-slug skills must not look like one thing before or after being picked.
export function composerReferenceDisplayName(reference: ComposerReference): string {
  if (reference.kind === 'skill' && reference.origin === 'machine' && reference.machine_id !== null) {
    return `${reference.title} · ${reference.machine_id}`;
  }
  return composerReferenceName(reference);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
const optNum = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// One persisted or posted reference, kept only if the fields its kind promises are there. A
// shape from an older or unknown writer is dropped rather than guessed at: the Lead is handed
// identifiers, and half an identifier is worse than none.
export function isComposerReference(value: unknown): value is ComposerReference {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'skill':
      return str(value.id) !== null && str(value.title) !== null
        && (value.origin === 'ledger' || value.origin === 'directory' || value.origin === 'machine');
    case 'knowledge':
      return str(value.id) !== null && str(value.title) !== null && optNum(value.revision) !== null;
    case 'wiki':
      return str(value.vault_id) !== null && str(value.page_id) !== null && str(value.path) !== null;
    case 'task':
      return str(value.id) !== null && str(value.title) !== null;
    case 'machine':
      return str(value.id) !== null && str(value.name) !== null;
    case 'pool':
      return str(value.id) !== null && str(value.name) !== null;
    default:
      return false;
  }
}

// The fields a reference of each kind may be missing in a shape written before they existed.
// Filled in to the nulls the type promises, so a reader never has to ask whether a field is
// absent or empty.
function normalizeReference(reference: ComposerReference): ComposerReference {
  switch (reference.kind) {
    case 'skill':
      return {
        ...reference,
        ref_id: reference.ref_id ?? null,
        slug: reference.slug ?? null,
        revision: reference.revision ?? null,
        machine_id: reference.machine_id ?? null,
      };
    case 'wiki':
      return { ...reference, loading: reference.loading ?? null, commit: reference.commit ?? null, indexed_commit: reference.indexed_commit ?? null };
    default:
      return reference;
  }
}

// Reads references back out of a message's attachments payload, where a string is a project
// file id (as it has always been) and an object is one of these. Unknown entries of either
// shape are ignored, so an older reader keeps working and a newer one never trusts junk.
export function parseMessageReferences(raw: string | null | undefined): ComposerReference[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const references: ComposerReference[] = [];
  for (const item of parsed) {
    if (!isComposerReference(item)) continue;
    const reference = normalizeReference(item);
    const key = composerReferenceKey(reference);
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(reference);
    if (references.length >= MAX_MESSAGE_REFERENCES) break;
  }
  return references;
}

function dedupe(references: readonly ComposerReference[]): ComposerReference[] {
  const seen = new Set<string>();
  const kept: ComposerReference[] = [];
  for (const raw of references) {
    if (!isComposerReference(raw)) continue;
    const reference = normalizeReference(raw);
    const key = composerReferenceKey(reference);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(reference);
    if (kept.length >= MAX_MESSAGE_REFERENCES) break;
  }
  return kept;
}

// Writes the two lists one message carries into the one field the ledger has for them. Null when
// the message carries neither, exactly as an attachment-free message always did.
export function serializeMessagePayload(
  fileIds: readonly string[],
  references: readonly ComposerReference[],
): string | null {
  const files = [...new Set(fileIds.filter((id) => typeof id === 'string' && id.trim() !== ''))];
  const kept = dedupe(references);
  if (files.length === 0 && kept.length === 0) return null;
  return JSON.stringify([...files, ...kept]);
}

// The message's references, grouped as the conversation shows them.
export function groupComposerReferences(references: readonly ComposerReference[]): ComposerReferences {
  const grouped = emptyComposerReferences();
  for (const reference of references) {
    switch (reference.kind) {
      case 'skill': grouped.skills.push(reference); break;
      case 'knowledge': grouped.knowledge.push(reference); break;
      case 'wiki': grouped.wiki_pages.push(reference); break;
      case 'task': grouped.tasks.push(reference); break;
      case 'machine': grouped.machines.push(reference); break;
      case 'pool': grouped.pools.push(reference); break;
    }
  }
  return grouped;
}

export function countComposerReferences(grouped: ComposerReferences): number {
  return grouped.skills.length + grouped.knowledge.length + grouped.wiki_pages.length
    + grouped.tasks.length + grouped.machines.length + grouped.pools.length;
}

// The inverse of groupComposerReferences: one flat list in the order the groups are shown.
export function flattenComposerReferences(grouped: ComposerReferences): ComposerReference[] {
  return [
    ...grouped.skills,
    ...grouped.knowledge,
    ...grouped.wiki_pages,
    ...grouped.tasks,
    ...grouped.machines,
    ...grouped.pools,
  ];
}

// The references a posted body may carry: deduped, bounded, and of known kinds. Null means the
// body is not one this service will take. Which project each one belongs to is not decided here:
// only the caller holds the ledger that can answer that.
export function composerRequestReferences(raw: unknown): ComposerReference[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > MAX_MESSAGE_REFERENCES) return null;
  for (const item of raw) {
    if (!isComposerReference(item)) return null;
  }
  return dedupe(raw);
}

// The group each kind is shown under, so the console names it once.
export function composerReferenceGroupKey(reference: ComposerReference): keyof ComposerReferences {
  switch (reference.kind) {
    case 'skill': return 'skills';
    case 'knowledge': return 'knowledge';
    case 'wiki': return 'wiki_pages';
    case 'task': return 'tasks';
    case 'machine': return 'machines';
    case 'pool': return 'pools';
  }
}
