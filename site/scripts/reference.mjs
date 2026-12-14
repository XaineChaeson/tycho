import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../../service/ledger.ts';
import { createLibrary } from '../../service/library.ts';
import { createTools, TOOL_DECLARATIONS } from '../../service/tools.ts';
import { createMachines } from '../../service/machines.ts';
import { writeSettings } from './settings-reference.mjs';

export function wikiTools() {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-reference-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  try {
    return createLibrary(ledger).map(({ name, grant, inputSchema }) => ({
      name, grant, required: inputSchema.required ?? [],
    }));
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
}

export function projectTools() {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-project-reference-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  try {
    const projectId = ledger.createProject({ name: 'Manual' }, { actor: 'owner' });
    const api = createTools({ ledger, dataDir: dir, machines: createMachines({ ledger }), logins: { get: () => undefined } });
    const rows = new Map(api.catalog({ projectId })
      .map(tool => [tool.name, tool.inputSchema.required ?? []]));
    return Object.entries(TOOL_DECLARATIONS).map(([name, decl]) => {
      if (!rows.has(name)) throw Error('Missing tool schema: ' + name);
      return { name, ...decl, required: rows.get(name) };
    });
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
}

const purpose = {
  list_wiki: ['查看当前项目能读的知识库及常驻页。', 'List accessible vaults and their resident pages.'],
  search_wiki: ['按词寻找页面摘要和引用。', 'Find a page by its text and retrieve a citation.'],
  read_wiki: ['按引用读取给定版本的正文。', 'Read the page at the revision in its citation.'],
  write_wiki: ['在授权范围内提交修订或废弃页面。', 'Commit a revision or deprecate a page within the authorized scope.'],
};

export function generateReference(site, env) {
  const tools = wikiTools();
  const project = projectTools();
  const helps = ['help', 'node help'].map(command => execFileSync(process.execPath,
    [join(site, '../cli/main.ts'), ...command.split(' ')], { env, encoding: 'utf8' }).trimEnd());
  for (const lang of ['en', 'zh']) {
    const en = lang === 'en';
    const dir = join(site, 'src/content/docs', lang, 'reference');
    mkdirSync(dir, { recursive: true });
    function page(slug, title, lines) {
      writeFileSync(join(dir, slug + '.md'), ['---', 'title: ' + JSON.stringify(title), '---', '', ...lines, ''].join('\n'));
    }
    page('wiki', en ? 'Wiki tools and grants' : 'Wiki 工具与权限', [
      en ? 'Use these tools to find, read, and revise the project’s Git Markdown memory. The host checks the grant on every call.' :
        '负责人用这些工具查找、读取和修订项目的 Git Markdown 记忆。主机在每次调用时核对权限。',
      '', en ? '| Tool | Grant | Required arguments | Purpose |' : '| 工具 | 权限 | 必填参数 | 用途 |',
      '| --- | --- | --- | --- |',
      ...tools.map(tool => '| <span id="' + tool.name + '"></span>`' + tool.name + '` | `' + tool.grant + '` | ' +
        (tool.required.map(key => '`' + key + '`').join(', ') || '—') + ' | ' + purpose[tool.name][en ? 1 : 0] + ' |'),
      '', en ? 'Start with search_wiki, then pass its citation to read_wiki. External inbound work has read-only access.' :
        '先用 search_wiki 找到引用，再交给 read_wiki 查看正文。外部入站轮次只有读取权限。',
      '', '[service/library.ts](https://github.com/XaineChaeson/tycho/blob/main/service/library.ts)',
    ]);
    writeSettings(dir, en, page);
    page('mcp', en ? 'Project and domain lead tools' : '项目负责人与分管工具', [
      en ? 'The host filters discovery and calls by the recipient, event origin and grants. The table covers both owner-origin lead scopes. Read the separate [Wiki grants](../wiki/) for worker knowledge access.' :
        '主机按调用方、来件来源和权限过滤工具发现与执行。下表列出主人回合里负责人和分管的工具集合；Worker 知识访问见 [Wiki 权限](../wiki/)。',
      '', en ? '| Tool | Scope | Action | Required arguments |' : '| 工具 | 作用域 | 操作类型 | 必填参数 |', '| --- | --- | --- | --- |',
      ...project.map(t => '| <span id="' + t.name + '"></span>`' + t.name + '` | `' + t.scope + '` | `' +
        t.actionKind + '` | ' + (t.name === 'write_project_file'
          ? (en ? '`name`, `content` or [`from_artifact`](../../how/trace-run/#reuse-file)' : '`name`、`content` 或 [`from_artifact`](../../how/trace-run/#reuse-file)')
          : t.required.map(key => '`' + key + '`').join(', ') || '—') + ' |'),
      '', en ? '## Prefer an executor' : '## 优先使用指定执行器', '',
      en ? 'Set `prefer_executor` on `create_task` or `update_task` to try healthy matching logins below the quota threshold in P1, then P2, within the selected tier. If neither slot has a match, normal P1 then P2 selection applies. Disabled entries stay excluded. When proposing changes to enabled slots, carry over the full `off` list from `get_dispatch_policy`.' :
        '在 `create_task` 或 `update_task` 中填写 `prefer_executor`，依次从本档 P1、P2 寻找可用且低于额度阈值的匹配登录。两个槽都没有匹配时，按常规 P1、P2 顺序派发。停用项始终排除。提议调整启用顺序时，请保留 `get_dispatch_policy` 返回的完整 `off` 清单。',
      '', en ? '## Change the machines a project can use' : '## 调整项目可以使用的机器', '',
      en ? 'Call `propose_config_change` with `kind="project_machines"`, the name of a connected permanent machine in `machine_id`, `action="add"` or `action="remove"`, and a `reason`. This changes the current project’s list. Removing the last entry allows any eligible permanent machine.' :
        '调用 `propose_config_change`，传入 `kind="project_machines"`、已连接的常驻机器名 `machine_id`、操作 `action="add"` 或 `action="remove"`，并用 `reason` 说明原因。提案调整当前项目的机器清单。移出最后一台会恢复为“不限常驻机器”。', '',
      en ? 'Even with automatic tuning enabled, the owner must review the before and after lists on the proposal card and approve the change. Approval checks that the same machine registration is still online. The owner can revert the change while the project list and machine registration still match.' :
        '即使开启自动调优，也要由主人在提案卡核对调整前后的范围，点击「批准生效」。批准时会再次核对原登记的机器是否在线。项目清单和机器登记仍匹配时，主人可以回滚。',
    ]);
    page('cli', en ? 'Host and node commands' : '主机与节点命令', [
      en ? 'Use the host commands to open the console or check service status. Use node commands on the machine that will run the work. The following blocks reproduce the native Chinese help output.' :
        '主机命令用来打开控制台和核对服务状态。节点命令在实际接活的机器上执行。下面是这次构建读取的原生命令帮助。',
      '<span id="step-env"></span>', '',
      en ? 'Exit codes: 0 completed, 1 runtime error, 2 invalid usage. TYCHO_DATA selects the data directory and TYCHO_PREFIX the program directory.' :
        '退出码 0 表示完成，1 表示运行出错，2 表示用法错误。TYCHO_DATA 指定数据目录，TYCHO_PREFIX 指定程序目录。',
      '', en ? '## Read the Windows node log' : '## 读取 Windows 节点日志', '',
      en ? 'The scheduled node task writes `node.log` in the data directory. New and rotated logs start with a UTF-8 byte order mark so Windows PowerShell 5.1 recognizes Chinese text. To read an existing UTF-8 log, run this command from the data directory.' :
        'Windows 计划任务把节点日志写入数据目录的 `node.log`。新建和轮转后的日志带 UTF-8 编码标记，Windows PowerShell 5.1 可以识别中文。在数据目录运行以下命令也能按 UTF-8 读取已有日志。',
      '', '```powershell', 'Get-Content -Encoding UTF8 .\\node.log', '```',
      ...helps.flatMap((help, i) => ['', '<span id="step-' + (i ? 'node' : 'host') + '"></span>', '', '## `tycho ' + (i ? 'node help' : 'help') + '`', '', '```text', help, '```']),
    ]);
  }
}
