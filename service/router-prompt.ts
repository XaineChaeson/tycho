import { readFileSync } from 'node:fs';
import { DEFAULT_LOCALE, getActiveLocale, getLocalePack } from '../shared/i18n.ts';
import type { AgentLocalAccess } from '../shared/project-lead.ts';

const ROUTER_PROMPT = readFileSync(new URL('./router-prompt.md', import.meta.url), 'utf8');
const LEAD_PROMPT = readFileSync(new URL('./lead-prompt.md', import.meta.url), 'utf8');

// The one clause each prompt carries about not touching the machine it runs on. A `controller`
// turn must not keep reading it: leaving it in place would contradict the owner's grant. Each is
// replaced by nothing and the grant is appended in so many words; `tests/agent-placement-controller.test.ts`
// holds the two texts together, so a reworded prompt cannot silently keep the readonly constraint.
const ROUTER_READONLY_CLAUSE = '改代码改机派有回执线程。';
const LEAD_READONLY_CLAUSE = '改代码或机器派有回执的 Worker 线程，';

const CONTROLLER_SECTION = `

## 本机执行权（主人已授权：controller）

主人在控制台把本作用域的本机执行权设为 controller：你可以在本轮的工作目录里直接读、写文件并运行命令（含构建、测试与排查），不必为这些改动再派 Worker 线程。Tycho 的编排工具（create_task、continue_task、pin_thread、ensure_lead / route_to_lead、ask_user、answer_approval、Wiki 与项目文件工具等）照旧全部可用，派发与验收规则不变。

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
): string => (leadId
  ? withLocalAccess(LEAD_PROMPT, LEAD_READONLY_CLAUSE, localAccess)
  : withLocalAccess(ROUTER_PROMPT, ROUTER_READONLY_CLAUSE, localAccess));

export const routerPromptForLocale = (
  leadId: string | null = null,
  localAccess: AgentLocalAccess = 'readonly',
): string => {
  const base = basePromptForScope(leadId, localAccess);
  const active = getActiveLocale();
  if (active === DEFAULT_LOCALE) return base;
  const pack = getLocalePack(active);
  const label = pack ? `${pack.name} (${pack.nativeName}, ${pack.id})` : active;
  return `${base}\n\n## System Language\nThe owner's console language is set to ${label}. Reply in ${pack?.name ?? active} by default unless the owner writes in another language.\n`;
};
