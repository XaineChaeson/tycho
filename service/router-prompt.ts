import { readFileSync } from 'node:fs';
import { DEFAULT_LOCALE, getActiveLocale, getLocalePack } from '../shared/i18n.ts';
import type { AgentLocalAccess } from '../shared/project-lead.ts';

// The one clause each prompt carries about not touching the machine it runs on. A `controller`
// turn must not keep reading it: leaving it in place would contradict the owner's grant. Each is
// replaced by nothing and the grant is appended in so many words; `tests/agent-placement-controller.test.ts`
// holds the two texts together, so a reworded prompt cannot silently keep the readonly constraint.
const ROUTER_READONLY_CLAUSE = '改代码改机派有回执线程。';
const LEAD_READONLY_CLAUSE = '改代码或机器派有回执的 Worker 线程，';

// Cache only raw, validated source, never a particular turn's grant or language.
function template(file: string, clause: string, label: string) {
  const url = new URL(file, import.meta.url);
  let lastGood: string | undefined;
  return (log: (line: string) => void): string => {
    try {
      const bytes = readFileSync(url);
      // Leave room for the remaining arguments under the Windows command-line limit.
      if (bytes.length > 16 * 1024) throw new Error();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const other = clause === LEAD_READONLY_CLAUSE ? ROUTER_READONLY_CLAUSE : LEAD_READONLY_CLAUSE;
      if (text.includes('\0') || text.includes(other) || text.split(clause).length !== 2 || !text.includes('ask_user')) {
        throw new Error();
      }
      lastGood = text;
    } catch {
      if (!lastGood) throw new Error(label + '启动模板不可用，请修复后重启负责人');
      log(label + '启动模板读取或校验失败，本次使用上次有效模板');
    }
    return lastGood;
  };
}

const routerTemplate = template('./router-prompt.md', ROUTER_READONLY_CLAUSE, '总控');
const leadTemplate = template('./lead-prompt.md', LEAD_READONLY_CLAUSE, '分管');

const CONTROLLER_SECTION = `

## 本机执行权（主人已授权：controller）

主人在控制台把本作用域的本机执行权设为 controller：你可以在本轮的工作目录里直接读、写文件并运行命令（含构建、测试与排查），不必为这些改动再派 Worker 线程。可用的 Tycho 编排工具见本会话工具表，派发与验收规则不变。

边界照旧：只在主人配置的机器与目录里行动；账本、验收与上线仍由 Host 独占；越出这个范围、破坏性操作与不可逆变更仍按 grants 与拍板规则处理。`;

function withLocalAccess(base: string, clause: string, localAccess: AgentLocalAccess): string {
  if (localAccess !== 'controller') return base;
  return base.replace(clause, '') + CONTROLLER_SECTION;
}

// Which base prompt a scope gets, and whether the owner's local grant rewrites it. `leadId` names
// the Domain Lead; null is the Project Router. `localAccess` is the turn's own value, already
// downgraded for an untrusted inbound turn by the caller (service/agent-placement.ts).
export const basePromptForScope = (
  leadId: string | null = null,
  localAccess: AgentLocalAccess = 'readonly',
  log: (line: string) => void = console.warn,
): string => (leadId
  ? withLocalAccess(leadTemplate(log), LEAD_READONLY_CLAUSE, localAccess)
  : withLocalAccess(routerTemplate(log), ROUTER_READONLY_CLAUSE, localAccess));

export const routerPromptForLocale = (
  leadId: string | null = null,
  localAccess: AgentLocalAccess = 'readonly',
  log: (line: string) => void = console.warn,
  tools?: readonly string[],
): string => {
  let base = basePromptForScope(leadId, localAccess, log);
  if (tools && !tools.includes('list_pools') && !tools.includes('retire_pool_node')) {
    base = base.replace(/(?:算力)?池按 \(pool_id, external_id\) 只留一条活跃登记，list_pools [^。\n]*，退役用 retire_pool_node。/g, '')
      .replace('需弹性算力时按上面的池口径查池，在 create_task 传 pool_id / target_labels，闲置节点的复用或退役照项目 Wiki 现行规则。', '');
  }
  const active = getActiveLocale();
  if (active === DEFAULT_LOCALE) return base;
  const pack = getLocalePack(active);
  const label = pack ? `${pack.name} (${pack.nativeName}, ${pack.id})` : active;
  return `${base}\n\n## System Language\nThe owner's console language is set to ${label}. Reply in ${pack?.name ?? active} by default unless the owner writes in another language.\n`;
};
