// The one place tunable behaviour is declared. Values live in the ledger's `tunables`
// setting and only what differs from a default is stored. Modules never read this file:
// main.ts hands each of them the getter it needs, called at the moment of use. The ledger
// is the one exception, for the policy it applies itself: it holds the values, and reads
// them through `inForce` in the transaction that applies them.
import { statSync } from 'node:fs';
import { ADAPTERS, EXECUTOR_IDS, type ExecutorId } from '../adapters/all.ts';
import { checkTierText } from '../adapters/tier.ts';
import type { Tier } from '../adapters/types.ts';
import { TIER_IDS, tierLabel, type TierId } from '../shared/tiers.ts';
import { DegradedError, InputError } from './errors.ts';
import type { Ctx, Ledger } from './ledger.ts';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const MAX_PORT = 65_535;
const MAX_TEXT_CHARS = 200;

export type SettingVisibility = 'standard' | 'advanced' | 'internal';

interface Described {
  group: string;
  title: string;
  help: string;
  // The service reads it once, when it starts.
  restart?: boolean;
  // Low-level protocol/polling/buffer tuning hidden behind "Advanced" in Settings UI by default.
  advanced?: boolean;
  // Three-tier visibility: 'standard' (top-level UI), 'advanced' (folded in UI),
  // 'internal' (never rendered in Console UI; managed via `tycho config` CLI / ops API).
  visibility?: SettingVisibility;
  // What an empty value stands for, for an item that can be left empty.
  empty?: string;
}

export type Definition = Described & (
  | { type: 'duration'; unit: 'seconds' | 'minutes' | 'hours'; default: number; min: number; max: number }
  | { type: 'integer'; default: number; min: number; max: number }
  | { type: 'clock'; default: string }
  | { type: 'directory'; default: string }
  | { type: 'boolean'; default: boolean }
  | { type: 'port'; default: number }
  | { type: 'choice'; default: string; choices: readonly string[] }
  // One line, kept without the blanks around it.
  | { type: 'text'; default: string }
  // Empty, or a file that exists when it is set.
  | { type: 'file'; default: string }
  // Empty, or the bare base of an address: no credentials, query or fragment.
  | { type: 'url'; default: string; schemes: readonly string[]; originOnly?: boolean }
  // Logins in an order, each once. Which ones exist is the data directory's rule.
  | { type: 'logins'; default: readonly string[] }
  // Authoritative default tier content for one executor x tier (empty = fall back to adapter default).
  | { type: 'tier'; executor: ExecutorId; tier: TierId; default: string }
  // Named dispatch presets: a short tag the Router can put on create_task instead of naming a
  // tier and an executor itself (docs/design/roles-and-tiers.md §5).
  | { type: 'presets'; default: DispatchPresets }
);

// One dispatch preset: the same two fields a Task carries, under a tag the Router may name.
export interface DispatchPreset {
  tier: TierId;
  // Absent or null: the preset names no executor, as a Task without prefer_executor.
  prefer_executor?: string | null;
}
export type DispatchPresets = Record<string, DispatchPreset>;
export const DISPATCH_PRESETS_KEY = 'dispatch.presets';
// A tag is short, lower case, and starts with a letter or a digit, so that it reads as a name
// and never as an argument.
const PRESET_TAG = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PRESET_LIMIT = 32;

// What is wrong with a value for `dispatch.presets`, or null when it will do.
export function presetsProblem(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return '应为“预设名 → {tier, prefer_executor}”的对象';
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > PRESET_LIMIT) return `最多 ${PRESET_LIMIT} 条`;
  for (const [tag, held] of entries) {
    if (!PRESET_TAG.test(tag)) return `预设名 ${tag} 只能用小写字母、数字、下划线或连字符，最长 32 个字`;
    if (held === null || typeof held !== 'object' || Array.isArray(held)) return `预设 ${tag} 应写成 { "tier": "light|standard", "prefer_executor": … }`;
    const preset = held as Record<string, unknown>;
    const unknown = Object.keys(preset).filter((field) => field !== 'tier' && field !== 'prefer_executor');
    if (unknown.length > 0) return `预设 ${tag} 有不认识的字段：${unknown.join('、')}`;
    if (preset.tier !== 'light' && preset.tier !== 'standard') return `预设 ${tag} 的 tier 只能是 ${TIER_IDS.join(' 或 ')}`;
    const executor = preset.prefer_executor;
    if (executor !== undefined && executor !== null
      && !(typeof executor === 'string' && Object.hasOwn(ADAPTERS, executor))) {
      return `预设 ${tag} 的 prefer_executor 只能是已注册的执行器（${EXECUTOR_IDS.join('、')}），或者留空`;
    }
  }
  return null;
}

// A value that passed `presetsProblem`, in the one stored form: absent and null are the same
// thing, and a field the preset does not name is not stored.
export function presetsOf(value: unknown): DispatchPresets {
  if (presetsProblem(value) !== null) return {};
  const out: DispatchPresets = {};
  for (const [tag, held] of Object.entries(value as Record<string, DispatchPreset>)) {
    const executor = held.prefer_executor ?? null;
    out[tag] = { tier: held.tier, ...(executor === null ? {} : { prefer_executor: executor }) };
  }
  return out;
}

const RUNS = '执行';
const ACCOUNTS = '账号';
const EXECUTOR_TIERS = '执行器默认档位';
const MACHINES = '机器';
const ROUTER = '负责人';
const IM = '消息通道';
const NOTICES = '通知';
const LOGIN = '登录';
const SERVICE = '服务';
const RELEASE = '上线';
const GATEWAY = '远程网关';
const BACKUP = '备份';
const RETENTION = '保留';
const KNOWLEDGE = '知识';
const TRIGGERS = '触发器';
const INBOUND = '入站来源';
// Both answer on the loopback, which is what login links made on this machine rely on.
export const LOOPBACK = '127.0.0.1';
export const WILDCARD = '0.0.0.0';

// Which login a tier looks for first, one setting per tier (docs/design/roles-and-tiers.md).
// Generated from the tiers, so a tier added there gets its order without another edit here.
export type DispatchOrderKey = `dispatch.order.${TierId}`;
export const dispatchOrderKey = (tier: TierId): DispatchOrderKey => `dispatch.order.${tier}`;
type DispatchOrderDefinition = Described & { type: 'logins'; default: readonly string[] };
const DISPATCH_ORDER = Object.fromEntries(TIER_IDS.map((tier): [DispatchOrderKey, DispatchOrderDefinition] => [
  dispatchOrderKey(tier),
  {
    group: RUNS,
    title: `${tierLabel(tier)}账号优先级`,
    type: 'logins',
    empty: '未自定义：沿用默认顺序（先托管账号，再本机账号）',
    help: `派发${tierLabel(tier)}任务时的全局默认账号偏好顺序：列出的账号按顺序优先尝试，未列出的排在后面；留空则沿用默认顺序。额度耗尽、并发已满或节点离线时会自动顺延。`,
    default: [],
  },
])) as Record<DispatchOrderKey, DispatchOrderDefinition>;
export const DISPATCH_ORDER_KEYS: readonly DispatchOrderKey[] = TIER_IDS.map(dispatchOrderKey);

// Authoritative Host default tier content per executor x tier (docs/design/roles-and-tiers.md).
// Generated from EXECUTOR_IDS x TIER_IDS so every shipped executor and tier gets its own setting.
export type DefaultTierKey = `tier.default.${ExecutorId}.${TierId}`;
export const defaultTierKey = (executor: ExecutorId, tier: TierId): DefaultTierKey => `tier.default.${executor}.${tier}`;
type DefaultTierDefinition = Extract<Definition, { type: 'tier' }>;
const DEFAULT_TIERS = Object.fromEntries(
  EXECUTOR_IDS.flatMap((executor) =>
    TIER_IDS.map((tier): [DefaultTierKey, DefaultTierDefinition] => [
      defaultTierKey(executor, tier),
      {
        group: EXECUTOR_TIERS,
        title: `${executor} ${tierLabel(tier)}默认档位`,
        type: 'tier',
        executor,
        tier,
        empty: '沿用适配器内置默认',
        help: '托管账号、本机登录和算力池登录按档继承，从下一轮派发起生效。',
        default: '',
      },
    ]),
  ),
) as Record<DefaultTierKey, DefaultTierDefinition>;
const DEFAULT_TIER_KEYS = Object.keys(DEFAULT_TIERS) as DefaultTierKey[];

export const SETTINGS = {
  'ui.locale': {
    group: SERVICE, title: '系统语言', type: 'text',
    help: '控制台界面、登录页、负责人默认回复与任务说明语言（支持内置 zh-CN / en 及任意热插拔语言包 ID）。切换后立即生效。',
    default: 'zh-CN',
  },
  'router.cli': {
    group: ROUTER, title: '负责人 CLI 路径', type: 'file', empty: '自动找执行器 CLI：先 PATH，再桌面/用户安装目录',
    help: '负责人未绑定自定义路径时自动定位对应执行器（支持 Claude / Codex / Gemini）。留空时优先 PATH，再查找常见安装位置；填的路径不在了也一样回退并由自检提示。下次启动负责人时生效：改完点下面的“重启负责人”。',
    default: '',
  },
  'router.account': {
    group: ROUTER, title: '负责人账号', type: 'text', empty: '不绑定：使用主机本机账号与默认档位',
    help: '账号决定负责人用哪个执行器和登录。机器上的账号须在主机上。留空沿用主机的 Claude 登录和默认档位。下次启动负责人时生效：改完点下面的“重启负责人”。',
    default: '',
  },
  'router.tier': {
    group: ROUTER, title: '负责人档位', type: 'text', empty: '不指定，用执行器自己的默认档位',
    help: '负责人用账号里的哪一档。只在绑定了账号时有意义；留空用执行器自己的默认档位。下次启动负责人时生效：改完点下面的“重启负责人”。',
    default: '',
  },
  'router.directReadyNotice': {
    group: ROUTER, title: '验证报告直接通知', type: 'boolean',
    help: '你明确要求验证做完只通知、由你验收时，Tycho 在确认没有后续工作后直接推送待验收通知。关闭后，此类结算恢复交给负责人。',
    default: true,
  },
  'models.refreshMs': {
    group: ACCOUNTS, title: '模型列表刷新间隔', type: 'duration', unit: 'hours',
    help: '每隔多久探测一次执行器可用模型列表。保存账号、重新登录和点击“测试连接”时也会主动刷新；探测失败时继续沿用上次缓存。',
    default: 6 * HOUR_MS, min: MINUTE_MS, max: 7 * DAY_MS,
  },
  'accounts.loginTimeoutMs': {
    group: ACCOUNTS, title: '控制台登录超时', type: 'duration', unit: 'minutes',
    help: '在账号页点登录后，从准备到你贴回授权码、再到填完档位，一共最多等这么久；过了这次登录就作废，重新点一次即可。登录拿到令牌后，新账号再给这么久填档位。15 分钟是 tycho 的默认，不是厂商的规定。',
    default: 15 * MINUTE_MS, min: MINUTE_MS, max: 2 * HOUR_MS,
  },
  'accounts.loginCleanupMs': {
    group: ACCOUNTS, title: '登录进程退出宽限时长', type: 'duration', unit: 'seconds',
    help: '一次登录结束（成功、失败、取消或超时）后，tycho 结束它起的登录程序，并最多等这么久确认它们都退出了。等不到就在页面上写“尚未确认结束”，服务日志里记着进程编号。',
    default: 10 * SECOND_MS, min: SECOND_MS, max: 2 * MINUTE_MS,
  },
  'accounts.loginSettleMs': {
    group: ACCOUNTS, title: '登录输出静默判定时长', type: 'duration', unit: 'seconds',
    help: 'Claude 登录成功后把令牌印在屏幕上。令牌印在最后一行、后面再没有别的字时，tycho 要等屏幕这么久没有新输出，才认定令牌印完了，再存下来；避免长令牌分几块到达时只存了前半段。网络慢、令牌常被截断时调大。',
    default: 5 * SECOND_MS, min: SECOND_MS, max: MINUTE_MS,
  },
  'accounts.expiryRemindDays': {
    group: ACCOUNTS, title: '凭据到期提前提醒天数', type: 'integer',
    help: '厂商只说 Claude 的长期登录令牌大约一年有效、不给确切日期，所以 tycho 按“令牌存进来的那天 + 一年”估算到期日。离估算的到期日还有这么多天时，自检里出一条提醒，并给你推一条“等你”；已经过了估算日期的会说“可能已经失效”。同一个令牌只推一次，换了令牌重新计。',
    default: 30, min: 1, max: 365,
  },
  'accounts.signInPollMs': {
    group: ACCOUNTS, title: '本机登录进度轮询间隔', type: 'duration', unit: 'seconds',
    help: '在机器页点“登录”后，那台机器上的登录程序在跑的这段时间里，机器每隔这么久来问一次主机，把登录的进度（网址、用户码、成没成功）报上来。调小页面上更快看到用户码，调大机器和主机之间的请求少一些。登录结束后恢复平时的节奏。',
    default: SECOND_MS, min: SECOND_MS, max: 30 * SECOND_MS,
  },
  ...DEFAULT_TIERS,
  'node.pollHoldMs': {
    group: MACHINES, title: '节点长轮询挂起时长', type: 'duration', unit: 'seconds',
    help: '执行节点轮询待派发任务时，服务端最长挂起等待时间。常见中间层（Nginx、云负载均衡）空闲超时为 60 秒，默认已预留余量。调大可降低请求频次但更易被代理掐断。',
    default: 25 * SECOND_MS, min: 5 * SECOND_MS, max: 5 * MINUTE_MS,
  },
  'node.commandTimeoutMs': {
    group: MACHINES, title: '节点命令超时', type: 'duration', unit: 'seconds',
    help: '主机等待节点命令答复的时限。分管启动命令最多等 60 秒。命令仍在主机队列时超时，消息会保留并自动重试；命令可能已送达时，主机继续核实原回合。',
    default: 2 * MINUTE_MS, min: 10 * SECOND_MS, max: 30 * MINUTE_MS,
  },
  'node.joinTtlMs': {
    group: MACHINES, title: '接入申请有效期', type: 'duration', unit: 'minutes',
    help: '在那台机器上运行加入命令后，屏幕上那个六位数和它对应的请求多久内有效。过了这个时间要重新运行加入命令。放行之后，机器还要在这段时间内把令牌取走，否则要重新放行。',
    default: 15 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'node.endedJoinKeepMs': {
    group: MACHINES, title: '已处理接入申请保留时长', type: 'duration', unit: 'hours',
    help: '一条加入请求被放行、拒绝或过期之后，服务还记着它这么久。这段时间里在企业微信卡片上再点按钮，会如实说“已经处理过”或“已经过期”；记不得了就一律说已经过期。只记在内存里，重启就忘。',
    default: DAY_MS, min: HOUR_MS, max: 7 * DAY_MS,
  },
  'node.endedJoinMax': {
    group: MACHINES, title: '已处理接入申请最大条数', type: 'integer',
    help: '和上一项一起用：超过这么多条时，最早的先忘掉。',
    default: 200, min: 10, max: 10_000,
  },
  'node.materialTtlMs': {
    group: MACHINES, title: '接入材料的有效期', type: 'duration', unit: 'minutes',
    help: '任务派生机器时，服务在那一轮启动的时候发给执行者一份一次性接入材料，新机器凭它加入，不需要放行。材料从发出算起这么久内有效，过了就要让下一轮重新拿。实例从创建到起来接入要多久，就调到够用；调小更安全。改了之后，已经发出的材料按发出时的时长。',
    default: 15 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'node.inviteTtlMs': {
    group: MACHINES, title: '接入名额的有效期', type: 'duration', unit: 'hours',
    help: '负责人申请一条接入名额后，这么久内任务开始的轮次才会被发给材料；过了名额就作废，要重新申请。负责人申请时可以指定更短的。已经申请的名额按申请时的时长。',
    default: 2 * HOUR_MS, min: MINUTE_MS, max: 7 * DAY_MS,
  },
  'node.inviteMaxMachines': {
    group: MACHINES, title: '单条接入名额最大机器数', type: 'integer',
    help: '负责人申请接入名额时，一条名额允许登记的机器数不能超过这个数；超过的申请被拒。调大让一个任务一次开更多实例，调小更稳妥。',
    default: 3, min: 1, max: 50,
  },
  'node.gapSlackMs': {
    group: MACHINES, title: '两次询问之间的在线宽限', type: 'duration', unit: 'seconds',
    help: '执行节点两次轮询之间的最大容忍间隔。超过该时长仍未收到下一次轮询即判定节点离线，其上的执行轮次进入失联流程。网络延迟较高或经代理连接时可适当调大。',
    default: 30 * SECOND_MS, min: SECOND_MS, max: 5 * MINUTE_MS,
  },
  'node.outputStoreLimitMb': { group: MACHINES, title: '本机待传输出总预算（MiB）', type: 'integer', help: '只计算机器输出保留根与旧原始输出，不是整机磁盘或内存。下调后保留未处置结果，暂停新预留直到达标。', default: 1024, min: 64, max: 1048576 },
  'node.runOutputLimitMb': { group: MACHINES, title: '每轮原始输出保留量（MiB）', type: 'integer', help: '新轮次冻结的两路原始输出保留预算；超出时保留有界尾段和缺口，不停止执行者。', default: 32, min: 1, max: 1024 },
  'node.resultLimitMb': { group: MACHINES, title: '每轮原生结果上限（MiB）', type: 'integer', help: '每轮冻结的解析状态与结果体积上限。超出后将标记为待核实，请查看执行日志后改用文件交付或调大上限，不自动重做。', default: 16, min: 1, max: 1024 },
  'node.executorRefreshMs': {
    group: MACHINES, title: '节点执行器检测间隔', type: 'duration', unit: 'minutes',
    help: '机器上的客户端隔这么久重新看一次本机装了哪些执行器、什么版本、登录了没有，看完随下一次询问报给服务。机器页上的“测试连接”随时能让它马上看一次。调小更早发现机器上的变化，调大更少打扰机器。客户端在下一次询问时拿到新值。',
    default: 10 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'node.modelListTimeoutMs': {
    group: MACHINES, title: '节点模型列表探测超时', type: 'duration', unit: 'seconds',
    help: '机器上的客户端问执行器“你能用哪些模型”时，这一条命令最多等多久。刚登录完的执行器要上网重新拉厂商的模型列表，比别的探针慢，所以单独给它更长的时限；其余探针（版本、登录）仍是 6 秒。超时时机器页会写明是这一问超时，模型可以手填。客户端在下一次询问时拿到新值。',
    default: 30 * SECOND_MS, min: 5 * SECOND_MS, max: 5 * MINUTE_MS,
  },
  'node.quotaReadTimeoutMs': {
    group: MACHINES, title: '节点本机账号额度探测超时', type: 'duration', unit: 'seconds',
    help: '本机账号的额度只能在对应机器本地探测，此项控制单次探测命令超时。Claude Code 的 `/usage` 在部分机器耗时较长，默认预留 120 秒；探测在后台执行，超时不会阻塞任务派发。',
    default: 2 * MINUTE_MS, min: 10 * SECOND_MS, max: 10 * MINUTE_MS,
  },
  'node.releaseCheckMs': {
    group: MACHINES, title: '节点版本检查间隔', type: 'duration', unit: 'minutes',
    help: '机器上的客户端隔这么久问一次主机：主机跑的是哪一版、有没有这个版本的发布包。发现自己不是那一版时，它会在机器空闲、没有正在跑的轮次和登录时把自己换成那一版，再重新连回来。除这个间隔之外，客户端在启动、被主机以版本不符拒绝、断线重连之后也会马上问一次。调小更快跟上主机的版本，调大少打扰机器。',
    default: 10 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'node.skillsManifestRefreshMs': {
    group: MACHINES, title: '技能清单兜底刷新间隔', type: 'duration', unit: 'minutes',
    help: '正常情况下技能目录通过文件系统监听与账本版本变更自动失效，节点稳态轮询不做全盘扫盘；该项仅作为兜底刷新间隔（防止网络盘或深层软链漏事件），到期后异步重建清单、不阻塞轮询应答。设为 0 则完全依赖变更触发。',
    default: 5 * MINUTE_MS, min: 0, max: DAY_MS,
  },
  'machine.cooldownMs': {
    group: MACHINES, title: '离线节点重试间隔', type: 'duration', unit: 'seconds',
    help: '派发任务时若某节点无响应，在该时长内暂不再向其派发新轮次，已结束执行的清理也按此间隔重试。',
    default: MINUTE_MS, min: 5 * SECOND_MS, max: HOUR_MS,
  },
  'machine.probeFreshMs': {
    group: MACHINES, title: '节点健康检查缓存时长', type: 'duration', unit: 'seconds',
    help: '派发前校验节点在线状态；若节点在该时长内刚刚应答过，则直接复用结果、不再重复探测。',
    default: 30 * SECOND_MS, min: SECOND_MS, max: 10 * MINUTE_MS,
  },
  'machine.sweepMs': {
    group: MACHINES, title: '已结束执行清理间隔', type: 'duration', unit: 'minutes',
    help: '定期巡检各在线节点，清理系统中已结束但机器本地仍残留的执行进程（节点重连时会立即触发一次清理）。',
    default: 10 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'run.timeoutMs': {    group: RUNS, title: '单轮最大执行时长', type: 'duration', unit: 'hours',    help: '单轮执行最长运行时间，超时后自动中断。调大可容忍长任务，调小可更快止损。只对之后新开的执行生效，在跑的那轮按开始时的时限。',
    default: 3 * HOUR_MS, min: MINUTE_MS, max: 7 * DAY_MS,
  },
  'run.modelIdleTimeoutMs': {
    group: RUNS, title: '模型无响应超时', type: 'duration', unit: 'minutes',
    help: '没有运行中的工具调用或子进程、纯等待模型/初始化时，连续这么久没有任何进展就判定卡死并中止；正在跑本地耗时脚本或回测时绝不会触发误杀。填 0 关闭。',
    default: 20 * MINUTE_MS, min: 0, max: 6 * HOUR_MS,
  },
  'run.lostGraceMs': {
    group: RUNS, title: '节点失联判定宽限期', type: 'duration', unit: 'minutes',
    help: '连不上执行机器多久后，判定上面的执行已经不在并接续。调大更不容易误判，调小任务恢复得更快。',
    default: 10 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'run.maxLostContinuations': {
    group: RUNS, title: '失联自动接续上限', type: 'integer',
    help: '同一任务连续这么多轮都丢失，就不再自动接续，停下来等你看；你点“继续”后从零重新计。没有机器接下、根本没启动的轮次不算。调大更省心，调小更早发现机器的问题。',
    default: 3, min: 1, max: 20,
  },
  'quota.restMs': {
    group: RUNS, title: '限流冷却初始时长', type: 'duration', unit: 'minutes',
    help: '一轮执行因额度耗尽或限流结束后，该账号暂停接单这么久再放一轮试探；若执行器明确返回了恢复时刻，以返回时刻为准。冷却期间未钉死账号的任务会自动切到其他可用账号。',
    default: 30 * MINUTE_MS, min: MINUTE_MS, max: 7 * DAY_MS,
  },
  'quota.maxRestMs': {
    group: RUNS, title: '限流冷却最大退避时长', type: 'duration', unit: 'hours',
    help: '冷却后试探再次遇到限流时每次加倍退避，上限为此值；成功跑完一轮后清零重计。',
    default: 6 * HOUR_MS, min: MINUTE_MS, max: 7 * DAY_MS,
  },
  'quota.warnPercent': {
    group: RUNS, title: '低余量自动切流阈值', type: 'integer',
    help: '调度按活跃订阅窗口的已用百分比判断。默认值 85 表示已用 ≥85%，对应界面剩余 ≤15%，此时优先选择余量充足的登录。界面剩余 0% 对应内部值 100，仅在用完时切流。',
    default: 85, min: 1, max: 100,
  },
  'dispatch.maxRunsPerMachine': {
    group: RUNS, title: '单机最大并行会话数', type: 'integer',
    empty: '不限',
    help: '限制单台执行机器同时运行的最大并行会话数，避免多账号并发把低配机器 CPU/内存打满。填 0 表示不限制，改完在下一个调度周期立即生效。',
    default: 0, min: 0, max: 64,
  },
  'config.agentAutoApply': {
    group: RUNS, title: '允许 Tycho 自动应用安全调优', type: 'boolean',
    help: '开启后，负责人调用配置调优工具调整派发优先级、切流阈值、并行会话数等低风险运行参数时自动生效并记录审计日志（可一键回滚）；关闭时一律生成待审批提案，由主人确认后才生效。高风险安全项（凭据、权限、端口、删智能体）永远禁止自动修改。',
    default: false,
  },
  'quota.readStaleMs': {
    group: ACCOUNTS, title: '额度缓存有效期', type: 'duration', unit: 'minutes',
    help: '账号的剩余额度平时是 tycho 用这个账号时顺手记下的，账号闲着或在 tycho 以外用掉的就看不到。打开“用量”页时，读数比这个旧的账号会在主机上跑一次最小的请求去问一次，会用掉一点点额度，用掉的也记在用量里。填 0 就只在你点“刷新”时才问。',
    default: 10 * MINUTE_MS, min: 0, max: DAY_MS,
  },
  'quota.readTimeoutMs': {
    group: ACCOUNTS, title: '额度探测超时', type: 'duration', unit: 'seconds',
    help: '去问账号额度的那一次请求最多等这么久，过了就停下，页面上写“没有答复”，读数留着上一次的。',
    default: MINUTE_MS, min: 10 * SECOND_MS, max: 10 * MINUTE_MS,
  },
  'dispatch.frontLead': {
    group: RUNS, title: '（旧线性模式）首号领先轮次上限', type: 'integer',
    help: '仅在未启用 P1 / P2 优先级的旧线性派发模式下生效：排在前面的账号可比后面多跑这么多轮。配置 P1 / P2 优先级后由负载均衡策略接管。',
    default: 100, min: 1, max: 1000,
  },
  ...DISPATCH_ORDER,
  [DISPATCH_PRESETS_KEY]: {
    // Advanced, not internal: an ordinary settings row in the console, and the value the chat
    // page's dispatch intent reads through the same `GET /api/settings`.
    group: RUNS, title: '派发预设', type: 'presets', visibility: 'advanced',
    help: '按名字登记的一组派发档位与偏好执行器：负责人调用 create_task 时只写 preset 名，就按这里的映射展开 tier 与 prefer_executor；同一次调用里显式传的 tier 或 prefer_executor 覆盖预设对应的字段。默认一条都没有，名字报错时会列出已配置的那些。',
    default: {},
  },
  'router.turnTimeoutMs': {
    group: ROUTER, title: '负责人单回合时限', type: 'duration', unit: 'minutes',
    help: '负责人处理一条消息最多多久，到时会被打断；从负责人进程就绪、拿到这条消息起算，它启动的时间不算在内。调大能容下慢回合，调小能更快腾出队列。从下一回合起生效，正在处理的那一回合按它开始时的时限。',
    default: 30 * MINUTE_MS, min: MINUTE_MS, max: 6 * HOUR_MS,
  },
  'router.startTimeoutMs': {
    group: ROUTER, title: '负责人启动超时', type: 'duration', unit: 'seconds',
    help: '拉起负责人进程之后，等它报告准备好最多这么久；超时就结束这个进程，手上这条消息标为待核实，不自动重投（下一条消息来时再起）。执行器启动慢时调大。下一次拉起时生效。',
    default: 20 * SECOND_MS, min: 5 * SECOND_MS, max: 5 * MINUTE_MS,
  },
  'router.interruptGraceMs': {
    group: ROUTER, title: '打断后等待收尾时长', type: 'duration', unit: 'seconds',
    help: '打断负责人的一个回合（你点“打断”或回合超时）之后，等它自己收尾最多这么久；还没结束就结束它的整个进程。调大给它更多时间收好，调小更快腾出来。下一次打断时生效。',
    default: 15 * SECOND_MS, min: SECOND_MS, max: 5 * MINUTE_MS,
  },
  'router.idleMs': {
    group: ROUTER, title: '负责人空闲退出时长', type: 'duration', unit: 'minutes',
    help: '每个智能体的负责人进程没有消息要处理超过这么久就退出，下一条消息来了再接着这一段对话起来。调小省内存，调大少些重新起进程的等待。从下一回合结束起生效。',
    default: 30 * MINUTE_MS, min: MINUTE_MS, max: 24 * HOUR_MS,
  },
  'router.contextTokens': {
    group: ROUTER, title: '负责人上下文轮换阈值', type: 'integer',
    help: '智能体负责人的对话上下文达到该 token 上限时，将在下一条消息前自动开启新上下文并从系统记录重建状态（未结束任务、待答问题、未闭合要求均保留），对主人表现为连续对话。填 0 表示不自动轮换。从下一条消息起生效。',
    default: 0, min: 0, max: 1_000_000,
  },
  'router.materialKb': {
    group: ROUTER, title: '负责人恢复摘要上限', type: 'integer',
    help: '智能体负责人切换新上下文时注入的重建摘要上限（含常驻方法、未结束任务、待答问题与未闭合要求）。超出部分不丢失，摘要中会标明按需读取方式。从下次轮换起生效。',
    default: 64, min: 8, max: 1024,
  },
  'site.outputLimitKb': {
    group: RUNS, title: '单步工具输出保留上限', type: 'integer',
    help: '执行日志中每次工具调用的输出（含参数、报错与改动）最多保留的 KB 数，超出部分保留首尾并注明省略字节数，不影响机器上的原始日志。',
    default: 16, min: 1, max: 1024,
  },
  'site.diagnosticEvents': {
    group: RUNS, title: '单轮诊断事件保留上限', type: 'integer',
    help: '每轮主机诊断最多保留的最近事件条数，与诊断容量上限同时生效，先触及哪项即裁剪更早的事件，不影响任务回执、摘要与状态记录。',
    default: 5000, min: 10, max: 25_000,
  },
  'site.diagnosticLimitKb': {
    group: RUNS, title: '每轮主机诊断容量上限', type: 'integer',
    help: '每轮主机诊断内容合计保留上限（KiB），与事件条数上限同时生效；超出时裁剪较早内容并标明缺口，不影响任务回执与摘要。',
    default: 1024, min: 4, max: 8192,
  },
  'artifacts.fileLimitMb': {
    group: RUNS, title: '单个产物文件大小上限', type: 'integer',
    help: '一轮执行结束后，服务把执行者留下的非代码产物（发布包、报告这些；代码不回来，靠执行器自己推分支、开 PR，或者本来就在那个文件夹里）从机器上取回来。单个文件超过这么多 MB 就不取，任务页上会写明是哪个文件太大。取回时整个文件先放在内存里，调大要留够内存。下一次取回起生效。',
    default: 64, min: 1, max: 4096,
  },
  'artifacts.totalLimitMb': {
    group: RUNS, title: '单轮产物总大小上限', type: 'integer',
    help: '一轮的产物加起来最多取回这么多 MB。按顺序取，哪个文件放进来会超过总量就跳过它、在任务页上写明，后面更小、还放得下的照取。比单个文件的上限还小时，它也就是单个文件的上限。下一次取回起生效。',
    default: 256, min: 1, max: 16_384,
  },
  'wiki.briefLimitKb': {
    group: KNOWLEDGE, title: '每轮说明里的 Wiki 上限', type: 'integer',
    help: '每轮说明中 Wiki 页面与目录技能共用的 UTF-8 字节预算：Wiki 先拟到整个预算，技能段用剩下的。超限时 Tycho 先把较长的常驻页或常驻技能收进目录，再截断说明，继续派发。',
    default: 24, min: 1, max: 1024,
  },
  'wiki.snapshotLimitKb': {
    group: KNOWLEDGE, title: '每轮快照里的 Wiki 上限', type: 'integer',
    help: '每轮快照中 Wiki 页面文件与目录技能正文文件共用的总预算（KiB）。超限时 Tycho 截断或省略放不下的正文，保留引用与提交号并继续派发。',
    default: 512, min: 1, max: 65_536,
  },
  'wiki.entryLimitKb': {
    group: KNOWLEDGE, title: '单个 Wiki 页面正文上限', type: 'integer',
    help: '单个 Wiki 页面或单份目录技能正文的上限（KiB）。超限的写入会被拒绝。已发布正文超过当前预算时，Tycho 在本轮副本中标明截断并继续派发。',
    default: 32, min: 1, max: 1024,
  },
  'wiki.patrolIntervalMs': {
    group: KNOWLEDGE, title: '领域 Wiki 自动巡检周期', type: 'duration', unit: 'hours',
    help: 'Host 后台隔多久对全部已接入的领域 Wiki 做一次全局体检（拉取远端最新提交并检查断链、过期复核期限、冲突页与规则对账），不绑定具体智能体、不消耗模型额度。填 0 关闭自动巡检。改完下一分钟生效。',
    default: 6 * HOUR_MS, min: 0, max: 7 * DAY_MS,
  },
  'wiki.patrolSyncRemote': {
    group: KNOWLEDGE, title: 'Wiki 自动巡检时同步远端仓库', type: 'boolean',
    help: '开启后，Host 定期巡检前会自动对配置了 GitHub / 远端地址的 Wiki 执行拉取与增量索引；关闭则仅对本地已有快照运行健康检查。',
    default: true,
  },
  'wiki.consolidationEnabled': {
    group: KNOWLEDGE, title: '允许 Host 自动整理 Wiki', type: 'boolean',
    help: '开启后，维护时钟、上下文重建和线程归档可以把有账本证据的结论提交到项目房间。关闭后暂停这三种写入，项目仍可通过对话或定时任务按自己的沉淀规范写入。',
    default: false,
  },
  'wiki.consolidationIntervalMs': {
    group: KNOWLEDGE, title: '领域 Wiki 自动整理周期', type: 'duration', unit: 'hours',
    help: 'Host 维护时钟按作用域与可写知识库限量扫描已采纳结论与决策并写入智能体房间的周期。填 0 关闭定时整理；单线程重建与归档整理仍按各自边界触发。',
    default: 24 * HOUR_MS, min: 0, max: 7 * DAY_MS,
  },
  'wiki.consolidationBatchLimit': {
    group: KNOWLEDGE, title: '单次 Wiki 整理扫描上限', type: 'integer',
    help: '维护时钟单次按作用域与知识库扫描账本原件的最大条数，仅在整页结果全部确定后才推进游标。',
    default: 50, min: 1, max: 500,
  },
  'wecom.botId': {
    group: IM, title: '机器人 Bot ID', type: 'text', empty: '不启用企业微信',
    help: '企业微信智能机器人的 Bot ID。填上就启用，清空就停用。启用前先填好 Secret 和接收人。改完马上按新值重连。',
    default: '',
  },
  'wecom.owner': {
    group: IM, title: '接收人', type: 'text', empty: '没有填',
    help: '通知发给谁、谁能在企业微信里指挥：你的企业微信账号（userid）。首次启用时它会被加进企微的白名单；以后改它，白名单里旧的那个会换成新的。',
    default: '',
  },
  'wecom.url': {
    group: IM, title: '网关地址', type: 'url', schemes: ['ws', 'wss'], empty: '官方网关',
    help: '企业微信长连接的地址。留空用官方网关，一般不用改。改完马上按新值重连。',
    default: '',
  },
  'im.wecom.chat': {
    group: IM, title: '企业微信 · 智能体对话', type: 'boolean',
    help: '允许通过企业微信与智能体负责人对话、下达任务和在群聊中触发。关闭后企业微信不再接管智能体对话消息（已开启登录放行时仍可发“登录”）。',
    default: true,
  },
  'im.wecom.notify': {
    group: IM, title: '企业微信 · 主动通知', type: 'boolean',
    help: '允许将待验收、等你决定、失败提醒、每日简报和群播报等主动通知发往企业微信。',
    default: true,
  },
  'im.wecom.approveLogin': {
    group: IM, title: '企业微信 · 放行控制台登录', type: 'boolean',
    help: '允许在企业微信私聊中发送“登录”或“登录 <验证码>”来放行控制台登录。',
    default: true,
  },
  'im.weixin.chat': {
    group: IM, title: '微信 · 智能体对话', type: 'boolean',
    help: '允许通过微信私聊与智能体负责人对话和下达任务。关闭后微信不再接管智能体对话消息（已开启登录放行时仍可发“登录”）。',
    default: true,
  },
  'im.weixin.notify': {
    group: IM, title: '微信 · 主动通知', type: 'boolean',
    help: '允许将待验收、等你决定、失败提醒、每日简报和群播报等主动通知发往微信。默认关闭，避免在微信里产生过多打扰。',
    default: false,
  },
  'im.weixin.approveLogin': {
    group: IM, title: '微信 · 放行控制台登录', type: 'boolean',
    help: '允许在微信私聊中发送“登录”或“登录 <验证码>”来放行控制台登录。',
    default: true,
  },
  'outbox.giveUpAfterMs': {
    group: NOTICES, title: '通知失败放弃时限', type: 'duration', unit: 'hours', visibility: 'internal',
    help: '一条通知从第一次发送失败起，重试多久后放弃。调大能熬过更长的断网，调小能让过时的通知早点作罢。正在重试的通知，下一次发送失败时按新值判断。',
    default: HOUR_MS, min: MINUTE_MS, max: 7 * DAY_MS,
  },
  'outbox.retryFirstMs': {
    group: NOTICES, title: '通知首次重试延迟', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '一条通知发送失败后，隔这么久再发一次；之后每失败一次，间隔翻一倍，直到下一项的上限。调小重试得更勤，调大更少去敲一个连不上的通道。下一次发送失败时按新值算。',
    default: 2 * SECOND_MS, min: SECOND_MS, max: 10 * MINUTE_MS,
  },
  'outbox.retryMaxMs': {
    group: NOTICES, title: '通知最大重试间隔', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '通知重试的间隔一直翻倍，翻到这么长就不再变长。断网恢复后，最晚隔这么久通知就能发出去。比上一项还短时，按上一项。下一次发送失败时按新值算。',
    default: MINUTE_MS, min: SECOND_MS, max: HOUR_MS,
  },
  // What reaches the owner on WeCom without being asked (docs/design/project-sessions.md §2.1).
  'push.remindMs': {
    group: NOTICES, title: '待办事项重复提醒间隔', type: 'duration', unit: 'minutes',
    help: '待答问题、阻塞待处理的任务或失效账号，在首次推送后若未处理，每隔该时长再次提醒一次；处理完成后停止提醒。',
    default: HOUR_MS, min: 5 * MINUTE_MS, max: 7 * DAY_MS,
  },
  'push.remindMax': {
    group: NOTICES, title: '单条待办最大提醒次数', type: 'integer',
    help: '第一次推送之外，同一件事最多再提醒几次。填 0 就只推一次、不再提醒。',
    default: 3, min: 0, max: 20,
  },
  'push.resultWindowMs': {
    group: NOTICES, title: '智能体成果通知合并窗口', type: 'duration', unit: 'minutes',
    help: '一项工作完成等验收、已合入、已上线这类成果，第一条马上推；之后这么久之内同一智能体的成果攒起来合成一条推。填 0 就每条各推各的。',
    default: 10 * MINUTE_MS, min: 0, max: DAY_MS,
  },
  'push.daily': {
    group: NOTICES, title: '每日简报', type: 'boolean',
    help: '每天在下一项的时刻推一条简报，按智能体列等你的、完成的、在跑的、卡住的。只列有变化的智能体，全都没变化就不发。',
    default: true,
  },
  'push.dailyAt': {
    group: NOTICES, title: '每日简报发送时间', type: 'clock',
    help: '本机时间，24 小时制。服务在这个时刻没在运行，下次启动后补发一次。',
    default: '09:00',
  },
  // ---- Logical notification routing & quiet-hours tunables (Wave 2D/2E-8) ----
  'push.quietHoursEnabled': {
    group: NOTICES, title: '启用夜间免打扰窗口', type: 'boolean', visibility: 'standard',
    help: '开启后，免打扰时段内的非紧急中断通知降级进入汇总批次，窗口结束后统一发送；默认关闭。',
    default: false,
  },
  'push.quietHoursStart': {
    group: NOTICES, title: '免打扰开始时间', type: 'clock', visibility: 'standard',
    help: '24 小时制 HH:MM（含起点），按显式 UTC 偏移换算本地分钟；开始时间大于结束时间表示跨午夜，与结束时间相同表示空窗口。',
    default: '23:00',
  },
  'push.quietHoursEnd': {
    group: NOTICES, title: '免打扰结束时间', type: 'clock', visibility: 'standard',
    help: '24 小时制 HH:MM（不含终点），到达该时刻即恢复即时中断并放行积压汇总。',
    default: '08:00',
  },
  'push.quietHoursUtcOffsetMinutes': {
    group: NOTICES, title: '免打扰本地时区偏移（分钟）', type: 'integer', visibility: 'standard',
    help: '相对 UTC 的显式东偏分钟数（如北京时间填 480，UTC 填 0），用于免打扰窗口换算，不隐式读取宿主机时区。',
    default: 0, min: -1440, max: 1440,
  },
  'push.quietHoursAllowUrgentBypass': {
    group: NOTICES, title: '允许紧急通知穿越免打扰窗口', type: 'boolean', visibility: 'standard',
    help: '仅当本策略开启且事件自身显式声明 urgent 为真时，中断通知才允许在免打扰时段即时送出；默认关闭。',
    default: false,
  },
  'push.digestWindowMs': {
    group: NOTICES, title: '汇总通知合并窗口', type: 'duration', unit: 'minutes', visibility: 'standard',
    help: '非即时汇总类通知在出站批次提交前的合并等待时长；填 0 表示在下一个推送扫描周期立即成批。',
    default: 10 * MINUTE_MS, min: 0, max: DAY_MS,
  },
  'triggers.graceMs': {
    group: TRIGGERS, title: '定时触发容差窗口', type: 'duration', unit: 'seconds',
    help: '定时触发器的时刻到了之后，服务在这段时间内受理就算准时；过了这段时间才受理（比如服务停着、电脑时钟往前跳了），就按触发器的“错过怎么办”处理。调大容得下更慢的扫描，调小更早把迟到当作错过。',
    default: 5 * MINUTE_MS, min: 10 * SECOND_MS, max: DAY_MS,
  },
  'triggers.minIntervalMs': {
    group: TRIGGERS, title: '定时触发器的最小间隔', type: 'duration', unit: 'minutes',
    help: '固定间隔和 cron 两次触发之间至少隔这么久，更密的规则建不了也改不成。每次触发都会唤醒一次智能体负责人，调小会更费额度。只管之后新建和修改的规则。',
    default: 5 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'triggers.dedupeKeepMs': {
    group: TRIGGERS, title: '事件去重保留时长', type: 'duration', unit: 'hours',
    help: '一次触发或入站事件受理之后，同一个触发器或来源的同一个事件编号在这么久内再来，按同一件事回答（内容一样回原来的凭证，不一样就拒收），不会再投一次。从第一次受理算起，重试不续期；过了这么久再来就算新的一次。',
    default: 7 * DAY_MS, min: HOUR_MS, max: 90 * DAY_MS,
  },
  'triggers.queueMax': {
    group: TRIGGERS, title: '单智能体触发队列上限', type: 'integer',
    help: '一个智能体里还没被负责人取走的触发消息（一次性的触发、入站来源投来的事件、内部事件）最多这么多条，满了新来的就拒收、计数（入站请求回 429，调用方可以稍后用同一个事件编号重试）。主人的消息和服务自己的通知不算在里面。周期性的触发器靠合并，每个最多排一条，也不算在里面。',
    default: 20, min: 1, max: 1000,
  },
  'triggers.perTriggerPerMinute': {
    group: TRIGGERS, title: '单触发器/来源每分钟限流', type: 'integer',
    help: '同一个触发器或入站来源一分钟内受理的次数到了这个数，再来的就拒收、计数，不唤醒负责人。',
    default: 10, min: 1, max: 1000,
  },
  'triggers.perMinute': {
    group: TRIGGERS, title: '全局触发器/来源每分钟限流', type: 'integer',
    help: '所有触发器与入站来源加起来一分钟内受理的次数上限，防止一阵风暴把负责人和额度拖垮。',
    default: 60, min: 1, max: 10_000,
  },
  'triggers.dataLimitKb': {
    group: TRIGGERS, title: '一次触发或入站事件的数据上限', type: 'integer',
    help: '一次触发或入站事件带的数据（作为资料附在消息里）最多多大，单位 KiB；超过的拒收、计数。',
    default: 16, min: 1, max: 1024,
  },
  'triggers.inboundSkewMs': {
    group: INBOUND, title: '入站签名时钟偏差容差', type: 'duration', unit: 'seconds',
    help: 'tycho-v1 来源的请求里的签名时间和这台电脑的时钟最多差这么多，过旧或超前都拒收。GitHub 来源不签时间，只看事件编号去重。调大能容忍时钟不准的调用方，调小让截下来的旧请求更早作废。改完马上生效。',
    default: 5 * MINUTE_MS, min: 30 * SECOND_MS, max: HOUR_MS,
  },
  'triggers.inboundRotateMs': {
    group: INBOUND, title: '入站轮换旧密钥宽限期', type: 'duration', unit: 'hours',
    help: '在控制台给入站来源换密钥后，旧密钥在这么久内仍然能验过签名，留给调用方换上新密钥；到点就作废，服务重启不会延长。填 0 就换了立即作废。只管之后的更换，已经在过渡的旧密钥按换的时候定下的时刻作废。',
    default: DAY_MS, min: 0, max: 30 * DAY_MS,
  },
  'triggers.problemAfter': {
    group: TRIGGERS, title: '连续异常告警阈值', type: 'integer',
    help: '一个触发器或入站来源连续这么多次因为同一种原因收不下（签名验不过、智能体里待处理的触发消息满了）或者规则算不出来，就算它出了问题，推一次“等你处理”，之后按提醒的设置合并提醒；中间有一次收下了就重新数。',
    default: 5, min: 1, max: 1000,
  },
  'triggers.problemAlertWindowMs': {
    group: TRIGGERS, title: '签名异常告警冷却时长', type: 'duration', unit: 'hours',
    help: '同一个入站来源“签名一直验不过”推给你之后，这么久之内再出同样的问题不再推，只在页面上显示，已推的那条按提醒的设置提醒。没有密钥的人也能制造这种失败，调大能挡住借此反复打扰你；中间正常收下的请求不会让它重新推。改完马上生效。',
    default: DAY_MS, min: 10 * MINUTE_MS, max: 7 * DAY_MS,
  },
  'login.linkTtlMs': {
    group: LOGIN, title: '登录链接有效期', type: 'duration', unit: 'minutes',
    help: '新发出的登录链接多久内能用。调大更方便，调小更安全。已发出的链接按发出时的有效期。',
    default: 10 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'login.sessionDays': {
    group: LOGIN, title: '登录保持天数', type: 'integer',
    help: '登录一次能保持多少天。调小后，超过新天数的已有登录立即失效。调大后，已有登录的浏览器仍按当初的天数清掉 Cookie。',
    default: 30, min: 1, max: 365,
  },
  'login.temporarySessionMs': {
    group: LOGIN, title: '临时放行有效时长', type: 'duration', unit: 'hours',
    help: '临时放行的新设备能保持多久。改后新放行的设备按新值，已经放行的设备到期时间不变；登录保持天数调小也会让超过新天数的设备立即退出。',
    default: 12 * HOUR_MS, min: HOUR_MS, max: 7 * DAY_MS,
  },
  'login.failWindowMs': {
    group: LOGIN, title: '登录失败限流窗口', type: 'duration', unit: 'seconds',
    help: '经远程网关进入的外部登录：无效登录链接或新设备申请按该时间窗统计失败次数，达到上限后暂时限流并在窗口结束后自动恢复；有效登录链接不受影响。保存后立即生效。',
    default: MINUTE_MS, min: 10 * SECOND_MS, max: HOUR_MS,
  },
  'login.failsPerSource': {
    group: LOGIN, title: '单来源最大失败次数', type: 'integer',
    help: '上一项那段时间里，同一个来源最多这么多次，再多就暂时不回答它。调大对手滑更宽容，调小更难被人反复试。改完马上生效。',
    default: 10, min: 1, max: 1000,
  },
  'login.failsTotal': {
    group: LOGIN, title: '全局最大失败次数', type: 'integer',
    help: '同一段时间里，所有来源加起来最多这么多次，再多就对谁都暂时不回答，防的是换着来源试。改完马上生效。',
    default: 60, min: 1, max: 10_000,
  },
  'release.healthWindowMs': {
    group: RELEASE, title: '上线后观察时长', type: 'duration', unit: 'seconds',
    help: '切换新版本后的健康观察时长：服务须保持同一进程稳定响应，中途崩溃重启则判定未通过。设为 0 则跳过观察；远程网关、外部机器或未配置通道异常不计入失败。',
    default: 10 * SECOND_MS, min: 0, max: 10 * MINUTE_MS,
  },
  'release.recoveryWaitMs': {
    group: RELEASE, title: '启动状态核对等待时长', type: 'duration', unit: 'seconds',
    help: '新版本启动后会先向各节点核对运行状态，再恢复任务派发。达到该时长仍未全部返回时视为启动通过，后台继续完成核对后再恢复派发。',
    default: 2 * MINUTE_MS, min: 0, max: 30 * MINUTE_MS,
  },
  'release.drainTimeoutMs': {
    group: RELEASE, title: '上线前负责人收尾超时', type: 'duration', unit: 'minutes',
    help: '升级重启服务前等待负责人完成当前回合的最大时长；超时后直接停止，未完工作留待重启后核对恢复。设为 0 表示不等待。',
    default: 5 * MINUTE_MS, min: 0, max: 30 * MINUTE_MS,
  },
  'host.updateCheckIntervalMs': {
    group: RELEASE, title: '主机更新检查间隔', type: 'duration', unit: 'hours',
    help: '主机定期向 GitHub Releases 查询最新的稳定服务器发行版（仅提示与校验，未经主人在控制台确认绝不自动升级）。填 0 关闭自动检查，仍可在设置页手动检查更新。',
    default: 6 * HOUR_MS, min: 0, max: 7 * DAY_MS,
  },
  'http.port': {
    group: SERVICE, title: '端口', type: 'port', restart: true,
    help: '控制台和接口监听的端口。',
    default: 8787,
  },
  'http.host': {
    group: SERVICE, title: '监听地址', type: 'choice', choices: [LOOPBACK, WILDCARD], restart: true,
    help: '127.0.0.1 只有这台电脑自己能打开控制台；0.0.0.0 让局域网或组网里的手机、别的电脑也能打开。',
    default: LOOPBACK,
  },
  'http.reverseProxyPort': {
    group: SERVICE, title: '反向代理入口端口', type: 'integer', restart: true,
    help: '只在 127.0.0.1 开设对外入口，供本机 HTTPS 反代转发。填 0 关闭。请填好 HTTPS 对外地址，并让反代覆盖 X-Forwarded-For。改动后重启生效。',
    default: 0, min: 0, max: MAX_PORT,
  },
  'http.publicUrl': {
    group: SERVICE, title: '对外地址', type: 'url', schemes: ['http', 'https'], originOnly: true, empty: '只在这台电脑上用',
    help: '手机和其他设备访问控制台的对外地址（如 http://10.0.0.5:8787；启用远程网关时填网关的 https 地址）。登录链接与通知链接均基于此地址生成，仅填到域名与端口为止。保存后立即生效。',
    default: '',
  },
  'gateway.ssh': {
    group: GATEWAY, title: '网关机器', type: 'text', empty: '不启用远程网关',
    help: '一台公网可达且受控的中转机器，格式为 用户名@地址（非 22 端口写 用户名@地址:端口）。填写后主机将自动维护反向 SSH 隧道转发外部请求；清空即停用。启用前请确保服务用户可免密 SSH 登录，并将“对外地址”设为网关的 https 地址。保存后立即重连。',
    default: '',
  },
  'gateway.wss': {
    group: GATEWAY, title: '网关 443 WebSocket 通道', type: 'url', schemes: ['wss', 'ws'], empty: '关闭：直连 SSH 端口',
    help: '当本机网络或代理封锁 TCP 22 端口时，填写网关机器 Nginx 443 转发至 sshd 的 WebSocket 地址（如 wss://gw.example.com/_gateway），经 443 传输 SSH 并完整保留密钥与端口限制。留空则直连网关机器 SSH 端口。保存后立即重连。',
    default: '',
  },
  'gateway.keyFile': {
    group: GATEWAY, title: '网关 SSH 私钥', type: 'file', empty: '用运行服务的这个用户自己的 SSH 配置和密钥',
    help: '连接网关机器使用的 SSH 私钥路径。留空则沿用服务运行用户的默认 SSH 配置与密钥。保存后立即重连。',
    default: '',
  },
  'gateway.remotePort': {
    group: GATEWAY, title: '网关远端端口', type: 'port',
    help: '网关机器上接收隧道转发的端口（仅绑定在网关 127.0.0.1），供网关反向代理转发请求。保存后立即重连。',
    default: 18787,
  },
  'gateway.localPort': {
    group: GATEWAY, title: '对外入口的端口', type: 'port',
    help: '主机本地专门承接远程网关转发请求的端口（仅绑定 127.0.0.1，启用远程网关时监听）。仅开放控制台页面与鉴权接口，不暴露纯本机管理接口。保存后立即生效。',
    default: 8788,
  },
  'backup.dir': {
    group: BACKUP, title: '备份目录', type: 'directory', empty: '不自动备份',
    help: '每日备份放到哪个目录，最好在另一块盘上。留空表示不自动备份。',
    default: '',
  },
  'backup.at': {
    group: BACKUP, title: '每日备份时间', type: 'clock',
    help: '本机时间，24 小时制。选一个不忙的时候。',
    default: '03:30',
  },
  'backup.keepDays': {
    group: BACKUP, title: '备份保留天数', type: 'integer',
    help: '超过这么多天的备份会被删掉，最新的一份总是留着。调大更占盘。下一次备份时按新值清理。',
    default: 14, min: 1, max: 3650,
  },
  'retention.endedDays': {
    group: RETENTION, title: '已结束任务保留天数', type: 'integer',
    help: '机器代码副本与主机已登记产物按任务结束时间清理，诊断正文按轮次结束时间清理；到期后无法补读诊断正文，但核心任务、回执、摘要与状态记录持续保留。',
    default: 7, min: 1, max: 3650,
  },
  'retention.poolHistoryDays': {
    group: RETENTION, title: '历史算力池节点保留天数', type: 'integer',
    help: '已经退役、替换、确认销毁或随算力池一起删掉的池节点，其登记行在这么多天后清理掉；同一期限也清理算力池里已结束的操作与确认销毁的实例台账。手动接入的常驻机器、还有未收口任务或待核实轮次的节点一律不清理。设为 0 表示不自动清理。',
    default: 3, min: 0, max: 3650,
  },
  // ---- Phase 0 & Domain Leads: user-tunable advanced policy settings ----
  'thread.routerPinLimit': {
    group: ROUTER, title: '负责人置顶线程上限', type: 'integer', visibility: 'advanced',
    help: '总负责人直管和每个分管分别计数。达到上限后，负责人须先取消一个置顶。主人仍可在控制台置顶。',
    default: 5, min: 0, max: 100,
  },
  'thread.warmTtlHours': {
    group: RUNS, title: '线程暖窗口时长（小时）', type: 'integer', visibility: 'advanced',
    help: '任务完成后保留可续接热会话的默认时长（小时）；超时后自动归档（已置顶线程除外）。修改后立即生效。',
    default: 36, min: 1, max: 720,
  },
  'decision.defaultTimeoutMinutes': {
    group: ROUTER, title: '决策默认自动推进时长（分钟）', type: 'integer', visibility: 'advanced',
    help: '负责人或分管负责人发起 default_timeout 决策且未显式指定超时分钟数时的默认倒计时。对之后新发起的决策生效。',
    default: 30, min: 5, max: 720,
  },
  'lead.dormantAfterDays': {
    group: ROUTER, title: '分管负责人默认休眠天数', type: 'integer', visibility: 'advanced',
    help: '活跃的分管负责人超过这么多天无新消息或任务活动且无未结案任务时，自动转为休眠状态（置顶分管除外）。下一次巡检生效。',
    default: 14, min: 1, max: 365,
  },
  // ---- Phase 0 internal engineering & policy settings (CLI / ops API only; never rendered in Console UI) ----
  'lead.softMaxActive': {
    group: ROUTER, title: '单智能体活跃分管负责人软上限', type: 'integer', visibility: 'internal',
    help: '历史配置兼容项。主人在项目设置中显式创建分管。',
    default: 5, min: 1, max: 50,
  },
  'context.receiptSummaryMaxChars': {
    group: ROUTER, title: '回执摘要注入上限（字符）', type: 'integer', visibility: 'internal',
    help: 'Worker 结算唤醒负责人或分管负责人时，内部回执摘要正文的最大字符数；超出部分自动截断并附带完整报告读取指针。',
    default: 1200, min: 200, max: 20_000,
  },
  'context.leadSummaryMaxChars': {
    group: ROUTER, title: '分管回执摘要上限（字符）', type: 'integer', visibility: 'internal',
    help: '分管负责人向智能体总负责人汇报里程碑或阻塞时，回执正文的最大字符数；超出部分自动截断并附带详情查询指引。',
    default: 1200, min: 200, max: 20_000,
  },
  'router.openRequestsPage': {
    group: ROUTER, title: '未闭合请求单页条数', type: 'integer', visibility: 'internal',
    help: 'list_open_requests / list_unverified_requests 及恢复材料单页读取的主人请求条数。',
    default: 50, min: 5, max: 500,
  },
  'router.materialRecentResumableLimit': {
    group: ROUTER, title: '恢复摘要近期可续接线程上限', type: 'integer', visibility: 'internal',
    help: '负责人新上下文恢复摘要中近期可续接线程的条数。优先列出所有置顶线程，再用普通线程补足。设为 0 关闭该段，正文仍受总字节预算限制。',
    default: 8, min: 0, max: 100,
  },
  'router.internalEventsPerTurnMax': {
    group: ROUTER, title: '单回合合并内部事件上限', type: 'integer', visibility: 'internal',
    help: '同一会话作用域连续排队的多条内部事件在单回合内最多合并交付的条数。',
    default: 10, min: 1, max: 100,
  },
  'router.controlTimeoutMs': {
    group: ROUTER, title: '负责人控制请求超时', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '向负责人进程发送内部控制指令后等待确认的超时时长。',
    default: 10 * SECOND_MS, min: SECOND_MS, max: 5 * MINUTE_MS,
  },
  'router.toolDrainMs': {
    group: ROUTER, title: '负责人工具调用收尾超时', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '负责人回合结束前等待在途工具调用落账收尾的最大时长。',
    default: 10 * SECOND_MS, min: SECOND_MS, max: 5 * MINUTE_MS,
  },
  'router.stopGraceMs': {
    group: ROUTER, title: '负责人停机收尾宽限时长', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '服务停止时等待各负责人驱动进程清理退出的宽限时长。',
    default: 3 * SECOND_MS, min: SECOND_MS, max: MINUTE_MS,
  },
  'wiki.catalogTriggerMaxChars': {
    group: KNOWLEDGE, title: 'Wiki 目录说明截断长度', type: 'integer', visibility: 'internal',
    help: '按需 Wiki 页面目录行中说明文字的最大字符数。',
    default: 120, min: 40, max: 1000,
  },
  'retention.ephemeralFileDays': {
    group: RETENTION, title: '临时智能体文件保留天数', type: 'integer', visibility: 'internal',
    help: '聊天草稿与对话附件、Worker 验收截图及普通过程文档的保留天数，从上传、更新或最近绑定消息起算。固定为智能体文件后长期保留。',
    default: 7, min: 1, max: 365,
  },
  'review.maxTotalKb': {
    group: RUNS, title: '审阅随轮文件总大小上限（KiB）', type: 'integer', visibility: 'internal',
    help: '自动随审阅轮次快照交付的登记文本文件合计大小上限（KiB）。',
    default: 512, min: 32, max: 16_384,
  },
  'review.maxFiles': {
    group: RUNS, title: '审阅随轮文件数量上限', type: 'integer', visibility: 'internal',
    help: '自动随审阅轮次快照交付的登记文件数量上限。',
    default: 64, min: 1, max: 500,
  },
  'dispatch.maxProjectFiles': {
    group: RUNS, title: '单任务附带智能体文件数上限', type: 'integer', visibility: 'internal',
    help: '创建或续接任务时最多允许随快照附带的智能体文件个数。',
    default: 20, min: 1, max: 200,
  },
  'dispatch.maxProjectFilesMb': {
    group: RUNS, title: '单任务附带智能体文件总大小上限（MiB）', type: 'integer', visibility: 'internal',
    help: '创建或续接任务时随快照附带的智能体文件总大小上限（MiB）。',
    default: 10, min: 1, max: 512,
  },
  'node.retireRetryMs': {
    group: MACHINES, title: '临时节点退役重试间隔', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '任务派生临时机器在收到退出指令后仍未离线的重试间隔。',
    default: 60 * SECOND_MS, min: 5 * SECOND_MS, max: HOUR_MS,
  },
  'im.groupContextRingMax': {
    group: IM, title: '群聊上下文环形缓冲上限', type: 'integer', visibility: 'internal',
    help: '每个绑定群聊在账本中保留的最近消息条数上限。',
    default: 200, min: 20, max: 5000,
  },
  'updates.upstreamTtlHours': {
    group: MACHINES, title: '上游版本缓存时长（小时）', type: 'integer', visibility: 'internal',
    help: '执行器上游最新版本号在内存中的缓存有效期（小时）。',
    default: 6, min: 1, max: 168,
  },
  'updates.schedulerTickMinutes': {
    group: MACHINES, title: '执行器自动更新巡检周期（分钟）', type: 'integer', visibility: 'internal',
    help: '执行器自动更新后台巡检间隔（分钟），下一次巡检或重启生效。',
    default: 15, min: 1, max: 1440,
  },
  'updates.nodeTimeoutMs': {
    group: MACHINES, title: '节点执行器更新超时', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '向节点下发执行器升级命令的单次超时时长。',
    default: 300 * SECOND_MS, min: 30 * SECOND_MS, max: 30 * MINUTE_MS,
  },
  'service.stopWaitMs': {
    group: SERVICE, title: '服务停机组件等待时长', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '服务停止时等待备份、派发与恢复任务收尾的最长时长。',
    default: 20 * SECOND_MS, min: SECOND_MS, max: 5 * MINUTE_MS,
  },
  'service.degradedRecoveryMs': {
    group: SERVICE, title: '降级恢复重试间隔', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '账本进入降级模式后后台尝试恢复的重试间隔。重启服务后生效。',
    default: 30 * SECOND_MS, min: SECOND_MS, max: 10 * MINUTE_MS,
  },
  'service.pushTickMs': {
    group: SERVICE, title: '主动推送扫描周期', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '后台扫描待办提醒、合并成果通知和每日简报的周期。重启服务后生效。',
    default: 60 * SECOND_MS, min: 5 * SECOND_MS, max: HOUR_MS,
  },
  'service.dueTickMs': {
    group: SERVICE, title: '到期任务与触发器扫描周期', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '后台扫描定时触发器、唤醒任务与超时自动推进决策的周期。重启服务后生效。',
    default: 5 * SECOND_MS, min: SECOND_MS, max: 5 * MINUTE_MS,
  },
  'service.retentionTickMs': {
    group: SERVICE, title: '保留期与休眠清理巡检周期', type: 'duration', unit: 'minutes', visibility: 'internal',
    help: '后台清理过期待删产物、临时文件及休眠分管负责人的巡检周期。重启服务后生效。',
    default: 60 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'auth.ephemeralTokenTtlMs': {
    group: SERVICE, title: '临时执行器令牌默认有效期', type: 'duration', unit: 'hours', visibility: 'internal',
    help: 'Worker 知识 MCP 与节点分管回合临时令牌的默认基础有效期。',
    default: 4 * HOUR_MS, min: 5 * MINUTE_MS, max: DAY_MS,
  },
  'auth.ephemeralTokenGraceMs': {
    group: SERVICE, title: '临时执行器令牌宽限时长', type: 'duration', unit: 'minutes', visibility: 'internal',
    help: '在任务或回合预计时长之外追加的临时令牌收尾宽限时长。',
    default: 15 * MINUTE_MS, min: MINUTE_MS, max: 2 * HOUR_MS,
  },
  'work.recentEndedPreviewLimit': {
    group: RUNS, title: '近期已结束工作预览条数', type: 'integer', visibility: 'internal',
    help: '任务列表默认快照在每个智能体下附带的最近已结束工作条数。',
    default: 8, min: 1, max: 100,
  },
  // ---- Dual hard circuit breaker tunables (Wave 2C/2E: runtime execution policy) ----
  'policy.breakerAcceptanceWindowMs': {
    group: RUNS, title: '硬熔断入站速率统计窗口', type: 'duration', unit: 'seconds', visibility: 'internal',
    help: '双路硬熔断统计单条根事件链与同作用域同来源接纳速率的滑动窗口时长。',
    default: 60 * SECOND_MS, min: 5 * SECOND_MS, max: HOUR_MS,
  },
  'policy.breakerRootChainLimit': {
    group: RUNS, title: '单条根事件链速率熔断上限', type: 'integer', visibility: 'internal',
    help: '单个根事件链在速率窗口内触发熔断的接纳条数上限（默认 60 秒内 30 条）。',
    default: 30, min: 1, max: 10_000,
  },
  'policy.breakerAgentOriginLimit': {
    group: RUNS, title: '同作用域同来源速率熔断上限', type: 'integer', visibility: 'internal',
    help: '同一作用域与同一来源在速率窗口内触发熔断的接纳条数上限（默认 60 秒内 120 条）。',
    default: 120, min: 1, max: 10_000,
  },
  'policy.breakerFailureWindowMs': {
    group: RUNS, title: '硬熔断技术失败统计窗口', type: 'duration', unit: 'minutes', visibility: 'internal',
    help: '双路硬熔断统计连续已结算技术失败的滑动窗口时长（默认 10 分钟）。',
    default: 10 * MINUTE_MS, min: MINUTE_MS, max: DAY_MS,
  },
  'policy.breakerFailureLimit': {
    group: RUNS, title: '连续技术失败熔断上限', type: 'integer', visibility: 'internal',
    help: '同一作用域在技术失败窗口内累计多少次已结算技术失败后触发熔断（默认 5 次）。',
    default: 5, min: 1, max: 1000,
  },
  'policy.breakerProbeTimeoutMs': {
    group: RUNS, title: '半开试探租约超时', type: 'duration', unit: 'minutes', visibility: 'internal',
    help: '硬熔断进入半开态后，单次试探租约超过该时长仍未结算时自动重新熔断并升级冷却阶梯。',
    default: 15 * MINUTE_MS, min: 10 * SECOND_MS, max: HOUR_MS,
  },
} as const satisfies Record<string, Definition>;

export type SettingKey = keyof typeof SETTINGS;
// Key by key, so that a key not known until it runs takes the union of what the items hold.
export type SettingValue<K extends SettingKey> = K extends unknown
  ? (typeof SETTINGS)[K]['default'] extends number
    ? number
    : (typeof SETTINGS)[K]['default'] extends string
      ? string
      : (typeof SETTINGS)[K]['default'] extends readonly string[]
        ? readonly string[]
        : (typeof SETTINGS)[K]['default'] extends boolean
          ? boolean
          : DispatchPresets
  : never;

// Where a name from outside becomes a key. Past this point a key is one by its type.
export function settingKey(name: string): SettingKey {
  if (!Object.hasOwn(SETTINGS, name)) throw new InputError(`没有这个配置项：${name}`);
  return name as SettingKey;
}

type SettingScalar = number | string | boolean | readonly string[] | DispatchPresets;

// Essential everyday settings kept visible at top level of each group; all remaining
// low-level protocol/polling/buffer tuning knobs default to `advanced: true` and live
// inside a collapsible disclosure in the Settings UI (auto-expanding on search or override).
const ESSENTIAL_SETTING_KEYS: ReadonlySet<SettingKey> = new Set<SettingKey>([
  // SERVICE
  'ui.locale', 'http.port', 'http.host', 'http.publicUrl',
  // ROUTER
  'router.account', 'router.tier', 'router.directReadyNotice', 'router.idleMs',
  // RUNS
  'quota.warnPercent', 'dispatch.maxRunsPerMachine', 'config.agentAutoApply',
  'run.timeoutMs', 'run.modelIdleTimeoutMs', 'quota.restMs',
  // ACCOUNTS
  'quota.readStaleMs', 'accounts.expiryRemindDays', ...DEFAULT_TIER_KEYS,
  // MACHINES
  'node.executorRefreshMs', 'node.releaseCheckMs',
  // KNOWLEDGE
  'wiki.patrolIntervalMs', 'wiki.patrolSyncRemote', 'wiki.consolidationEnabled',
  // IM (all managed inside ImChannelsPanel)
  'wecom.botId', 'wecom.owner', 'wecom.url',
  'im.wecom.chat', 'im.wecom.notify', 'im.wecom.approveLogin',
  'im.weixin.chat', 'im.weixin.notify', 'im.weixin.approveLogin',
  // NOTICES
  'push.daily', 'push.dailyAt', 'push.remindMs',
  // TRIGGERS & INBOUND
  'triggers.minIntervalMs', 'triggers.queueMax', 'triggers.inboundSkewMs',
  // LOGIN
  'login.sessionDays', 'login.linkTtlMs',
  // RELEASE
  'host.updateCheckIntervalMs',
  // GATEWAY / BACKUP / RETENTION (compact groups)
  'gateway.ssh', 'gateway.wss', 'gateway.keyFile', 'gateway.remotePort', 'gateway.localPort',
  'backup.dir', 'backup.at', 'backup.keepDays',
  'retention.endedDays',
]);

export function settingVisibility(key: SettingKey): SettingVisibility {
  const definition: Definition = SETTINGS[key];
  if (definition.visibility !== undefined) return definition.visibility;
  if (definition.advanced === true || !ESSENTIAL_SETTING_KEYS.has(key)) return 'advanced';
  return 'standard';
}

export interface SettingEntry {
  key: SettingKey;
  group: string;
  title: string;
  help: string;
  type: Definition['type'];
  unit?: 'seconds' | 'minutes' | 'hours';
  default: SettingScalar;
  min?: number;
  max?: number;
  choices?: readonly string[];
  schemes?: readonly string[];
  executor?: ExecutorId;
  tier?: TierId;
  empty?: string;
  restart: boolean;
  advanced: boolean;
  visibility: SettingVisibility;
  value: SettingScalar;
  // The ledger holds a value for this key, whether or not this version accepts it.
  stored: boolean;
  // That value is the one in force.
  overridden: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

function span(ms: number): string {
  if (ms % DAY_MS === 0) return `${ms / DAY_MS} 天`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS} 小时`;
  if (ms % MINUTE_MS === 0) return `${ms / MINUTE_MS} 分钟`;
  if (ms % SECOND_MS === 0) return `${ms / SECOND_MS} 秒`;
  return `${ms} 毫秒`;
}

function outOfRange(value: number, { min, max }: { min: number; max: number }, shown: (bound: number) => string): string | null {
  if (value < min) return `不能小于 ${shown(min)}`;
  if (value > max) return `不能大于 ${shown(max)}`;
  return null;
}

// Null when an item of this kind can hold the value. Says nothing about the disk: a
// stored directory or file stays the setting while its drive is away.
export function problem(definition: Definition, value: unknown): string | null {
  switch (definition.type) {
    case 'duration':
      if (!Number.isInteger(value)) return '应为数字';
      return outOfRange(value as number, definition, span);
    case 'integer':
      if (!Number.isInteger(value)) return '应为整数';
      return outOfRange(value as number, definition, String);
    case 'clock':
      return typeof value === 'string' && CLOCK_TIME.test(value) ? null : '应为 24 小时制的 HH:MM，比如 03:30';
    case 'directory':
      return typeof value === 'string' ? null : '应为目录路径';
    case 'file':
      return typeof value === 'string' ? null : '应为文件路径';
    case 'boolean':
      return typeof value === 'boolean' ? null : '应为开或关';
    case 'port':
      return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_PORT ? null : `应为 1 到 ${MAX_PORT} 的整数`;
    case 'choice':
      return definition.choices.includes(value as string) ? null : `只能是 ${definition.choices.join(' 或 ')}`;
    case 'text':
      if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return '应为一行文字';
      return value.length <= MAX_TEXT_CHARS ? null : `不能超过 ${MAX_TEXT_CHARS} 个字`;
    case 'url':
      return typeof value === 'string' ? addressProblem(value, definition.schemes, definition.originOnly) : '应为地址';
    case 'logins':
      if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && id !== '')) return '应为登录的列表';
      return new Set(value).size === value.length ? null : '同一个登录重复了';
    case 'presets':
      return presetsProblem(value);
    case 'tier': {
      if (typeof value !== 'string') return '应为档位配置文本';
      if (value.trim() === '') return null;
      const adapter = ADAPTERS[definition.executor];
      return adapter?.checkTier?.({ kind: 'content', text: value }) ?? checkTierText(value) ?? null;
    }
  }
}

// An address is shown on the pages as it stands and links are built on it. The parts
// that could carry a secret mean nothing in a base, so they are refused; and a value
// refused here is never quoted back, since it may be carrying one.
function addressProblem(value: string, schemes: readonly string[], originOnly = false): string | null {
  if (value === '') return null;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !schemes.includes(url.protocol.slice(0, -1))) return `应为 ${schemes.join(' 或 ')} 地址`;
  if (originOnly && !/^[a-z][a-z\d+.-]*:\/\/[^\\/?#]+\/?$/i.test(value)) return '只写基础地址，只填到域名（和端口）为止';
  if (url.username || url.password || /[?#]/.test(value)) return '只写基础地址，不能带用户名密码、查询串（?）或片段（#）';
  return null;
}

// What is stored for a value that passed: the same thing however it was typed.
function normalized(definition: Definition, value: unknown): unknown {
  if (definition.type === 'text') return (value as string).trim();
  if (definition.type === 'url') return (value as string).trim().replace(/\/+$/, '');
  if (definition.type === 'tier') return (value as string).trim() === '' ? '' : value;
  if (definition.type === 'presets') return presetsOf(value);
  return value;
}

function missingOnDisk(definition: Definition, value: unknown): string | null {
  if ((definition.type !== 'directory' && definition.type !== 'file') || value === '') return null;
  const [word, fits] = definition.type === 'directory' ? ['目录', 'isDirectory'] as const : ['文件', 'isFile'] as const;
  const found = statSync(value as string, { throwIfNoEntry: false });
  if (!found) return `${word}不存在：${String(value)}`;
  return found[fits]() ? null : `不是${word}：${String(value)}`;
}

// A value this version would not accept, left by another version, is not in force.
function overrides(tunables: Record<string, unknown>, key: SettingKey): boolean {
  return Object.hasOwn(tunables, key) && problem(SETTINGS[key], tunables[key]) === null;
}

// What is in force for a key, given the ledger's stored overrides: the one rule, for the
// settings below and for the ledger reading its own policy inside a transaction.
export function inForce<K extends SettingKey>(tunables: Record<string, unknown>, key: K): SettingValue<K> {
  return (overrides(tunables, key) ? tunables[key] : SETTINGS[key].default) as SettingValue<K>;
}

// Effective non-empty Host authoritative default tiers for one executor, read straight from `tunables`.
export function hostDefaultTiersOf(
  tunables: Record<string, unknown>,
  executor: string,
): Partial<Record<TierId, Tier>> {
  const out: Partial<Record<TierId, Tier>> = {};
  for (const tier of TIER_IDS) {
    const key = `tier.default.${executor}.${tier}`;
    if (!Object.hasOwn(SETTINGS, key)) continue;
    const raw = inForce(tunables, key as DefaultTierKey);
    if (typeof raw === 'string' && raw.trim() !== '') {
      out[tier] = { kind: 'content', text: raw };
    }
  }
  return out;
}

function entries(): [SettingKey, Definition][] {
  return Object.entries(SETTINGS) as [SettingKey, Definition][];
}

export interface SettingsOptions {
  ledger: Pick<Ledger, 'getTunables' | 'writeTunable' | 'lastTunableChanges' | 'dispatchConditions' | 'transaction'>;
  // Rules that belong to an item's user, not to its kind: null, or why the value will not do.
  checks?: Partial<Record<SettingKey, (value: unknown) => string | null>>;
  // What else the ledger holds that follows from an item, written in the transaction
  // that changes the item. Listeners are for what cannot be: they run after the commit.
  derived?: Partial<Record<SettingKey, (change: { from: unknown; to: unknown }, ctx: Ctx) => void>>;
  log?: (line: string) => void;
}

export function createSettings({ ledger, checks = {}, derived = {}, log = (line) => console.error(line) }: SettingsOptions) {
  // In memory because reads have to outlive a retired ledger connection: login checks
  // run in degraded mode. Only this module writes the row, and only after it commits.
  let tunables = ledger.getTunables();
  const listeners = new Set<(key: SettingKey) => void>();

  const isStored = (key: SettingKey): boolean => Object.hasOwn(tunables, key);
  const isOverridden = (key: SettingKey): boolean => overrides(tunables, key);
  const current = (key: SettingKey): SettingScalar => inForce(tunables, key);

  function assertWritable(): void {
    const { degraded, recovering } = ledger.dispatchConditions();
    if (degraded) throw new DegradedError('账本写入失败，服务处于降级模式，现在不能改设置');
    if (recovering) throw new DegradedError('服务正在恢复清点，现在不能改设置');
  }

  // A rule judges the item at this value, however the value came about: typed in, or
  // the default being put back.
  function assertUsable(key: SettingKey, value: unknown): void {
    const unusable = checks[key]?.(value);
    if (unusable) throw new InputError(unusable);
  }

  function commit(key: SettingKey, to: unknown, override: boolean, ctx: Ctx): void {
    const from = current(key);
    tunables = ledger.transaction(() => {
      const written = ledger.writeTunable(key, { from, to, override }, ctx);
      if (to !== from) derived[key]?.({ from, to }, ctx);
      return written;
    });
    if (to === from) return;
    for (const listener of [...listeners]) {
      try {
        listener(key);
      } catch (err) {
        log(`设置 ${key} 已保存，但应用失败：${String(err)}`);
      }
    }
  }

  return {
    get<K extends SettingKey>(key: K): SettingValue<K> {
      return current(key) as SettingValue<K>;
    },

    // The type holds for this program's own calls. A value from outside only claims it,
    // so what is stored is still what passed the checks here.
    set<K extends SettingKey>(key: K, given: SettingValue<K>, ctx: Ctx): void {
      assertWritable();
      const definition: Definition = SETTINGS[key];
      const value = typeof given === 'string' && (definition.type === 'text' || definition.type === 'url') ? given.trim() : given;
      const refused = problem(definition, value) ?? missingOnDisk(definition, value);
      if (refused) throw new InputError(`${definition.title}${refused}`);
      const stored = normalized(definition, value);
      assertUsable(key, stored);
      if (definition.type === 'tier' && stored === '') {
        if (isStored(key) || current(key) !== '') commit(key, '', false, ctx);
        return;
      }
      if (stored !== current(key)) commit(key, stored, true, ctx);
    },

    // Clears whatever is stored, a value this version would not accept included, when
    // the item's rule accepts the default that leaves in force.
    reset(key: SettingKey, ctx: Ctx): void {
      assertWritable();
      if (!isStored(key)) return;
      assertUsable(key, SETTINGS[key].default);
      commit(key, SETTINGS[key].default, false, ctx);
    },

    list({ includeInternal = false }: { includeInternal?: boolean } = {}): SettingEntry[] {
      const changes = new Map(ledger.lastTunableChanges().map((change) => [change.key, change]));
      const result: SettingEntry[] = [];
      for (const [key, { group, title, help, type, restart = false, advanced: _adv, visibility: _vis, default: fallback, ...rest }] of entries()) {
        const visibility = settingVisibility(key);
        if (!includeInternal && visibility === 'internal') continue;
        result.push({
          key, group, title, help, type, ...rest, default: fallback, restart,
          visibility,
          advanced: visibility !== 'standard',
          value: current(key),
          stored: isStored(key),
          overridden: isOverridden(key),
          updated_at: changes.get(key)?.at ?? null,
          updated_by: changes.get(key)?.actor ?? null,
        });
      }
      return result;
    },

    subscribe(listener: (key: SettingKey) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type Settings = ReturnType<typeof createSettings>;

export const backupConfig = (settings: Pick<Settings, 'get'>) => ({
  dir: settings.get('backup.dir'),
  at: settings.get('backup.at'),
  keepDays: settings.get('backup.keepDays'),
});
