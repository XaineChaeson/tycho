// `tycho wiki`: the owner's own command for the Wiki repositories the running Host keeps
// (docs/design/knowledge-and-skills.md §4, docs/guide/operations.md). A Wiki vault is one Git
// worktree with one SQLite index and one push schedule, so a second process writing it would put
// the index, the SSE stream and the schedule out of step with each other — nothing here opens the
// ledger or the repository itself. Every online verb goes to the running Host on the literal
// loopback address, by the token it keeps in its own `service.json` (cli/service-client.ts), which
// is the channel `tycho config` already uses; the Host then runs the same `service/wiki.ts` methods
// the console's own Knowledge page runs. A Host that is not running is said, not worked around.
//
// The two verbs that are not reads are the compensations the console offers too: `revert` makes a
// new reverse commit (never rewriting history) and records which commit it reverted, and `push`
// reaches the remote and verifies the ref really holds the commit. Both report the push state
// rather than hiding it: a commit that could not be pushed keeps its SHA, and `tycho wiki push`
// is the way to finish it. `migrate-v66` is offline by nature (the ledger is migrated, not the
// running service) and refuses to run while a Host holds the data directory.
//
// The write gates behind the online verbs are untouched (brief §二.2): the Host's four hard
// guardrails, the per-vault serialized commit queue, the page-level CAS and the push verification
// all stay where they are; this command only asks for them over the local token channel.
import { join } from 'node:path';
import { dataDirOf, lockFile } from '../service/config.ts';
import { elsewhereText } from '../service/lock.ts';
import { openProjectHome, projectHomeEnabled } from '../service/project-home.ts';
import { normalizeWikiPathPrefixes, wikiPathMatchesPrefixes } from '../shared/wiki.ts';
import type { WikiCommit, WikiVault } from '../shared/wiki.ts';
import { serviceState, wikiAdmin, wikiCommits, wikiPages, wikiPushVault, wikiRevertCommit } from './service-client.ts';
import type { Running } from './service-client.ts';
import type { Cli } from './system.ts';

export const WIKI_HELP = `tycho wiki：查看与运维本机的 Wiki 知识库

用法：
  tycho wiki list [库编号或名称] [--prefix 路径前缀] [--json]
                             不带库时列出已登记的 Wiki 知识库；给了库就列出它的页面，
                             --prefix 只看该前缀下的页面（目录前缀带 /，页面写完整路径）
  tycho wiki log <库编号或名称> [--limit N] [--cursor 游标] [--path 页面路径] [--json]
                             按时间倒序列出变更记录（默认最近 50 条，不输出正文）；
                             --cursor 接着上一页往下读，--path 只看这一页的变更
  tycho wiki revert <库编号或名称> <提交号> [--json]
                             回退一次提交：重新过四道护栏、生成反向提交并记下它回退了谁；
                             报告提交号与推送状态，已提交未推送时用 tycho wiki push 恢复
  tycho wiki push <库编号或名称> [--json]
                             把这个库推送到远端并核验远端 ref 确实持有该提交；
                             没有配置远端仓库时明确报告，退出码为 1
  tycho wiki migrate-v66 [--dry-run] [--json]
                             离线把账本从 v65 升到 v66（先停服务）：待提交提案按 v65 授权载入
                             Git 或脱敏留证，收尾把页面索引与发布指针收敛到本次核验过的新提交
                             （只往前走，绝不回拨已发布的后续提交）；--dry-run 只列脱敏清单，
                             不碰账本也不碰 Git
                             退出码：0 表示预检完成、迁移完成或账本本就没有欠账；1 表示账本停在
                             v65、这个账本不能迁移，或账本已是 v66 但收尾没做完（还没收敛的知识库
                             写进报告的 convergence 与注意项）
  tycho wiki help            这段说明

除 migrate-v66 外都要求主机在跑：Wiki 归它保管，第二个进程同时写同一份工作副本与索引会让
三者错位。命令经 127.0.0.1 用 service.json 里的本机令牌办事（该文件权限 0600，只有本机进程读
得到），和 tycho config 是同一条通道；服务没在跑时先运行 tycho run（或 tycho service start）。
`;

// A wrong command line is exit 2 and points at this command's own manual, which is the convention
// the other `tycho` subcommands follow (cli/main.ts).
class WikiUsage extends Error {}

const ACTIONS = ['list', 'log', 'revert', 'push', 'migrate-v66'] as const;
type Action = (typeof ACTIONS)[number];

// Which flags each verb reads. One given to a verb that does not read it is a wrong command line,
// not something silently ignored (Rule of Repair).
const FLAGS_OF: Record<Action, readonly string[]> = {
  list: ['json', 'prefix'],
  log: ['json', 'limit', 'cursor', 'path'],
  revert: ['json'],
  push: ['json'],
  'migrate-v66': ['json', 'dry-run'],
};
const BOOLEAN_FLAGS = ['json', 'dry-run'] as const;
const VALUE_FLAGS = ['prefix', 'limit', 'cursor', 'path'] as const;

// The Audit Feed's own default, as the manual promises: the last 50 changes, no bodies.
const DEFAULT_LOG_LIMIT = 50;

interface WikiFlags {
  booleans: Record<string, boolean>;
  values: Partial<Record<(typeof VALUE_FLAGS)[number], string>>;
  positionals: string[];
  // Every flag actually seen, so a verb can refuse one it does not read.
  seen: string[];
}

// This command's own command line: a verb, its positional names, and the few flags it takes.
function parseFlags(args: string[]): WikiFlags {
  const flags: WikiFlags = { booleans: {}, values: {}, positionals: [], seen: [] };
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (!arg.startsWith('-')) {
      flags.positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = arg.startsWith('--') ? arg.slice(2, equals === -1 ? undefined : equals) : '';
    if ((BOOLEAN_FLAGS as readonly string[]).includes(name)) {
      if (equals !== -1) throw new WikiUsage(`--${name} 不带值`);
      flags.booleans[name] = true;
      flags.seen.push(name);
      continue;
    }
    if ((VALUE_FLAGS as readonly string[]).includes(name)) {
      const value = equals === -1 ? args[(at += 1)] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new WikiUsage(`--${name} 后面要跟一个值`);
      flags.values[name as (typeof VALUE_FLAGS)[number]] = value;
      flags.seen.push(name);
      continue;
    }
    throw new WikiUsage(`不认识的选项：${arg}`);
  }
  return flags;
}

// The vault a verb named, by its id or by its exact name. A name two vaults share is not guessed:
// the owner is asked for the id, so a command never acts on the wrong repository.
function namedVault<T extends WikiVault>(vaults: readonly T[], asked: string): T {
  const byId = vaults.find((vault) => vault.id === asked);
  if (byId !== undefined) return byId;
  const byName = vaults.filter((vault) => vault.name === asked);
  if (byName.length === 1) return byName[0]!;
  if (byName.length === 0) throw new Error(`没有这个 Wiki 知识库：${asked}（用 tycho wiki list 看已登记的编号与名称）`);
  throw new Error(`有 ${byName.length} 个 Wiki 知识库都叫“${asked}”：请改用编号指定`);
}

const shortCommit = (sha: string | null): string => (sha === null || sha === '' ? '（还没有）' : sha.slice(0, 8));
const singleLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

function outVault(cli: Cli, vault: WikiVault & { page_count?: number }): void {
  cli.out(`${vault.id}  ${vault.name}${vault.is_default ? '（默认）' : ''}`);
  if (vault.page_count !== undefined) cli.out(`  页面：${vault.page_count}`);
  cli.out(`  已发布提交：${shortCommit(vault.published_commit)}    上次推送提交：${shortCommit(vault.last_pushed_commit)}`);
  if (vault.remote_url === null) cli.out('  远端：没有配置');
  else cli.out(`  远端：${vault.remote_url}（分支 ${vault.branch}）`);
  if (vault.sync_error !== null) cli.out(`  同步错误：${singleLine(vault.sync_error)}`);
  if (vault.push_error !== null) cli.out(`  推送错误：${singleLine(vault.push_error)}`);
}

// One change record as this command reports it: what the ledger kept of it, and the two facts a
// reader asks about a revert that are recorded rather than derived. Never a body.
const commitView = (commit: WikiCommit) => ({
  commit_sha: commit.commit_sha,
  parent_sha: commit.parent_sha,
  at: commit.at,
  actor: commit.actor_ref,
  origin: commit.origin,
  summary: commit.summary,
  paths: commit.paths,
  operation_key: commit.operation_key,
  reverts_sha: commit.reverts_sha,
});

function outCommit(cli: Cli, view: ReturnType<typeof commitView>): void {
  const paths = view.paths.length === 0 ? '' : `  ${view.paths.join(' ')}`;
  cli.out(`${view.commit_sha}  ${view.at}  ${view.actor}  ${view.origin}  ${singleLine(view.summary)}${paths}`);
  if (view.reverts_sha !== null) cli.out(`  回退了：${view.reverts_sha}`);
}

const dataDirOfCli = (cli: Cli): string => dataDirOf(cli.system.env, cli.system.home);

// The running Host this machine's command speaks to, or why it cannot: the three states
// cli/service-client.ts tells apart. A stopped one is not worked around — the Wiki belongs to it.
async function runningHost(cli: Cli): Promise<Running | number> {
  const dataDir = dataDirOfCli(cli);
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
  return service;
}

// The offline pre-flight/execute pair of service/migrate-v66.ts. It is loaded here rather than at
// the top of this module: the online verbs must not depend on the migrator, and a migration is the
// one thing this command does while no service is running.
async function v66(cli: Cli, dryRun: boolean, json: boolean): Promise<number> {
  const dataDir = dataDirOfCli(cli);
  const service = await serviceState(dataDir);
  if (service.state !== 'stopped') {
    cli.err('迁移要离线做：先停止服务（tycho stop）再运行 tycho wiki migrate-v66。');
    return 1;
  }
  const migrate = await import('../service/migrate-v66.ts');
  // A data directory with a project-home authority opens its ledger with that authority
  // (service/main.ts); the offline migration opens the same ledger and must too.
  const ownership = projectHomeEnabled(dataDir) ? openProjectHome(dataDir) : undefined;
  try {
    const report = dryRun
      ? await migrate.planV66Migration({ dbPath: join(dataDir, 'ledger.db'), dryRun: true, log: (line: string) => cli.err(line) })
      : await migrate.runV66Migration({
        dbPath: join(dataDir, 'ledger.db'),
        // Progress and notes belong on stderr; what `--json` prints on stdout is the report itself.
        log: (line: string) => cli.err(line),
        ...(ownership === undefined ? {} : { projectHome: ownership }),
      });
    if (json) cli.out(JSON.stringify(report, null, 2));
    else for (const line of migrate.formatV66MigrationReport(report)) cli.out(line);
    // A pre-flight or a completely finished migration is a success. An abort (a remote that could not
    // be verified keeps the ledger at v65), a ledger this tool cannot migrate, and a run whose own
    // convergence could not finish (`needs_convergence`: the schema is installed but a vault's index
    // and published pointers still answer the old tree) are all not: an operator who scripts this
    // must not read "the upgrade is done" from a zero.
    const settled = report.status === 'planned' || report.status === 'done' || report.status === 'already_migrated';
    if (!settled) cli.err('迁移没有完全收尾：修好上面说的问题后重跑 tycho wiki migrate-v66。');
    return settled ? 0 : 1;
  } finally {
    ownership?.close();
  }
}

export async function wikiCommand(cli: Cli, args: string[]): Promise<number> {
  const [action = 'help', ...rest] = args;
  // `tycho wiki --help` and `-h` are already answered by cli/main.ts from WIKI_HELP; this is the
  // same manual for a caller that reaches the command directly, and for `tycho wiki help`.
  if (action === 'help' || action === '--help' || action === '-h') {
    cli.out(WIKI_HELP);
    return 0;
  }
  try {
    if (!(ACTIONS as readonly string[]).includes(action)) throw new WikiUsage(`不认识的子命令：tycho wiki ${action}`);
    const verb = action as Action;
    const flags = parseFlags(rest);
    const json = flags.booleans.json === true;
    // The shape of the command line is judged before the Host is asked anything: a wrong call is
    // exit 2 whether or not the service happens to be running.
    for (const seen of flags.seen) {
      if (!FLAGS_OF[verb].includes(seen)) throw new WikiUsage(`tycho wiki ${verb} 不认识 --${seen}`);
    }
    const named = flags.positionals[0];
    const expected: Record<Action, { atLeast: number; atMost: number; what: string }> = {
      list: { atLeast: 0, atMost: 1, what: '最多一个库编号或名称' },
      log: { atLeast: 1, atMost: 1, what: '一个库编号或名称' },
      revert: { atLeast: 2, atMost: 2, what: '一个库编号或名称和一个提交号' },
      push: { atLeast: 1, atMost: 1, what: '一个库编号或名称' },
      'migrate-v66': { atLeast: 0, atMost: 0, what: '不带参数' },
    };
    const count = expected[verb];
    if (flags.positionals.length < count.atLeast || flags.positionals.length > count.atMost) {
      throw new WikiUsage(`tycho wiki ${verb} 要给出${count.what}`);
    }
    if (verb !== 'list' && flags.values.prefix !== undefined) throw new WikiUsage('--prefix 只属于 tycho wiki list');
    if (flags.values.prefix !== undefined && named === undefined) throw new WikiUsage('--prefix 要和一个库一起给');
    const limit = flags.values.limit;
    if (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1)) throw new WikiUsage('--limit 要是一个正整数');
    // A prefix the ledger could never carry is a wrong command line, and is judged here — before
    // the Host is asked anything.
    const prefixes = flags.values.prefix === undefined ? [] : (() => {
      try {
        return normalizeWikiPathPrefixes([flags.values.prefix!]);
      } catch (err) {
        throw new WikiUsage((err as Error).message);
      }
    })();

    if (verb === 'migrate-v66') return await v66(cli, flags.booleans['dry-run'] === true, json);

    const host = await runningHost(cli);
    if (typeof host === 'number') return host;

    if (verb === 'list') {
      const page = await wikiAdmin(host);
      if (named === undefined) {
        if (json) {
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
      const vault = namedVault(page.vaults, named);
      const pages = (await wikiPages(host, vault.id))
        .filter((page) => wikiPathMatchesPrefixes(page.path, prefixes))
        // A list is for choosing a page, not for reading one: no bodies, and only the facts that
        // say where a page stands.
        .map((page) => ({
          page_id: page.page_id, path: page.path, title: page.title, status: page.status,
          loading: page.loading ?? null, updated_at: page.updated_at, commit_sha: page.commit_sha,
        }));
      if (json) {
        cli.out(JSON.stringify({ vault: { id: vault.id, name: vault.name, branch: vault.branch }, prefix: flags.values.prefix ?? null, pages }, null, 2));
        return 0;
      }
      if (pages.length === 0) {
        cli.out(flags.values.prefix === undefined
          ? `「${vault.name}」还没有页面。`
          : `「${vault.name}」在 ${flags.values.prefix} 下没有页面。`);
        return 0;
      }
      for (const page of pages) {
        const where = page.loading === 'resident' ? '常驻' : '按需';
        cli.out(`${page.path}  ${page.title}  [${page.status} ${where}]`);
      }
      return 0;
    }

    const vault = namedVault((await wikiAdmin(host)).vaults, named!);

    if (verb === 'log') {
      const asked = { limit: limit === undefined ? DEFAULT_LOG_LIMIT : Number(limit) };
      const result = await wikiCommits(host, vault.id, {
        ...asked,
        ...(flags.values.path === undefined ? {} : { path: flags.values.path }),
        ...(flags.values.cursor === undefined ? {} : { cursor: flags.values.cursor }),
      });
      const commits = result.commits.map(commitView);
      if (json) {
        cli.out(JSON.stringify({ vault_id: vault.id, commits, next_cursor: result.next_cursor }, null, 2));
        return 0;
      }
      if (commits.length === 0) {
        cli.out(`「${vault.name}」还没有变更记录。`);
        return 0;
      }
      for (const commit of commits) outCommit(cli, commit);
      if (result.next_cursor !== null) cli.out(`下一页：tycho wiki log ${vault.id} --cursor ${result.next_cursor}`);
      return 0;
    }

    if (verb === 'revert') {
      const reverted = flags.positionals[1]!;
      const result = await wikiRevertCommit(host, vault.id, reverted);
      const view = {
        vault_id: vault.id,
        reverted,
        commit: result.commit,
        parent_sha: result.parent_sha,
        pushed: result.pushed === true,
        // What the remote's own ref of this branch holds after the push; a proof, not a ref name.
        remote_ref: result.remote_ref ?? null,
        remote_branch: vault.branch,
        push_error: result.push_error ?? null,
      };
      if (json) {
        cli.out(JSON.stringify(view, null, 2));
        return 0;
      }
      cli.out(`已回退 ${reverted}：新提交 ${result.commit}（父提交 ${result.parent_sha}）`);
      // A revert is done once the reverse commit exists; the push is the compensation that may
      // still be owed, and its SHA is what `tycho wiki push` finishes (brief §二.4).
      cli.out(result.pushed === true
        ? '已推送到远端并核验。'
        : `还没有推送到远端${view.push_error === null ? '' : `（${singleLine(view.push_error)}）`}：用 tycho wiki push ${vault.id} 恢复。`);
      return 0;
    }

    const result = await wikiPushVault(host, vault.id);
    const remote = result.vault.remote_url;
    const view = {
      vault_id: vault.id,
      commit: result.commit,
      pushed: result.pushed === true,
      // What the remote's own ref of this branch holds after the push; a proof, not a ref name.
      remote_ref: result.remote_ref ?? null,
      remote_branch: vault.branch,
      verified: result.verified === true,
      remote_url: remote,
    };
    // A verb whose whole promise is "the remote holds this commit" is not a success until that is
    // verified; a vault with no remote configured is said as the configuration state it is.
    if (remote === null) {
      if (json) cli.out(JSON.stringify({ ...view, status: 'no_remote' }, null, 2));
      else cli.err(`「${vault.name}」没有配置远端仓库：提交 ${result.commit} 只在本地。到控制台的「知识」页配置远端后再推送。`);
      return 1;
    }
    if (result.verified !== true) {
      if (json) cli.out(JSON.stringify({ ...view, status: 'unverified' }, null, 2));
      else cli.err(`推送没有核实：远端 ${remote} 的 ${vault.branch} 尚未确认持有 ${result.commit}。`);
      return 1;
    }
    if (json) cli.out(JSON.stringify({ ...view, status: 'verified' }, null, 2));
    else cli.out(`已推送并核验：${remote} 的 ${vault.branch} 持有 ${result.commit}`);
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
