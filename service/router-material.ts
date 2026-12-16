// What a project's Router starts a new executor context from (docs/design/project-sessions.md
// §3): continuity comes from the ledger. A new context receives recent exchanges and the
// project's outstanding work. Facts are given as they are — the owner's
// words, ids, revisions and registration numbers; a summary is only an index. The owner's limit
// (router.materialKb) is on the whole material: what does not fit is not dropped silently, the
// material says which tool reads the rest.
import { fitCatalog, type CatalogFit } from './catalog-delivery.ts';
import { GRANTS } from '../shared/grants.ts';
import type { VerdictRecord } from '../shared/review.ts';
import type { ProjectMessageOrigin } from '../shared/triggers.ts';
import { wikiCitation, wikiPathMatchesPrefixes, wikiPageVisibleToProject } from '../shared/wiki.ts';
import type { Ledger } from './ledger.ts';
import type { MessageRow } from './messages.ts';
import { requestEvidenceMaterial, requestView } from './router-request-evidence.ts';
import { recentRouterChat } from './router-chat-recovery.ts';
import { redactRecoveryText } from './router-call-text.ts';
import { parseReviewOf } from './review.ts';
import { wikiMachineNote, type PreviewPage } from './wiki-brief.ts';
import { leadSkillCatalog } from './lead-skills.ts';
import type { Scope } from './tools.ts';
import type { WikiService } from './wiki.ts';

const MATERIAL_PREFIX = '[tycho 内部事件]';
const ENDED = new Set(['done', 'abandoned']);
// The most requests one page of list_open_requests or list_unverified_requests gives.
export const OPEN_REQUESTS_PAGE = 50;
// What is kept back for the lines that say where to read what did not fit.
const POINTER_ROOM = 1200;
// How much of an on-demand page's summary one catalog line keeps when the setting is absent.
const DEFAULT_CATALOG_TRIGGER_CHARS = 120;
// The cut a compacted catalog line ends with, in the runs' own words (runner/display.ts).
const CATALOG_CUT = '…（tycho 截断）';

type MaterialLedger = Pick<Ledger, 'getProject' | 'listTasks' | 'listRunsMeta' | 'listInputs' | 'listApprovals' | 'artifactsOfRun' | 'agentPlacement'
  | 'requestEvidence' | 'evidenceChanges' | 'evidenceText' | 'listProjectFilesByIds' | 'taskOwnerRequests' | 'currentSegment' | 'getAccount' | 'listMachineLogins'
  | 'recoveryChatRows' | 'confirmedTurnMessageIds'
  | 'reviewGate' | 'activeReview' | 'wiki'> & Partial<Pick<Ledger, 'listProjectBroadcastGroups' | 'listRecentResumableTasks' | 'listProjectOpenDecisions' | 'listProjectDecisions' | 'listLeads' | 'getLead' | 'effectiveProjectGrants'>>;

export interface Material {
  catalogFit?: CatalogFit;
  text: string;
  // The resident Wiki page citations in force for the context (a change of the set means a new one).
  knowledge: string[];
  // Whether anything did not fit, and the material says where to read it.
  more_requests: boolean;
}

// What a Router or a Domain Lead carries of the Wiki in force (§4.2): the resident pages it was
// handed, their text, and every other page it may read as a catalog line. Read before each
// message; the citation set is the cheap, synchronous rotation fingerprint — it never waits on
// Git, so it lives on the ledger's own page index rather than on the round's frozen brief.
export interface RouterMaterial {
  resident: string[];
  residentText: string;
  catalog: string;
  skills?: string;
}

export interface WikiMaterialOptions {
  onPage?: (page: PreviewPage) => void;
  leadSkills?: { citations: string[]; text: string };
  onSkills?: (text: string) => void;
  // A lead's own path prefixes order the reading; they never decide it — a page the prefix does
  // not name keeps its place after the ones it does (P0-2).
  pathPrefixes?: readonly string[];
  // The round runs on this one machine. Absent for the host's own Router and Leads, which read
  // every page and see the machines a page is meant for written on its line (P0-4).
  machineId?: string;
  // How many characters of a page's summary one catalog line keeps.
  catalogTriggerMaxChars?: number;
}

type MaterialWiki = Pick<WikiService, 'projectVaultGrants' | 'listPageRefs' | 'listResidentBodies'>;

const singleLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

// One catalog line's summary, cut to the setting and marked as tycho's cut.
function compactTrigger(raw: string, maxChars: number): string {
  const limit = Math.max(16, Math.floor(maxChars));
  const single = singleLine(raw);
  if (single.length <= limit) return single;
  return `${single.slice(0, Math.max(1, limit - CATALOG_CUT.length)).trimEnd()}${CATALOG_CUT}`;
}

// One page of the scope as the material reads it: its Git-pinned citation (for `read_wiki`), its
// content fingerprint (for context-rotation checks), the label both the resident section and the
// catalog line are written from, and whether the lead's own prefixes name it.
interface ScopedPage {
  vault_id: string;
  page_id: string;
  cite: string;
  fingerprint: string;
  path: string;
  title: string;
  commit: string;
  label: string;
  summary: string;
  resident: boolean;
  boosted: boolean;
}

// Every page of the scope, in the order the vaults and their paths give, with the lead's own
// prefixes first. The deprecated pages are left out, and the vault's grant decides what is
// readable at all. Every page here comes from the ledger's own page index: no page body is read,
// so asking whether a resident set still holds costs one index scan, not the whole Wiki.
function* scopedPages(wiki: MaterialWiki, projectId: string, options: WikiMaterialOptions): Generator<ScopedPage> {
  const pathPrefixes = options.pathPrefixes ?? [];
  const today = new Date().toISOString().slice(0, 10);
  const seen = new Set<string>();
  for (const vault of wiki.projectVaultGrants(projectId)) {
    for (const ref of wiki.listPageRefs(vault.id)) {
      if (!wikiPageVisibleToProject(ref, projectId, vault.effective_path_prefixes)) continue;
      if (options.machineId !== undefined && ref.machines !== undefined && ref.machines.length > 0
        && !ref.machines.includes(options.machineId)) continue;
      const key = `${vault.id}\u0000${ref.page_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cite = wikiCitation(vault.id, ref.page_id, ref.commit_sha);
      // Keep the rotation fingerprint separate from the `@<commit>` citation so `read_wiki` always
      // receives a real Git commit while context rotation tracks edits via `content_sha256`.
      const fingerprint = `${wikiCitation(vault.id, ref.page_id)}#${ref.content_sha256}`;
      yield {
        vault_id: vault.id,
        page_id: ref.page_id,
        cite,
        fingerprint, path: ref.path, title: ref.title, commit: ref.commit_sha,
        label: `${singleLine(ref.title)}（${singleLine(cite)}）`
          + (ref.review_after !== undefined && ref.review_after !== null && ref.review_after < today ? ' [待复核]' : '')
          + wikiMachineNote(ref.machines, options.machineId),
        summary: ref.summary,
        resident: ref.loading === 'resident',
        boosted: pathPrefixes.length > 0 && wikiPathMatchesPrefixes(ref.path, pathPrefixes),
      };
    }
  }
}

const boostedFirst = (items: ScopedPage[]): ScopedPage[] => items.sort((a, b) => Number(b.boosted) - Number(a.boosted));

// The resident fingerprints in force for a scope, and nothing else: identity and content digest
// straight from the page index. A context is asked whether what it was handed still holds before
// every message (service/session-host.ts §3), so this path reads no page body at all.
export function routerWikiCitations(wiki: MaterialWiki, projectId: string, options: WikiMaterialOptions = {}): string[] {
  return boostedFirst([...scopedPages(wiki, projectId, options)].filter((page) => page.resident)).map((page) => page.fingerprint);
}

// Every page of the scope as this context carries it: the resident pages in full, and every other
// page as one catalog line. The only bodies read are the resident pages' own.
export function routerWikiMaterial(wiki: MaterialWiki, projectId: string, options: WikiMaterialOptions = {}): RouterMaterial {
  const triggerChars = options.catalogTriggerMaxChars ?? DEFAULT_CATALOG_TRIGGER_CHARS;
  const ordered = boostedFirst([...scopedPages(wiki, projectId, options)]);
  const residents = ordered.filter((page) => page.resident);
  const bodies = new Map<string, string>();
  for (const vaultId of new Set(residents.map((page) => page.vault_id))) {
    for (const { page_id, body } of wiki.listResidentBodies(vaultId)) bodies.set(`${vaultId}\u0000${page_id}`, body);
  }
  const texts = residents.map((page) => `### ${page.label}\n\n${(bodies.get(`${page.vault_id}\u0000${page.page_id}`) ?? '').trim()}\n`);
  const lines = ordered.filter((page) => !page.resident)
    .map((page) => `- ${page.label} ${compactTrigger(page.summary, triggerChars)}`);
  if (options.onPage) {
    for (const page of ordered) {
      const body = bodies.get(`${page.vault_id}\u0000${page.page_id}`)?.trim() ?? '';
      options.onPage({ vault_id: page.vault_id, path: page.path, title: page.title, commit: page.commit,
        mode: page.resident ? 'resident' : 'catalog_index', ...(page.resident ? { body } : { summary: compactTrigger(page.summary, triggerChars) }),
        chars: Array.from(page.resident ? body : compactTrigger(page.summary, triggerChars)).length });
    }
  }
  return {
    resident: residents.map((page) => page.fingerprint),
    residentText: texts.length === 0 ? '' : `[tycho Wiki] 常驻页面\n\n${texts.join('\n')}`,
    catalog: lines.length === 0 ? '' : `[tycho Wiki] 目录（正文用 read_wiki 读，检索用 search_wiki）：\n${lines.join('\n')}`,
  };
}

// The rotation check skips Wiki bodies, but fingerprints the same skill files as launch.
export function routerKnowledgeReaders(ledger: Ledger, maxChars: () => number) {
  function options(projectId: string, leadId?: string | null, scope?: Scope) {
    const next = scope ? undefined : ledger.peekNextMessage(projectId, leadId);
    const current = scope ?? { projectId, leadId, ...(next && ledger.policy.resolveMessagePolicy(next)) };
    const catalogTriggerMaxChars = maxChars();
    return { pathPrefixes: leadId ? ledger.findLead(leadId)?.wiki_prefixes ?? [] : [], catalogTriggerMaxChars,
      leadSkills: leadSkillCatalog(ledger, current, catalogTriggerMaxChars) };
  }
  return {
    knowledge: (projectId: string, leadId?: string | null, scope?: Scope) =>
      routerKnowledgeMaterial(ledger, projectId, options(projectId, leadId, scope)),
    residentCitations(projectId: string, leadId?: string | null) {
      const input = options(projectId, leadId);
      return [...routerWikiCitations(ledger.wiki, projectId, input), ...input.leadSkills.citations];
    },
  };
}

export function routerKnowledgeMaterial(
  ledger: Pick<MaterialLedger, 'wiki'>,
  projectId: string,
  options: WikiMaterialOptions = {},
): RouterMaterial {
  const wiki = routerWikiMaterial(ledger.wiki, projectId, options);
  if (options.leadSkills) wiki.resident.push(...options.leadSkills.citations);
  const skills = options.leadSkills?.text ?? '';
  options.onSkills?.(skills);
  if (skills === '') return wiki;
  return { ...wiki, skills, catalog: wiki.catalog === '' ? skills : `${wiki.catalog}\n\n${skills}` };
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

export { requestView };

// One part of the material: a heading, its items in order, and what reads the ones left out.
interface Part {
  kind?: 'resident_wiki' | 'wiki_catalog';
  heading: string;
  items: Iterable<string>;
  rest: string;
}

export interface RouterRecoveryScope {
  origin?: ProjectMessageOrigin;
  pendingIds?: readonly string[];
  hide?: (text: string) => string;
}

export function routerRecoveryScope(
  ledger: Pick<Ledger, 'policy'>,
  turn: { message: MessageRow; attached: MessageRow[] },
  hide: (text: string) => string,
): RouterRecoveryScope {
  const rows = [turn.message, ...turn.attached];
  const pendingIds = rows.map(row => row.id);
  return { origin: ledger.policy.resolveBatchPolicy(pendingIds, rows).origin, pendingIds, hide };
}

export interface RouterMaterialOptions extends RouterRecoveryScope {
  knowledge?: RouterMaterial;
  onPiece?: (kind: 'charter' | 'resident_wiki' | 'wiki_catalog' | 'tools_and_runtime', text: string) => void;
  leadId?: string | null;
  openRequestsPage?: number;
  recentResumableLimit?: number;
  catalogTriggerMaxChars?: number;
}

export function routerMaterial(
  ledger: MaterialLedger,
  projectId: string,
  limitBytes: number,
  options: RouterMaterialOptions = {},
): Material {
  const leadId = options.leadId ?? null;
  const openRequestsPage = Math.max(1, Math.floor(options.openRequestsPage ?? OPEN_REQUESTS_PAGE));
  const recentResumableLimit = Math.max(0, Math.floor(options.recentResumableLimit ?? 8));
  const project = ledger.getProject(projectId);
  const lead = leadId !== null ? ledger.getLead?.(leadId) ?? null : null;
  const wiki = options.knowledge ?? routerKnowledgeMaterial(ledger, projectId, {
    pathPrefixes: lead?.wiki_prefixes ?? [],
    ...(options.catalogTriggerMaxChars === undefined ? {} : { catalogTriggerMaxChars: options.catalogTriggerMaxChars }),
  });
  const segment = ledger.currentSegment(projectId, leadId);
  const ownerHistory = options.origin !== 'external';
  const clean = (text: string) => redactRecoveryText(text, options.hide);
  const view = (row: MessageRow) => {
    const item = requestView({ ...row, text: options.hide?.(row.text) ?? row.text });
    const source = evidence?.originals.get(item.id);
    if (source && source.at === item.at && source.state === item.state && source.text === item.text && bytes(item.text) > 160) {
      return { ...item, text: undefined, text_from: item.id };
    }
    return item;
  };
  const pendingIds = new Set(options.pendingIds);
  const chat = ownerHistory && segment ? recentRouterChat(ledger, projectId, segment.id, leadId, limitBytes, clean) : null;
  const loginName = (id: string | null, snapshot: string | null = null): string | null => id === null ? snapshot
    : ledger.getAccount(id)?.name ?? ledger.listMachineLogins().find((login) => login.id === id)?.name ?? snapshot ?? '（已删除的登录）';

  const activeLeads = leadId === null ? (ledger.listLeads?.(projectId, { state: 'active' }) ?? []) : [];
  const dormantLeads = leadId === null ? (ledger.listLeads?.(projectId, { state: 'dormant' }) ?? []) : [];
  const hasLeads = activeLeads.length > 0 || dormantLeads.length > 0;
  // When domain leads exist on a project, Project Router expands only root tasks (`lead_id === null`)
  // and receives 1 compact summary row per active lead to prevent Context Rot.
  const taskLeadFilter: string | null | undefined = leadId !== null ? leadId : (hasLeads ? null : undefined);

  const tasks = function* () {
    for (const task of ledger.listTasks({ projectId, ...(taskLeadFilter === undefined ? {} : { leadId: taskLeadFilter }) }).filter(({ state }) => !ENDED.has(state))) {
      const runs = ledger.listRunsMeta(task.id);
      const last = runs.at(-1);
      const held = last === undefined ? undefined : ledger.artifactsOfRun(last.id);
      const reviewOf = parseReviewOf(task.review_of_json);
      const verdict = task.verdict_json === null ? null : (JSON.parse(task.verdict_json) as VerdictRecord);
      yield JSON.stringify({
        id: task.id, title: task.title, state: task.state, reason: task.reason, revision: task.revision,
        ...(task.thread_pinned ? { thread_pinned: true } : {}),
        ...(task.wake_at === null ? {} : { wake_at: task.wake_at }),
        parent_id: task.parent_id,
        tier: task.tier, login_id: loginName(task.login_id),
        ...(task.machine_id === null ? {} : { machine_id: task.machine_id }),
        ...(task.pool_id === null ? {} : { pool_id: task.pool_id }),
        ...(reviewOf === null ? {} : { review_of: { task_id: reviewOf.task_id, run_id: reviewOf.run_id } }),
        ...(verdict === null ? {} : { verdict: { result: verdict.result, current: verdict.current } }),
        ...(task.state === 'ready' ? { active_review: ledger.activeReview(task.id)?.id ?? null, accept_blocked: ledger.reviewGate(task.id) } : {}),
        running: runs.filter(({ state }) => state !== 'ended').map(({ id, state, host, login_id, login_name, started_at }) => ({ id, state, host, login_id: loginName(login_id, login_name), started_at })),
        ...(held?.registration ? { registration: { run_id: held.run_id, ...held.registration } } : {}),
        owner_requests: ledger.taskOwnerRequests(task.id, { leadId, origin: options.origin, pendingIds }).map(view),
        open_questions: ledger.listApprovals(task.id).filter(({ state }) => state === 'open')
          .map(({ id, questions_json }) => ({ id, questions: JSON.parse(questions_json) as unknown })),
        undelivered_inputs: ledger.listInputs(task.id).filter(({ state }) => state === 'queued').map(({ id, text, created_at }) => ({ id, text, at: created_at })),
      });
    }
  };
  const evidence = ownerHistory && segment ? requestEvidenceMaterial(
    ledger, { projectId, leadId, segmentId: segment.id }, openRequestsPage, limitBytes, pendingIds, chat?.included ?? new Set(), options.hide,
  ) : null;
  const broadcastGroups = ledger.listProjectBroadcastGroups?.(projectId) ?? [];
  const scopeLeadFilter: string | null | undefined = leadId !== null ? leadId : (hasLeads ? null : undefined);
  const openDecisions = ledger.listProjectOpenDecisions?.(projectId, scopeLeadFilter) ?? [];
  const recentAnsweredDecisions = (ledger.listProjectDecisions?.(projectId, {
    ...(leadId !== null ? { leadId } : {}),
    state: 'answered',
    limit: 5,
  }) ?? []).filter((d) => d.lead_id === null || (leadId !== null && d.lead_id === leadId));
  const recentResumable = ledger.listRecentResumableTasks?.(projectId, recentResumableLimit, undefined, scopeLeadFilter) ?? [];
  const leadGrantsText = (targetLeadId: string): string => {
    const g = ledger.effectiveProjectGrants?.(projectId, targetLeadId);
    if (!g) return '';
    return g.length > 0 ? g.map((id) => GRANTS[id].label).join('、') : '仅编排';
  };
  const scopePlacement = ledger.agentPlacement(projectId, leadId);
  const localAccess = ownerHistory ? scopePlacement.local_access : 'readonly';
  const placementText = (mode: string, access: string): string =>
    `运行位置：${mode === 'machine' ? '指定机器' : '主机'}（${access === 'controller' ? '主人已授权本机执行权：可在本轮工作目录直接改代码、跑命令' : '只读编排，改代码/跑命令统一派发 Worker'}）`;
  const head = lead !== null
    ? `${MATERIAL_PREFIX} 项目“${project.name}”（${project.id}） · 分管负责人“${lead.name}”（${lead.id}）新上下文${segment ? `（第 ${segment.seq} 段）` : ''}。${lead.charter ? `职责边界：${lead.charter}。` : ''}${placementText(scopePlacement.placement_mode, localAccess)}。${leadGrantsText(lead.id) ? `当前交付授权：${leadGrantsText(lead.id)}。` : ''}以下为本分管作用域的账本恢复资料（非新指令，无需回复）；勿重复已提交操作。`
    : `${MATERIAL_PREFIX} 项目“${project.name}”（${project.id}）新上下文${segment ? `（第 ${segment.seq} 段）` : ''}。${placementText(scopePlacement.placement_mode, localAccess)}。以下为从账本重建的恢复资料（非新指令，无需回复）；owner_requests 为关联的主人原话，勿重复已提交操作。`;
  const evidencePart: Part = {
    heading: evidence?.heading ?? '', items: evidence ? [evidence.text] : [],
    rest: '主人要求和答复依据用 list_open_requests(evidence=true) 核对',
  };
  const parts: Part[] = [
    { heading: '', items: chat === null ? [] : [chat.text], rest: '近期对话见控制台当前话题的聊天记录' },
    ...(leadId === null && activeLeads.length > 0
      ? [{
        heading: '## 分管负责人概况（各分管任务已隔离汇总，用 route_to_lead 分诊、list_leads 查详情、update_lead 调整职责）',
        items: [
          ...activeLeads.map((l) => JSON.stringify({
            id: l.id,
            name: l.name,
            charter: l.charter,
            state: l.state,
            placement_mode: l.placement_mode,
            ...(l.default_pool_id ? { default_pool_id: l.default_pool_id } : {}),
            ...(ledger.effectiveProjectGrants ? { grants: ledger.effectiveProjectGrants(projectId, l.id).map((id) => GRANTS[id].label) } : {}),
            active_tasks: l.active_tasks,
            open_decisions: l.open_decisions,
            pending_messages: l.pending_messages,
          })),
          ...(dormantLeads.length > 0
            ? [JSON.stringify({ dormant_leads: dormantLeads.map((l) => ({ id: l.id, name: l.name, charter: l.charter })) })]
            : []),
        ],
        rest: '其余分管用 list_leads(include_dormant=true) 查',
      }]
      : []),
    ...(recentAnsweredDecisions.length > 0
      ? [{
        heading: '## 近期已拍板的项目级决策原件（账本只读权威记录，详见 list_decisions）',
        items: recentAnsweredDecisions.map((d) => {
          const qs = (() => { try { return JSON.parse(d.questions_json) as { question?: string }[]; } catch { return []; } })();
          const ans = (() => { try { return d.answers_json ? JSON.parse(d.answers_json) as string[] : []; } catch { return []; } })();
          return JSON.stringify({
            id: d.id,
            title: d.task_title,
            scope: d.lead_id ? `分管(${d.lead_name ?? d.lead_id})` : '项目级(全项目共享)',
            answered_by: d.answered_by,
            decided_at: d.decided_at,
            qa: qs.map((q, i) => ({ q: q?.question ?? '', a: ans[i] ?? null })),
          });
        }),
        rest: '其余决策原件用 list_decisions 查',
      }]
      : []),
    ...(broadcastGroups.length > 0
      ? [{
        heading: '## 绑定播报群聊（可用 post_group_update）',
        items: broadcastGroups.map(({ channel, chat_id, chat_name }) => JSON.stringify({ channel, chat_id, chat_name })),
        rest: '其余群聊见控制台项目设置',
      }]
      : []),
    ...(openDecisions.length > 0
      ? [{
        heading: '## 待拍板的项目级决策（已发出，等待主人拍板或超时自动推进，勿重复发起）',
        items: openDecisions.map(({ id, task_title, mode, auto_proceed_at, questions_json }) =>
          JSON.stringify({ id, title: task_title, mode, auto_proceed_at, questions: JSON.parse(questions_json) as unknown })),
        rest: '其余待拍板决策见控制台决策看板',
      }]
      : []),
    { kind: 'resident_wiki', heading: '## 常驻 Wiki', items: wiki.residentText === '' ? [] : [wiki.residentText], rest: '其余 Wiki 页面用 list_wiki 查、read_wiki 读' },
    { heading: lead !== null ? '## 本分管未结束任务' : hasLeads ? '## 总负责人直管未结束任务' : '## 未结束任务', items: tasks(), rest: '其余未结束任务用 list_tasks（next 填 after）或 get_task 读' },
    evidencePart,
    ...(recentResumable.length > 0
      ? [{
        heading: '## 近期可续接线程（置顶的 ready 或 done，以及近期 done，可用 continue_task 续跑）',
        items: recentResumable.map((item) => JSON.stringify(item)),
        rest: '其余已完成任务用 list_tasks（states 填 ["done"]）查',
      }]
      : []),
  ];

  options.onPiece?.('charter', head);
  const chunks: string[] = [head];
  const pointers: string[] = [];
  const reserved = evidence ? bytes(evidence.heading + evidence.text) + 3 : 0;
  let used = bytes(head) + POINTER_ROOM + reserved;
  for (const part of parts) {
    if (part === evidencePart) used -= reserved;
    let shown = 0;
    let lastShown: string | undefined;
    let first = true;
    for (const item of part.items) {
      const piece = `${first && part.heading !== '' ? `\n\n${part.heading}\n` : '\n'}${item}`;
      if (used + bytes(piece) > limitBytes) {
        // Where to go on from: the id of the last one shown, when the items have one.
        const after = lastShown === undefined ? undefined : (/"id":"([^"]+)"/.exec(lastShown)?.[1]);
        pointers.push(`${part.rest}${after ? `（after 填 ${after}）` : ''}。`);
        break;
      }
      options.onPiece?.(part.kind ?? 'tools_and_runtime', piece);
      chunks.push(piece);
      used += bytes(piece);
      shown += 1;
      lastShown = item;
      first = false;
    }
    void shown;
  }
  if (evidence?.omitted) pointers.push('其余未闭合要求用 list_open_requests、待核实请求用 list_unverified_requests 查。');
  const catalogFit = fitCatalog(wiki, limitBytes - used - 1);
  if (catalogFit.text) {
    const piece = '\n' + catalogFit.text;
    chunks.push(piece);
    options.onPiece?.('wiki_catalog', piece);
  } else if (catalogFit.mode === 'none') pointers.push('Wiki 和技能目录用 list_wiki(catalog_version="current") 续读。');
  const tail = pointers.length === 0 ? '' : `\n\n## 超限未列出部分（按以下工具续读）\n${pointers.map((each) => `- ${each}`).join('\n')}`;
  options.onPiece?.('tools_and_runtime', tail);
  let text = `${chunks.join('')}${tail}`;
  // The pointers are short, but the room kept for them is a guess: never past the limit.
  if (bytes(text) > limitBytes) text = Buffer.from(text, 'utf8').subarray(0, limitBytes).toString('utf8').replace(/�+$/, '');
  return { text, catalogFit: { ...catalogFit, text: '' }, knowledge: wiki.resident, more_requests: catalogFit.mode === 'partial' || pointers.length > 0 || chat?.omitted === true };
}
