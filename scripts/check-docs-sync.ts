// Check the user-facing sources of Pages, including its embedded demo. No frontend install required.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openLedger } from '../service/ledger.ts';
import { createLibrary } from '../service/library.ts';
import { TIER_IDS } from '../shared/tiers.ts';

const root = resolve(import.meta.dirname, '..');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
// The evolution column is where a retired idea is still allowed to be quoted. A file there
// declares itself historical in its frontmatter; nothing else may opt out of the scan.
const evolutionNote = /^docs\/notes\/[^/]+\.md$/;
const siteSource = /^(?:site\/src\/(?:content\/docs\/.+\.md|(?:pages|components)\/.+\.astro)|scripts\/(?:gen-demo-bundle|demo-engine|demo-seed|demo-snapshots|demo-wiki)\.ts)$/;

export function isUserDoc(file: string): boolean {
  return /(?:^|\/)README[^/]*\.md$/i.test(file) || siteSource.test(file)
    || /^docs\/(?:[^/]+|(?:design|guide|reference|notes)\/.+)\.md$/.test(file)
    || ['CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md'].includes(file);
}

const retired: [string, RegExp][] = [
  ['retired skill selection', /\b(?:skill_ids|named_skills|missing_skills)\b/],
  ['retired console visual', /\bPCB\b|45\s*[°度]\s*(?:走线|派发|蓝图|布线|(?:dispatch )?blueprint)|(?:派发|调度)蓝图|dispatch blueprint|(?:6|9|六|九)\s*(?:套(?:内置)?(?:皮肤|主题)|(?:built.in )?(?:skins|themes))|测控星盘|工业合成器/i],
  ['retired task role', /(?:四|4)\s*(?:个)?(?:工种|职能)|职能(?:管理|配置|页|必填)|按职能|选职能|由职能|(?:manage|configure) (?:task )?roles|role management|task roles page|\b(?:role_id|list_roles|PRESET_ROLES|ReadOnlyLayer)\b|\/(?:api\/)?roles(?=$|[/?#`\s"'）)，。、])/i],
  ['retired compute tier', /(?:[`'"](?:operate|execute|decide)[`'"]|\b(?:operate|execute|decide)\s*(?:\/|→|,\s*(?:and\s+)?|、|和|and\s+)\s*(?:operate|execute|decide)\b|(?:dispatch\.order\.|tier\s*[=:]\s*|(?:the\s+)?(?:compute\s+)?tier\s+)(?:operate|execute|decide)\b|\b(?:operate|execute|decide)\s+(?:compute\s+)?tier\b|三档(?:算力|派发)|three (?:fixed |compute )?tiers)/i],
  ['retired Host access policy', /只读探针|只读(?:轮次|那一轮|工种)|只读\s*Worker|(?:Host|主机|Tycho).{0,12}(?:强制只读沙箱|只读沙箱约束)|read.only (?:worker sandbox|role sandbox|probe)/i],
  // The one store of knowledge is the Git Wiki and skills are its own directory. These are the
  // tools, tables, settings and projections the cutover removed (docs/notes/2026-12-03-wiki-unification.md).
  ['retired knowledge track', /\b(?:curate_knowledge|propose_learning|propose_wiki_update|list_project_refs|read_project_ref|get_working_context|search_library|read_library|knowledge_client)\b|\bknowledge\.externalEntry\b|\bglobal-entry\b|\bcross_project_ref\b/i],
  ['retired task contract', /\b(?:task_contract\w*|TaskContract|ContractClarification|create_task_contract|list_task_contracts|deliver_task_contract|block_task_contract|clarify_task_contract|enqueueContractNotice|claimContractMessage|collab\.contract_\w*|TASK_CONTRACT_STATUSES)\b|项目内(?:任务)?交付契约|上下游交付契约|交付契约|Knowledge & Contracts|知识与契约/i],
  // Cross-project coordination became one messaging tool and one channel
  // (docs/notes/2026-12-06-project-messaging.md). The read-only ask that came first cannot creep
  // back into the current docs; only a note that declares itself historical may quote it.
  ['retired cross-project ask', /\b(?:ask_project|PROJECT_ASK_[A-Z_]+)\b|project_ask(?:_reply)?|settings\/project-ask|跨项目只读问询|跨项目问询/],
  ['retired cross-project messaging settings', /project_messaging_policy|settings\/project-messaging|(?:设置\s*[›→]\s*跨项目协作)|跨项目入站策略|four[- ](?:tier|stage) cross.project inbound polic(?:y|ies)/i],
  // The Wiki approval track retired in ledger v66 (docs/guide/operations.md "v65 升到 v66"): a write
  // is validated and then committed on one track, and a vault with a remote pushes without being
  // asked. One entry per retired idea; a passage that says what v66 removed may still quote it.
  ['retired Wiki proposal queue', /\b(?:wiki_proposal\w*|WikiProposal\w*|WIKI_PROPOSAL_STATUS\w*|proposeUpdate|decideProposal|reviewProposal|approveProposals|listProposals|wiki\.propose\b|wiki\.proposal_\w+)\b|\/api\/wiki\/proposals|tycho wiki (?:proposals|approve|reject)\b|修订提议|提议队列|待审提议|待审批的(?:知识变更|知识修订|修订)|审批修订提议/i],
  ['retired Wiki directory write policy', /\b(?:default_write_policy|write_rules_json|write_policy|effective_write_policy|WikiWritePolicy|WikiWriteGovernance|WIKI_WRITE_POLICY_LABELS|defaultWritePolicy|writeRules)\b|目录写策略/],
  ['retired Wiki auto-push switch', /\b(?:auto_push|autoPush)\b/],
  ['retired Wiki propose grant', /\b(?:can_propose|canPropose)\b/],
  ['retired Wiki cross-room switch', /\bread_all_rooms\b/],
];

export function visibleDoc(file: string, source: string, errors: string[]): string {
  const metadata = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1];
  if (evolutionNote.test(file) && /^historical: true\r?$/m.test(metadata ?? '')) return '';
  let start = 0;
  const lines = source.split(/\r?\n/).map((line, index) => {
    const marker = line.trim();
    if (marker === '<!-- historical -->') {
      if (start) errors.push(`${file}:${index + 1}: nested historical block`);
      start = index + 1;
      return '';
    }
    if (marker === '<!-- /historical -->') {
      if (!start) errors.push(`${file}:${index + 1}: unexpected end of historical block`);
      start = 0;
      return '';
    }
    return start ? '' : line;
  });
  if (start) errors.push(`${file}:${start}: unterminated historical block`);
  return lines.join('\n');
}

export function checkTerms(file: string, source: string): string[] {
  const errors: string[] = [];
  visibleDoc(file, source, errors).split('\n').forEach((line, i) => {
    for (const [label, pattern] of retired) {
      const hit = pattern.exec(line);
      if (hit) errors.push(`${file}:${i + 1}: ${label}: ${hit[0]}`);
    }
  });
  return errors;
}

function sameSet(label: string, actual: string[], expected: readonly string[]): string[] {
  const missing = expected.filter(item => !actual.includes(item));
  const extra = actual.filter(item => !expected.includes(item));
  return missing.length || extra.length ? [`${label}: missing [${missing}], unexpected [${extra}]`] : [];
}

// Canonical v1.0 Console routes & compatibility bookmark aliases, parsed straight from `v1/routes.tsx`.
function consoleRoutes(): { canonical: string[]; all: string[] } {
  const source = read('console/src/v1/routes.tsx');
  // Collapse the nested `agents/:id` child block so nested `wiki`/`work`/`settings` tabs
  // are never confused with top-level `/wiki`, `/work`, or `/settings/:place?` routes.
  const topLevel = source.replace(
    /<Route\s+path="agents\/:id"[^>]*>[\s\S]*?<\/Route>/,
    '<Route path="agents/:id" element={<V1AgentWorkspace />} />',
  );
  const canonical = ['/'];
  const compat: string[] = [];
  for (const match of topLevel.matchAll(/<Route\s+path="([^"]+)"\s+element=\{<(\w+)/g)) {
    const raw = match[1]!;
    const component = match[2]!;
    if (raw === '*') continue;
    const isRedirect = component === 'Navigate' || component.endsWith('Redirect');
    if (isRedirect) {
      if (raw === 'roles') continue;
      compat.push(raw.startsWith('/') ? raw : `/${raw}`);
      continue;
    }
    const normalized = raw === 'agents/:id' ? '/agents/:id/:tab?' : (raw.startsWith('/') ? raw : `/${raw}`);
    canonical.push(normalized);
  }
  if (!canonical.includes('/dispatch') || !canonical.includes('/wiki') || !canonical.includes('/agents/:id/:tab?')) {
    throw new Error('Cannot read the Console v1 route declarations');
  }
  return { canonical, all: [...canonical, ...compat] };
}

function pathMatches(route: string, target: string): boolean {
  const segments = route.split('/');
  const parts = target.split('/');
  if (segments.at(-1) === '*') {
    const prefix = segments.slice(0, -1);
    return parts.length >= prefix.length && prefix.every((segment, i) =>
      segment.startsWith(':') ? Boolean(parts[i]) : segment === parts[i]);
  }
  return parts.length <= segments.length && segments.every((segment, i) =>
    segment.startsWith(':') ? Boolean(parts[i]) || segment.endsWith('?') : segment === parts[i]);
}

// Bare Unix paths are also used as CLI/OS examples. Only these technical namespaces
// are ignored in inline code; a hash route or a navigation-table entry is always a Console URL.
const technicalPath = /^\/(?:api|inbound|home|feishu\/events|v1\/messages|etc|var|tmp|usr|opt|proc|dev|bin|End|Run|login|models|tools|integrate|merge|sw\.js|index\.html)(?:[/?#]|$)/;

export function checkRoutes(file: string, source: string, routes: string[], tabs: string[]): string[] {
  const errors: string[] = [];
  const legacyProjectTabs = new Set([...tabs, 'collaboration', 'triggers']);
  source.split('\n').forEach((line, i) => {
    // The demo constructs links such as '#/agents/' + DEFAULT_PROJECT + '/chat'.
    const links = file === 'scripts/demo-engine.ts' || file === 'scripts/gen-demo-bundle.ts'
      ? line.replace(/(['"])\s*\+\s*DEFAULT_PROJECT(?:\s*\+\s*\1)?/g, ':id')
      : line;
    for (const match of links.matchAll(/#(\/[a-zA-Z][\w/:?=.&%~-]*)|`(\/[a-zA-Z][\w/:?<>=.&%~-]*)`/g)) {
      const raw = (match[1] ?? match[2])!;
      if (!match[1] && technicalPath.test(raw)) continue;
      const path = raw.split(/[?#]/)[0]!;
      const agentTab = /^\/agents\/[^/]+\/([^/]+)$/.exec(path)?.[1];
      const projectTab = /^\/projects\/[^/]+\/([^/]+)$/.exec(path)?.[1];
      const badAgentTab = agentTab && !agentTab.startsWith(':') && !tabs.includes(agentTab);
      const badProjectTab = projectTab && !projectTab.startsWith(':') && !legacyProjectTabs.has(projectTab);
      if (!routes.some(route => pathMatches(route, path)) || badAgentTab || badProjectTab) {
        errors.push(`${file}:${i + 1}: unknown Console route ${raw}`);
      }
    }
  });
  return errors;
}

export function checkLibraryGuide(guide: string, tools: string[]): string[] {
  const rows = [...guide.matchAll(/^\| `(\w+)` \|[^|\n]+\|[^|\n]*`(read|write|propose)`[^|\n]*\|$/gm)];
  return sameSet('docs/guide/knowledge-and-skills.md MCP names/grants', rows.map(m => `${m[1]}:${m[2]}`), tools);
}

// The knowledge guide is the one page a reader is told to trust for the current Wiki model, so it is
// scanned for the whole retired approval story in plain words, not just identifiers: "提议", "审批",
// "提案" and an English "proposal"/"approve" have no legitimate subject left in that guide now that a
// write is validated and committed on one track. Reading another project's room on demand is the
// ordinary reach, and where a turn came from is what narrows it; a guide that still tells a project
// it has to switch something on for another room describes a gate this program no longer has.
export function checkGuideRetiredSwitch(guide: string): string[] {
  const hit = /\bread_all_rooms\b|跨项目房间按需只读|跨房间只读|提议|审批|提案|approv\w*|proposals?\b/i.exec(guide);
  return hit === null ? [] : [`docs/guide/knowledge-and-skills.md: retired Wiki approval flow: ${hit[0]}`];
}

export function checkReadmeDefaults(file: string, doc: string, tier: string, review: boolean): string[] {
  const errors: string[] = [];
  const budget = doc.split('\n').find(line => /^\| (?:Set a budget|选择预算) \|/.test(line)) ?? '';
  errors.push(...sameSet(file + ' budget tiers', [...budget.matchAll(/`(\w+)`/g)].map(m => m[1]!), TIER_IDS));
  const defaultTier = /(?:tasks default to|任务默认)\s*`(\w+)`/i.exec(doc)?.[1];
  if (defaultTier !== tier) errors.push(`${file}: default tier must match createTask (${tier})`);
  const defaultReview = /(?:review is (on|off) by default|独立复核默认(开启|关闭))/.exec(doc);
  const value = defaultReview?.[1] ?? defaultReview?.[2];
  if (!value || ['on', '开启'].includes(value) !== review) errors.push(`${file}: independent review default differs from createTask`);
  return errors;
}

export function checkAgentInstructions(source: string): string[] {
  const bytes = Buffer.byteLength(source);
  return bytes > 26000 ? [`AGENTS.md: ${bytes} bytes exceeds the 26000 byte limit`] : [];
}

export function checkContracts(): string[] {
  const files = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).filter(file => isUserDoc(file) && existsSync(resolve(root, file)));
  const { canonical, all } = consoleRoutes();
  const tabs = [...read('console/src/v1/agent-workspace.tsx').matchAll(/to:\s*`\/agents\/\$\{encodedId\}\/([\w-]+)`/g)].map(m => m[1]!);
  const errors = checkAgentInstructions(read('AGENTS.md'));
  for (const file of files) {
    const source = read(file);
    errors.push(...checkTerms(file, source), ...checkRoutes(file, visibleDoc(file, source, []), all, tabs));
  }

  // Require coverage as well as valid mentions, so removing an entire table row fails.
  const table = visibleDoc('docs/design/console.md', read('docs/design/console.md'), []).split('## 页面与地址')[1]?.split('\n\n服务端')[0] ?? '';
  const documented = [...table.matchAll(/`(\/[^`]*)`/g)].map(match => match[1]!);
  for (const route of canonical) {
    const pattern = route.replace('/:tab?', '');
    if (!documented.includes(pattern)) errors.push(`docs/design/console.md: missing page ${route}`);
  }
  errors.push(...sameSet('docs/design/console.md agent tabs', [...table.matchAll(/`…\/([\w-]+)`/g)].map(m => m[1]!), tabs));

  const dir = mkdtempSync(join(tmpdir(), 'tycho-docs-check-'));
  let db: ReturnType<typeof openLedger> | undefined;
  try {
    db = openLedger(join(dir, 'ledger.db'));
    const owner = { actor: 'owner' };
    const id = db.createProject({ name: 'docs-check' }, owner);
    const task = db.createTask({ projectId: id, title: 'sample', goal: 'sample' }, owner);
    const tools = createLibrary(db).map(tool => `${tool.name}:${tool.grant}`);
    const guide = visibleDoc('docs/guide/knowledge-and-skills.md', read('docs/guide/knowledge-and-skills.md'), []);
    errors.push(...checkLibraryGuide(guide, tools), ...checkGuideRetiredSwitch(guide));
    for (const file of ['README.md', 'README.zh-CN.md']) {
      const doc = visibleDoc(file, read(file), []);
      errors.push(...checkReadmeDefaults(file, doc, task.tier, Boolean(task.independent_review)));
    }
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return errors;
}

// The same path categories and required reader entry points are published in CONTRIBUTING.md.
const surfaces = [
  { name: 'Console UI', code: /^console\/src\/(?:app\.tsx|index\.css|lib\/theme\.ts|(?:pages|components|themes|v1)\/)/,
    docs: /^(?:docs|tutorial|how|explain)\b/ },
  { name: 'control plane', code: /^(?:adapters\/|shared\/(?:tiers?|review|grants|logins)\.ts$|service\/(?:ledger|dispatcher|dispatch-loop|accept|review|library|tools|settings|http)\.ts$)/,
    docs: /^(?:how|explain|reference)\// },
  { name: 'installation and deployment', code: /^(?:install\/|cli\/(?:install|main|upgrade|autostart|release|launcher)\.ts$|\.github\/workflows\/server-release\.yml$)/,
    docs: /^(?:tutorial\/first-run|how\/(?:operate-host|remote-access)|reference\/cli)\.md$/ },
];

export function checkChangedSurfaces(changed: string[], present = changed): string[] {
  const errors: string[] = [];
  for (const surface of surfaces) {
    if (!changed.some(file => !/\.(?:test|spec)\.[tj]sx?$/.test(file) && surface.code.test(file))) continue;
    const missing = ['README.md', 'README.zh-CN.md'].filter(file => !present.includes(file));
    const prefix = 'site/src/content/docs/';
    const pair = present.some(file => file.startsWith(prefix + 'en/') && surface.docs.test(file.slice(prefix.length + 3))
      && present.includes(file.replace(prefix + 'en/', prefix + 'zh/')));
    const translatedHome = surface.name === 'Console UI' && present.includes('site/src/pages/[lang]/index.astro');
    const generated = surface.name !== 'Console UI' && present.some(file => ['site/scripts/reference.mjs', 'site/scripts/settings-reference.mjs'].includes(file));
    if (!pair && !translatedHome && !generated) missing.push('the corresponding bilingual Pages source (see CONTRIBUTING.md)');
    if (missing.length) errors.push(surface.name + ' changed; update ' + missing.join(', ') + ' in this PR');
  }
  return errors;
}

function checkDiff(base: string): string[] {
  // CI hands this a base SHA; a developer may hand it `origin/main`. Either names a commit for
  // `git diff base...HEAD`; an empty or option-looking value is refused.
  if (!/^[0-9a-f]{7,64}$/i.test(base) && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base)) {
    throw new Error('docs:check requires a base commit SHA or a git ref');
  }
  const changed = git(['diff', '--name-only', '-z', '--no-renames', base + '...HEAD']);
  return checkChangedSurfaces(changed, changed.filter(file => existsSync(resolve(root, file))));
}

if (import.meta.main) {
  const errors = checkContracts();
  const base = process.env.DOCS_PR_BASE;
  if (base) errors.push(...checkDiff(base));
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Documentation sync passed (terminology, Console routes, dispatch defaults and Knowledge MCP grants).');
  }
}
