import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../../service/ledger.ts';
import { createLibrary } from '../../service/library.ts';
import { SETTINGS } from '../../service/settings.ts';

export function wikiTools() {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-reference-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  try {
    return createLibrary(ledger).map(({ name, grant, inputSchema }) => ({
      name, grant, required: inputSchema.required ?? [],
    }));
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
}

export const httpSettings = Object.entries(SETTINGS).filter(([key]) => key.startsWith('http.'));

const purpose = {
  list_wiki: ['查看当前项目能读的知识库及常驻页。', 'List accessible vaults and their resident pages.'],
  search_wiki: ['按词寻找页面摘要和引用。', 'Find a page by its text and retrieve a citation.'],
  read_wiki: ['按引用读取给定版本的正文。', 'Read the page at the revision in its citation.'],
  write_wiki: ['在授权范围内提交修订或废弃页面。', 'Commit a revision or deprecate a page within the authorized scope.'],
};

export function generateReference(site, env) {
  const tools = wikiTools();
  const helps = ['help', 'node help'].map(command => execFileSync(process.execPath,
    [join(site, '../cli/main.ts'), ...command.split(' ')], { env, encoding: 'utf8' }).trimEnd());
  for (const lang of ['en', 'zh']) {
    const en = lang === 'en';
    const dir = join(site, 'src/content/docs', lang, 'reference');
    mkdirSync(dir, { recursive: true });
    function page(slug, title, lines) {
      writeFileSync(join(dir, slug + '.md'), ['---', 'title: ' + title, '---', '', ...lines, ''].join('\n'));
    }
    page('wiki', en ? 'Wiki tools and grants' : 'Wiki 工具与权限', [
      en ? 'Use these tools to find, read, and revise the project’s Git Markdown memory. The host checks the grant on every call.' :
        '负责人用这些工具查找、读取和修订项目的 Git Markdown 记忆。主机在每次调用时核对权限。',
      '', en ? '| Tool | Grant | Required arguments | Purpose |' : '| 工具 | 权限 | 必填参数 | 用途 |',
      '| --- | --- | --- | --- |',
      ...tools.map(tool => '| `' + tool.name + '` | `' + tool.grant + '` | ' +
        (tool.required.map(key => '`' + key + '`').join(', ') || '—') + ' | ' + purpose[tool.name][en ? 1 : 0] + ' |'),
      '', en ? 'Start with search_wiki, then pass its citation to read_wiki. External inbound work has read-only access.' :
        '先用 search_wiki 找到引用，再交给 read_wiki 查看正文。外部入站轮次只有读取权限。',
      '', '[service/library.ts](https://github.com/XaineChaeson/tycho/blob/main/service/library.ts)',
    ]);
    page('settings', en ? 'HTTP listener settings' : 'HTTP 监听设置', [
      en ? 'Set the public HTTPS URL over a trusted connection. Point a local reverse proxy at the dedicated reverse proxy port. A new browser displays a six-digit code for an already signed-in owner to approve.' :
        '先经可信连接配置公网 HTTPS 地址，同机反代只接专用反代端口。新设备会显示六位码，由主人在已登录的控制台核对并放行。',
      '', en ? '| Setting | Type | Default | Takes effect |' : '| 设置键 | 类型 | 默认值 | 生效时间 |',
      '| --- | --- | --- | --- |',
      ...httpSettings.map(([key, def]) => '| `' + key + '` | `' + def.type + '` | `' + JSON.stringify(def.default) +
        '` | ' + (def.restart ? (en ? 'After restart' : '重启后') : (en ? 'Immediately' : '立即')) + ' |'),
      '', '[service/settings.ts](https://github.com/XaineChaeson/tycho/blob/main/service/settings.ts)',
    ]);
    page('cli', en ? 'Host and node commands' : '主机与节点命令', [
      en ? 'Use the host commands to open the console or check service status. Use node commands on the machine that will run the work. The following blocks reproduce the native Chinese help output.' :
        '主机命令用来打开控制台和核对服务状态。节点命令在实际接活的机器上执行。下面是这次构建读取的原生命令帮助。',
      ...helps.flatMap((help, i) => ['', '## `tycho ' + (i ? 'node help' : 'help') + '`', '', '```text', help, '```']),
    ]);
  }
}
