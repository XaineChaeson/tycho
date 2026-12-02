// What the chat box's `/` and `@` menus may offer for one project, and what the references a
// posted message names are turned into. Both read the ledger and nothing else: a client picks
// an object by identity, and the title, revision, slug and scope the Lead sees are the
// catalogue's own copy, so nothing a browser writes can reach the Lead's context
// (shared/composer-references.ts).
//
// Strictly one project: every group is built from what this project's ledger already holds —
// global knowledge and skills plus this project's, this project's Wiki grants, its Tasks, the
// machines its rounds may use and the pools it may use. An object of another project is not
// there at all.
//
// Every group is read as metadata and bounded: the answer is a menu, not the ledger. A query
// (`?q=`) filters every group before its cap, so a search reaches what a menu does not browse;
// `offset` skips that many entries of each group, applied to the same order every time so the
// k-th page is stable, and the answer's `has_more` says per group whether anything is held
// back. One row past the page is read rather than a second count query.
//
// Sending is the other direction and is deliberately not this menu with a wider cap: a posted
// reference is proved by identity — the ledger row, the committed page, the allowed machine —
// with no group enumerated at all, so a message may name an object the browse cap or the search
// window would never have shown, and nothing else of the project is read on the way.
import type { Ledger, MachineRecord } from './ledger.ts';
import { InputError } from './errors.ts';
import {
  directorySkillId,
  type DirectorySkill,
  type SkillDirectoryScan,
} from '../shared/skill-catalog.ts';
import { revisionForDirectorySkill } from './skill-catalog.ts';
import { poolAllowedForProject } from './node-pools.ts';
import { wikiPathMatchesPrefixes } from '../shared/wiki.ts';
import type { Revision } from './knowledge.ts';
import type { WikiPageRef } from './wiki.ts';
import type { NodePoolRecord } from '../shared/node-pools.ts';
import {
  composerReferenceKey,
  emptyComposerReferenceTally,
  type ComposerKnowledgeRef,
  type ComposerMachineRef,
  type ComposerPoolRef,
  type ComposerReference,
  type ComposerReferenceCatalogue,
  type ComposerSkillOrigin,
  type ComposerSkillRef,
  type ComposerTaskRef,
  type ComposerWikiRef,
} from '../shared/composer-references.ts';

// One machine's own skill, as the machine last reported it.
interface MachineLocalSkill {
  slug: string;
  name: string;
  description: string;
}

export interface ComposerRefsDeps {
  // 主机从某台机器最近一次上报里读到的本机技能摘要；没报过是 null。按机器自己的编号
  // （`MachineRecord.id`，也即 `projectMachines().machines[].name`）查，与 `reportedSkills`
  // 的键一致。
  localSkills: (machineId: string) => readonly MachineLocalSkill[] | null;
}

export interface ComposerRefs {
  // `query` narrows every group before its cap; absent or blank is the browse menu. `offset`
  // skips that many entries of every group in the order the group is always returned in, so the
  // same offset always names the same slice. A negative or fractional offset is refused.
  catalogue(projectId: string, query?: string, offset?: number): ComposerReferenceCatalogue;
  // 把浏览器请求的引用映射成服务端自己派生的引用（标签以账本为准，绝不采用客户端文案）；
  // 不在本项目范围内的抛 InputError。
  resolve(projectId: string, requested: readonly ComposerReference[]): ComposerReference[];
}

// How many entries a group offers before anyone types, per group. Small on purpose: a menu
// scrolled by hand is useful for a few dozen entries, and the answer stays cheap to read.
const SKILL_BROWSE_LIMIT = 200;
const KNOWLEDGE_BROWSE_LIMIT = 200;
// A Wiki vault can hold thousands of pages; the box offers the first few hundred so a read
// stays cheap. The cap is per vault, applied after the deprecation, prefix and pinned-commit
// filters — in SQL for the first two, so filtering happens before the cap.
const WIKI_PAGES_PER_VAULT = 200;
// How many Tasks a project's box offers, most recently created first.
const TASK_BROWSE_LIMIT = 80;
// How many machines a project's box offers. A project with no machine list may land on any
// machine, so this group is the one that can be as large as the fleet: it is capped before the
// answer is built rather than after.
const MACHINE_BROWSE_LIMIT = 200;
// How many pools a project's box offers, in `listPools` order.
const POOL_BROWSE_LIMIT = 200;

// How many entries a group offers when a query is given. A query means the owner is looking for
// one named thing, so the result set *is* the answer rather than a menu: wide enough to hold a
// vault's or a project's worth of matches in one pass, still bounded so one request and one JSON
// body stay in the low hundreds of KiB. Filtering happens before this cap (in SQL for Wiki and
// Tasks), so a match past the browse cap is still found.
const SEARCH_LIMIT = 500;

// A very short memory of the host's own skill directory scan. `ledger.scanSkills()` reads the
// directory and hashes every `SKILL.md`, and the completion route runs on every keystroke-level
// refresh, so the same answer is reused for two seconds instead of being recomputed. The ledger's
// own `scanSkills()` is deliberately left alone: dispatch (`applicableDirectorySkills`, the
// `createRun` snapshot) is correctness-sensitive about freshness, while a menu that is up to two
// seconds behind is not.
const SKILL_SCAN_TTL_MS = 2_000;

// The caps one catalogue build works under.
interface CatalogueLimits {
  skills: number;
  knowledge: number;
  wikiPerVault: number;
  tasks: number;
  machines: number;
  pools: number;
}

const BROWSE: CatalogueLimits = {
  skills: SKILL_BROWSE_LIMIT,
  knowledge: KNOWLEDGE_BROWSE_LIMIT,
  wikiPerVault: WIKI_PAGES_PER_VAULT,
  tasks: TASK_BROWSE_LIMIT,
  machines: MACHINE_BROWSE_LIMIT,
  pools: POOL_BROWSE_LIMIT,
};
const SEARCH: CatalogueLimits = {
  skills: SEARCH_LIMIT,
  knowledge: SEARCH_LIMIT,
  wikiPerVault: SEARCH_LIMIT,
  tasks: SEARCH_LIMIT,
  machines: SEARCH_LIMIT,
  pools: SEARCH_LIMIT,
};

// One place per kind says where a reference's fields come from. The menu and the send check both
// call these, so what the owner picked is spelled exactly like what the Lead receives, and a
// field that moves (a title, a revision, an origin) moves in one place only.

// A ledger skill's one-line note is what it is for. A legacy revision may still carry role ids,
// but since v60 a role no longer narrows what a project may use (`knowledge.applicable` reads the
// project scope alone), so saying "限 N 个职能" here would name a restriction that is not in force.
const skillDetail = (entry: { when_to_use: string }): string => entry.when_to_use;

function ledgerSkillRef(entry: { id: string; revision: number; title: string; when_to_use: string }): ComposerSkillRef {
  return {
    kind: 'skill',
    id: `ledger:${entry.id}`,
    ref_id: entry.id,
    slug: null,
    title: entry.title,
    detail: skillDetail(entry),
    origin: 'ledger',
    revision: entry.revision,
    machine_id: null,
  };
}

function directorySkillRef(skill: DirectorySkill): ComposerSkillRef {
  return {
    kind: 'skill',
    id: `host:${skill.slug}`,
    ref_id: directorySkillId(skill.slug),
    slug: skill.slug,
    title: skill.name,
    detail: skill.description,
    origin: 'directory',
    revision: revisionForDirectorySkill(skill.sha256, skill.binding.loading),
    machine_id: null,
  };
}

function machineSkillRef(machineId: string, skill: MachineLocalSkill): ComposerSkillRef {
  return {
    kind: 'skill',
    id: `machine:${machineId}:${skill.slug}`,
    ref_id: null,
    slug: skill.slug,
    title: skill.name,
    detail: skill.description,
    origin: 'machine',
    revision: null,
    machine_id: machineId,
  };
}

// The one place a knowledge reference's fields are decided. `loading` and `project_ids` come
// from the revision the owner picked, not from whatever is in force now: an older revision may
// have been resident or project-scoped when the current one is not, and the Lead is told which
// revision was meant (shared/composer-references.ts).
function knowledgeRef(fields: { id: string; revision: number; title: string; when_to_use: string; project_ids: string[] | null; loading: Revision['loading'] }): ComposerKnowledgeRef {
  return {
    kind: 'knowledge',
    id: fields.id,
    revision: fields.revision,
    title: fields.title,
    detail: fields.when_to_use,
    scope: fields.project_ids === null ? 'global' : 'project',
    loading: fields.loading,
  };
}

type WikiVaultRef = { id: string; name: string; effective_commit: string | null };

function wikiRef(vault: WikiVaultRef, page: WikiPageRef): ComposerWikiRef {
  return {
    kind: 'wiki',
    vault_id: vault.id,
    vault: vault.name,
    page_id: page.page_id,
    path: page.path,
    title: page.title || page.path,
    detail: `${vault.name} · ${page.path}`,
    // Two different commits, said apart: what this project's read resolves to (the grant's
    // pinned commit, or the vault's published one) and what this page's indexed row came from.
    // They differ when the project reads at a pin older than the index.
    commit: vault.effective_commit,
    indexed_commit: page.commit_sha,
  };
}

function taskRefOf(task: { id: string; title: string; state: string }): ComposerTaskRef {
  return { kind: 'task', id: task.id, title: task.title, state: task.state, detail: task.id };
}

function machineRef(id: string, record: MachineRecord | undefined): ComposerMachineRef {
  return {
    kind: 'machine',
    id,
    name: id,
    pool_id: record?.poolId ?? null,
    ephemeral: record?.ephemeral === true,
    detail: record?.host ?? '',
  };
}

function poolRef(pool: NodePoolRecord): ComposerPoolRef {
  return { kind: 'pool', id: pool.id, name: pool.name, detail: pool.description ?? '' };
}

// The machines a project's rounds may land on, told apart the way the ledger reads the list at
// the moment of use. An empty list is not "none": the ledger reads it as "any machine"
// (`ledger.ts` `machineRange`, "清空就是哪台都行"), while a list whose every entry belongs to a
// machine since deleted allows none at all. The menu and the send check ask this one function,
// so a machine the menu offers is a machine a message may name.
interface ProjectMachineScope {
  listed: { uid: string; name: string }[];
  ids: Set<string>;
  unrestricted: boolean;
  byUid: Map<string, MachineRecord>;
}

function projectMachineScope(ledger: Ledger, projectId: string): ProjectMachineScope {
  const held = ledger.projectMachines(projectId);
  const all = ledger.listMachines();
  const unrestricted = held.machines.length === 0 && held.gone === 0;
  const listed = held.machines.length > 0
    ? held.machines
    : unrestricted
      ? all
        .filter((machine) => machine.leftAt === undefined && machine.destroyedAt === undefined)
        .map((machine) => ({ uid: machine.uid, name: machine.id }))
      : [];
  return { listed, ids: new Set(listed.map((machine) => machine.name)), unrestricted, byUid: new Map(all.map((machine) => [machine.uid, machine])) };
}

// Whether the host's own directory skill may be offered to this project at all: its binding's
// project and machine scope against the project's machine range. The binding stores machine ids
// (`ledger.ts` `putSkillBinding` validates against `SELECT id FROM machine`), not registrations,
// and an empty binding list stays fail-closed either way. One test, used by both directions.
function directorySkillAllowed(skill: DirectorySkill, scope: ProjectMachineScope, projectId: string): boolean {
  if (skill.managed_ledger_id !== null) return false;
  const binding = skill.binding;
  if (!binding.enabled) return false;
  if (binding.project_ids !== null && !binding.project_ids.includes(projectId)) return false;
  if (binding.machine_ids !== null
    && (binding.machine_ids.length === 0
      || (!scope.unrestricted && !binding.machine_ids.some((id) => scope.ids.has(id))))) return false;
  return true;
}

// `git` says a path, the index says the same path with `\` separators when it was written on
// Windows; `wikiPathMatchesPrefixes` (`shared/wiki.ts`) normalizes before comparing, and so does
// this set membership.
const normalizeRepoPath = (path: string): string => path.replace(/\\/g, '/').replace(/^\/+/, '');

// The Markdown paths that exist at one commit, or null when the repository or the commit cannot
// be read. Null means "no page of this vault can be verified", and the callers below drop
// candidates rather than let them through: a page that cannot be checked against the commit the
// project reads at is exactly the page a pin exists to exclude, and a menu that guessed would
// offer a page the project cannot then read.
function pagesAtCommit(ledger: Ledger, repoPath: string, commit: string): Set<string> | null {
  try {
    return new Set(ledger.wiki.listMarkdownPathsAtCommit(repoPath, commit).map(normalizeRepoPath));
  } catch {
    return null;
  }
}

// Whether a page is one this project may read: it exists at the commit the project reads at (the
// grant's pin, or the vault's published commit). With no commit to check against, the index is
// the only available answer and the page stands.
function pageReadableAt(vault: WikiVaultRef, page: WikiPageRef, atCommit: Set<string> | null): boolean {
  if (vault.effective_commit === null) return true;
  return atCommit !== null && atCommit.has(normalizeRepoPath(page.path));
}

// The slice a group answers with and whether anything is held back. One row past the page is
// asked for by the callers, so "there is more" needs no second count query.
function pageOf<T>(items: readonly T[], offset: number, limit: number): { items: T[]; more: boolean } {
  return { items: items.slice(offset, offset + limit), more: items.length > offset + limit };
}

export function createComposerRefs(ledger: Ledger, deps: ComposerRefsDeps): ComposerRefs {
  let skillScan: { at: number; scan: SkillDirectoryScan } | null = null;
  const scanSkills = (): SkillDirectoryScan => {
    const at = Date.now();
    if (skillScan !== null && at - skillScan.at < SKILL_SCAN_TTL_MS) return skillScan.scan;
    const scan = ledger.scanSkills();
    skillScan = { at, scan };
    return scan;
  };

  // Case-insensitive substring over the fields a group is searched by, for the groups that
  // cannot be filtered in SQL (the host's own scan and the machine reports are in memory). Wiki,
  // knowledge and Tasks filter in SQL, before their caps.
  const searchable = (fields: readonly (string | null)[], query: string): boolean =>
    query === '' || fields.some((field) => field !== null && field.toLowerCase().includes(query));

  // One vault's candidate pages, paged: the SQL rows (the grant's prefixes and the query already
  // applied) that also exist at the commit this project reads at. `offset + limit + 1`
  // candidates are needed to page and to see whether anything is held back, but the pin removes
  // rows from the middle of the SQL window, so a window that came back full while yielding too
  // few candidates is widened and read again — until either enough candidates are there or SQL
  // has no rows left, at which point the candidates are the whole list and the page and the
  // `has_more` answer are exact.
  function vaultCandidates(
    vault: WikiVaultRef & { repo_path: string; effective_path_prefixes: string[] },
    query: string,
    offset: number,
    limit: number,
  ): { items: WikiPageRef[]; more: boolean } {
    const atCommit = vault.effective_commit === null ? null : pagesAtCommit(ledger, vault.repo_path, vault.effective_commit);
    for (let window = offset + limit + 1; ; window *= 2) {
      const rows = ledger.wiki.listPageRefs(vault.id, {
        pathPrefixes: vault.effective_path_prefixes,
        ...(query === '' ? {} : { query }),
        limit: window,
      });
      const kept = rows.filter((page) => pageReadableAt(vault, page, atCommit));
      if (kept.length > offset + limit || rows.length < window) return pageOf(kept, offset, limit);
    }
  }

  function buildCatalogue(projectId: string, query: string, offset: number, limits: CatalogueLimits): ComposerReferenceCatalogue {
    // The project has to be there first: a catalogue of nothing for a project that is not
    // there would read as an empty project.
    ledger.getProject(projectId);
    const scope = projectMachineScope(ledger, projectId);

    // Skills, told apart by origin. Each entry's `id` is its own identity and is the only thing
    // deduped: a ledger entry is `ledger:<entry id>`, a host directory skill `host:<slug>`, and a
    // skill a machine reported `machine:<machine id>:<slug>` — two machines carrying the same
    // slug stay two entries, and none of the three shadows another. What a Task's `skill_ids`
    // takes is `ref_id`: the ledger entry's id, or `dir-<slug>` for a host directory skill;
    // null for a machine's own skill, which no `skill_ids` can name (shared/composer-references.ts).
    const skills: ComposerSkillRef[] = [];
    const skillIds = new Set<string>();
    const pushSkill = (reference: ComposerSkillRef): void => {
      const key = composerReferenceKey(reference);
      if (skillIds.has(key)) return;
      skillIds.add(key);
      skills.push(reference);
    };

    for (const entry of ledger.listEntryRefs({ kind: 'skill' })) {
      if (entry.state !== 'active') continue;
      if (entry.project_ids !== null && !entry.project_ids.includes(projectId)) continue;
      pushSkill(ledgerSkillRef(entry));
    }

    for (const skill of scanSkills().skills) {
      if (!directorySkillAllowed(skill, scope, projectId)) continue;
      pushSkill(directorySkillRef(skill));
    }

    // What the machines this project may use last read from their own skill directories. Each
    // machine keeps its own entry even when another reports the same slug: it is that machine's
    // skill, and the host cannot name it at all (`ref_id` is null).
    for (const machine of scope.listed) {
      const local = deps.localSkills(machine.name);
      if (local === null) continue;
      for (const skill of local) pushSkill(machineSkillRef(machine.name, skill));
    }

    const knowledge: ComposerKnowledgeRef[] = [];
    for (const entry of ledger.listEntryRefs({ kind: 'knowledge', ...(query === '' ? {} : { query }) })) {
      if (entry.state !== 'active') continue;
      if (entry.project_ids !== null && !entry.project_ids.includes(projectId)) continue;
      knowledge.push(knowledgeRef(entry));
    }

    const wikiPages: ComposerWikiRef[] = [];
    let wikiMore = false;
    for (const vault of ledger.wiki.listProjectVaults(projectId)) {
      const candidates = vaultCandidates(vault, query, offset, limits.wikiPerVault);
      for (const page of candidates.items) wikiPages.push(wikiRef(vault, page));
      if (candidates.more) wikiMore = true;
    }

    const tasks = ledger
      .listTaskRefs(projectId, offset + limits.tasks + 1, query === '' ? undefined : query)
      .map(taskRefOf);

    const machines = scope.listed.map(({ uid, name }) => machineRef(name, scope.byUid.get(uid)));

    const pools = (ledger.nodePools?.listPools() ?? [])
      .filter((pool) => poolAllowedForProject(pool, projectId))
      .map(poolRef);

    const skillPage = pageOf(skills.filter((skill) => searchable([skill.title, skill.slug, skill.detail], query)), offset, limits.skills);
    const knowledgePage = pageOf(knowledge, offset, limits.knowledge);
    const taskPage = pageOf(tasks, offset, limits.tasks);
    const machinePage = pageOf(machines.filter((machine) => searchable([machine.name, machine.detail], query)), offset, limits.machines);
    const poolPage = pageOf(pools.filter((pool) => searchable([pool.name, pool.detail], query)), offset, limits.pools);

    const has_more = emptyComposerReferenceTally();
    has_more.skills = skillPage.more;
    has_more.knowledge = knowledgePage.more;
    has_more.wiki_pages = wikiMore;
    has_more.tasks = taskPage.more;
    has_more.machines = machinePage.more;
    has_more.pools = poolPage.more;

    return {
      project_id: projectId,
      generated_at: new Date().toISOString(),
      skills: skillPage.items,
      knowledge: knowledgePage.items,
      wiki_pages: wikiPages,
      tasks: taskPage.items,
      machines: machinePage.items,
      pools: poolPage.items,
      has_more,
    };
  }

  function catalogue(projectId: string, rawQuery?: string, offset = 0): ComposerReferenceCatalogue {
    const query = (rawQuery ?? '').trim().toLowerCase();
    if (!Number.isSafeInteger(offset) || offset < 0) throw new InputError(`offset 要是不小于 0 的整数：${String(offset)}`);
    return buildCatalogue(projectId, query, offset, query === '' ? BROWSE : SEARCH);
  }

  // 一条引用不在本项目范围时，说的话里带上它是哪一条。
  const refuse = (wanted: ComposerReference): never => {
    throw new InputError(`引用的对象不属于本项目或已不可用：${referenceText(wanted)}`);
  };

  function resolve(projectId: string, requested: readonly ComposerReference[]): ComposerReference[] {
    // The project has to be there: without it there is nothing a reference could belong to.
    ledger.getProject(projectId);

    // The machine range and the host's own scan are read only if a reference actually needs
    // them, so a message naming one skill does not walk the Wiki or the fleet.
    let machineScope: ProjectMachineScope | null = null;
    const scope = (): ProjectMachineScope => (machineScope ??= projectMachineScope(ledger, projectId));

    // By identity, uncapped and unrestricted by any menu: what the owner picked through a search
    // past the browse cap is still this project's object, and refusing it on send would make the
    // menu offer a dead end. Each kind is proved by the smallest query that can settle it.
    const one = (wanted: ComposerReference): ComposerReference => {
      switch (wanted.kind) {
        case 'skill':
          return resolveSkill(projectId, wanted, scope);
        case 'knowledge':
          return resolveKnowledge(projectId, wanted);
        case 'wiki':
          return resolveWiki(projectId, wanted);
        case 'task': {
          // A Task of another project, or none at all: `getTask` says so by throwing.
          let task: { id: string; title: string; state: string; project_id: string | null } | null = null;
          try {
            task = ledger.getTask(wanted.id);
          } catch {
            task = null;
          }
          if (task === null || task.project_id !== projectId) return refuse(wanted);
          return taskRefOf(task);
        }
        case 'machine': {
          const machines = scope();
          if (!machines.ids.has(wanted.id)) return refuse(wanted);
          const listed = machines.listed.find((machine) => machine.name === wanted.id);
          return machineRef(wanted.id, listed === undefined ? undefined : machines.byUid.get(listed.uid));
        }
        case 'pool': {
          const pool = ledger.nodePools?.getPool(wanted.id);
          if (pool === undefined || !poolAllowedForProject(pool, projectId)) return refuse(wanted);
          return poolRef(pool);
        }
      }
    };

    return requested.map(one);
  }

  // A skill's identity says which of the three origins it is; the client's own `origin`, `slug`
  // and `ref_id` are not read at all. Each origin is checked the way the menu checks it.
  function resolveSkill(
    projectId: string,
    wanted: ComposerReference & { kind: 'skill' },
    scope: () => ProjectMachineScope,
  ): ComposerSkillRef {
    const id = wanted.id;
    if (id.startsWith('ledger:')) {
      const entry = ledger.getEntry(id.slice('ledger:'.length));
      if (entry === undefined || entry.kind !== 'skill' || entry.state !== 'active') return refuse(wanted);
      if (entry.project_ids !== null && !entry.project_ids.includes(projectId)) return refuse(wanted);
      return ledgerSkillRef(entry);
    }
    if (id.startsWith('host:')) {
      const slug = id.slice('host:'.length);
      const skill = scanSkills().skills.find((each) => each.slug === slug);
      if (skill === undefined || !directorySkillAllowed(skill, scope(), projectId)) return refuse(wanted);
      return directorySkillRef(skill);
    }
    if (id.startsWith('machine:')) {
      const rest = id.slice('machine:'.length);
      const at = rest.indexOf(':');
      const machineId = at <= 0 ? '' : rest.slice(0, at);
      const slug = at <= 0 ? '' : rest.slice(at + 1);
      if (machineId === '' || !scope().ids.has(machineId)) return refuse(wanted);
      const skill = deps.localSkills(machineId)?.find((each) => each.slug === slug);
      if (skill === undefined) return refuse(wanted);
      return machineSkillRef(machineId, skill);
    }
    return refuse(wanted);
  }

  // The entry has to be one this project may use at all (active, and global or scoped to it), and
  // the revision has to really exist. The revision the owner picked is what the Lead is told
  // about — title, detail, scope and loading all come from that revision, not from the one in
  // force now — so picking an older revision is a different reference, not a silent upgrade
  // (shared/composer-references.ts `composerReferenceKey`).
  function resolveKnowledge(projectId: string, wanted: ComposerReference & { kind: 'knowledge' }): ComposerKnowledgeRef {
    const entry = ledger.getEntry(wanted.id);
    if (entry === undefined || entry.kind !== 'knowledge' || entry.state !== 'active') return refuse(wanted);
    if (entry.project_ids !== null && !entry.project_ids.includes(projectId)) return refuse(wanted);
    const revision = ledger.readRevision(wanted.id, wanted.revision);
    if (revision === undefined) {
      throw new InputError(`知识条目 ${wanted.id} 的修订 ${wanted.revision} 不存在：${referenceText(wanted)}`);
    }
    return knowledgeRef(revision);
  }

  // A Wiki reference is this project's when its vault is granted to this project, the page is
  // inside the granted prefixes, and the page really exists at the commit this project reads at —
  // the same pin the menu intersects with, so a page added after the pin is refused here too.
  function resolveWiki(projectId: string, wanted: ComposerReference & { kind: 'wiki' }): ComposerWikiRef {
    const vault = ledger.wiki.listProjectVaults(projectId).find((each) => each.id === wanted.vault_id);
    if (vault === undefined) return refuse(wanted);
    // One row by identity, never a listing of the vault.
    const page = ledger.wiki.pageRef(vault.id, wanted.page_id);
    if (page === null || page.status === 'deprecated') return refuse(wanted);
    if (!wikiPathMatchesPrefixes(page.path, vault.effective_path_prefixes)) return refuse(wanted);
    const atCommit = vault.effective_commit === null ? null : pagesAtCommit(ledger, vault.repo_path, vault.effective_commit);
    if (!pageReadableAt(vault, page, atCommit)) return refuse(wanted);
    return wikiRef(vault, page);
  }

  return { catalogue, resolve };
}

const KIND_TEXT: Record<ComposerReference['kind'], string> = {
  skill: '技能',
  knowledge: '知识',
  wiki: 'Wiki 页面',
  task: '任务',
  machine: '机器',
  pool: '算力池',
};

function referenceText(reference: ComposerReference): string {
  const name = reference.kind === 'skill' || reference.kind === 'knowledge' || reference.kind === 'wiki' || reference.kind === 'task'
    ? reference.title
    : reference.name;
  return `${KIND_TEXT[reference.kind]}「${name}」(${composerReferenceKey(reference)})`;
}

const SKILL_ORIGIN_TEXT: Record<ComposerSkillOrigin, string> = {
  ledger: '账本技能',
  directory: '本机目录技能',
  machine: '机器本机技能',
};

// The `[主人引用]` section a Lead session is handed: exact identifiers it can put straight into
// a tool's parameters, so it never has to search for what the owner already named. Null when
// the message carries none. Pure; Chinese is allowed here (check:i18n scans shared/ and console/).
export function renderComposerReferenceSection(references: readonly ComposerReference[]): string | null {
  if (references.length === 0) return null;
  const lines = references.map((reference) => {
    switch (reference.kind) {
      case 'skill': {
        // A skill the host can name is spelled by the id `skill_ids` takes. One only a machine
        // has is not, and the line says so rather than offering an id `create_task` would refuse.
        if (reference.ref_id === null) {
          return `- 机器本机技能 ${reference.title}（不在主机技能目录里，不能填 skill_ids；只在机器 ${reference.machine_id ?? '（未知）'} 上可用，本机 slug=${reference.slug ?? '（未知）'}）`;
        }
        const parts = [`skill_id=${reference.ref_id}`];
        if (reference.slug !== null) parts.push(`slug=${reference.slug}`);
        parts.push(`来源=${reference.origin === 'machine' && reference.machine_id !== null
          ? `${SKILL_ORIGIN_TEXT.machine}（${reference.machine_id}）`
          : SKILL_ORIGIN_TEXT[reference.origin]}`);
        return `- 技能 ${reference.title}（${parts.join(', ')}）`;
      }
      case 'knowledge':
        // The revision the owner picked, spelled in the identifier the Lead receives.
        return `- 知识 ${reference.title}（knowledge_id=${reference.id}@${reference.revision}, 范围=${reference.scope === 'global' ? '全局' : '项目'}, 加载=${reference.loading === 'resident' ? '常驻' : '按需'}）`;
      case 'wiki': {
        // Two commits, told apart: what this project's read resolves to, and what the page's own
        // indexed row came from. When they are the same commit, one number is the whole truth.
        const indexed = reference.indexed_commit ?? null;
        const commits = reference.commit === indexed
          ? `提交=${reference.commit ?? '未发布'}`
          : `读取提交=${reference.commit ?? '未发布'}, 索引提交=${indexed ?? '未知'}`;
        return `- Wiki 页面 ${reference.title}（wiki:${reference.vault_id}/${reference.path}, ${commits}）`;
      }
      case 'task':
        return `- 任务 ${reference.title}（task_id=${reference.id}, 状态=${reference.state}）`;
      case 'machine':
        return `- 机器 ${reference.name}（machine_id=${reference.id}）`;
      case 'pool':
        return `- 算力池 ${reference.name}（pool_id=${reference.id}）`;
    }
  });
  return [
    '[主人引用] 以下为本条消息由主人在控制台显式引用的对象，请直接使用这些准确标识（不要另行搜索、不要改写）：',
    ...lines,
  ].join('\n');
}
