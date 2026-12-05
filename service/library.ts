// The four tools that read and write the Git Wiki (docs/design/knowledge-and-skills.md §4.2,
// §4.3): one implementation for the Router, a project's Lead and the Worker's MCP. Reading and
// writing are separate grants, a review round is given `read` alone, and nothing here reads a
// file or fetches a link a caller names. The project every call is authorized against comes from
// the caller, never from an argument, so no argument can widen it.
import {
  normalizeWikiPathPrefixes, notFoundInScope, parseWikiCitation, wikiCitation, wikiPageReadableByProject,
  wikiPathRoom, wikiProjectReachesPath,
  WIKI_LOADINGS, type WikiLoading, type WikiTokenGrant, type WikiToolName,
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

// Who is asking, as the entrance knows it: the project it is bound to, and what to write in the
// page's audit trailer.
export interface Caller {
  ctx: Ctx;
  projectId: string;
  source: string;
  proposedBy: string;
  // Supplied by callLibrary after token authorization, never by tool arguments.
  grants?: readonly WikiTokenGrant[];
}

type LibraryLedger = Pick<Ledger, 'getProject' | 'wiki'>;
type VaultView = ReturnType<LibraryLedger['wiki']['listProjectVaults']>[number];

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
    write_policy: vault.defaultWritePolicy,
    ...((vault.writeRules ?? []).length === 0 ? {} : { write_rules: vault.writeRules }),
    ...(vault.effective_path_prefixes.length === 0 ? {} : { path_prefixes: vault.effective_path_prefixes }),
    ...(vault.remote_url === null ? {} : { remote_url: vault.remote_url }),
    // Said here so a reader knows the switch exists without reading another project's room: it
    // never changes what the default list returns, only what an explicit request may ask for.
    ...(vault.grant.read_all_rooms ? { read_all_rooms: true } : {}),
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

export function createLibrary(ledger: LibraryLedger): WikiTool[] {
  const vaultsFor = (projectId: string): VaultView[] => {
    ledger.getProject(projectId);
    return ledger.wiki.listProjectVaults(projectId);
  };

  const tools: WikiTool[] = [
    {
      name: 'list_wiki',
      grant: 'read',
      description: '列出本项目可读的 Wiki 知识库（含固定提交、页数、目录前缀与写策略），以及各库中常驻页面（loading=resident）的索引。常驻页面的正文随每一轮送达；其余页面按需用 search_wiki 找、read_wiki 读。带 path_prefix 且该库授权的 read_all_rooms 打开时，可以显式点名别的项目房间（projects/<项目>/）只读列出，这时会返回匹配的页面清单（含按需页）。',
      inputSchema: object({
        ...PATH_FILTER,
        path_prefix: described('可选：只看这个目录前缀下的常驻页面（页数同样按它收窄）；超出本项目授权、或指向别的项目房间的前缀会被拒绝，除非这份授权的 read_all_rooms 打开且你显式点名那个房间'),
      }, []),
      run({ vault_id, path_prefix }, caller) {
        const vaults = vaultsFor(caller.projectId).filter((vault: VaultView) => vault_id === undefined || vault.id === vault_id);
        if (vaults.length === 0) return `${notFoundInScope()}：本项目没有你指定范围内的 Wiki 知识库`;
        // The pages of one vault this project may see. The room clause and the page's own
        // `projects` scope are asked exactly as every other read asks them; the prefixes only
        // narrow what the grant already covers. `allowOtherRooms` is only true where the caller
        // named another project's room and this vault's grant carries `read_all_rooms`.
        const pagesOf = (vault: VaultView, prefixes: readonly string[], residentOnly: boolean, allowOtherRooms = false): WikiPageRef[] =>
          ledger.wiki.listPageRefs(vault.id, {
            pathPrefixes: prefixes,
            projectId: caller.projectId,
            ...(allowOtherRooms ? { includeOtherRooms: true } : {}),
            ...(residentOnly ? { loading: 'resident' as const } : { includeDeprecated: true }),
          }).filter((page: WikiPageRef) => wikiPageReadableByProject(page, caller.projectId, prefixes,
            allowOtherRooms ? { allowOtherRooms: true } : {}));

        // A `path_prefix` is asked for the way a grant's directories are, and answered only where
        // this project's own scope covers it: one that lands in another project's room, or outside
        // every vault this project may read, is refused outright. Answered with the whole list it
        // would be a silent widening. `*` asks for everything, which is what omitting it does.
        const asked = askedPrefix(path_prefix);
        if (asked === null) {
          return json({
            project_id: caller.projectId,
            vaults: vaults.map(vaultSummary),
            resident: vaults.flatMap((vault: VaultView) => pagesOf(vault, vault.effective_path_prefixes, true)
              .map((page: WikiPageRef) => pageLine(page, vault.id))),
          });
        }
        // Another project's room is reachable only through that vault's `read_all_rooms`, and only
        // because this call named it. A vault without the switch does not get the prefix.
        const namesOtherRoom = asked.some((prefix) => {
          const room = wikiPathRoom(prefix);
          return room !== null && room !== caller.projectId;
        });
        const reaches = (vault: VaultView, prefix: string): boolean =>
          wikiProjectReachesPath(prefix, caller.projectId, vault.effective_path_prefixes,
            { allowOtherRooms: vault.grant.read_all_rooms === true });
        const scoped = vaults.filter((vault: VaultView) => asked.some((prefix) => reaches(vault, prefix)));
        if (scoped.length === 0) throw new InputError(`项目授权未覆盖该 Wiki 目录：${String(path_prefix)}`);
        const pages = new Map(scoped.map((vault: VaultView) => [vault.id, pagesOf(vault, asked, false,
          namesOtherRoom && vault.grant.read_all_rooms === true)]));
        const widened = namesOtherRoom && scoped.some((vault: VaultView) => vault.grant.read_all_rooms === true);
        return json({
          project_id: caller.projectId,
          vaults: scoped.map((vault: VaultView) => vaultSummary({ ...vault, page_count: pages.get(vault.id)!.length })),
          resident: scoped.flatMap((vault: VaultView) => pages.get(vault.id)!
            .filter((page: WikiPageRef) => page.loading === 'resident')
            .map((page: WikiPageRef) => pageLine(page, vault.id))),
          // An explicitly widened read answers with every matching page, on-demand ones included:
          // the caller asked for another room by name, not for its resident index.
          ...(widened ? { pages: scoped.flatMap((vault: VaultView) => pages.get(vault.id)!
            .map((page: WikiPageRef) => pageLine(page, vault.id))) } : {}),
        });
      },
    },
    {
      name: 'search_wiki',
      grant: 'read',
      description: '在本项目已授权的 Wiki 范围内按文字检索页面（FTS5 词法检索与直接命中融合排序）。只返回摘要、引用、状态与过期提示，不返回正文；正文用 read_wiki 读。默认只查本项目自己的范围；显式传 include_other_rooms 或 path_prefix 指向别的项目房间时，只有该库授权的 read_all_rooms 打开了才放行，否则明确拒绝。',
      inputSchema: object({
        query: described('要找的文字'),
        ...PATH_FILTER,
        loading: { type: 'string', enum: [...WIKI_LOADINGS], description: '可选：只看常驻（resident）或按需（on_demand）页面' },
        include_deprecated: { type: 'boolean', description: '连已废弃（deprecated）的页面一起查' },
        include_other_rooms: { type: 'boolean', description: '可选：只在本项目授权的 Wiki 里，也检索别的项目房间（仅当这份授权的 read_all_rooms 打开；默认不动）' },
        limit: { type: 'integer', description: '最多几条，默认 12，最多 50' },
      }, ['query']),
      run({ query, vault_id, path_prefix, loading, include_deprecated, include_other_rooms, limit }, caller) {
        const text = typeof query === 'string' ? query.trim() : '';
        if (!text) throw new InputError('search_wiki 要一句要找的文字');
        const vaults = vaultsFor(caller.projectId).filter((vault: VaultView) => vault_id === undefined || vault.id === vault_id);
        if (vaults.length === 0) return `${notFoundInScope()}：本项目没有你指定范围内的 Wiki 知识库`;
        const named = vaults.length === 1 ? vaults[0] : undefined;
        const prefix = typeof path_prefix === 'string' && path_prefix.trim() !== '' ? path_prefix.trim() : null;
        const otherRoomAsked = prefix !== null && prefix.replace(/\\/g, '/').replace(/^\/+/, '').startsWith('projects/');
        const widened = include_other_rooms === true || otherRoomAsked;
        const common = {
          query: text,
          projectId: caller.projectId,
          ...(prefix === null ? {} : { pathPrefixes: [prefix] }),
          ...(loading === undefined ? {} : { loading: loading as WikiLoading }),
          ...(include_deprecated === true ? { includeDeprecated: true } : {}),
          ...(limit === undefined ? {} : { limit: Number(limit) }),
        };
        // The default search is one call over the whole authorized scope and asks nothing wider.
        // An explicit request may only widen the vaults that carry the switch, one call each, so a
        // vault without it can never be searched past its own room by a request that names another.
        const widenedVaults = vaults.filter((vault: VaultView) => vault.grant.read_all_rooms === true);
        if (!widened) {
          const hits = ledger.wiki.searchPages({
            ...common,
            ...(named === undefined ? {} : { vaultId: named.id }),
          });
          if (hits.length === 0) return `${notFoundInScope()}：本项目授权的 Wiki 里没有和“${text}”相关的页面`;
          return json({ total: hits.length, items: hits.map((hit) => hitLine(hit)) });
        }
        if (widenedVaults.length === 0) throw new InputError('这份 Wiki 授权没有放开跨项目房间的只读检索（read_all_rooms）');
        const hits = widenedVaults.flatMap((vault: VaultView) => ledger.wiki.searchPages({
          ...common, vaultId: vault.id, includeOtherRooms: true,
        })).sort((a, b) => b.score - a.score || a.vault_id.localeCompare(b.vault_id) || a.page_id.localeCompare(b.page_id))
          .slice(0, Math.min(Math.max(limit === undefined ? 12 : Number(limit), 1), 50));
        if (hits.length === 0) return `${notFoundInScope()}：本项目授权的 Wiki 里没有和“${text}”相关的页面`;
        return json({ total: hits.length, items: hits.map((hit) => hitLine(hit)) });
      },
    },
    {
      name: 'read_wiki',
      grant: 'read',
      description: '按引用 wiki:<vault_id>/<页面编号或路径>[@commit] 读一篇页面：核对项目目录授权和固定提交后，返回正文、元数据、原始 YAML（raw_frontmatter）、提交、内容摘要、变更版本、人类锁定区块、链接与反向链接，以及写入策略（effective_write_policy）。显式点名别的项目房间时，须有该库的 read_all_rooms 授权。',
      inputSchema: object({
        cite: described('页面引用，形如 wiki:<vault_id>/<页面编号或路径>[@commit]'),
      }, ['cite']),
      async run({ cite }, caller) {
        const parsed = parseWikiCitation(typeof cite === 'string' ? cite : '');
        if (!parsed) throw new InputError('read_wiki 的 cite 要形如 wiki:<vault_id>/<页面编号或路径>[@commit]');
        const vaults = vaultsFor(caller.projectId);
        const granted = vaults.find((vault: VaultView) => vault.id === parsed.vaultId);
        if (!granted) return `${notFoundInScope()}：本项目没有读到 ${parsed.vaultId} 的授权`;
        const page = await ledger.wiki.readPageForSession(parsed.vaultId, parsed.pageId, {
          projectId: caller.projectId, ...(parsed.commit ? { commit: parsed.commit } : {}),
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
          effective_write_policy: ledger.wiki.effectiveWritePolicy(page.vault_id, page.path, caller.projectId),
          base_content_sha256: page.content_sha256,
        });
      },
    },
    {
      name: 'write_wiki',
      grant: 'write',
      description: '向本项目可写的 Wiki 提交页面（action=upsert，默认）或把页面标记为废弃（action=deprecate，可用 superseded_by 指向替代页）。不填 vault_id 时用默认或唯一可写的那份。更新保留省略的 frontmatter 键，显式值覆盖，允许用 [] 或 null 清空相应的可选字段。共享页已有的 owner 和 scope 须保留有效值；缺字段会在 warnings 里提示。写入依序过四道门禁：目录写权限、凭据扫描、## My Notes 与人类锁定区块保护、页级 CAS（base_content_sha256 / base_mutation_version）。命中 auto_commit 且不是全局常驻页就即时提交并返回 mode=committed（可用控制台一键 revert），否则入审批队列返回 mode=proposed。read_all_rooms 与写无关：任何跨项目房间的写入一律拒绝。',
      inputSchema: object({
        vault_id: described('可选：Wiki 知识库编号；不填用默认或唯一可写的那份'),
        path: described('仓库内相对 Markdown 路径，例如 topics/dmob-10.md'),
        content: described('upsert 时的完整 Markdown 正文（含所有人类锁定区块原文），可附要更新的 frontmatter；deprecate 时不填'),
        action: { type: 'string', enum: ['upsert', 'deprecate'], description: '可选：upsert（默认）或 deprecate' },
        rationale: described('这次写入的理由与引用证据'),
        base_content_sha256: described('可选：read_wiki 给的内容摘要，用于页级 CAS'),
        base_mutation_version: { type: 'integer', description: '可选：read_wiki 给的 mutation_version，用于页级 CAS' },
        superseded_by: described('可选：deprecate 时替代它的页面编号或路径'),
      }, ['path', 'rationale']),
      async run(args, caller) {
        const action = args.action === undefined ? 'upsert' : args.action;
        if (action !== 'upsert' && action !== 'deprecate') throw new InputError('write_wiki 的 action 只能是 upsert 或 deprecate');
        const vault = args.vault_id === undefined
          ? ledger.wiki.writableVaultFor(caller.projectId)
          : (() => {
              const found = vaultsFor(caller.projectId).find((each: VaultView) => each.id === args.vault_id);
              if (!found?.grant.can_propose && !found?.own_room_writable) throw new InputError('本项目对这份 Wiki 知识库没有写入授权');
              return found;
            })();
        const common = {
          vault_id: vault.id, project_id: caller.projectId, path: args.path,
          rationale: typeof args.rationale === 'string' ? args.rationale : '',
          base_content_sha256: args.base_content_sha256,
          base_mutation_version: args.base_mutation_version,
          proposed_by: caller.proposedBy, source: caller.source,
        };
        const written = action === 'deprecate'
          ? await ledger.wiki.deprecatePage({ ...common, superseded_by: args.superseded_by }, caller.ctx)
          : await ledger.wiki.submitUpdate({ ...common, new_content: args.content ?? '' }, caller.ctx);
        const warnings = written.warnings ? { warnings: written.warnings } : {};
        return json(written.status === 'applied'
          ? { mode: 'committed', proposal_id: written.id, commit: written.applied_commit, path: written.path, revertable: true, ...warnings }
          : { mode: 'proposed', proposal_id: written.id, status: written.status, path: written.path, base_content_sha256: written.base_commit, ...warnings });
      },
    },
  ];
  return tools;
}

// One call, checked against the schema and the caller's grants. A refusal is an answer: the
// caller reads this service's own words.
export async function callLibrary(tools: readonly WikiTool[], name: unknown, args: unknown, caller: Caller, grants: readonly WikiTokenGrant[]): Promise<ToolResult> {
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
