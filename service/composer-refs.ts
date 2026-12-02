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
import type { Ledger } from './ledger.ts';
import { InputError } from './errors.ts';
import { directorySkillId } from '../shared/skill-catalog.ts';
import { revisionForDirectorySkill } from './skill-catalog.ts';
import { wikiPathMatchesPrefixes } from '../shared/wiki.ts';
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
  catalogue(projectId: string): ComposerReferenceCatalogue;
  // 把浏览器请求的引用映射成服务端自己派生的引用（标签以账本为准，绝不采用客户端文案）；
  // 不在本项目范围内的抛 InputError。
  resolve(projectId: string, requested: readonly ComposerReference[]): ComposerReference[];
}

// A Wiki vault can hold thousands of pages; the box offers the first few hundred so a read
// stays cheap. The cap is per vault, applied after the deprecation and prefix filters.
const WIKI_PAGES_PER_VAULT = 200;
// How many Tasks a project's box offers, most recently created first.
const TASK_LIMIT = 80;

export function createComposerRefs(ledger: Ledger, deps: ComposerRefsDeps): ComposerRefs {
  function buildCatalogue(projectId: string): ComposerReferenceCatalogue {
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

    const skills: ComposerSkillRef[] = [];
    const skillKeys = new Set<string>();
    const pushSkill = (reference: ComposerSkillRef): void => {
      const key = composerReferenceKey(reference);
      if (skillKeys.has(key)) return;
      skillKeys.add(key);
      skills.push(reference);
    };

    // One reading of the entries serves both the skills and the knowledge groups.
    const entries = ledger.listEntries({ includeRetired: false });
    for (const entry of entries) {
      if (entry.state !== 'active' || entry.kind !== 'skill') continue;
      if (entry.project_ids !== null && !entry.project_ids.includes(projectId)) continue;
      pushSkill({
        kind: 'skill',
        id: entry.id,
        slug: null,
        title: entry.title,
        detail: entry.roles.length > 0 ? `${entry.when_to_use} · 限 ${entry.roles.length} 个职能` : entry.when_to_use,
        origin: 'ledger',
        revision: entry.revision,
        machine: null,
      });
    }

    // The host's own directory skills, when their binding lets this project have them. Their
    // machine scope is compared against the machine ids this project may use: the binding stores
    // machine ids (`ledger.ts` `putSkillBinding` validates against `SELECT id FROM machine`),
    // not registrations. An unrestricted project may land on any machine, so any machine-bound
    // skill may apply there; an empty binding list stays fail-closed either way.
    for (const skill of ledger.scanSkills().skills) {
      if (skill.managed_ledger_id !== null) continue;
      const binding = skill.binding;
      if (!binding.enabled) continue;
      if (binding.project_ids !== null && !binding.project_ids.includes(projectId)) continue;
      if (binding.machine_ids !== null
        && (binding.machine_ids.length === 0
          || (!unrestricted && !binding.machine_ids.some((id) => machineIds.has(id))))) continue;
      pushSkill({
        kind: 'skill',
        id: directorySkillId(skill.slug),
        slug: skill.slug,
        title: skill.name,
        detail: skill.description,
        origin: 'directory',
        revision: revisionForDirectorySkill(skill.sha256, binding.loading),
        machine: null,
      });
    }

    // What the machines this project may use last read from their own skill directories. Their
    // ids collide with a directory skill's by design (`dir-<slug>`), and the directory copy is
    // the one the host can vouch for, so it stays.
    for (const machine of listed) {
      const local = deps.localSkills(machine.name);
      if (local === null) continue;
      for (const skill of local) {
        pushSkill({
          kind: 'skill',
          id: directorySkillId(skill.slug),
          slug: skill.slug,
          title: skill.name,
          detail: skill.description,
          origin: 'machine',
          revision: null,
          machine: machine.name,
        });
      }
    }

    const knowledge: ComposerKnowledgeRef[] = [];
    for (const entry of entries) {
      if (entry.state !== 'active' || entry.kind !== 'knowledge') continue;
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
      let kept = 0;
      for (const page of ledger.wiki.listPages(vault.id)) {
        if (page.status === 'deprecated') continue;
        if (!wikiPathMatchesPrefixes(page.path, vault.effective_path_prefixes)) continue;
        wiki_pages.push({
          kind: 'wiki',
          vault_id: vault.id,
          vault: vault.name,
          page_id: page.page_id,
          path: page.path,
          title: page.title || page.path,
          detail: `${vault.name} · ${page.path}`,
          commit: vault.effective_commit,
        });
        kept += 1;
        if (kept >= WIKI_PAGES_PER_VAULT) break;
      }
    }

    const tasks: ComposerTaskRef[] = ledger.listTasks({ projectId })
      .slice()
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, TASK_LIMIT)
      .map((task) => ({ kind: 'task', id: task.id, title: task.title, state: task.state, detail: task.id }));

    const byUid = new Map(allMachines.map((machine) => [machine.uid, machine]));
    const machines: ComposerMachineRef[] = listed.map(({ uid, name }) => {
      const record = byUid.get(uid);
      return {
        kind: 'machine',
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
    });

    const pools: ComposerPoolRef[] = (ledger.nodePools?.listPools() ?? [])
      .filter((pool) => poolAllowedForProject(pool, projectId))
      .map((pool) => ({ kind: 'pool', id: pool.id, name: pool.name, detail: pool.description ?? '' }));

    return {
      project_id: projectId,
      generated_at: new Date().toISOString(),
      skills,
      knowledge,
      wiki_pages,
      tasks,
      machines,
      pools,
    };
  }

  function resolve(projectId: string, requested: readonly ComposerReference[]): ComposerReference[] {
    const catalogue = buildCatalogue(projectId);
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

  return { catalogue: buildCatalogue, resolve };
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
        const parts = [`skill_id=${reference.id}`];
        if (reference.slug !== null) parts.push(`slug=${reference.slug}`);
        parts.push(`来源=${reference.origin === 'machine' && reference.machine !== null
          ? `${SKILL_ORIGIN_TEXT.machine}（${reference.machine}）`
          : SKILL_ORIGIN_TEXT[reference.origin]}`);
        return `- 技能 ${reference.title}（${parts.join(', ')}）`;
      }
      case 'knowledge':
        return `- 知识 ${reference.title}（knowledge_id=${reference.id}@${reference.revision}, 范围=${reference.scope === 'global' ? '全局' : '项目'}, 加载=${reference.loading === 'resident' ? '常驻' : '按需'}）`;
      case 'wiki':
        return `- Wiki 页面 ${reference.title}（wiki:${reference.vault_id}/${reference.path}, 提交=${reference.commit ?? '未发布'}）`;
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
