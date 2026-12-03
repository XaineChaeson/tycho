// Authorized project reference lookup and send-time validation.
import type { Ledger, MachineRecord } from './ledger.ts';
import { InputError } from './errors.ts';
import {
  directorySkillId,
  type DirectorySkill,
  type SkillDirectoryScan,
} from '../shared/skill-catalog.ts';
import { revisionForDirectorySkill } from './skill-catalog.ts';
import { poolAllowedForProject } from './node-pools.ts';
import { wikiPathMatchesPrefixes, wikiProjectMatches } from '../shared/wiki.ts';
import type { Revision } from './knowledge.ts';
import { type WikiPageRef } from './wiki.ts';
import type { NodePoolRecord } from '../shared/node-pools.ts';
import {
  composerReferenceKey,
  composerReferenceMatchesQuery,
  emptyComposerReferenceTally,
  type ComposerKnowledgeRef,
  type ComposerMachineRef,
  type ComposerPoolRef,
  type ComposerReference,
  type ComposerReferenceCatalogue,
  type ComposerReferences,
  type ComposerSkillOrigin,
  type ComposerSkillRef,
  type ComposerTaskRef,
  type ComposerWikiRef,
} from '../shared/composer-references.ts';

// The six groups an answer carries, in the order it carries them. What `?scope=` selects among
// (`ComposerReferences` in shared/composer-references.ts is the same list, group by group).
export type ComposerCatalogueGroup = keyof ComposerReferences;
export const COMPOSER_CATALOGUE_GROUPS: readonly ComposerCatalogueGroup[] =
  ['skills', 'knowledge', 'wiki_pages', 'tasks', 'machines', 'pools'];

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
  // `groups` is which of the six the caller asked for (`?scope=`); a group that is not in it is
  // not queried at all, and comes back empty with `has_more` false.
  catalogue(
    projectId: string,
    query?: string,
    offset?: number,
    groups?: ReadonlySet<ComposerCatalogueGroup>,
  ): Promise<ComposerReferenceCatalogue>;
  // 把浏览器请求的引用映射成服务端自己派生的引用（标签以账本为准，绝不采用客户端文案）；
  // 不在本项目范围内的抛 InputError。
  resolve(projectId: string, requested: readonly ComposerReference[]): Promise<ComposerReference[]>;
}

// `?scope=` words and the groups each asks for. `context` is the `@` trigger's own word for
// everything it offers, so the console does not have to spell five groups out.
const COMPOSER_SCOPE_WORDS: Record<string, readonly ComposerCatalogueGroup[]> = {
  skills: ['skills'],
  knowledge: ['knowledge'],
  wiki: ['wiki_pages'],
  task: ['tasks'],
  machine: ['machines'],
  pool: ['pools'],
  context: ['knowledge', 'wiki_pages', 'tasks', 'machines', 'pools'],
};

// The `?scope=` parameter as the groups to query. Absent, blank, or a list whose every word is
// blank is every group (what the console sent before the parameter existed); null is a word the
// service does not know, which the route refuses as a 400 rather than silently answering less
// than was asked for.
export function parseComposerScope(raw: string | null | undefined): Set<ComposerCatalogueGroup> | null {
  const text = (raw ?? '').trim();
  if (text === '') return new Set(COMPOSER_CATALOGUE_GROUPS);
  const groups = new Set<ComposerCatalogueGroup>();
  for (const word of text.split(',')) {
    const key = word.trim().toLowerCase();
    if (key === '') continue;
    if (!Object.hasOwn(COMPOSER_SCOPE_WORDS, key)) return null;
    for (const group of COMPOSER_SCOPE_WORDS[key]!) groups.add(group);
  }
  return groups.size === 0 ? new Set(COMPOSER_CATALOGUE_GROUPS) : groups;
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
// body stay in the low hundreds of KiB. Filtering happens before this cap, so a match past the
// browse cap is still found.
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
    kind: 'wiki', vault_id: vault.id, vault: vault.name, page_id: page.page_id,
    path: page.path, title: page.title || page.path, summary: page.summary,
    detail: vault.name + ' · ' + page.path, commit: vault.effective_commit, indexed_commit: page.commit_sha,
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

function directorySkillAllowed(skill: DirectorySkill, machines: ReadonlyMap<string, MachineRecord>, projectId: string): boolean {
  const binding = skill.binding;
  return skill.managed_ledger_id === null && binding.enabled
    && (binding.project_ids === null || binding.project_ids.includes(projectId))
    && (binding.machine_ids === null || binding.machine_ids.some((id) => machines.has(id)));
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

  type Vault = ReturnType<Ledger['wiki']['projectVaultGrants']>[number];
  type WikiTrees = Map<string, WikiPageRef[]>;
  const treeKey = (vault: Vault) => vault.id + ':' + vault.effective_commit;

  function pagesFor(vault: Vault, trees: WikiTrees): WikiPageRef[] {
    return vault.effective_commit
      ? trees.get(treeKey(vault)) ?? []
      : ledger.wiki.listPageRefs(vault.id, { pathPrefixes: vault.effective_path_prefixes });
  }

  const visiblePage = (vault: Vault, page: WikiPageRef) =>
    page.status !== 'deprecated' && wikiPathMatchesPrefixes(page.path, vault.effective_path_prefixes)
      && wikiProjectMatches(page.projects, vault.grant.project_id);

  function checkSelectedCommit(vault: Vault, wanted: ComposerWikiRef) {
    if (wanted.commit != null && wanted.commit !== vault.effective_commit) {
      throw new InputError('Wiki 授权提交已变化，请重新选择页面');
    }
  }

  function selectedPage(vault: Vault, wanted: ComposerWikiRef, trees: WikiTrees) {
    checkSelectedCommit(vault, wanted);
    const page = pagesFor(vault, trees).find((p) => p.page_id === wanted.page_id && p.path === wanted.path);
    if (!page || !visiblePage(vault, page)) throw new InputError('Wiki 页面已不可用，请重新选择页面');
    return page;
  }

  async function prepareWiki(projectId: string, requested?: readonly ComposerWikiRef[]): Promise<WikiTrees> {
    const trees: WikiTrees = new Map();
    await Promise.all(ledger.wiki.projectVaultGrants(projectId).map(async (vault) => {
      const picks = requested?.filter((ref) => ref.vault_id === vault.id);
      for (const pick of picks ?? []) checkSelectedCommit(vault, pick);
      const commit = vault.effective_commit;
      if (!commit || picks?.length === 0) return;
      try {
        trees.set(treeKey(vault), await ledger.wiki.pagesAtCommit(vault.id, vault.repo_path, commit));
      } catch {
        if (picks) throw new InputError('Wiki 提交已不可读取，请重新选择页面');
        return;
      }
      // Metadata can outlive a repository. Delivery additionally requires the actual blob.
      if (picks) await Promise.all(picks.map(async (pick) => {
        const page = selectedPage(vault, pick, trees);
        try { await ledger.wiki.verifySnapshotBlob(vault.repo_path, commit, page.path); }
        catch { throw new InputError('Wiki 提交已不可读取，请重新选择页面'); }
      }));
    }));
    return trees;
  }

  const browseWindow = (query: string, offset: number, limit: number) =>
    query ? undefined : Math.min(Number.MAX_SAFE_INTEGER, offset + limit + 1);

  function projectAccess(projectId: string) {
    let visible: Map<string, MachineRecord> | undefined;
    let bindings: ReturnType<Ledger['entryMachines']> | undefined;
    const machines = () => visible ??= new Map(ledger.composerMachines(projectId).map((m) => [m.id, m]));
    const entryBindings = () => bindings ??= ledger.entryMachines();
    const allowsEntry = (id: string) => {
      const map = entryBindings();
      const bound = Object.hasOwn(map, id) ? map[id] : null;
      return bound == null || bound.some((machine) => machines().has(machine));
    };
    return { machines, allowsEntry, excludedEntries: () => Object.keys(entryBindings()).filter((id) => !allowsEntry(id)) };
  }

  async function buildCatalogue(
    projectId: string,
    query: string,
    offset: number,
    limits: CatalogueLimits,
    groups: ReadonlySet<ComposerCatalogueGroup>,
  ): Promise<ComposerReferenceCatalogue> {
    // The project has to be there first: a catalogue of nothing for a project that is not
    // there would read as an empty project.
    ledger.getProject(projectId);
    const trees = groups.has('wiki_pages') ? await prepareWiki(projectId) : null;
    // Read current permissions after Git yields. If the commit changed there is no matching tree.
    const access = projectAccess(projectId);
    // Drop invisible entries at the source so they cannot consume a browse page or its lookahead.
    const excludedIds = groups.has('skills') || groups.has('knowledge') ? access.excludedEntries() : [];

    // Skills, told apart by origin. Each entry's `id` is its own identity and is the only thing
    // deduped: a ledger entry is `ledger:<entry id>`, a host directory skill `host:<slug>`, and a
    // skill a machine reported `machine:<machine id>:<slug>` — two machines carrying the same
    // slug stay two entries, and none of the three shadows another. What a Task's `skill_ids`
    // takes is `ref_id`: the ledger entry's id, or `dir-<slug>` for a host directory skill;
    // null for a machine's own skill, which no `skill_ids` can name (shared/composer-references.ts).
    const skills: ComposerSkillRef[] = [];
    if (groups.has('skills')) {
      const skillIds = new Set<string>();
      const pushSkill = (reference: ComposerSkillRef): void => {
        const key = composerReferenceKey(reference);
        if (skillIds.has(key)) return;
        skillIds.add(key);
        skills.push(reference);
      };

      const rows = ledger.listEntryRefs({ kind: 'skill', projectId, excludedIds, limit: browseWindow(query, offset, limits.skills) });
      for (const entry of rows) pushSkill(ledgerSkillRef(entry));

      for (const skill of scanSkills().skills) {
        if (!directorySkillAllowed(skill, access.machines(), projectId)) continue;
        pushSkill(directorySkillRef(skill));
      }

      // What the machines this project may use last read from their own skill directories. Each
      // machine keeps its own entry even when another reports the same slug: it is that machine's
      // skill, and the host cannot name it at all (`ref_id` is null). The `/` menu is where the
      // owner reads them, so the skills group carries them.
      for (const machine of access.machines().values()) {
        for (const skill of deps.localSkills(machine.id) ?? []) pushSkill(machineSkillRef(machine.id, skill));
      }
    }

    let knowledge: ComposerKnowledgeRef[] = [];
    if (groups.has('knowledge')) {
      const rows = ledger.listEntryRefs({ kind: 'knowledge', projectId, excludedIds, limit: browseWindow(query, offset, limits.knowledge) });
      knowledge = rows
        .map(knowledgeRef).filter((ref) => composerReferenceMatchesQuery(ref, query));
    }

    const wikiPages: ComposerWikiRef[] = [];
    let wikiMore = false;
    if (trees) {
      for (const vault of ledger.wiki.projectVaultGrants(projectId)) {
        const refs = pagesFor(vault, trees).filter((page) => visiblePage(vault, page)).map((page) => wikiRef(vault, page));
        const candidates = pageOf(refs.filter((ref) => composerReferenceMatchesQuery(ref, query)), offset, limits.wikiPerVault);
        for (const page of candidates.items) wikiPages.push(page);
        if (candidates.more) wikiMore = true;
      }
    }

    let tasks: ComposerTaskRef[] = [];
    if (groups.has('tasks')) {
      const rows = ledger.listTaskRefs(projectId, browseWindow(query, offset, limits.tasks));
      tasks = rows
        .map(taskRefOf).filter((ref) => composerReferenceMatchesQuery(ref, query));
    }

    // The machine range may have been read for the skills group alone; the machines group is still
    // answered only when it was asked for.
    const machines = !groups.has('machines')
      ? []
      : Array.from(access.machines().values(), (machine) => machineRef(machine.id, machine));

    const pools = groups.has('pools')
      ? (ledger.nodePools?.listPools() ?? [])
        .filter((pool) => poolAllowedForProject(pool, projectId))
        .map(poolRef)
      : [];

    const skillPage = pageOf(skills.filter((skill) => composerReferenceMatchesQuery(skill, query)), offset, limits.skills);
    const knowledgePage = pageOf(knowledge, offset, limits.knowledge);
    const taskPage = pageOf(tasks, offset, limits.tasks);
    const machinePage = pageOf(machines.filter((machine) => composerReferenceMatchesQuery(machine, query)), offset, limits.machines);
    const poolPage = pageOf(pools.filter((pool) => composerReferenceMatchesQuery(pool, query)), offset, limits.pools);

    // A group not asked for answers empty and holds nothing back, exactly as if the project had
    // none of it; the groups that were read say whether the window or the cap left rows over.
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

  function catalogue(
    projectId: string,
    rawQuery?: string,
    offset = 0,
    groups: ReadonlySet<ComposerCatalogueGroup> = new Set(COMPOSER_CATALOGUE_GROUPS),
  ): Promise<ComposerReferenceCatalogue> {
    const query = (rawQuery ?? '').trim().toLowerCase();
    if (!Number.isSafeInteger(offset) || offset < 0) throw new InputError(`offset 要是不小于 0 的整数：${String(offset)}`);
    return buildCatalogue(projectId, query, offset, query === '' ? BROWSE : SEARCH, groups);
  }

  // 一条引用不在本项目范围时，说的话里带上它是哪一条。
  const refuse = (wanted: ComposerReference): never => {
    throw new InputError(`引用的对象不属于本项目或已不可用：${referenceText(wanted)}`);
  };

  async function resolve(projectId: string, requested: readonly ComposerReference[]): Promise<ComposerReference[]> {
    // The project has to be there: without it there is nothing a reference could belong to.
    ledger.getProject(projectId);

    // The machine range and the host's own scan are read only if a reference actually needs
    // them, so a message naming one skill does not walk the Wiki or the fleet.
    const wikiRefs = requested.filter((ref): ref is ComposerWikiRef => ref.kind === 'wiki');
    const trees = wikiRefs.length ? await prepareWiki(projectId, wikiRefs) : null;
    const grants = trees ? ledger.wiki.projectVaultGrants(projectId) : [];
    const access = projectAccess(projectId);

    // By identity, uncapped and unrestricted by any menu: what the owner picked through a search
    // past the browse cap is still this project's object, and refusing it on send would make the
    // menu offer a dead end. Each kind is proved by the smallest query that can settle it.
    const one = (wanted: ComposerReference): ComposerReference => {
      switch (wanted.kind) {
        case 'skill':
          return resolveSkill(projectId, wanted, access);
        case 'knowledge':
          return resolveKnowledge(projectId, wanted, access);
        case 'wiki': {
          const vault = grants.find((v) => v.id === wanted.vault_id);
          if (!vault || !trees) return refuse(wanted);
          return wikiRef(vault, selectedPage(vault, wanted, trees));
        }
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
          const machine = access.machines().get(wanted.id);
          if (!machine) return refuse(wanted);
          return machineRef(machine.id, machine);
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
    access: ReturnType<typeof projectAccess>,
  ): ComposerSkillRef {
    const id = wanted.id;
    if (id.startsWith('ledger:')) {
      const entry = ledger.getEntry(id.slice('ledger:'.length));
      if (entry === undefined || entry.kind !== 'skill' || entry.state !== 'active') return refuse(wanted);
      if (!access.allowsEntry(entry.id) || (entry.project_ids !== null && !entry.project_ids.includes(projectId))) return refuse(wanted);
      return ledgerSkillRef(entry);
    }
    if (id.startsWith('host:')) {
      const slug = id.slice('host:'.length);
      const skill = ledger.scanSkills().skills.find((each) => each.slug === slug);
      if (skill === undefined || !directorySkillAllowed(skill, access.machines(), projectId)) return refuse(wanted);
      return directorySkillRef(skill);
    }
    if (id.startsWith('machine:')) {
      const rest = id.slice('machine:'.length);
      const at = rest.indexOf(':');
      const machineId = at <= 0 ? '' : rest.slice(0, at);
      const slug = at <= 0 ? '' : rest.slice(at + 1);
      if (machineId === '' || !access.machines().has(machineId)) return refuse(wanted);
      const skill = deps.localSkills(machineId)?.find((each) => each.slug === slug);
      if (skill === undefined) return refuse(wanted);
      return machineSkillRef(machineId, skill);
    }
    return refuse(wanted);
  }

  // The entry has to be one this project may use at all (active, and global or scoped to it), the
  // revision has to really exist, and that revision's own scope has to cover this project too: an
  // entry that was project-scoped when the revision was written and global now (or the other way
  // round) must not hand one project's private revision to another. The revision the owner picked
  // is what the Lead is told about — title, detail, scope and loading all come from that revision,
  // not from the one in force now — so picking an older revision is a different reference, not a
  // silent upgrade (shared/composer-references.ts `composerReferenceKey`).
  function resolveKnowledge(
    projectId: string,
    wanted: ComposerReference & { kind: 'knowledge' },
    access: ReturnType<typeof projectAccess>,
  ): ComposerKnowledgeRef {
    const entry = ledger.getEntry(wanted.id);
    if (entry === undefined || entry.kind !== 'knowledge' || entry.state !== 'active') return refuse(wanted);
    if (!access.allowsEntry(entry.id) || (entry.project_ids !== null && !entry.project_ids.includes(projectId))) return refuse(wanted);
    const revision = ledger.readRevision(wanted.id, wanted.revision);
    if (revision === undefined) {
      throw new InputError(`知识条目 ${wanted.id} 的修订 ${wanted.revision} 不存在：${referenceText(wanted)}`);
    }
    if (revision.project_ids !== null && !revision.project_ids.includes(projectId)) {
      throw new InputError(`知识条目 ${wanted.id} 的修订 ${wanted.revision} 不在本项目范围内：${referenceText(wanted)}`);
    }
    return knowledgeRef(revision);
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
