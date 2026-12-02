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
// (`?q=`) filters every group before its cap, so a search reaches what a menu does not browse.
import type { Ledger } from './ledger.ts';
import { InputError } from './errors.ts';
import { directorySkillId, type SkillDirectoryScan } from '../shared/skill-catalog.ts';
import { revisionForDirectorySkill } from './skill-catalog.ts';
import { poolAllowedForProject } from './node-pools.ts';
import {
  composerReferenceKey,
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

export interface ComposerRefsDeps {
  // 主机从某台机器最近一次上报里读到的本机技能摘要；没报过是 null。按机器自己的编号
  // （`MachineRecord.id`，也即 `projectMachines().machines[].name`）查，与 `reportedSkills`
  // 的键一致。
  localSkills: (machineId: string) => readonly { slug: string; name: string; description: string }[] | null;
}

export interface ComposerRefs {
  // `query` narrows every group before its cap; absent or blank is the browse menu.
  catalogue(projectId: string, query?: string): ComposerReferenceCatalogue;
  // 把浏览器请求的引用映射成服务端自己派生的引用（标签以账本为准，绝不采用客户端文案）；
  // 不在本项目范围内的抛 InputError。
  resolve(projectId: string, requested: readonly ComposerReference[]): ComposerReference[];
}

// How many entries a group offers before anyone types, per group. Small on purpose: a menu
// scrolled by hand is useful for a few dozen entries, and the answer stays cheap to read.
const SKILL_BROWSE_LIMIT = 200;
const KNOWLEDGE_BROWSE_LIMIT = 200;
// A Wiki vault can hold thousands of pages; the box offers the first few hundred so a read
// stays cheap. The cap is per vault, applied after the deprecation and prefix filters — in SQL,
// so filtering happens before the cap.
const WIKI_PAGES_PER_VAULT = 200;
// How many Tasks a project's box offers, most recently created first.
const TASK_BROWSE_LIMIT = 80;
// How many machines a project's box offers. A project with no machine list may land on any
// machine, so this group is the one that can be as large as the fleet: it is capped before the
// answer is built rather than after.
const MACHINE_BROWSE_LIMIT = 200;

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

// The caps one catalogue build works under. `undefined` means no cap: resolving a posted
// reference asks the ledger by identity, and an object found through a search past the browse
// cap must still be accepted when the message is sent.
interface CatalogueLimits {
  skills?: number;
  knowledge?: number;
  wikiPerVault?: number;
  tasks?: number;
  machines?: number;
}

const BROWSE: CatalogueLimits = {
  skills: SKILL_BROWSE_LIMIT,
  knowledge: KNOWLEDGE_BROWSE_LIMIT,
  wikiPerVault: WIKI_PAGES_PER_VAULT,
  tasks: TASK_BROWSE_LIMIT,
  machines: MACHINE_BROWSE_LIMIT,
};
const SEARCH: CatalogueLimits = {
  skills: SEARCH_LIMIT,
  knowledge: SEARCH_LIMIT,
  wikiPerVault: SEARCH_LIMIT,
  tasks: SEARCH_LIMIT,
  machines: SEARCH_LIMIT,
};
const BY_IDENTITY: CatalogueLimits = {};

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

  function buildCatalogue(projectId: string, query: string, limits: CatalogueLimits): ComposerReferenceCatalogue {
    // The project has to be there first: a catalogue of nothing for a project that is not
    // there would read as an empty project.
    ledger.getProject(projectId);

    // The machines this project's rounds may land on. An empty list is not "none": the ledger
    // reads it as "any machine" (`ledger.ts` `machineRange`, "清空就是哪台都行"), while a list
    // whose every entry belongs to a machine since deleted allows none at all. Both machines
    // and the machine-scoped directory skills are told apart by the same answer.
    const held = ledger.projectMachines(projectId);
    const allMachines = ledger.listMachines();
    const unrestricted = held.machines.length === 0 && held.gone === 0;
    const listed = held.machines.length > 0
      ? held.machines
      : unrestricted
        ? allMachines
          .filter((machine) => machine.leftAt === undefined && machine.destroyedAt === undefined)
          .map((machine) => ({ uid: machine.uid, name: machine.id }))
        : [];
    const machineIds = new Set(listed.map((machine) => machine.name));

    // Skills, told apart by origin. Each entry's `id` is its own identity and is the only thing
    // deduped: a ledger entry is `ledger:<entry id>`, a host directory skill `host:<slug>`, and a
    // skill a machine reported `machine:<machine id>:<slug>` — two machines carrying the same
    // slug stay two entries, and none of the three shadows another. What a Task's `skill_ids`
    // takes is `ref_id`: the ledger entry's id, or `dir-<slug>` for a host directory skill;
    // null for a machine's own skill, which no `skill_ids` can name (shared/composer-references.ts).
    const skillDetail = (entry: { when_to_use: string; roles: string[] }): string =>
      entry.roles.length > 0 ? `${entry.when_to_use} · 限 ${entry.roles.length} 个职能` : entry.when_to_use;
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
      pushSkill({
        kind: 'skill',
        id: `ledger:${entry.id}`,
        ref_id: entry.id,
        slug: null,
        title: entry.title,
        detail: skillDetail(entry),
        origin: 'ledger',
        revision: entry.revision,
        machine_id: null,
      });
    }

    // The host's own directory skills, when their binding lets this project have them. Their
    // machine scope is compared against the machine ids this project may use: the binding stores
    // machine ids (`ledger.ts` `putSkillBinding` validates against `SELECT id FROM machine`),
    // not registrations. An unrestricted project may land on any machine, so any machine-bound
    // skill may apply there; an empty binding list stays fail-closed either way.
    for (const skill of scanSkills().skills) {
      if (skill.managed_ledger_id !== null) continue;
      const binding = skill.binding;
      if (!binding.enabled) continue;
      if (binding.project_ids !== null && !binding.project_ids.includes(projectId)) continue;
      if (binding.machine_ids !== null
        && (binding.machine_ids.length === 0
          || (!unrestricted && !binding.machine_ids.some((id) => machineIds.has(id))))) continue;
      pushSkill({
        kind: 'skill',
        id: `host:${skill.slug}`,
        ref_id: directorySkillId(skill.slug),
        slug: skill.slug,
        title: skill.name,
        detail: skill.description,
        origin: 'directory',
        revision: revisionForDirectorySkill(skill.sha256, binding.loading),
        machine_id: null,
      });
    }

    // What the machines this project may use last read from their own skill directories. Each
    // machine keeps its own entry even when another reports the same slug: it is that machine's
    // skill, and the host cannot name it at all (`ref_id` is null).
    for (const machine of listed) {
      const local = deps.localSkills(machine.name);
      if (local === null) continue;
      for (const skill of local) {
        pushSkill({
          kind: 'skill',
          id: `machine:${machine.name}:${skill.slug}`,
          ref_id: null,
          slug: skill.slug,
          title: skill.name,
          detail: skill.description,
          origin: 'machine',
          revision: null,
          machine_id: machine.name,
        });
      }
    }

    const knowledge: ComposerKnowledgeRef[] = [];
    for (const entry of ledger.listEntryRefs({ kind: 'knowledge', ...(query === '' ? {} : { query }) })) {
      if (entry.state !== 'active') continue;
      if (entry.project_ids !== null && !entry.project_ids.includes(projectId)) continue;
      knowledge.push({
        kind: 'knowledge',
        id: entry.id,
        revision: entry.revision,
        title: entry.title,
        detail: entry.when_to_use,
        scope: entry.project_ids === null ? 'global' : 'project',
        loading: entry.loading,
      });
    }

    const wiki_pages: ComposerWikiRef[] = [];
    for (const vault of ledger.wiki.listProjectVaults(projectId)) {
      for (const page of ledger.wiki.listPageRefs(vault.id, {
        pathPrefixes: vault.effective_path_prefixes,
        ...(query === '' ? {} : { query }),
        ...(limits.wikiPerVault === undefined ? {} : { limit: limits.wikiPerVault }),
      })) {
        wiki_pages.push({
          kind: 'wiki',
          vault_id: vault.id,
          vault: vault.name,
          page_id: page.page_id,
          path: page.path,
          title: page.title || page.path,
          detail: `${vault.name} · ${page.path}`,
          // Two different commits, said apart: what this project's read resolves to (the grant's
          // pinned commit, or the vault's published one) and what this page's indexed row came
          // from. They differ when the project reads at a pin older than the index.
          commit: vault.effective_commit,
          indexed_commit: page.commit_sha,
        });
      }
    }

    const tasks: ComposerTaskRef[] = ledger
      .listTaskRefs(projectId, limits.tasks, query === '' ? undefined : query)
      .map((task) => ({ kind: 'task', id: task.id, title: task.title, state: task.state, detail: task.id }));

    const byUid = new Map(allMachines.map((machine) => [machine.uid, machine]));
    const machines: ComposerMachineRef[] = listed
      .map(({ uid, name }) => {
        const record = byUid.get(uid);
        return {
          kind: 'machine' as const,
          // The id a Task's `machine_id` takes: the machine's own id, never the registration
          // (`uid`). `projectMachines` resolves each registration to `name: row.id`, and
          // `create_task` accepts exactly that — `service/tools.ts` `machineId()` builds the enum
          // from `machines.list().map((machine) => machine.id)`, and `ledger.createTask` resolves
          // it with `currentMachine(machineId)` (`WHERE machine.id = ?`).
          id: name,
          name,
          pool_id: record?.poolId ?? null,
          ephemeral: record?.ephemeral === true,
          detail: record?.host ?? '',
        };
      })
      .filter((machine) => searchable([machine.name, machine.detail], query));
    const machinesBounded = limits.machines === undefined ? machines : machines.slice(0, limits.machines);

    const pools: ComposerPoolRef[] = (ledger.nodePools?.listPools() ?? [])
      .filter((pool) => poolAllowedForProject(pool, projectId))
      .map((pool) => ({ kind: 'pool' as const, id: pool.id, name: pool.name, detail: pool.description ?? '' }))
      .filter((pool) => searchable([pool.name, pool.detail], query));

    return {
      project_id: projectId,
      generated_at: new Date().toISOString(),
      skills: skills
        .filter((skill) => searchable([skill.title, skill.slug, skill.detail], query))
        .slice(0, limits.skills),
      knowledge: knowledge.slice(0, limits.knowledge),
      wiki_pages,
      tasks,
      machines: machinesBounded,
      pools,
    };
  }

  function catalogue(projectId: string, rawQuery?: string): ComposerReferenceCatalogue {
    const query = (rawQuery ?? '').trim().toLowerCase();
    return buildCatalogue(projectId, query, query === '' ? BROWSE : SEARCH);
  }

  function resolve(projectId: string, requested: readonly ComposerReference[]): ComposerReference[] {
    // By identity, uncapped: what the owner picked through a search past the browse cap is still
    // this project's object, and refusing it on send would make the menu offer a dead end.
    const catalogue = buildCatalogue(projectId, '', BY_IDENTITY);
    const groups: readonly (readonly ComposerReference[])[] = [
      catalogue.skills, catalogue.knowledge, catalogue.wiki_pages, catalogue.tasks, catalogue.machines, catalogue.pools,
    ];
    const index = new Map<string, ComposerReference>();
    for (const group of groups) for (const reference of group) index.set(composerReferenceKey(reference), reference);
    return requested.map((wanted) => {
      const found = index.get(composerReferenceKey(wanted));
      if (!found) throw new InputError(`引用的对象不属于本项目或已不可用：${referenceText(wanted)}`);
      return found;
    });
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
