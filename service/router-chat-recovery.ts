import type { Ledger } from './ledger.ts';
import type { RecoveryChatRow } from './message-recovery.ts';
import { resolveOriginForProject } from './message-origin.ts';

const CHAT_RECOVERY_MESSAGES = 12;
const CHAT_RECOVERY_BYTES = 12 * 1024;
const HEADING = '## 当前话题的近期对话（账本历史，仅供理解本轮。助手答复是当时的说法，事项是否完成以账本及现场为准。）';
const OMITTED = '更早或超限的问答见控制台当前话题的聊天记录。未结事项仍按下文的任务、待核实请求或未闭合要求查询。';

export function recentRouterChat(
  ledger: Pick<Ledger, 'recoveryChatRows' | 'confirmedTurnMessageIds'> & Partial<Pick<Ledger, 'readMessageOrigins' | 'listMachines' | 'machineRange' | 'machineAllowedInRange' | 'getDesktopClient'>>,
  projectId: string,
  segmentId: string,
  leadId: string | null,
  materialBytes: number,
  clean: (text: string) => string,
  isMachineConnected?: (machineId: string) => boolean,
): { text: string; omitted: boolean; included: Set<string> } | null {
  const limit = Math.min(CHAT_RECOVERY_BYTES, Math.floor(materialBytes / 4));
  const rows = ledger.recoveryChatRows(projectId, segmentId, leadId, CHAT_RECOVERY_MESSAGES + 1, limit);
  const origins = ledger.readMessageOrigins ? ledger.readMessageOrigins(rows.map((r) => r.id)) : new Map();
  const anchors = ledger.confirmedTurnMessageIds(rows);
  const groups = new Map<string, RecoveryChatRow[]>();
  for (const row of rows) {
    // A legacy row with its own final reply can stand on the direct reply link.
    const id = anchors.get(row.id) ?? (row.reply_id ? row.id : null);
    if (id === null) continue;
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }

  const lines: string[] = [];
  const included = new Set<string>();
  let messages = 0;
  let used = Buffer.byteLength(HEADING + '\n' + OMITTED);
  let omitted = rows.length > CHAT_RECOVERY_MESSAGES;
  // Rows inside a turn arrived after its anchor. A cut through those rows leaves
  // no anchor in the window, so we never copy just the surviving half of the turn.
  for (const [id, inputs] of [...groups].sort(([a], [b]) => a < b ? 1 : -1)) {
    const head = inputs.at(-1)!;
    if (head.id !== id || head.reply_id === null) continue;
    if (messages + inputs.length + 1 > CHAT_RECOVERY_MESSAGES || head.reply_text === null || inputs.some(row => row.text === null)) {
      omitted = true;
      break;
    }
    const canLiveResolve = Boolean(ledger.listMachines && ledger.machineRange && ledger.machineAllowedInRange && ledger.getDesktopClient);
    const formatInput = (row: RecoveryChatRow): string => {
      const origin = origins.get(row.id);
      const body = clean(row.text!);
      if (origin?.kind === 'desktop') {
        const label = origin.device_label ?? 'Tycho 桌面端';
        if (canLiveResolve) {
          const resolved = resolveOriginForProject(origin, projectId, {
            ledger: {
              listMachines: ledger.listMachines!,
              machineRange: ledger.machineRange!,
              machineAllowedInRange: ledger.machineAllowedInRange!,
              getDesktopClient: ledger.getDesktopClient!,
            },
            isMachineConnected,
          });
          const statusTag = resolved.state === 'revoked_or_superseded'
            ? ' / 原设备登记已失效（禁止回退同名新机）'
            : resolved.state === 'unauthorized_project'
              ? ` / 节点 ${resolved.machine_id ?? ''}（未授权本项目）`
              : resolved.state === 'console_only'
                ? ' / 仅控制台'
                : resolved.machine_id
                  ? ` / 节点 ${resolved.machine_id}`
                  : ' / 仅控制台';
          return `[来源: ${label}${statusTag}] ${body}`;
        }
        return `[来源: ${label} / 仅控制台] ${body}`;
      }
      return body;
    };
    const line = JSON.stringify({
      用户: [...inputs].reverse().map(formatInput),
      负责人: clean(head.reply_text),
    });
    const bytes = Buffer.byteLength(line) + 1;
    if (used + bytes > limit) {
      omitted = true;
      break;
    }
    messages += inputs.length + 1;
    used += bytes;
    for (const row of inputs) included.add(row.id);
    included.add(head.reply_id);
    lines.unshift(line);
  }
  if (!lines.length && !omitted) return null;
  return { text: [HEADING, ...lines, ...(omitted ? [OMITTED] : [])].join('\n'), omitted, included };
}
