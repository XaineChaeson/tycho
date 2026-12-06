// `tycho wiki`: the owner's own command for the Wiki repositories the running Host keeps
// (docs/design/knowledge-and-skills.md §4, docs/guide/operations.md). A Wiki vault is one Git
// worktree with one SQLite index and one push schedule, so a second process writing it would put
// the index, the SSE stream and the schedule out of step with each other — nothing here opens the
// ledger or the repository itself. Every operation goes to the running Host on the literal loopback
// address, by the token it keeps in its own `service.json` (cli/service-client.ts), which is the
// channel `tycho config` already uses; the Host then runs the same `service/wiki.ts` methods the
// console's own Knowledge page runs. A Host that is not running is said, not worked around.
//
// The five promises the Wiki's security invariants rest on are untouched by this entrance (brief
// §4, invariants 1–5): the channel is this machine's own token and carries no `outside`, so the
// gateway and the internet cannot reach it; the four MCP tools keep their own authorization
// (service/library.ts); writes still pass the same directory grant, credential scan, `## My Notes` /
// `<!-- tycho:human-locked -->` protection, page-level blob CAS and Git commit; `external` inbound
// turns stay read-only and room-isolated; and the console's one-click `revert` is unchanged.
import { dataDirOf, lockFile } from '../service/config.ts';
import { elsewhereText } from '../service/lock.ts';
import {
  parseWikiMarkdown, WIKI_PROPOSAL_STATUSES,
  type WikiApprovalResult, type WikiProposal, type WikiProposalStatus, type WikiVault, type WikiWritePolicy,
} from '../shared/wiki.ts';
import { serviceState, wikiAdmin, wikiApproveProposals, wikiDecideProposal, wikiPushVault, wikiSetPolicy } from './service-client.ts';
import type { Cli } from './system.ts';

export const WIKI_HELP = `tycho wiki：查看与运维本机的 Wiki 知识库

用法：
  tycho wiki list [--json]
                             列出已登记的 Wiki 知识库：编号、名称、默认写策略、自动推送、
                             已发布提交、上次推送提交、待审提案数与同步/推送错误
  tycho wiki policy <库编号或名称> [--default auto_commit|propose] [--json]
                             不给 --default 时只看当前写策略；给了就把这个库的默认写策略改成它
  tycho wiki proposals <库编号或名称> [--state pending|stale|applied|rejected|all] [--json]
                             列出修订提案，默认只看待审（pending）
  tycho wiki approve <库编号或名称> (--all | <提案编号>...)
                             逐条通过并报告 approved|stale|failed；有任何一条不是 approved 时退出码为 1
  tycho wiki reject <提案编号> [--reason <文字>] [--json]
                             驳回一条待审提案
  tycho wiki push <库编号或名称> [--json]
                             把这个库推送到它的远端仓库；没有远端或推送失败时退出码为 1
  tycho wiki help            这段说明

这些操作都要求主机在跑：Wiki 归它保管，第二个进程同时写同一份工作副本与索引会让三者错位。
命令经 127.0.0.1 用 service.json 里的本机令牌办事（该文件权限 0600，只有本机进程读得到），
和 tycho config 是同一条通道；服务没在跑时先运行 tycho run（或 tycho service start）。
`;

// A wrong command line is exit 2 and points at this command's own manual, which is the convention
// the other `tycho` subcommands follow (cli/main.ts).
class WikiUsage extends Error {}

const ACTIONS = ['list', 'policy', 'proposals', 'approve', 'reject', 'push'] as const;
const POLICIES: readonly WikiWritePolicy[] = ['auto_commit', 'propose'];
const STATES: readonly (WikiProposalStatus | 'all')[] = [...WIKI_PROPOSAL_STATUSES, 'all'];
const VALUE_FLAGS = ['default', 'state', 'reason'] as const;

// Which flags each subcommand reads. One given to a command that does not read it is a wrong
// command line, not something silently ignored (Rule of Repair).
const FLAGS_OF: Record<(typeof ACTIONS)[number], readonly string[]> = {
  list: ['json'],
  policy: ['json', 'default'],
  proposals: ['json', 'state'],
  approve: ['json', 'all'],
  reject: ['json', 'reason'],
  push: ['json'],
};

interface WikiFlags {
  json: boolean;
  all: boolean;
  values: Partial<Record<(typeof VALUE_FLAGS)[number], string>>;
  positionals: string[];
  // Every flag actually seen, so a command can refuse one it does not read.
  seen: string[];
}

// This command's own command line: a subcommand, its positional names, and the few flags it takes.
function parseFlags(args: string[]): WikiFlags {
  const flags: WikiFlags = { json: false, all: false, values: {}, positionals: [], seen: [] };
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === '--json' || arg === '--all') {
      const name = arg.slice(2);
      flags[name as 'json' | 'all'] = true;
      flags.seen.push(name);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = arg.startsWith('--') ? arg.slice(2, equals === -1 ? undefined : equals) : '';
    if ((VALUE_FLAGS as readonly string[]).includes(name)) {
      const value = equals === -1 ? args[(at += 1)] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new WikiUsage(`--${name} 后面要跟一个值`);
      flags.values[name as (typeof VALUE_FLAGS)[number]] = value;
      flags.seen.push(name);
      continue;
    }
    if (arg.startsWith('-')) throw new WikiUsage(`不认识的选项：${arg}`);
    flags.positionals.push(arg);
  }
  return flags;
}

// The vault a subcommand named, by its id or by its exact name. A name two vaults share is not
// guessed: the owner is asked for the id, so a command never acts on the wrong repository. The
// element type travels with the answer, so what `list` counted is still there to be shown.
function namedVault<T extends WikiVault>(vaults: readonly T[], asked: string): T {
  const byId = vaults.find((vault) => vault.id === asked);
  if (byId !== undefined) return byId;
  const byName = vaults.filter((vault) => vault.name === asked);
  if (byName.length === 1) return byName[0]!;
  if (byName.length === 0) throw new Error(`没有这个 Wiki 知识库：${asked}（用 tycho wiki list 看已登记的编号与名称）`);
  throw new Error(`有 ${byName.length} 个 Wiki 知识库都叫“${asked}”：请改用编号指定`);
}

// One proposal as this command reports it: what the ledger holds, plus the two facts a reader asks
// first and which the record keeps inside the proposed page rather than as columns — whether this
// revision retires the page, and what replaces it. Nothing is invented: it is parsed by the same
// reader the Host itself indexes with (shared/wiki.ts).
function proposalView(proposal: WikiProposal) {
  const parsed = parseWikiMarkdown(proposal.path, proposal.new_content);
  return {
    id: proposal.id,
    vault_id: proposal.vault_id,
    page_id: proposal.page_id,
    path: proposal.path,
    title: proposal.title,
    action: parsed.status === 'deprecated' ? 'deprecate' : 'upsert',
    state: proposal.status,
    project_id: proposal.project_id,
    rationale: proposal.rationale,
    superseded_by: parsed.superseded_by,
    created_at: proposal.created_at,
    decided_at: proposal.decided_at,
    decided_by: proposal.decided_by,
    applied_commit: proposal.applied_commit,
    status_reason: proposal.status_reason,
  };
}

const shortCommit = (sha: string | null): string => (sha === null || sha === '' ? '（还没有）' : sha.slice(0, 8));
const singleLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

function outVault(cli: Cli, vault: WikiVault & { page_count?: number; pending_proposals?: number }): void {
  cli.out(`${vault.id}  ${vault.name}${vault.is_default ? '（默认）' : ''}`);
  cli.out(`  写策略：${vault.defaultWritePolicy}    自动推送：${vault.auto_push ? '开' : '关'}`);
  if (vault.page_count !== undefined) cli.out(`  页面：${vault.page_count}    待审提案：${vault.pending_proposals ?? 0}`);
  cli.out(`  已发布提交：${shortCommit(vault.published_commit)}    上次推送提交：${shortCommit(vault.last_pushed_commit)}`);
  if (vault.remote_url === null) cli.out('  远端：没有配置');
  else cli.out(`  远端：${vault.remote_url}`);
  if (vault.sync_error !== null) cli.out(`  同步错误：${singleLine(vault.sync_error)}`);
  if (vault.push_error !== null) cli.out(`  推送错误：${singleLine(vault.push_error)}`);
}

// One batch's per-proposal outcome, said line by line: which one landed and which one was left
// behind, and why. The command's exit code follows this, not a summary that hides the rest.
function outApproval(cli: Cli, result: WikiApprovalResult): void {
  const parts = [`[${result.outcome}]`, result.path === '' ? result.id : `${result.id}  ${result.path}`];
  if (result.commit) parts.push(shortCommit(result.commit));
  if (result.pushed === true) parts.push('已推送');
  if (result.pushed === false) parts.push('未推送');
  if (result.push_error) parts.push(`推送错误：${singleLine(result.push_error)}`);
  if (result.reason) parts.push(singleLine(result.reason));
  cli.out(parts.join('  '));
}

export async function wikiCommand(cli: Cli, args: string[]): Promise<number> {
  const [action = 'help', ...rest] = args;
  if (action === 'help' || action === '--help' || action === '-h') {
    cli.out(WIKI_HELP);
    return 0;
  }
  try {
    if (!(ACTIONS as readonly string[]).includes(action)) throw new WikiUsage(`不认识的子命令：tycho wiki ${action}`);
    const flags = parseFlags(rest);
    const named = flags.positionals[0];
    // The shape of the command line is judged before the Host is asked anything: a wrong call is
    // exit 2 whether or not the service happens to be running.
    for (const seen of flags.seen) {
      if (!FLAGS_OF[action as (typeof ACTIONS)[number]].includes(seen)) throw new WikiUsage(`tycho wiki ${action} 不认识 --${seen}`);
    }
    if (action === 'list' && flags.positionals.length > 0) throw new WikiUsage(`多了一个参数：${named}`);
    if ((action === 'policy' || action === 'proposals' || action === 'push' || action === 'reject') && flags.positionals.length !== 1) {
      throw new WikiUsage(`tycho wiki ${action} 要给出一个${action === 'reject' ? '提案编号' : '库编号或名称'}`);
    }
    if (action === 'approve') {
      if (flags.positionals.length < 1) throw new WikiUsage('tycho wiki approve 要给出一个库编号或名称');
      if (flags.all && flags.positionals.length > 1) throw new WikiUsage('--all 与具体提案编号不能同时给');
      if (!flags.all && flags.positionals.length === 1) throw new WikiUsage('tycho wiki approve 要给 --all 或至少一个提案编号');
    }
    const state = flags.values.state ?? 'pending';
    if (action === 'proposals' && !(STATES as readonly string[]).includes(state)) throw new WikiUsage(`--state 只能是 ${STATES.join('、')} 之一`);
    const policy = flags.values.default;
    if (policy !== undefined && !(POLICIES as readonly string[]).includes(policy)) throw new WikiUsage(`--default 只能是 ${POLICIES.join(' 或 ')}`);

    const dataDir = dataDirOf(cli.system.env, cli.system.home);
    const service = await serviceState(dataDir);
    if (service.state === 'held') {
      cli.err(service.elsewhere === undefined
        ? `数据目录 ${dataDir} 正被进程 ${service.pid} 占用且尚未就绪，稍后再试。`
        : `数据目录 ${dataDir} 的锁在另一台机器上，本机接管不了。${elsewhereText(lockFile(dataDir), service.elsewhere)}`);
      return 1;
    }
    if (service.state === 'stopped') {
      cli.err('服务没有在运行：Wiki 知识库归它保管，先运行 tycho run（或 tycho service start），再用 tycho wiki。');
      return 1;
    }
    const running = service;

    if (action === 'list') {
      const page = await wikiAdmin(running);
      if (flags.json) {
        cli.out(JSON.stringify({ vaults: page.vaults }, null, 2));
        return 0;
      }
      if (page.vaults.length === 0) {
        cli.out('还没有登记任何 Wiki 知识库。到控制台的「知识」页登记一份。');
        return 0;
      }
      for (const vault of page.vaults) outVault(cli, vault);
      return 0;
    }

    if (action === 'policy') {
      const vault = namedVault((await wikiAdmin(running)).vaults, named!);
      if (policy === undefined) {
        // Asked without `--default`, this is the read-only view — the same summary `list` gives for
        // this one vault, so looking and changing are told apart by what was asked.
        if (flags.json) cli.out(JSON.stringify({ vault }, null, 2));
        else outVault(cli, vault);
        return 0;
      }
      const updated = await wikiSetPolicy(running, vault.id, policy as WikiWritePolicy);
      if (flags.json) cli.out(JSON.stringify({ vault: updated }, null, 2));
      else cli.out(`已把「${updated.name}」的默认写策略改成 ${updated.defaultWritePolicy}（控制台与 MCP 共用这一份，对新写入生效）。`);
      return 0;
    }

    if (action === 'proposals') {
      const page = await wikiAdmin(running);
      const vault = namedVault(page.vaults, named!);
      const listed = page.proposals
        .filter((proposal) => proposal.vault_id === vault.id)
        .filter((proposal) => state === 'all' || proposal.status === state)
        .map(proposalView);
      if (flags.json) {
        cli.out(JSON.stringify({ vault_id: vault.id, state, proposals: listed }, null, 2));
        return 0;
      }
      if (listed.length === 0) {
        cli.out(state === 'pending' ? `「${vault.name}」没有待审的修订提案。` : `「${vault.name}」没有 ${state} 状态的修订提案。`);
        return 0;
      }
      for (const proposal of listed) {
        cli.out(`${proposal.id}  ${proposal.action}  ${proposal.path}  [${proposal.state}]`);
        cli.out(`  项目：${proposal.project_id ?? '（无）'}    建于：${proposal.created_at}`);
        if (proposal.superseded_by) cli.out(`  替代：${proposal.superseded_by}`);
        if (proposal.decided_at) cli.out(`  处理：${proposal.decided_at}${proposal.decided_by ? `（${proposal.decided_by}）` : ''}`);
        if (proposal.applied_commit) cli.out(`  提交：${shortCommit(proposal.applied_commit)}`);
        if (proposal.status_reason) cli.out(`  原因：${singleLine(proposal.status_reason)}`);
        cli.out(`  理由：${singleLine(proposal.rationale)}`);
      }
      return 0;
    }

    if (action === 'approve') {
      const page = await wikiAdmin(running);
      const vault = namedVault(page.vaults, named!);
      const asked = flags.all
        ? page.proposals.filter((proposal) => proposal.vault_id === vault.id && proposal.status === 'pending').map((proposal) => proposal.id)
        : flags.positionals.slice(1);
      if (flags.all && asked.length === 0) {
        cli.out(`「${vault.name}」没有待审的修订提案。`);
        return 0;
      }
      const results = await wikiApproveProposals(running, vault.id, asked);
      if (flags.json) cli.out(JSON.stringify({ vault_id: vault.id, results }, null, 2));
      else {
        if (flags.all) cli.out(`通过「${vault.name}」的待审提案，共 ${asked.length} 条：`);
        for (const result of results) outApproval(cli, result);
      }
      // A batch with anything left behind is not a success, and says which one it was rather than a
      // count that hides it.
      return results.every((result) => result.outcome === 'approved') ? 0 : 1;
    }

    if (action === 'reject') {
      const proposal = await wikiDecideProposal(running, named!, {
        action: 'reject',
        ...(flags.values.reason === undefined ? {} : { reason: flags.values.reason }),
      });
      if (flags.json) cli.out(JSON.stringify({ proposal }, null, 2));
      else cli.out(`已驳回提案 ${proposal.id}（${proposal.path}）：${singleLine(proposal.status_reason ?? '已驳回')}`);
      return 0;
    }

    const vault = namedVault((await wikiAdmin(running)).vaults, named!);
    const pushed = await wikiPushVault(running, vault.id);
    if (flags.json) cli.out(JSON.stringify({ vault_id: vault.id, commit: pushed.commit, pushed: pushed.pushed }, null, 2));
    else cli.out(pushed.pushed
      ? `已把「${vault.name}」推送到远端：${shortCommit(pushed.commit)}`
      : `「${vault.name}」没有需要推送的提交：${shortCommit(pushed.commit)}`);
    return 0;
  } catch (err) {
    if (err instanceof WikiUsage) {
      cli.err(`${err.message}。用法见 tycho wiki help。`);
      return 2;
    }
    cli.err((err as Error).message);
    return 1;
  }
}
