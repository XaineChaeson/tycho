// Wave B1: the one policy-routed action behind every entry in `service/settings.ts`
// (write + `reset: true`), plus the directory theme / language pack install & removal actions.
// The 168-key risk table is compile-time exhaustive: a settings key added without a policy
// fails `tsc`, so no key can reach the registry without a declared risk tier.
import type { ActionCardKind, ConfigDeliveryMode, ConfigRiskLevel } from '../../shared/config-parity.ts';
import type { ConfigActionSpec, ConfigActionContext, NormalizedActionOutcome, ConfigNameResolver } from './index.ts';
import { ConfigConflict, InputError } from '../errors.ts';
import { inForce, SETTINGS, settingKey, type SettingEntry, type SettingKey } from '../settings.ts';
import { described, object, openObject, type Schema } from '../tool-schema.ts';
import { validateThemePack, type DirectoryThemePack } from '../../shared/themes.ts';
import { deleteDirectoryLocale, listDirectoryLocales, saveDirectoryLocale, syncDirectoryLocales } from '../locales.ts';
import { deleteDirectoryTheme, listDirectoryThemes, saveDirectoryTheme } from '../themes.ts';
import { normalizeLocale, setActiveLocale, validateLocalePack, type LocalePack } from '../../shared/i18n.ts';

export interface SettingRiskPolicy {
  readonly riskLevel: ConfigRiskLevel;
  readonly delivery: ConfigDeliveryMode;
  readonly allowAgentAutoApply: boolean;
  // The only card kind an Agent may be redirected to for this key.
  readonly redirectCardKind?: ActionCardKind;
  // True when the running service reads the item only at start-up.
  readonly requiresRestart?: boolean;
}

const L0_DIRECT = { riskLevel: 'L0', delivery: 'direct', allowAgentAutoApply: true } as const;
const L1_AUTO = { riskLevel: 'L1', delivery: 'approve_diff', allowAgentAutoApply: true } as const;
const L1_MANUAL = { riskLevel: 'L1', delivery: 'approve_diff', allowAgentAutoApply: false } as const;
const L2_DIFF = { riskLevel: 'L2', delivery: 'approve_diff', allowAgentAutoApply: false } as const;
const L2_CARD = { riskLevel: 'L2', delivery: 'action_card', allowAgentAutoApply: false, redirectCardKind: 'security_setting_change' } as const;

export const SETTING_UPDATE_ACTION_ID = 'setting.update';

// 16 L0 direct + 15 L1 auto + 82 L1 manual + 38 L2 diff + 17 L2 security card = 168.
export const SETTING_RISK_POLICIES = {
  'accounts.expiryRemindDays': L0_DIRECT, 'accounts.loginCleanupMs': L1_MANUAL,
  'accounts.loginSettleMs': L1_MANUAL, 'accounts.loginTimeoutMs': L1_MANUAL,
  'accounts.signInPollMs': L1_MANUAL, 'artifacts.fileLimitMb': L1_MANUAL,
  'artifacts.totalLimitMb': L1_MANUAL, 'auth.ephemeralTokenGraceMs': L2_CARD,
  'auth.ephemeralTokenTtlMs': L2_CARD, 'backup.at': L1_MANUAL,
  'backup.dir': L2_DIFF, 'backup.keepDays': L1_MANUAL,
  'config.agentAutoApply': L2_CARD, 'context.leadSummaryMaxChars': L1_MANUAL,
  'context.receiptSummaryMaxChars': L1_MANUAL, 'decision.defaultTimeoutMinutes': L1_AUTO,
  'dispatch.frontLead': L1_MANUAL, 'dispatch.maxProjectFiles': L1_MANUAL,
  'dispatch.maxProjectFilesMb': L1_MANUAL, 'dispatch.maxRunsPerMachine': L1_AUTO,
  'dispatch.order.light': L1_MANUAL, 'dispatch.order.standard': L1_MANUAL,
  'dispatch.presets': L1_AUTO, 'gateway.keyFile': L2_CARD,
  'gateway.localPort': L2_CARD, 'gateway.remotePort': L2_CARD,
  'gateway.ssh': L2_CARD, 'gateway.wss': L2_CARD,
  'host.updateCheckIntervalMs': L1_AUTO, 'http.host': L2_DIFF,
  'http.port': L2_DIFF, 'http.publicUrl': L2_DIFF,
  'http.reverseProxyPort': L2_DIFF, 'im.groupContextRingMax': L1_MANUAL,
  'im.wecom.approveLogin': L2_CARD, 'im.wecom.chat': L2_DIFF,
  'im.wecom.notify': L2_DIFF, 'im.weixin.approveLogin': L2_CARD,
  'im.weixin.chat': L2_DIFF, 'im.weixin.notify': L2_DIFF,
  'lead.dormantAfterDays': L1_MANUAL, 'lead.softMaxActive': L2_DIFF,
  'login.failWindowMs': L2_CARD, 'login.failsPerSource': L2_CARD,
  'login.failsTotal': L2_CARD, 'login.linkTtlMs': L2_CARD,
  'login.sessionDays': L2_CARD, 'login.temporarySessionMs': L2_CARD,
  'machine.cooldownMs': L1_MANUAL, 'machine.probeFreshMs': L1_MANUAL,
  'machine.sweepMs': L1_MANUAL, 'models.refreshMs': L0_DIRECT,
  'node.commandTimeoutMs': L1_MANUAL, 'node.endedJoinKeepMs': L2_DIFF,
  'node.endedJoinMax': L2_DIFF, 'node.executorRefreshMs': L1_MANUAL,
  'node.gapSlackMs': L1_MANUAL, 'node.inviteMaxMachines': L2_DIFF,
  'node.inviteTtlMs': L2_DIFF, 'node.joinTtlMs': L2_DIFF,
  'node.materialTtlMs': L2_DIFF, 'node.modelListTimeoutMs': L1_MANUAL,
  'node.outputStoreLimitMb': L1_MANUAL, 'node.pollHoldMs': L1_MANUAL,
  'node.quotaReadTimeoutMs': L1_MANUAL, 'node.releaseCheckMs': L1_MANUAL,
  'node.resultLimitMb': L1_MANUAL, 'node.retireRetryMs': L1_MANUAL,
  'node.runOutputLimitMb': L1_MANUAL, 'node.skillsManifestRefreshMs': L1_MANUAL,
  'outbox.giveUpAfterMs': L2_DIFF, 'outbox.retryFirstMs': L2_DIFF,
  'outbox.retryMaxMs': L2_DIFF, 'policy.breakerAcceptanceWindowMs': L2_DIFF,
  'policy.breakerAgentOriginLimit': L2_DIFF, 'policy.breakerFailureLimit': L2_DIFF,
  'policy.breakerFailureWindowMs': L2_DIFF, 'policy.breakerProbeTimeoutMs': L2_DIFF,
  'policy.breakerRootChainLimit': L2_DIFF, 'push.daily': L0_DIRECT,
  'push.dailyAt': L0_DIRECT, 'push.digestWindowMs': L0_DIRECT,
  'push.quietHoursAllowUrgentBypass': L0_DIRECT, 'push.quietHoursEnabled': L0_DIRECT,
  'push.quietHoursEnd': L0_DIRECT, 'push.quietHoursStart': L0_DIRECT,
  'push.quietHoursUtcOffsetMinutes': L0_DIRECT, 'push.remindMax': L0_DIRECT,
  'push.remindMs': L0_DIRECT, 'push.resultWindowMs': L0_DIRECT,
  'quota.maxRestMs': L1_AUTO, 'quota.readStaleMs': L0_DIRECT,
  'quota.readTimeoutMs': L1_AUTO, 'quota.restMs': L1_AUTO,
  'quota.warnPercent': L1_AUTO, 'release.drainTimeoutMs': L1_MANUAL,
  'release.healthWindowMs': L1_MANUAL, 'release.recoveryWaitMs': L1_MANUAL,
  'retention.endedDays': L1_MANUAL, 'retention.ephemeralFileDays': L1_MANUAL,
  'retention.poolHistoryDays': L1_MANUAL,
  'review.maxFiles': L1_MANUAL, 'review.maxTotalKb': L1_MANUAL,
  'router.account': L1_MANUAL, 'router.cli': L2_CARD,
  'router.contextTokens': L1_MANUAL, 'router.controlTimeoutMs': L2_DIFF,
  'router.directReadyNotice': L0_DIRECT, 'router.idleMs': L1_AUTO,
  'router.internalEventsPerTurnMax': L1_MANUAL, 'router.interruptGraceMs': L1_MANUAL,
  'router.materialKb': L1_MANUAL, 'router.materialRecentResumableLimit': L1_MANUAL,
  'router.openRequestsPage': L1_MANUAL, 'router.startTimeoutMs': L1_MANUAL,
  'router.stopGraceMs': L2_DIFF, 'router.tier': L1_MANUAL,
  'router.toolDrainMs': L2_DIFF, 'router.turnTimeoutMs': L1_MANUAL,
  'run.lostGraceMs': L1_AUTO, 'run.maxLostContinuations': L1_MANUAL,
  'run.modelIdleTimeoutMs': L1_AUTO, 'run.timeoutMs': L1_AUTO,
  'service.degradedRecoveryMs': L2_DIFF, 'service.dueTickMs': L2_DIFF,
  'service.pushTickMs': L2_DIFF, 'service.retentionTickMs': L2_DIFF,
  'service.stopWaitMs': L2_DIFF, 'site.diagnosticEvents': L1_MANUAL,
  'site.diagnosticLimitKb': L1_MANUAL, 'site.outputLimitKb': L1_MANUAL,
  'thread.routerPinLimit': L1_MANUAL, 'thread.warmTtlHours': L1_AUTO,
  'tier.default.claude.light': L1_MANUAL, 'tier.default.claude.standard': L1_MANUAL,
  'tier.default.codex.light': L1_MANUAL, 'tier.default.codex.standard': L1_MANUAL,
  'tier.default.dsh.light': L1_MANUAL, 'tier.default.dsh.standard': L1_MANUAL,
  'tier.default.gemini.light': L1_MANUAL, 'tier.default.gemini.standard': L1_MANUAL,
  'triggers.dataLimitKb': L1_MANUAL, 'triggers.dedupeKeepMs': L1_MANUAL,
  'triggers.graceMs': L1_MANUAL, 'triggers.inboundRotateMs': L2_DIFF,
  'triggers.inboundSkewMs': L2_DIFF, 'triggers.minIntervalMs': L1_MANUAL,
  'triggers.perMinute': L1_MANUAL, 'triggers.perTriggerPerMinute': L1_MANUAL,
  'triggers.problemAfter': L1_MANUAL, 'triggers.problemAlertWindowMs': L1_MANUAL,
  'triggers.queueMax': L1_MANUAL, 'ui.locale': L0_DIRECT,
  'updates.nodeTimeoutMs': L1_MANUAL, 'updates.schedulerTickMinutes': L1_MANUAL,
  'updates.upstreamTtlHours': L1_MANUAL, 'wecom.botId': L2_DIFF,
  'wecom.owner': L2_DIFF, 'wecom.url': L2_DIFF,
  'wiki.briefLimitKb': L1_MANUAL, 'wiki.catalogTriggerMaxChars': L1_MANUAL,
  'wiki.consolidationEnabled': L1_MANUAL, 'wiki.consolidationBatchLimit': L1_MANUAL, 'wiki.consolidationIntervalMs': L1_MANUAL,
  'wiki.entryLimitKb': L1_MANUAL, 'wiki.patrolIntervalMs': L1_AUTO,
  'wiki.patrolSyncRemote': L1_AUTO, 'wiki.snapshotLimitKb': L1_MANUAL,
  'work.recentEndedPreviewLimit': L1_MANUAL,
} as const satisfies Record<SettingKey, SettingRiskPolicy>;

const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

const restartsAtStartup = (key: SettingKey): boolean => 'restart' in SETTINGS[key] && SETTINGS[key].restart === true;

export function settingPolicy(key: SettingKey): SettingRiskPolicy {
  const base = SETTING_RISK_POLICIES[key];
  return restartsAtStartup(key) ? { ...base, requiresRestart: true } : base;
}

// Every key an Agent may write without owner approval (L0 direct + L1 auto).
export const AGENT_TUNABLE_SETTINGS: readonly SettingKey[] = SETTING_KEYS.filter((key) => SETTING_RISK_POLICIES[key].allowAgentAutoApply);
export type AgentTunableSettingKey = SettingKey;

function clampPercent(value: unknown): number {
  return Math.max(0, Math.min(100, Math.round(100 - Number(value))));
}

export function formatSettingValue(key: SettingKey, value: unknown): string {
  const definition = SETTINGS[key];
  if (key === 'quota.warnPercent') {
    const reserve = clampPercent(value);
    return reserve === 0 ? '0% · 关闭' : `剩 ≤ ${reserve}%`;
  }
  if (key === 'dispatch.maxRunsPerMachine') return Number(value) === 0 ? '不限' : `${String(value)} 并行/机`;
  if (typeof value === 'string' && value === '' && 'empty' in definition && definition.empty !== undefined) return definition.empty;
  switch (definition.type) {
    case 'boolean': return value ? '开启' : '关闭';
    case 'duration': {
      if (typeof value !== 'number') return String(value);
      if (value === 0) return '关闭 (0)';
      if (definition.unit === 'hours') return `${+(value / 3_600_000).toFixed(2)} 小时`;
      if (definition.unit === 'minutes') return `${+(value / 60_000).toFixed(2)} 分钟`;
      return `${+(value / 1_000).toFixed(2)} 秒`;
    }
    case 'logins': return Array.isArray(value) && value.length > 0 ? value.join('、') : '（空）';
    case 'presets': return Object.keys(value as Record<string, unknown>).length === 0 ? '（空）' : JSON.stringify(value);
    default: return typeof value === 'string' ? value : JSON.stringify(value);
  }
}

function settingVersion(value: unknown): string {
  return JSON.stringify(value);
}

// Read the ledger's live tunables when they are reachable: a separate Settings instance (the
// console's) may hold a stale in-memory copy right after another writer committed.
function currentValue(ctx: ConfigActionContext, key: SettingKey): unknown {
  const tunables = typeof ctx.ledger.getTunables === 'function' ? ctx.ledger.getTunables() : null;
  return tunables ? inForce(tunables, key) : ctx.settings.get(key);
}

function entryOf(ctx: ConfigActionContext, key: SettingKey): SettingEntry {
  const entry = ctx.settings.list({ includeInternal: true }).find((each) => each.key === key);
  if (!entry) throw new InputError(`没有这个配置项：${key}`);
  const tunables = typeof ctx.ledger.getTunables === 'function' ? ctx.ledger.getTunables() : null;
  return tunables ? { ...entry, value: inForce(tunables, key), stored: Object.hasOwn(tunables, key) } : entry;
}

function coerceValue(key: SettingKey, raw: unknown): unknown {
  const definition = SETTINGS[key];
  switch (definition.type) {
    case 'boolean':
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true' || raw === 'false') return raw === 'true';
      throw new InputError(`${definition.title} 需要传 true 或 false`);
    case 'integer':
    case 'duration':
    case 'port': {
      const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isInteger(value)) throw new InputError(`${definition.title} 需要传整数`);
      return value;
    }
    case 'logins':
      if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) throw new InputError(`${definition.title} 需要登录编号列表`);
      return raw;
    case 'presets':
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError(`${definition.title} 需要预设对象`);
      return raw;
    case 'choice':
      return String(raw);
    default:
      if (typeof raw !== 'string') throw new InputError(`${definition.title} 需要一行文字`);
      return raw;
  }
}

const VALUE_SCHEMA: Schema = {
  type: 'string',
  description: '目标值（布尔、数字、文字、登录列表、预设对象；也可传字符串，由服务按设置类型归一）',
  anyOf: [
    { type: 'string' }, { type: 'number' }, { type: 'integer' }, { type: 'boolean' },
    { type: 'array', items: { type: 'string' } },
    { type: 'object', openObject: true, additionalProperties: true },
  ],
};

function createSettingUpdateAction(): ConfigActionSpec<any> {
  return {
    actionId: SETTING_UPDATE_ACTION_ID, legacyKind: 'global_setting', domain: 'settings',
    riskLevel: 'L1', delivery: 'approve_diff', scope: 'global', rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '修改全局配置项',
    summary: '写入或恢复 168 项全局设置中的任意一项：L0 直接生效，L1 生成差异提案，L2 只与该键的风险策略一致地处理；17 项安全边界键一律拒绝并指引用安全卡',
    ulidFallback: '已移除对象',
    inputSchema: object({
      key: { type: 'string', enum: SETTING_KEYS, description: '设置键名（由 list_config_actions 的 setting.update 当前值获得）' },
      value: VALUE_SCHEMA,
      reset: { type: 'boolean', description: 'true 表示恢复默认值，与 value 二选一' },
      config_version: described('可选乐观锁：取 list_config_actions 里的当前版本，与现状不一致时拒绝写入'),
    }, ['key']),
    targetKey: (params) => `setting:${String(params.key)}`,
    readCurrent: (ctx) => Object.fromEntries(SETTING_KEYS.map((key) => [key, currentValue(ctx, key)])),
    readState(params, ctx) {
      const key = String(params.key ?? '');
      if (!Object.hasOwn(SETTINGS, key)) return { ok: false };
      const value = currentValue(ctx, key as SettingKey);
      return { ok: true, version: settingVersion(value), before: { value } };
    },
    normalize(raw, callerProjectId, ctx) {
      const key = settingKey(String(raw.key ?? ''));
      const policy = settingPolicy(key);
      const definition = SETTINGS[key];
      if (policy.delivery === 'action_card') {
        throw new InputError(`安全护栏拒绝：设置项「${definition.title}」属于 L2 安全边界，Agent 不能直接修改；请改用 request_action_card(card_kind='security_setting_change') 由主人在控制台确认`);
      }
      const reset = raw.reset === true;
      if (reset && raw.value !== undefined) throw new InputError('reset 与 value 只能给一个');
      if (!reset && raw.value === undefined) throw new InputError(`修改「${definition.title}」需要 value，或用 reset=true 恢复默认`);
      const entry = entryOf(ctx, key);
      const current = entry.value;
      const version = settingVersion(current);
      if (typeof raw.config_version === 'string' && raw.config_version !== version) throw new ConfigConflict();
      const target = reset ? definition.default : coerceValue(key, raw.value);
      const beforeText = formatSettingValue(key, current);
      const afterText = formatSettingValue(key, target);
      const outcome: NormalizedActionOutcome = {
        params: reset ? { key, reset: true } : { key, value: target },
        scope: 'global',
        projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { value: current, stored: entry.stored },
        diff: [{ field: key, label: definition.title, before: current, after: target, before_text: beforeText, after_text: afterText }],
        summary: `${reset ? '恢复默认' : '修改'}设置「${definition.title}」`,
        beforeText,
        afterText,
        requiresRestart: restartsAtStartup(key) || policy.requiresRestart === true,
        riskLevel: policy.riskLevel,
        delivery: policy.delivery,
        allowAgentAutoApply: policy.allowAgentAutoApply,
      };
      return outcome;
    },
    present(record, resolver: ConfigNameResolver) {
      return {
        summary: resolver.resolveText(record.summary, '已移除对象'),
        before_text: resolver.resolveText(record.before_text, '已移除对象'),
        after_text: resolver.resolveText(record.after_text, '已移除对象'),
      };
    },
    apply(params, ctx, actorCtx) {
      const key = settingKey(String(params.key));
      if (params.reset === true) ctx.settings.reset(key, actorCtx);
      else ctx.settings.set(key, params.value as never, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const key = settingKey(String(params.key));
      const snapshot = before as { value?: unknown; stored?: boolean } | undefined;
      if (snapshot?.value === undefined) return;
      if (snapshot.stored === false) ctx.settings.reset(key, actorCtx);
      else ctx.settings.set(key, snapshot.value as never, actorCtx);
    },
  };
}

function dataDirOf(ctx: ConfigActionContext): string {
  const dir = ctx.ops?.dataDir;
  if (!dir) throw new InputError('此服务没有配置数据目录，不能改动目录主题或语言包');
  return dir;
}

function themeOf(ctx: ConfigActionContext, id: string): DirectoryThemePack | null {
  return listDirectoryThemes(dataDirOf(ctx)).find((pack) => pack.id === id) ?? null;
}

function createThemeActions(): ConfigActionSpec<any>[] {
  const save: ConfigActionSpec<{ theme: unknown }> = {
    actionId: 'ui.theme.save', domain: 'appearance', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '安装或更新目录主题', summary: '把一份主题插件写入数据目录的 themes，控制台立即可用；一键撤销恢复旧包或删除新包', ulidFallback: '已删除主题',
    inputSchema: object({ theme: openObject('主题包对象（id、name、tokens；格式同 GET /api/themes）') }, ['theme']),
    targetKey: (params) => `theme:${String((params.theme as { id?: unknown } | null)?.id ?? '')}`,
    readCurrent: (ctx) => listDirectoryThemes(dataDirOf(ctx)),
    readState(params, ctx) {
      const id = String((params.theme as { id?: unknown } | null)?.id ?? '').trim().toLowerCase();
      if (!id) return { ok: false };
      const before = themeOf(ctx, id);
      return { ok: true, version: JSON.stringify(before), before: { theme: before } };
    },
    normalize(raw, callerProjectId, ctx) {
      const dir = dataDirOf(ctx);
      const validated = validateThemePack(raw.theme);
      if (!validated.ok) throw new InputError(validated.error);
      const pack = validated.pack;
      const before = themeOf(ctx, pack.id);
      const text = (value: DirectoryThemePack | null) => value ? `${value.name}（${value.id}）` : '未安装';
      return {
        params: { theme: pack },
        scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { theme: before },
        diff: [{ field: `theme.${pack.id}`, label: '目录主题', before: before?.id ?? null, after: pack.id, before_text: text(before), after_text: text({ ...pack, file: `${pack.id}.json` }) }],
        summary: `${before ? '更新' : '安装'}目录主题「${pack.name}」`, beforeText: text(before), afterText: text({ ...pack, file: `${pack.id}.json` }),
      };
    },
    apply(params, ctx) {
      const saved = saveDirectoryTheme(dataDirOf(ctx), params.theme);
      if (!saved.ok) throw new InputError(saved.error);
    },
    revert(params, before, ctx) {
      const dir = dataDirOf(ctx);
      const previous = (before as { theme?: DirectoryThemePack | null } | undefined)?.theme ?? null;
      const id = String((params.theme as { id?: unknown } | null)?.id ?? previous?.id ?? '');
      if (previous) saveDirectoryTheme(dir, previous);
      else if (id) deleteDirectoryTheme(dir, id);
    },
  };
  const remove: ConfigActionSpec<{ id: string }> = {
    actionId: 'ui.theme.delete', domain: 'appearance', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '移除目录主题', summary: '删除数据目录 themes 下的一份主题插件；一键撤销把旧包原样装回', ulidFallback: '已删除主题',
    inputSchema: object({ id: described('主题插件 ID') }, ['id']),
    targetKey: (params) => `theme:${params.id}`,
    readCurrent: (ctx) => listDirectoryThemes(dataDirOf(ctx)),
    readState(params, ctx) {
      const pack = themeOf(ctx, String(params.id));
      return pack ? { ok: true, version: pack.id, before: { theme: pack } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const id = String(raw.id ?? '').trim().toLowerCase();
      const pack = themeOf(ctx, id);
      if (!pack) throw new InputError(`找不到这个主题插件：${id}`);
      return {
        params: { id }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { theme: pack },
        diff: [{ field: `theme.${id}`, label: '目录主题', before: pack.id, after: null, before_text: `${pack.name}（${pack.id}）`, after_text: '已移除' }],
        summary: `移除目录主题「${pack.name}」`, beforeText: `${pack.name}（${pack.id}）`, afterText: '已移除',
      };
    },
    apply(params, ctx) {
      if (!deleteDirectoryTheme(dataDirOf(ctx), params.id)) throw new InputError(`找不到这个主题插件：${params.id}`);
    },
    revert(_params, before, ctx) {
      const previous = (before as { theme?: DirectoryThemePack | null } | undefined)?.theme;
      if (previous) saveDirectoryTheme(dataDirOf(ctx), previous);
    },
  };
  return [save, remove];
}

function localeOf(ctx: ConfigActionContext, id: string): LocalePack | null {
  const canonical = id.trim().toLowerCase();
  return listDirectoryLocales(dataDirOf(ctx)).find((pack) => pack.id.toLowerCase() === canonical) ?? null;
}

function refreshActiveLocale(ctx: ConfigActionContext): void {
  setActiveLocale(normalizeLocale(ctx.settings.get('ui.locale')));
}

function createLocaleActions(): ConfigActionSpec<any>[] {
  const save: ConfigActionSpec<{ pack: unknown }> = {
    actionId: 'ui.locale_pack.save', domain: 'appearance', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '安装或更新语言包', summary: '把一份语言包写入数据目录的 locales，控制台立即可用；一键撤销恢复旧包或删除新包', ulidFallback: '已删除语言包',
    inputSchema: object({ pack: openObject('语言包对象（id、name、messages；格式同 GET /api/locales）') }, ['pack']),
    targetKey: (params) => `locale:${String((params.pack as { id?: unknown } | null)?.id ?? '')}`,
    readCurrent: (ctx) => listDirectoryLocales(dataDirOf(ctx)),
    readState(params, ctx) {
      const id = String((params.pack as { id?: unknown } | null)?.id ?? '').trim();
      if (!id) return { ok: false };
      const before = localeOf(ctx, id);
      return { ok: true, version: JSON.stringify(before), before: { pack: before } };
    },
    normalize(raw, callerProjectId, ctx) {
      dataDirOf(ctx);
      const validated = validateLocalePack(raw.pack);
      if (!validated.ok) throw new InputError(validated.error);
      const pack = validated.pack;
      const before = localeOf(ctx, pack.id);
      const text = (value: LocalePack | null) => value ? `${value.name ?? value.id}（${value.id}）` : '未安装';
      return {
        params: { pack }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { pack: before },
        diff: [{ field: `locale.${pack.id}`, label: '语言包', before: before?.id ?? null, after: pack.id, before_text: text(before), after_text: text(pack) }],
        summary: `${before ? '更新' : '安装'}语言包「${pack.name ?? pack.id}」`, beforeText: text(before), afterText: text(pack),
      };
    },
    apply(params, ctx) {
      const saved = saveDirectoryLocale(dataDirOf(ctx), params.pack);
      if (!saved.ok) throw new InputError(saved.error);
      refreshActiveLocale(ctx);
    },
    revert(params, before, ctx) {
      const dir = dataDirOf(ctx);
      const previous = (before as { pack?: LocalePack | null } | undefined)?.pack ?? null;
      const id = String((params.pack as { id?: unknown } | null)?.id ?? previous?.id ?? '');
      if (previous) saveDirectoryLocale(dir, previous);
      else if (id) deleteDirectoryLocale(dir, id);
      syncDirectoryLocales(dir);
      refreshActiveLocale(ctx);
    },
  };
  const remove: ConfigActionSpec<{ id: string }> = {
    actionId: 'ui.locale_pack.delete', domain: 'appearance', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '移除语言包', summary: '删除数据目录 locales 下的一份语言包；一键撤销把旧包原样装回', ulidFallback: '已删除语言包',
    inputSchema: object({ id: described('语言包 ID') }, ['id']),
    targetKey: (params) => `locale:${params.id}`,
    readCurrent: (ctx) => listDirectoryLocales(dataDirOf(ctx)),
    readState(params, ctx) {
      const pack = localeOf(ctx, String(params.id));
      return pack ? { ok: true, version: pack.id.toLowerCase(), before: { pack } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const id = String(raw.id ?? '').trim();
      const pack = localeOf(ctx, id);
      if (!pack) throw new InputError(`找不到这个扩展语言包：${id}`);
      return {
        params: { id: pack.id }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { pack },
        diff: [{ field: `locale.${pack.id}`, label: '语言包', before: pack.id, after: null, before_text: `${pack.name ?? pack.id}（${pack.id}）`, after_text: '已移除' }],
        summary: `移除语言包「${pack.name ?? pack.id}」`, beforeText: `${pack.name ?? pack.id}（${pack.id}）`, afterText: '已移除',
      };
    },
    apply(params, ctx) {
      if (!deleteDirectoryLocale(dataDirOf(ctx), params.id)) throw new InputError(`找不到这个扩展语言包：${params.id}`);
      refreshActiveLocale(ctx);
    },
    revert(_params, before, ctx) {
      const previous = (before as { pack?: LocalePack | null } | undefined)?.pack;
      if (previous) {
        saveDirectoryLocale(dataDirOf(ctx), previous);
        refreshActiveLocale(ctx);
      }
    },
  };
  return [save, remove];
}

export function createSettingsActions(): readonly ConfigActionSpec<any>[] {
  return [createSettingUpdateAction(), ...createThemeActions(), ...createLocaleActions()];
}
