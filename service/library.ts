// The four tools that read and write the Git Wiki (docs/design/knowledge-and-skills.md §4.2,
// §4.3): one implementation for the Router, a project's Lead and the Worker's MCP. Reading and
// writing are separate grants, a review round is given `read` alone, and nothing here reads a
// file or fetches a link a caller names. The project every call is authorized against comes from
// the caller, never from an argument, so no argument can widen it.
//
// Reading has two reaches, and they are deliberately different questions (§4.2):
//   - the default one — the resident injection, the default catalog and the default search — is the
//     project's own scope, so the context keeps its signal-to-noise ratio and its KV cache;
//   - an explicit ask — a citation, a `path_prefix`, `include_other_rooms` — reaches the whole
//     mounted vault for a trusted turn, and is refused outright for an external inbound turn
//     (`WikiReadScope`, decided by the entrance from the ledger's own inbound batch).
import {
  normalizeWikiPathPrefixes, notFoundInScope, parseWikiCitation, wikiCitation, wikiPageReadableByProject,
  wikiPathRoom, wikiProjectReachesPath,
  WIKI_LOADINGS, type WikiLoading, type WikiReadScope, type WikiTokenGrant, type WikiToolName,
} from '../shared/wiki.ts';
import type { Ctx } from './db.ts';
import { DegradedError, InputError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { WikiPageRef, WikiSearchHit } from './wiki.ts';
import { described, json, object, problem, STRING, type Args, type Schema, type ToolResult } from './tool-schema.ts';

interface WikiTool {
  name: WikiToolName;
  grant: WikiTokenGrant;
  description: string;
  inputSchema: Schema;
  run(args: Args, caller: Caller): string | Promise<string>;
}

// Who is asking, as the entrance knows it: the project it is bound to, what to write in the page's
// audit trailer, and how far inside a mounted vault this turn may reach.
export interface Caller {
  ctx: Ctx;
  projectId: string;
  source: string;
  proposedBy: string;
  // Supplied by the entrance from the ledger's own inbound batch, never by tool arguments: an
  // external inbound turn is narrowed, every other turn reads the mounted vault on demand.
  readScope: WikiReadScope;
  // Supplied by callLibrary after token authorization, never by tool arguments.
  grants?: readonly WikiTokenGrant[];
}

type LibraryLedger = Pick<Ledger, 'getProject' | 'wiki'>;
type VaultView = ReturnType<LibraryLedger['wiki']['listProjectVaults']>[number];

// What an external inbound turn is told when it names something outside the directories this
// project's grant covers. Said as the scope it is, so a reader knows the page is not merely absent.
const EXTERNAL_READ_NARROWED =
  '本回合处理的是外部入站消息，Wiki 读取已收窄到本项目授权目录与本项目房间；这个位置在范围之外。';

// The two filters every read tool shares. `vault_id` names one vault; nothing here can widen the
// project the caller is bound to.
const PATH_FILTER = {
  vault_id: described('可选：只看这一份 Wiki 知识库'),
  path_prefix: described('可选：只看这个目录前缀下的页面，例如 topics/'),
} satisfies Record<string, unknown>;

function vaultSummary(vault: VaultView) {
  return {
    id: vault.id,
    name: vault.name,
    description: vault.description,
    is_default: vault.is_default,
    commit: vault.effective_commit,
    page_count: vault.page_count,
    // What this project may commit to: its own room always, then the shared prefixes an owner
    // granted. There is no write policy to report and nothing to approve.
    write_path_prefixes: vault.write_path_prefixes,
    // What the project's own context is built from and what an external inbound turn may read:
    // the default list, the default search and the resident injection stop at these directories.
    ...(vault.effective_path_prefixes.length === 0 ? { all_shared_paths: true } : { path_prefixes: vault.effective_path_prefixes }),
    ...(vault.remote_url === null ? {} : { remote_url: vault.remote_url }),
  };
}

const pageLine = (ref: { page_id: string; path: string; title: string; summary: string; status: string; review_after?: string | null; commit_sha: string; loading?: WikiLoading }, vaultId: string) => ({
  cite: wikiCitation(vaultId, ref.page_id, ref.commit_sha),
  page_id: ref.page_id,
  path: ref.path,
  title: ref.title,
  summary: ref.summary,
  status: ref.status,
  ...(ref.loading === undefined ? {} : { loading: ref.loading }),
  ...(ref.review_after === undefined || ref.review_after === null ? {} : { review_after: ref.review_after }),
});

// One search result as the tool answers it: the page line plus which vault it came from.
const hitLine = (hit: WikiSearchHit) => ({
  ...pageLine({ page_id: hit.page_id, path: hit.path, title: hit.title, summary: hit.summary,
    status: hit.status, commit_sha: hit.commit_sha }, hit.vault_id),
  vault_id: hit.vault_id,
  vault_name: hit.vault_name,
  coverage: hit.coverage,
});

// Whether a page still belongs in the resident index: resident, and not one the project has retired.
// A listing asked for by prefix is answered with deprecated pages among `pages` (their status said
// as itself), so the resident subset is the one place that has to ask the status question — the
// default listing's SQL already leaves them out, and asking twice costs nothing and can never drift.
const isResidentContext = (page: { loading?: WikiLoading; status: string }): boolean =>
  page.loading === 'resident' && page.status === 'active';

// The `path_prefix` a read tool was asked for, normalized the way a grant's directories are (one
// normalizer, so a prefix means the same wherever it is written). Null when none was asked for —
// `*` included, which is "every path", the same as omitting it. A prefix the normalizer refuses (a
// `..` segment, a control character) is the caller's own input problem, so it comes back as a
// refusal rather than a failed call.
function askedPrefix(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let prefixes: string[];
  try {
    prefixes = normalizeWikiPathPrefixes(raw);
  } catch (err) {
    throw new InputError(err instanceof Error ? err.message : String(err));
  }
  return prefixes.length === 0 ? null : prefixes;
}

// A normalized prefix that reaches into `projects/`: the rooms directory itself, or a room that is
// not this project's own. It tells an explicit cross-room ask apart from a directory inside the
// caller's own scope — the ask an external inbound turn is refused for and a trusted turn is
// answered with the pages the prefix matches.
function namesAnotherRoom(prefixes: readonly string[], projectId: string): boolean {
  return prefixes.some((prefix) => prefix.replace(/\\/g, '/').replace(/^\/+/, '').startsWith('projects/')
    && wikiPathRoom(prefix) !== projectId);
}

// Whether an explicit ask leaves the project's own scope in any mounted vault: another project's
// room, or a shared directory this project's grant never named. Only a trusted turn may widen, and
// only because it named the place itself.
function askLeavesOwnScope(asked: readonly string[], projectId: string, vaults: readonly VaultView[]): boolean {
  return asked.some((prefix) => vaults.some((vault: VaultView) =>
    !wikiProjectReachesPath(prefix, projectId, vault.effective_path_prefixes)));
}

export function createLibrary(ledger: LibraryLedger): WikiTool[] {
  const vaultsFor = (projectId: string): VaultView[] => {
    ledger.getProject(projectId);
    return ledger.wiki.listProjectVaults(projectId);
  };

  const tools: WikiTool[] = [
    {
      name: 'list_wiki',
      grant: 'read',
      description: '列出本项目可读的 Wiki 知识库（含固定提交、页数、默认目录范围与可写前缀），以及各库中常驻页面（loading=resident）的索引。常驻页面的正文随每一轮送达；其余页面按需用 search_wiki 找、read_wiki 读。不传 path_prefix 时只列本项目默认范围内的常驻页（已废弃的页面不在此列）。显式传 path_prefix（含别的项目房间 projects/<项目>/ 或本库其他目录）时始终返回 pages 清单，即该前缀匹配到的全部页面（含按需页与已废弃页，各自照实标 loading 与 status），常规回合直接放行，外部入站回合则只在本项目授权目录与本项目房间内放行、越界明确拒绝；resident 仍只列其中仍在生效的常驻页。',
      inputSchema: object({
        ...PATH_FILTER,
        path_prefix: described('可选：只看这个目录前缀，例如 env/、domains/cluster/ 或 projects/<项目>/；不传则只看本项目默认范围内的常驻页'),
      }, []),
      run({ vault_id, path_prefix }, caller) {
        const vaults = vaultsFor(caller.projectId).filter((vault: VaultView) => vault_id === undefined || vault.id === vault_id);
        if (vaults.length === 0) return `${notFoundInScope()}：本项目没有你指定范围内的 Wiki 知识库`;
        // The pages of one vault this project may see. The room clause and the page's own
        // `projects` scope are asked exactly as every other read asks them; the prefixes only
        // narrow what the grant already covers. `scope` is `vault` only for an explicit on-demand
        // read a trusted turn asked for by hand.
        const pagesOf = (vault: VaultView, prefixes: readonly string[], residentOnly: boolean, scope: WikiReadScope = 'project'): WikiPageRef[] =>
          ledger.wiki.listPageRefs(vault.id, {
            pathPrefixes: prefixes,
            projectId: caller.projectId,
            readScope: scope,
            ...(residentOnly ? { loading: 'resident' as const } : { includeDeprecated: true }),
          }).filter((page: WikiPageRef) => wikiPageReadableByProject(page, caller.projectId, prefixes, { readScope: scope }));

        const asked = askedPrefix(path_prefix);
        if (asked === null) {
          return json({
            project_id: caller.projectId,
            vaults: vaults.map(vaultSummary),
            resident: vaults.flatMap((vault: VaultView) => pagesOf(vault, vault.effective_path_prefixes, true)
              .filter(isResidentContext)
              .map((page: WikiPageRef) => pageLine(page, vault.id))),
          });
        }
        // The one hard boundary about who is asking: an external inbound turn never reads past its
        // own directories, and is told so rather than answered narrow.
        if (caller.readScope === 'project' && namesAnotherRoom(asked, caller.projectId)) {
          throw new InputError(EXTERNAL_READ_NARROWED);
        }
        // Naming a directory is the same explicit ask a citation is (`WikiReadScope`): a trusted
        // turn reads the whole mounted vault for it, exactly as `read_wiki` opens the page a
        // citation names, and the answer is the pages this prefix matches — on-demand pages and a
        // page whose own frontmatter names only another project included, which is what the same
        // turn reads by name. An external inbound turn keeps the project's own scope, where the
        // room invariant and the page's own `projects` whitelist still decide every page.
        const scope: WikiReadScope = caller.readScope === 'vault' ? 'vault' : 'project';
        const scoped = vaults.filter((vault: VaultView) => asked.some((prefix) =>
          wikiProjectReachesPath(prefix, caller.projectId, vault.effective_path_prefixes, { readScope: scope })));
        if (scoped.length === 0) throw new InputError(`项目授权未覆盖该 Wiki 目录：${String(path_prefix)}`);
        const pages = new Map(scoped.map((vault: VaultView) => [vault.id, pagesOf(vault, asked, false, scope)]));
        return json({
          project_id: caller.projectId,
          vaults: scoped.map((vault: VaultView) => vaultSummary({ ...vault, page_count: pages.get(vault.id)!.length })),
          // The resident subset of what was matched, and only pages still in force: a deprecated
          // page is answered among `pages` with its own status, never handed over as context.
          resident: scoped.flatMap((vault: VaultView) => pages.get(vault.id)!
            .filter(isResidentContext)
            .map((page: WikiPageRef) => pageLine(page, vault.id))),
          // A prefix is always answered with the pages it matches — the caller asked for a place by
          // name, which is not the resident index it gets for asking nothing.
          pages: scoped.flatMap((vault: VaultView) => pages.get(vault.id)!
            .map((page: WikiPageRef) => pageLine(page, vault.id))),
        });
      },
    },
    {
      name: 'search_wiki',
      grant: 'read',
      description: '在本项目已授权的 Wiki 范围里按文字检索页面（FTS5 词法检索与直接命中融合排序）。只返回摘要、引用、状态与过期提示，不返回正文；正文用 read_wiki 读。不传 include_other_rooms 与 path_prefix 时，只查本项目默认范围（共享目录 + 本项目房间），不把别的项目房间塞进上下文；常规回合显式传 include_other_rooms 或本库其他目录的 path_prefix 即按需放行，外部入站回合则明确拒绝。',
      inputSchema: object({
        query: described('要找的文字'),
        ...PATH_FILTER,
        loading: { type: 'string', enum: [...WIKI_LOADINGS], description: '可选：只看常驻（resident）或按需（on_demand）页面' },
        include_deprecated: { type: 'boolean', description: '连已废弃（deprecated）的页面一起查' },
        include_other_rooms: { type: 'boolean', description: '可选：连别的项目房间一起检索（常规回合按需放行；外部入站回合拒绝）' },
        limit: { type: 'integer', description: '最多几条，默认 12，最多 50' },
      }, ['query']),
      run({ query, vault_id, path_prefix, loading, include_deprecated, include_other_rooms, limit }, caller) {
        const text = typeof query === 'string' ? query.trim() : '';
        if (!text) throw new InputError('search_wiki 要一句要找的文字');
        const vaults = vaultsFor(caller.projectId).filter((vault: VaultView) => vault_id === undefined || vault.id === vault_id);
        if (vaults.length === 0) return `${notFoundInScope()}：本项目没有你指定范围内的 Wiki 知识库`;
        const named = vaults.length === 1 ? vaults[0] : undefined;
        const asked = askedPrefix(path_prefix);
        // The default search is one call over the whole authorized scope and asks nothing wider.
        // Only an explicit ask widens, and an external inbound turn is refused rather than silently
        // answered narrow.
        const crossRoom = asked === null ? false : namesAnotherRoom(asked, caller.projectId);
        const widened = include_other_rooms === true || crossRoom
          || (asked !== null && caller.readScope === 'vault' && askLeavesOwnScope(asked, caller.projectId, vaults));
        if (widened && caller.readScope === 'project') throw new InputError(EXTERNAL_READ_NARROWED);
        const common = {
          query: text,
          projectId: caller.projectId,
          readScope: (widened ? 'vault' : 'project') as WikiReadScope,
          ...(asked === null ? {} : { pathPrefixes: asked }),
          ...(loading === undefined ? {} : { loading: loading as WikiLoading }),
          ...(include_deprecated === true ? { includeDeprecated: true } : {}),
          ...(limit === undefined ? {} : { limit: Number(limit) }),
        };
        // One call, so the ranking is the FTS index's own fused one across every vault this project
        // may read. A named `vault_id` narrows it to that vault; the scope decides how far inside
        // each of them the search reaches.
        const hits = ledger.wiki.searchPages({
          ...common,
          ...(named === undefined ? {} : { vaultId: named.id }),
        });
        if (hits.length === 0) return `${notFoundInScope()}：本项目授权的 Wiki 里没有和“${text}”相关的页面`;
        return json({ total: hits.length, items: hits.map((hit) => hitLine(hit)) });
      },
    },
    {
      name: 'read_wiki',
      grant: 'read',
      description: '按引用 wiki:<vault_id>/<页面编号或路径>[@commit] 读一篇页面：核对项目授权与固定提交后，返回正文、元数据、原始 YAML（raw_frontmatter）、提交、内容摘要、变更版本、人类锁定区块、链接与反向链接。常规回合可以按需读本库任意页面（含别的项目房间）；外部入站回合只能读本项目授权目录与本项目房间内的页面。',
      inputSchema: object({
        cite: described('页面引用，形如 wiki:<vault_id>/<页面编号或路径>[@commit]'),
      }, ['cite']),
      async run({ cite }, caller) {
        const parsed = parseWikiCitation(typeof cite === 'string' ? cite : '');
        if (!parsed) throw new InputError('read_wiki 的 cite 要形如 wiki:<vault_id>/<页面编号或路径>[@commit]');
        const vaults = vaultsFor(caller.projectId);
        const granted = vaults.find((vault: VaultView) => vault.id === parsed.vaultId);
        if (!granted) return `${notFoundInScope()}：本项目没有读到 ${parsed.vaultId} 的授权`;
        // A citation that spells out another project's room is the same explicit cross-room ask a
        // `path_prefix` is, and an external inbound turn is refused for it before any Git read.
        if (caller.readScope === 'project' && namesAnotherRoom([parsed.pageId], caller.projectId)) {
          throw new InputError(EXTERNAL_READ_NARROWED);
        }
        const page = await ledger.wiki.readPageForSession(parsed.vaultId, parsed.pageId, {
          projectId: caller.projectId, readScope: caller.readScope, ...(parsed.commit ? { commit: parsed.commit } : {}),
        });
        return json({
          cite: wikiCitation(page.vault_id, page.page_id, page.commit_sha),
          vault_id: page.vault_id,
          vault_name: page.vault_name,
          page_id: page.page_id,
          id: page.page_id,
          path: page.path,
          title: page.title,
          summary: page.summary,
          body: page.body,
          owner: page.owner,
          scope: page.scope,
          status: page.status,
          loading: page.loading,
          projects: page.projects,
          machines: page.machines,
          search_phrases: page.search_phrases,
          review_after: page.review_after,
          superseded_by: page.superseded_by,
          migrated_from: page.migrated_from,
          raw_frontmatter: page.raw_frontmatter,
          commit: page.commit_sha,
          content_sha256: page.content_sha256,
          mutation_version: page.mutation_version,
          locked_sections: page.locked_sections,
          links: page.links,
          backlinks: page.backlinks,
          sources: page.sources,
          base_content_sha256: page.content_sha256,
        });
      },
    },
    {
      name: 'write_wiki',
      grant: 'write',
      description: '向本项目可写的 Wiki 直接提交页面（action=upsert，默认）或把页面标记为废弃（action=deprecate，可用 superseded_by 指向替代页）。不填 vault_id 时用默认或唯一可写的那份。更新保留省略的 frontmatter 键，显式值覆盖，允许用 [] 或 null 清空相应的可选字段。共享页已有的 owner 和 scope 须保留有效值；缺字段会在 warnings 里提示。写入依序过四道硬护栏：写入归属（本项目房间或已授权前缀，跨项目房间一律拒绝）、凭据扫描、## My Notes 与人类锁定区块保护、外部入站回合只读；再过页级 CAS（base_content_sha256 / base_mutation_version / base_commit / base_blob）后立即提交，返回 mode=committed 与提交号（控制台可一键 revert）。同一个 operation_key 重复提交只认领第一次的提交，不会提交两次。',
      inputSchema: object({
        vault_id: described('可选：Wiki 知识库编号；不填用默认或唯一可写的那份'),
        path: described('仓库内相对 Markdown 路径，例如 topics/dmob-10.md'),
        content: described('upsert 时的完整 Markdown 正文（含所有人类锁定区块原文），可附要更新的 frontmatter；deprecate 时不填'),
        action: { type: 'string', enum: ['upsert', 'deprecate'], description: '可选：upsert（默认）或 deprecate' },
        rationale: described('这次写入的理由与引用证据'),
        base_content_sha256: described('可选：read_wiki 给的内容摘要，用于页级 CAS'),
        base_mutation_version: { type: 'integer', description: '可选：read_wiki 给的 mutation_version，用于页级 CAS' },
        base_commit: described('可选：写入所依据的提交号，用于页级 CAS'),
        base_blob: described('可选：目标页面当前的 Git blob 号，用于页级 CAS'),
        operation_key: described('可选：这次写入的幂等键；重试同一个键只认领第一次的提交'),
        superseded_by: described('可选：deprecate 时替代它的页面编号或路径'),
      }, ['path', 'rationale']),
      async run(args, caller) {
        const action = args.action === undefined ? 'upsert' : args.action;
        if (action !== 'upsert' && action !== 'deprecate') throw new InputError('write_wiki 的 action 只能是 upsert 或 deprecate');
        const vault = args.vault_id === undefined
          ? ledger.wiki.writableVaultFor(caller.projectId)
          : (() => {
              const found = vaultsFor(caller.projectId).find((each: VaultView) => each.id === args.vault_id);
              if (!found) throw new InputError('本项目对这份 Wiki 知识库没有写入授权');
              return found;
            })();
        const common = {
          vault_id: vault.id, project_id: caller.projectId, path: args.path,
          rationale: typeof args.rationale === 'string' ? args.rationale : '',
          base_content_sha256: args.base_content_sha256,
          base_mutation_version: args.base_mutation_version,
          base_commit: args.base_commit,
          base_blob: args.base_blob,
          operation_key: args.operation_key,
          read_scope: caller.readScope,
          proposed_by: caller.proposedBy, source: caller.source,
        };
        const written = action === 'deprecate'
          ? await ledger.wiki.deprecatePage({ ...common, superseded_by: args.superseded_by }, caller.ctx)
          : await ledger.wiki.submitUpdate({ ...common, new_content: args.content ?? '' }, caller.ctx);
        const warnings = written.warnings ? { warnings: written.warnings } : {};
        return json({ mode: 'committed', commit: written.commit, page_id: written.page_id, path: written.path,
          title: written.title, operation_key: written.operation_key, revertable: true, ...warnings });
      },
    },
  ];
  return tools;
}

// One call, checked against the schema and the caller's grants. A refusal is an answer: the
// caller reads this service's own words.
export async function callLibrary(tools: readonly (Omit<WikiTool, 'name'> & { name: WikiToolName | 'read_skill' })[], name: unknown, args: unknown, caller: Caller, grants: readonly WikiTokenGrant[]): Promise<ToolResult> {
  const refused = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
  const tool = tools.find((each) => each.name === name);
  if (!tool) return refused(`没有这个工具：${String(name)}`);
  if (!grants.includes(tool.grant)) return refused(`这个令牌没有${tool.grant === 'read' ? '读取' : '写入'}的授权`);
  const invalid = problem(tool.inputSchema, args ?? {}, 'arguments');
  if (invalid) return refused(invalid);
  try {
    return { content: [{ type: 'text', text: await tool.run((args ?? {}) as Args, { ...caller, grants }) }] };
  } catch (err) {
    if (err instanceof InputError || err instanceof DegradedError) return refused(err.message);
    throw err;
  }
}
