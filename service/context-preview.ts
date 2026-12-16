// Project a fresh, owner-origin context. Only strings that the real renderers emit enter the budget.
import { ADAPTERS, EXECUTOR_IDS } from '../adapters/all.ts';
import { hider } from '../runner/redact.ts';
import { instructionsOf, memoryOf, roundPrompt } from '../runner/snapshot.ts';
import { estimateContextTokens, type ContextPreview, type ContextPreviewBlock } from '../shared/collaboration.ts';
import { wikiMcpInstructions } from '../shared/wiki.ts';
import type { HttpOptions } from './http.ts';
import { HttpError } from './http-response.ts';
import { skillNativeSync } from './project-knowledge.ts';
import { redactRecoveryText } from './router-call-text.ts';
import { renderMessageOriginSectionFor } from './message-origin.ts';
import { fitCatalog } from './catalog-delivery.ts';
import { routerKnowledgeMaterial, routerMaterial } from './router-material.ts';
import { routerTargetReader } from './router-target-reader.ts';
import { isSubscription } from './router-subscriptions.ts';
import { resolveRouterBinding } from './router-binding.ts';
import { routerPromptForLocale } from './router-prompt.ts';
import { wikiLimits } from './service-settings.ts';
import { leadSkillCatalog } from './lead-skills.ts';
import { skillFile } from './skill-catalog.ts';
import { TOOL_DECLARATIONS } from './tools.ts';
import { workerMaterial } from './worker-material.ts';
import type { PreviewPage } from './wiki-brief.ts';

const labels = {
  charter: '身份与职责', resident_wiki: '常驻 Wiki 正文', wiki_catalog: '按需 Wiki 目录',
  skills: '适用技能', tools_and_runtime: '工具和运行条件', task_brief: '派发时补入的材料',
};
type Kind = keyof typeof labels;
type Item = Record<string, unknown>;
type Piece = { kind: Kind; text: string };
type PreviewOptions = Pick<HttpOptions, 'ledger' | 'logins' | 'settings' | 'remoteLeadTurns' | 'nodes' | 'tools' | 'session' | 'loginToken' | 'shutdownToken'>;
const chars = (text: string) => Array.from(text).length;

export function vaultTreePreview(wiki: HttpOptions['ledger']['wiki'], id: string) {
  const tree = wiki.vaultTree(id);
  if (!tree) throw new HttpError(404, '找不到这个 Wiki 知识库');
  return tree;
}

export async function contextPreview(options: PreviewOptions, projectId: string, query: URLSearchParams) {
  const { ledger, nodes, settings } = options;
  const project = ledger.getProject(projectId);
  const role = query.get('role') ?? 'lead';
  if (role !== 'router' && role !== 'lead' && role !== 'worker') throw new HttpError(400, '角色只能选总控、分管或执行者');
  const leadId = query.get('lead_id');
  const requestedMachine = query.get('machine_id');
  const requestedExecutor = query.get('executor');
  if (requestedExecutor !== null && !Object.hasOwn(ADAPTERS, requestedExecutor)) throw new HttpError(400, '没有这个执行器');
  const lead = leadId === null ? null : ledger.findLead(leadId);
  if (leadId !== null && lead?.project_id !== projectId) throw new HttpError(404, '项目中没有这个分管负责人');
  // A Project Router runs wherever its own placement says (v1.4.0 Wave B4). When that is a named
  // machine, the owner may preview the context that machine would get; asking for a machine while
  // the scope runs on the host is still refused, because there is no such context to show.
  const scopePlacement = ledger.agentPlacement(projectId, leadId);
  const routerOnMachine = role === 'router' && scopePlacement.placement_mode === 'machine';
  if (role === 'router' && leadId !== null) throw new HttpError(400, '总控预览不能指定分管负责人');
  if (role === 'router' && !routerOnMachine && requestedMachine !== null) throw new HttpError(400, '这个项目的总控在主机上运行，没有指定机器的上下文');
  const machines = ledger.composerMachines(projectId);
  const preferred = ledger.projectMachines(projectId).machines;
  const available = machines.map(m => ({ id: m.id, label: m.note || m.host, connected: nodes.connected(m.id) }));
  const candidates = machines.filter(m => !m.drainAt);
  const ordered = [...candidates].sort((a, b) => {
    const rank = (uid: string) => {
      const i = preferred.findIndex(p => p.uid === uid);
      return i < 0 ? preferred.length : i;
    };
    return Number(nodes.connected(b.id)) - Number(nodes.connected(a.id)) || rank(a.uid) - rank(b.uid);
  });
  const placement = role !== 'worker' ? options.remoteLeadTurns?.shouldHandle?.(projectId, leadId) : undefined;
  const machine = requestedMachine !== null ? machines.find(m => m.id === requestedMachine)
    : role === 'worker' ? ordered[0]
    : placement?.mode === 'machine' ? machines.find(m => m.uid === placement.machineUid) : undefined;
  if (requestedMachine !== null && !machine) throw new HttpError(404, '项目未授权这台机器');
  const statuses = machine ? nodes.reportedExecutors(machine.id)?.executors : undefined;
  // Which login a Router of this scope would run as, through the one chain (service/router-binding.ts).
  const choice = resolveRouterBinding({ lead, project, globalAccount: settings.get('router.account'), globalTier: settings.get('router.tier') });
  const login = choice.account;
  const subscription = role !== 'worker' && isSubscription(login) ? routerTargetReader(ledger, options.logins, nodes)(projectId, leadId, choice) : undefined;
  const routerExecutor = role === 'worker' ? null : subscription ? subscription.problem ? null : subscription.executor : login ? ledger.getAccount(login)?.executor ?? ledger.getMachineLoginById(login)?.executor : 'claude';
  if (role !== 'worker' && requestedExecutor && !ADAPTERS[requestedExecutor]!.canRoute) throw new HttpError(400, '这个执行器不能担任负责人');
  if (requestedExecutor && machine?.scope?.executors && !machine.scope.executors.includes(requestedExecutor)) throw new HttpError(400, '机器授权不含这个执行器');
  // Selecting a remote lead login at launch can resolve credentials. The inspector only reports
  // an explicitly selected executor or the host binding; a remote launch choice stays unknown.
  const executor = requestedExecutor ?? (role === 'worker' ? statuses?.find(s => s.installed &&
    (!machine?.scope?.executors || machine.scope.executors.includes(s.executor)))?.executor
    : placement?.mode === 'machine' || placement?.mode === 'queue' ? null : routerExecutor) ?? null;
  const hideKnown = hider([options.loginToken, options.shutdownToken, ...options.session.toolTokens()]);
  const clean = (text: string) => redactRecoveryText(text, hideKnown);
  // Metadata such as titles, machine labels and source names can contain pasted credentials too.
  const cleanMetadata = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, field: unknown) =>
    typeof field === 'string' ? clean(field) : field)) as T;
  const pieces: Piece[] = [];
  const append = (kind: Kind, text: string) => { if (text) pieces.push({ kind, text: clean(text) }); };
  const items: Record<Kind, Item[]> = { charter: [], resident_wiki: [], wiki_catalog: [], skills: [], tools_and_runtime: [], task_brief: [] };
  const describePage = (page: PreviewPage) => {
    const body = page.body === undefined ? undefined : clean(page.body);
    items[page.mode === 'resident' ? 'resident_wiki' : 'wiki_catalog'].push({
      ...page, ...(body === undefined ? {} : { body, chars: chars(body) }),
    });
  };
  items.charter.push({ grants: ledger.effectiveProjectGrants(projectId, lead?.id ?? null),
    sources: ledger.projectSources(projectId), allowed_machines: available.map(m => m.id) });
  const sources = ledger.skillSources.ownedSlugSources();
  const skillOrigin = (slug: string) => ({ source: sources.has(slug) ? 'managed_git' : 'host_directory',
    source_name: sources.get(slug) ?? '主机技能目录' });
  const diagnostics: ContextPreview['diagnostics'] = [];
  const native_sync: ContextPreview['native_sync'] = [];
  const blocks: ContextPreviewBlock[] = [];
  const legacy: string[] = [];
  function legacyBlock(id: ContextPreviewBlock['id'], label: string, raw: string) {
    const text = clean(raw);
    if (!text) return;
    const bytes = Buffer.byteLength(text);
    blocks.push({ id, label, bytes, tokens: estimateContextTokens(bytes) });
    legacy.push(text);
  }
  const delivery: Record<string, unknown> = { projection: 'owner', excludes: ['request_body', 'attachments', 'native_context'] };
  let limit: number;
  let budgetedBytes: number;
  if (role !== 'worker') {
    limit = settings.get('router.materialKb') * 1024;
    const catalogTriggerMaxChars = settings.get('wiki.catalogTriggerMaxChars');
    const pages: PreviewPage[] = [];
    let skillsText = '';
    const remote = machine && ledger.agentPlacement(projectId, leadId).placement_mode === 'machine'
      ? { machineId: machine.id, machineUid: machine.uid } : undefined;
    const scope = { projectId, leadId, origin: 'owner' as const, remote };
    const leadSkills = leadSkillCatalog(ledger, scope, catalogTriggerMaxChars);
    const knowledge = routerKnowledgeMaterial(ledger, projectId, {
      pathPrefixes: lead?.wiki_prefixes ?? [], catalogTriggerMaxChars, leadSkills,
      onPage: page => pages.push(page), onSkills: text => { skillsText = text; },
    });
    legacyBlock('wiki_resident', labels.resident_wiki, knowledge.residentText);
    legacyBlock('wiki_catalog', 'Wiki 目录与技能目录', knowledge.catalog);
    const names = options.tools.namesFor?.(scope) ?? options.tools.list(scope).map(tool => tool.name);
    const system = routerPromptForLocale(leadId, scopePlacement.local_access, undefined, names);
    append('charter', system);
    const materialPieces: Piece[] = [];
    const material = routerMaterial(ledger, projectId, limit, { leadId, knowledge, catalogTriggerMaxChars, hide: hideKnown,
      openRequestsPage: settings.get('router.openRequestsPage'), recentResumableLimit: settings.get('router.materialRecentResumableLimit'),
      onPiece: (kind, text) => materialPieces.push({ kind, text }),
    });
    budgetedBytes = Buffer.byteLength(material.text);
    const fit = material.catalogFit;
    const catalogText = materialPieces.find(p => p.kind === 'wiki_catalog')?.text.slice(1) ?? '';
    const next = ledger.peekNextMessage(projectId, leadId);
    const origin = next && next.project_id === projectId && (next.lead_id ?? null) === leadId
      ? renderMessageOriginSectionFor(next, { ledger, isMachineConnected: id => nodes.connected(id) }) : null;
    const node = placement?.mode === 'machine';
    const cold = Buffer.byteLength(system) + budgetedBytes + (node ? 2 : 0);
    Object.assign(delivery, { access: scopePlacement.local_access, catalog_mode: fit?.mode,
      catalog_bytes: Buffer.byteLength(knowledge.catalog), catalog_sent_bytes: Buffer.byteLength(catalogText),
      deferred_pages: fit?.mode === 'full' ? 0 : pages.filter(p => p.mode !== 'resident').length,
      cold_bytes: cold, rebuild_bytes: cold, unchanged_resume_bytes: node ? Buffer.byteLength(system) : 0,
      boot_resume_bytes: Buffer.byteLength(system), system_bytes: Buffer.byteLength(system),
      missing_baseline_prefix_bytes: knowledge.catalog ? Buffer.byteLength(fitCatalog(knowledge, limit - 7).text) + (node ? 6 : 7) : 0,
      next_device: origin ? clean(origin) : null, next_device_bytes: origin ? Buffer.byteLength(origin) + 2 : 0,
      tool_table_bytes: Buffer.byteLength(JSON.stringify(options.tools.list(scope))) });
    let offset = 0;
    for (const piece of materialPieces) {
      const text = material.text.slice(offset, offset + piece.text.length);
      offset += piece.text.length;
      if (text === '') continue;
      if (piece.kind === 'wiki_catalog' && skillsText && text.endsWith(skillsText)) {
        append('wiki_catalog', text.slice(0, -skillsText.length));
        append('skills', skillsText);
        for (const e of leadSkills.entries) {
          items.skills.push({ name: e.name, slug: e.slug, ...skillOrigin(e.slug), exposure: 'catalog_index',
            reason: '本轮可用 read_skill 按版本读取技能及引用的操作卡。' });
        }
      } else append(piece.kind, text);
      if (piece.kind === 'resident_wiki' || (piece.kind === 'wiki_catalog' && fit?.mode === 'full')) {
        for (const page of pages.filter(p => (p.mode === 'resident') === (piece.kind === 'resident_wiki'))) describePage(page);
      }
    }
    for (const name of names) {
      items.tools_and_runtime.push({ name, group: TOOL_DECLARATIONS[name]?.actionKind });
    }
  } else {
    const limits = wikiLimits(settings);
    limit = limits.briefBytes;
    budgetedBytes = 0;
    // No task is selected. Only the cold-start branch of roundPrompt applies to this projection.
    append('charter', roundPrompt({ brief: '', history: [], tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 0 }));
    items.task_brief.push({ file: 'brief.md', reason: '派发时填入任务目标、验收标准、冻结附件和回执要求。' },
      { file: 'AGENTS.md', reason: '执行器按实际工作目录发现仓库指令。' });
    if (machine) {
      const { wiki, skills, entries, report, local } = await workerMaterial(ledger, {
        projectId, projectName: project.name, machineId: machine.id, executor, pathPrefixes: lead?.wiki_prefixes ?? [],
        verifiedDelivery: nodes.reportedCapabilities?.(machine.id).worker_skill_delivery === 1,
        managed: query.get('machine_login') !== 'true', preview: true,
      }, limits, () => nodes.reportedSkills?.(machine.id));
      if (!wiki || !ledger.composerMachines(projectId).some(m => m.uid === machine.uid)) throw new HttpError(404, '项目未授权这台机器');
      Object.assign(delivery, { wiki_mcp_planned: wiki.mcp, wiki_snapshot_files: wiki.files.length,
        wiki_snapshot_bytes: wiki.files.reduce((n, f) => n + Buffer.byteLength(f.text), Buffer.byteLength(wiki.index ?? '')),
        phase: 'cold', resume: '续接按上轮冻结知识核对，补充指令和变更说明在 followup.md。' });
      const projection = wiki.projection!;
      projection.pages.forEach(describePage);
      if (wiki.sections || skills.sections) append('charter', '\n\n');
      append('resident_wiki', projection.resident);
      append('wiki_catalog', projection.catalog);
      append('skills', skills.sections);
      budgetedBytes = Buffer.byteLength(wiki.sections + skills.sections);
      legacyBlock('wiki_resident', 'Wiki 正文与目录', wiki.sections);
      legacyBlock('skills', labels.skills, skills.sections);
      diagnostics.push(wiki.diagnostics!, skills.diagnostics!);
      const files = new Map(skills.files.map(f => [f.path, f]));
      for (const [i, skill] of entries.entries()) {
        const diagnostic = skills.diagnostics!.entries[i]!;
        const native = diagnostic.effective_mode === 'native_synced';
        const sync = skillNativeSync(report, machine.id, machine.host, skill.slug, skill.binding.project_ids !== null, executor);
        native_sync.push(!native && sync.state === 'synced'
          ? { ...sync, state: 'unknown', reason: '未确认目标执行器可读当前团队版本。' } : sync);
        const file = files.get(skillFile(skill));
        const snapshotBytes = skills.files.reduce((n, f) => n + (f.path.startsWith('skills/' + skill.slug + '/') ? Buffer.byteLength(f.text) : 0), 0);
        const indexed = skills.reader && ['catalog', 'folded_to_catalog'].includes(diagnostic.effective_mode);
        items.skills.push({ name: skill.name, slug: skill.slug, ...skillOrigin(skill.slug),
          exposure: native ? 'native_discovery' : indexed ? 'catalog_index' : 'round_snapshot', effective_mode: diagnostic.effective_mode, fitted_bytes: diagnostic.fitted_bytes,
          reason: diagnostic.reason ?? '按本轮范围和预算随任务说明或快照文件交付。',
          snapshot_path: file?.path ?? null, snapshot_bytes: snapshotBytes });
      }
      for (const slug of local) {
        const skill = report?.local_skills?.find(s => s.slug === slug);
        items.skills.push({ slug, name: skill?.name ?? slug, source: 'machine_local', source_name: machine.note || machine.host,
          exposure: 'native_discovery', snapshot_bytes: 0, reason: '节点在这个执行器的原生技能目录发现本地技能。' });
      }
    }
    if (executor && Object.hasOwn(ADAPTERS, executor)) {
      const version = statuses?.find(s => s.executor === executor)?.version ?? null;
      items.tools_and_runtime.push({ executor, instructions: instructionsOf(executor, '', version),
        memory: memoryOf(executor, ADAPTERS[executor]!.memory, false, version) });
    }
    if (delivery.wiki_mcp_planned) items.tools_and_runtime.push({ name: 'tycho-wiki', description: wikiMcpInstructions(),
      reason: 'Wiki MCP 在支持它的执行器上随轮次挂载，具体授权随派发冻结。' });
  }
  let offset = 0;
  const sections = pieces.map(piece => {
    const start = offset;
    offset += chars(piece.text);
    return { kind: piece.kind, label: labels[piece.kind], start_char: start, end_char: offset };
  });
  const assembled = pieces.map(p => p.text).join('');
  const bytes = Buffer.byteLength(assembled);
  const layers = (Object.keys(labels) as Kind[]).filter(k => role === 'worker' || k !== 'task_brief').map(kind => {
    const text = pieces.filter(p => p.kind === kind).map(p => p.text).join('');
    const size = Buffer.byteLength(text);
    return { kind, label: labels[kind], ...(kind === 'wiki_catalog' ? { description: role === 'worker' && !delivery.wiki_mcp_planned ? '未安排 Wiki 工具。仅可读简报和本轮所附文件。' : '目录供按需查阅。可通过已挂载的 search_wiki 检索、read_wiki 读取正文。' } : {}),
      preview_text: text, items: cleanMetadata(items[kind]), chars: chars(text), bytes: size,
      est_tokens: estimateContextTokens(size), pct: bytes ? 100 * size / bytes : 0 };
  });
  const budget = { total_chars: chars(assembled), total_bytes: bytes, est_tokens: estimateContextTokens(bytes),
    budget_chars: bytes ? Math.floor(limit * chars(assembled) / bytes) : limit, budget_chars_estimated: true, budget_bytes: limit, budgeted_bytes: budgetedBytes, used_ratio: budgetedBytes / limit,
    layers_breakdown: layers.map(({ kind, label, chars, bytes, est_tokens, pct }) => ({ kind, label, chars, bytes, est_tokens, pct })) };
  const text = legacy.join(role === 'worker' ? '' : '\n\n');
  const legacyBytes = Buffer.byteLength(text);
  return { role, project_id: projectId, lead_id: lead?.id ?? null, machine_id: machine?.id ?? null,
    project: { id: projectId, name: clean(project.name), lead_id: lead?.id ?? null, lead_name: lead ? clean(lead.name) : null },
    perspective: { role: role === 'router' ? 'lead' : role, machine_id: machine?.id ?? null, machine_label: machine ? clean(machine.note || machine.host) : null,
      placement: requestedMachine !== null ? 'requested' : role === 'worker' ? (machine ? 'machine' : 'unavailable') : placement?.mode ?? 'host',
      executor, available_machines: cleanMetadata(available), available_executors: EXECUTOR_IDS.filter(id => (role === 'worker' || ADAPTERS[id]!.canRoute) && (!machine?.scope?.executors || machine.scope.executors.includes(id))).map(id => ({ id, installed: statuses?.find(s => s.executor === id)?.installed ?? null })) },
    delivery, budget, summary: budget, layers, assembled_prompt_preview: assembled, sections,
    limit_bytes: limit, limit_label: role === 'worker' ? 'wiki.briefLimitKb' : 'router.materialKb', blocks, diagnostics: cleanMetadata(diagnostics), native_sync: cleanMetadata(native_sync), text,
    total: { bytes: legacyBytes, tokens: estimateContextTokens(legacyBytes), over_limit: legacyBytes > limit } };
}
