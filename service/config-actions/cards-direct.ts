// Wave B3: the 12 single-step action cards. Each one takes the owner's submitted payload, checks
// it the way the console route checks its body, and performs the real write through the existing
// service or ledger writer. Nothing here writes a secret to the ledger: the three cards that mint
// a one-time plaintext return it in `one_time_secret` for the single `no-store` answer.
import { SETTINGS } from '../settings.ts';
import { SETTING_RISK_POLICIES } from './settings.ts';
import { isCodexOAuthLease, isCodexOAuthSecret } from '../../adapters/codex-auth.ts';
import { dshCustomStarterTier, dshProvider } from '../../adapters/dsh-provider.ts';
import { takesTypedLogin, typedLoginRefusal } from '../../shared/logins.ts';
import type { AccountInput } from '../accounts.ts';
import { assertNoSecretMaterial } from '../config-registry.ts';
import { DesktopAuthError } from '../desktop-devices.ts';
import { InputError } from '../errors.ts';
import { HttpError } from '../http-response.ts';
import type { ActionCardKind, ActionCardRecord } from '../../shared/config-parity.ts';
import type { AccountsOps } from './util.ts';
import {
  actorCtx, idFrom, optionalText, poolIsEmptyNow, serviceOf, textParam,
  type CardServices, type CardSubmitHandler, type CardSubmitOutcome,
} from './cards.ts';

// The console refuses an account form for an executor whose login only ever comes from tycho's own
// login window (docs/design/native-login.md §5); the card's press meets the same boundary.
function checkHandedByPage(accounts: AccountsOps, executor: string): void {
  const offered = accounts.accountLogins();
  const declared = Object.hasOwn(offered, executor) ? offered[executor]! : [];
  if (!takesTypedLogin(declared)) throw new InputError(typedLoginRefusal(executor));
}

const ACCOUNT_CARD_FIELDS = {
  provider: 'provider', tiers: 'tiers', reset_tiers: 'resetTiers', permission_mode: 'permissionMode',
  timeout_ms: 'timeoutMs', max_runs: 'maxRuns',
} as const satisfies Record<string, keyof AccountInput>;

function onlyFields(value: unknown, allowed: readonly string[], what: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError(`${what}要填成对象`);
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new InputError(`${what}含有这张安全卡不支持的字段`);
}

function hasCredential(value: unknown, credential: string, depth = 0): boolean {
  if (depth > 16) return true;
  if (typeof value === 'string') return value === credential || (credential.length >= 8 && value.includes(credential));
  return value !== null && typeof value === 'object'
    && Object.values(value).some((child: unknown) => hasCredential(child, credential, depth + 1));
}

function accountCardInput(card: ActionCardRecord, raw: Record<string, unknown>, accounts: AccountsOps): AccountInput {
  const { name, executor, credential, ...fields } = raw;
  onlyFields(fields, Object.keys(ACCOUNT_CARD_FIELDS), '账号配置');
  const key = textParam({ credential }, 'credential', '账号密钥');
  if (isCodexOAuthSecret(key) || isCodexOAuthLease(key)) throw new InputError('授权令牌由登录流程自动保存，不能直接粘贴到密钥框里');
  try {
    assertNoSecretMaterial({ name, executor, ...fields });
    if (hasCredential({ name, executor, ...fields }, key)) throw new InputError('密钥重复');
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    throw new InputError('请只在密钥一栏填写密钥，检查账号名称、地址和其他配置');
  }
  const selected = textParam({ executor }, 'executor', '执行器');
  if (typeof card.params.executor === 'string' && card.params.executor.trim() && selected !== card.params.executor.trim()) {
    throw new InputError('请使用这张安全卡指定的执行器');
  }
  checkHandedByPage(accounts, selected);
  const input: AccountInput = { name: textParam({ name }, 'name', '账号名称'), executor: selected, credential: key };
  for (const [from, to] of Object.entries(ACCOUNT_CARD_FIELDS)) if (fields[from] !== undefined) input[to] = fields[from];
  if (selected === 'dsh') {
    const draft = input.provider;
    const line = dshProvider.form.lines.find((each) => each.id === (draft as { line?: unknown } | undefined)?.line);
    if (!line) throw new InputError('请选择 dsh 账号的线路');
    onlyFields(draft, ['line', ...line.fields.filter((field) => field.kind !== 'more').map((field) => field.name)], 'dsh 线路');
    if (typeof draft.baseURL === 'string' && /[?#]/.test(draft.baseURL)) throw new InputError('线路地址请去掉查询参数和片段');
    if (Array.isArray(draft.models)) {
      for (const model of draft.models) onlyFields(model, ['id', 'image', 'efforts'], '线路模型');
    }
    const checked = accounts.checkLine(selected, draft);
    const tier = dshCustomStarterTier(checked);
    if (tier) {
      if (input.tiers !== undefined || input.resetTiers !== undefined) throw new InputError('自定义线路会用首个模型配置档位，建好账号后可再调整');
      input.tiers = { standard: tier, light: tier };
    }
    input.provider = checked;
  }
  return input;
}

function destructiveDelete(card: ActionCardRecord, payload: Record<string, unknown>, actor: string, services: CardServices): CardSubmitOutcome {
  const ledger = services.ledger;
  const target = textParam(payload, 'target', '删除目标');
  const confirmName = textParam(payload, 'confirm_name', '确认名称');
  const ctx = actorCtx(actor);
  if (target === 'project') {
    const id = idFrom(card, payload, 'project_id', 'id');
    if (card.project_id !== null && id !== card.project_id) throw new InputError('一张安全卡只能删除它自己那个项目的记录');
    const project = ledger.getProject(id);
    if (confirmName !== project.name) throw new InputError('确认名称要一字不差地等于项目名称');
    ledger.deleteProject(id, confirmName, ctx);
    return {};
  }
  if (target === 'account') {
    const id = idFrom(card, payload, 'account_id', 'id');
    const accounts = serviceOf(services.accounts, '账号管理');
    const account = accounts.get(id);
    if (!account) throw new InputError(`账号不存在：${id}`);
    if (confirmName !== account.name) throw new InputError('确认名称要一字不差地等于账号名称');
    // The service, not the ledger: it also drops the account's credential file.
    accounts.remove(id, ctx, { confirmed: true });
    return {};
  }
  if (target === 'login') {
    const id = idFrom(card, payload, 'login_id', 'id');
    const login = ledger.getMachineLoginById(id);
    if (!login) throw new InputError(`机器自己的登录不存在：${id}`);
    const alias = typeof ledger.loginAliases === 'function' ? ledger.loginAliases()[id] ?? null : null;
    if (confirmName !== (alias ?? id)) throw new InputError('确认名称要一字不差地等于这个机器登录的名字（没起别名时就是它的编号）');
    serviceOf(services.logins, '机器登录管理').removeMachineLogin(login.machine, login.executor, ctx);
    return {};
  }
  if (target === 'machine') {
    const id = idFrom(card, payload, 'machine_id', 'id');
    const machine = ledger.getMachine(id);
    if (!machine) throw new InputError(`机器不存在：${id}`);
    if (confirmName !== machine.host) throw new InputError('确认名称要一字不差地等于机器名');
    ledger.deleteMachine(id, ctx, { confirmed: true });
    return {};
  }
  if (target === 'pool') {
    const id = idFrom(card, payload, 'pool_id', 'id');
    const pool = ledger.nodePools.getPool(id);
    if (!pool) throw new InputError(`算力池不存在：${id}`);
    if (confirmName !== pool.name) throw new InputError('确认名称要一字不差地等于算力池名称');
    if (!poolIsEmptyNow(ledger, id)) throw new InputError('池里仍有节点、受管实例、待核实操作或排队任务');
    ledger.nodePools.deletePool(id, ctx);
    return {};
  }
  throw new InputError(`不认识的删除目标：${target}`);
}

export function directCardHandlers(services: CardServices): Partial<Record<ActionCardKind, CardSubmitHandler>> {
  const ledger = services.ledger;
  return {
    account_create_api_key(card, payload, actor): CardSubmitOutcome {
      const accounts = serviceOf(services.accounts, '账号管理');
      accounts.put(accountCardInput(card, payload, accounts), actorCtx(actor));
      return {};
    },

    account_credential_rotate(card, payload, actor): CardSubmitOutcome {
      const accounts = serviceOf(services.accounts, '账号管理');
      const id = idFrom(card, payload, 'account_id', 'login_id', 'id');
      const value = payload.value !== undefined ? payload.value : payload.credential;
      if (typeof value !== 'string' || value.trim() === '') throw new InputError('账号密钥不能为空');
      const account = accounts.get(id);
      if (!account) throw new InputError(`账号不存在：${id}`);
      checkHandedByPage(accounts, account.executor);
      accounts.setCredential(id, value, actorCtx(actor));
      return {};
    },

    admit_device_or_machine(_card, payload, actor): CardSubmitOutcome {
      const code = textParam(payload, 'code', '六位码');
      const kind = payload.kind === 'machine' || payload.kind === 'device' ? payload.kind : payload.kind === undefined ? 'device' : null;
      if (kind === null) throw new InputError('kind 应为 device 或 machine');
      if (kind === 'device') {
        const found = serviceOf(services.auth, '控制台登录').decideDeviceLogin(code, true, actorCtx(actor), payload.temporary === true);
        if (!found) throw new InputError('没有这个号码，或者它已经过期');
        return {};
      }
      const decided = serviceOf(services.nodes, '节点通道').decide({ code }, true, actorCtx(actor));
      if (decided.state === 'rejected') throw new InputError('这台机器的加入请求已经被拒绝');
      if (decided.state !== 'approved') throw new InputError('这台机器的加入请求已经过期或已经处理过；要接它进来，在那台机器上重新运行加入命令');
      return {};
    },

    passphrase_manage(_card, payload, actor): CardSubmitOutcome {
      const auth = serviceOf(services.auth, '控制台登录');
      if (payload.op === 'clear') { auth.clearPassphrase(); return {}; }
      if (payload.passphrase === undefined && payload.op !== 'set') throw new InputError('要说明是设置主人口令还是清除主人口令');
      const passphrase = payload.passphrase;
      if (typeof passphrase !== 'string' || passphrase === '') throw new InputError('主人口令不能为空');
      auth.setPassphrase(passphrase);
      return {};
    },

    manage_console_sessions(card, payload, actor): CardSubmitOutcome {
      const caller = actor.startsWith('console:') ? actor.slice('console:'.length) : '';
      const desktopTarget =
        payload.op === 'revoke_desktop'
        || typeof payload.desktop_install_id === 'string'
        || typeof payload.install_id === 'string'
        || typeof card.params.desktop_install_id === 'string'
        || typeof card.params.install_id === 'string';
      if (desktopTarget) {
        const installId = idFrom(card, payload, 'desktop_install_id', 'install_id');
        const desktop = serviceOf(services.desktopDevices, '桌面端设备管理');
        try {
          const result = desktop.revokeDesktopClient(installId, actorCtx(actor));
          services.onDesktopRevoked?.({
            installId: result.device.install_id,
            revokedSessionIds: result.revokedSessionIds,
            revokedMachineId: result.revokedMachineId,
          });
          return caller && result.revokedSessionIds.includes(caller) ? { clear_session_cookie: true } : {};
        } catch (err) {
          if (err instanceof DesktopAuthError) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      const auth = serviceOf(services.auth, '控制台登录');
      if (payload.op === 'revoke_others') {
        auth.revokeOthers(caller, actorCtx(actor));
        return {};
      }
      const id = idFrom(card, payload, 'session_id', 'id');
      if (!auth.revokeSession(id, actorCtx(actor))) throw new InputError('这台设备已经退出');
      return caller && id === caller ? { clear_session_cookie: true } : {};
    },

    pool_create_with_token(_card, payload, actor): CardSubmitOutcome {
      const created = ledger.nodePools.createPool({
        id: textParam(payload, 'id', '算力池编号'),
        name: textParam(payload, 'name', '算力池名称'),
        description: optionalText(payload, 'description'),
        project_ids: (payload.project_ids ?? null) as string[] | null,
        max_nodes: (payload.max_nodes ?? null) as number | null,
        trust_local_executors: (payload.trust_local_executors ?? null) as string[] | null,
        ...(payload.tier_defaults !== undefined ? { tier_defaults: payload.tier_defaults as never } : {}),
        token_ttl_ms: (payload.token_ttl_ms ?? null) as number | null,
        ...(payload.provider_binding !== undefined ? { provider_binding: payload.provider_binding as never } : {}),
      }, actorCtx(actor));
      return { one_time_secret: created.token };
    },

    pool_token_manage(card, payload, actor): CardSubmitOutcome {
      const poolId = idFrom(card, payload, 'pool_id', 'id');
      if (payload.op === 'revoke') {
        ledger.nodePools.revokePoolToken(poolId, actorCtx(actor));
        return {};
      }
      const ttlMs = typeof payload.token_ttl_ms === 'number' ? payload.token_ttl_ms : null;
      return { one_time_secret: ledger.nodePools.rotatePoolToken(poolId, { ttlMs }, actorCtx(actor)).token };
    },

    inbound_key_rotate(card, payload, actor): CardSubmitOutcome {
      const sourceId = idFrom(card, payload, 'source_id', 'id');
      return { one_time_secret: serviceOf(services.inbounds, '入站来源').issue(sourceId, actorCtx(actor)).secret };
    },

    wecom_secret_set(_card, payload, actor): CardSubmitOutcome {
      const secret = payload.secret;
      if (typeof secret !== 'string' || secret.trim() === '') throw new InputError('企业微信机器人密钥不能为空');
      serviceOf(services.wecomSecret, '企业微信密钥').set(secret, actorCtx(actor));
      return {};
    },

    machine_isolation_trust(card, payload, actor): CardSubmitOutcome {
      const machineId = idFrom(card, payload, 'machine_id', 'id');
      const trust = payload.trust !== undefined ? payload.trust : payload.external_isolation_trust;
      if (trust === undefined || trust === null) throw new InputError('要给出隔离信任记录 trust');
      if (!ledger.getMachine(machineId)) throw new InputError(`机器不存在：${machineId}`);
      ledger.setMachineIsolationTrust(machineId, trust as never, actorCtx(actor));
      return {};
    },

    security_setting_change(_card, payload, actor): CardSubmitOutcome {
      const key = textParam(payload, 'key', '设置键');
      if (!Object.hasOwn(SETTINGS, key)) throw new InputError(`没有这个配置项：${key}`);
      if (SETTING_RISK_POLICIES[key as keyof typeof SETTING_RISK_POLICIES].delivery !== 'action_card') {
        throw new InputError(`「${key}」不是需要主人亲手改的安全项，请改用 propose_config_change(action_id='setting.update')`);
      }
      services.settings.set(key as never, payload.value as never, actorCtx(actor));
      return {};
    },

    destructive_delete(card, payload, actor): CardSubmitOutcome {
      return destructiveDelete(card, payload, actor, services);
    },
  };
}
