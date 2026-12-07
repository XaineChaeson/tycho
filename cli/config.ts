// `tycho config`: inspect, override, and reset centralized settings (including `internal`
// engineering/policy parameters intentionally kept out of the Console Settings UI).
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { dataDirOf, lockFile, prepareDataDir } from '../service/config.ts';
import { InputError } from '../service/errors.ts';
import { openLedger } from '../service/ledger.ts';
import { acquireLock, elsewhereText } from '../service/lock.ts';
import { createSettings, SETTINGS, settingKey, settingVisibility, type Definition, type SettingEntry, type SettingKey, type SettingValue } from '../service/settings.ts';
import { serviceResetSetting, serviceSetSetting, serviceSettings, serviceState } from './service-client.ts';
import type { Cli } from './system.ts';

// The command's own manual, exported so `tycho config --help` and `tycho config help` are the one
// text (cli/main.ts answers the former from here rather than keeping a second copy).
export const HELP = `tycho config：查看与覆写配置表（含仅限运维调整的 internal 参数）

用法：
  tycho config list [--internal] [--overridden] [--json]
                             查看配置项、生效值、默认值与可见性；--internal 包含内部工程参数
  tycho config get <键名> [--json]
                             查看单个配置项的当前生效值与说明
  tycho config set <键名> <值> [--json]
                             按配置表类型与边界校验并写入覆写（服务运行时实时生效）
  tycho config reset <键名> [--json]
                             恢复该配置项的默认值
  tycho config help          这段说明`;

const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseConfigCliValue(key: SettingKey, raw: string): SettingValue<SettingKey> {
  const def: Definition = SETTINGS[key];
  switch (def.type) {
    case 'boolean': {
      const lower = raw.trim().toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'on' || lower === 'yes') return true;
      if (lower === 'false' || lower === '0' || lower === 'off' || lower === 'no') return false;
      throw new InputError(`${key} 应为 true/false（或 1/0、on/off）`);
    }
    case 'integer':
    case 'port': {
      const trimmed = raw.trim();
      if (!/^-?\d+$/.test(trimmed)) throw new InputError(`${key} 应为整数`);
      return Number(trimmed);
    }
    case 'duration': {
      const trimmed = raw.trim().toLowerCase();
      if (/^\d+$/.test(trimmed)) return Number(trimmed);
      const match = /^(\d+)(ms|s|m|h|d)$/.exec(trimmed);
      if (!match) throw new InputError(`${key} 应为毫秒整数或带单位时长（如 30s、15m、6h、14d）`);
      return Number(match[1]) * DURATION_UNITS[match[2]!]!;
    }
    case 'logins': {
      const trimmed = raw.trim();
      if (trimmed === '') return [];
      if (trimmed.startsWith('[')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new InputError(`${key} 的 JSON 数组格式不正确`);
        }
        if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
          throw new InputError(`${key} 应为字符串数组`);
        }
        return parsed;
      }
      return trimmed.split(',').map((item) => item.trim()).filter((item) => item !== '');
    }
    default:
      return raw;
  }
}

function formatValue(entry: Pick<SettingEntry, 'type' | 'value'> | { type: Definition['type']; value: unknown }): string {
  const { type, value } = entry;
  if (type === 'logins') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'duration' && typeof value === 'number') {
    if (value === 0) return '0';
    if (value % 86_400_000 === 0) return `${value} (${value / 86_400_000}d)`;
    if (value % 3_600_000 === 0) return `${value} (${value / 3_600_000}h)`;
    if (value % 60_000 === 0) return `${value} (${value / 60_000}m)`;
    if (value % 1_000 === 0) return `${value} (${value / 1_000}s)`;
    return `${value}ms`;
  }
  if (typeof value === 'string') return value === '' ? '""' : value;
  return String(value);
}

function defaultEntries(includeInternal: boolean): SettingEntry[] {
  const list: SettingEntry[] = [];
  for (const [key, def] of Object.entries(SETTINGS) as [SettingKey, Definition][]) {
    const visibility = settingVisibility(key);
    if (!includeInternal && visibility === 'internal') continue;
    const { group, title, help, type, restart = false, advanced: _adv, visibility: _vis, default: fallback, ...rest } = def;
    list.push({
      key, group, title, help, type, ...rest, default: fallback, restart, visibility,
      advanced: visibility !== 'standard',
      value: fallback,
      stored: false,
      overridden: false,
      updated_at: null,
      updated_by: null,
    });
  }
  return list;
}

function withOfflineSettings<T>(dataDir: string, writeMode: boolean, err: (line: string) => void, fn: (settings: ReturnType<typeof createSettings>) => T): T {
  const dbPath = join(dataDir, 'ledger.db');
  if (!writeMode && !existsSync(dbPath)) {
    // No ledger yet: read-only callers see declared defaults without creating files.
    throw new Error('NO_LEDGER');
  }
  if (writeMode) {
    prepareDataDir(dataDir);
    const lock = lockFile(dataDir);
    acquireLock(lock, err);
    try {
      const ledger = openLedger(dbPath);
      try {
        return fn(createSettings({ ledger }));
      } finally {
        ledger.close();
      }
    } finally {
      rmSync(lock, { force: true });
    }
  }
  const ledger = openLedger(dbPath);
  try {
    return fn(createSettings({ ledger }));
  } finally {
    ledger.close();
  }
}

export async function configCommand(cli: Cli, args: string[]): Promise<number> {
  const [action = 'help', ...rest] = args;
  if (action === 'help' || action === '--help' || action === '-h') {
    cli.out(HELP);
    return 0;
  }

  let asJson = false;
  let includeInternal = false;
  let onlyOverridden = false;
  const positional: string[] = [];
  for (const arg of rest) {
    if (arg === '--json') asJson = true;
    else if (arg === '--internal') includeInternal = true;
    else if (arg === '--overridden') onlyOverridden = true;
    else if (arg.startsWith('--')) {
      cli.err(`不认识的选项：${arg}。用法见 tycho config help。`);
      return 2;
    } else {
      positional.push(arg);
    }
  }

  const dataDir = dataDirOf(cli.system.env, cli.system.home);
  const state = await serviceState(dataDir);
  if (state.state === 'held') {
    cli.err(state.elsewhere === undefined
      ? `数据目录 ${dataDir} 正被进程 ${state.pid} 占用且尚未就绪，稍后再试。`
      : `数据目录 ${dataDir} 的锁在另一台机器上，本机接管不了。${elsewhereText(lockFile(dataDir), state.elsewhere)}`);
    return 1;
  }

  const loadAll = async (withInternal: boolean): Promise<SettingEntry[]> => {
    if (state.state === 'running') return serviceSettings(state, withInternal);
    try {
      return withOfflineSettings(dataDir, false, cli.err, (settings) => settings.list({ includeInternal: withInternal }));
    } catch (err) {
      if ((err as Error).message === 'NO_LEDGER') return defaultEntries(withInternal);
      throw err;
    }
  };

  if (action === 'list') {
    if (positional.length > 0) {
      cli.err(`多了一个参数：${positional[0]}。用法见 tycho config help。`);
      return 2;
    }
    let items = await loadAll(includeInternal);
    if (onlyOverridden) items = items.filter((item) => item.overridden);
    if (asJson) {
      cli.out(JSON.stringify({ settings: items }, null, 2));
      return 0;
    }
    if (items.length === 0) {
      cli.out(onlyOverridden ? '当前没有任何已覆写的配置项。' : '没有可显示的配置项。');
      return 0;
    }
    for (const item of items) {
      const mark = item.overridden ? ' [已覆写]' : '';
      const vis = item.visibility === 'internal' ? ' (internal)' : item.visibility === 'advanced' ? ' (advanced)' : '';
      cli.out(`${item.key}${vis} = ${formatValue(item)}${mark}  # ${item.title}`);
    }
    return 0;
  }

  if (action === 'get') {
    if (positional.length !== 1) {
      cli.err('tycho config get 需要指定一个配置键名。用法见 tycho config help。');
      return 2;
    }
    const key = settingKey(positional[0]!);
    const items = await loadAll(true);
    const found = items.find((item) => item.key === key);
    if (!found) throw new InputError(`没有这个配置项：${key}`);
    if (asJson) {
      cli.out(JSON.stringify(found, null, 2));
      return 0;
    }
    cli.out(`${found.key} = ${formatValue(found)}`);
    cli.out(`默认：${formatValue({ type: found.type, value: found.default })}`);
    cli.out(`可见性：${found.visibility}${found.overridden ? '（已覆写）' : '（默认值）'}`);
    cli.out(`说明：${found.help}`);
    return 0;
  }

  if (action === 'set') {
    if (positional.length !== 2) {
      cli.err('tycho config set 需要指定 <键名> 和 <值>。用法见 tycho config help。');
      return 2;
    }
    const key = settingKey(positional[0]!);
    const parsed = parseConfigCliValue(key, positional[1]!);
    const entries = state.state === 'running'
      ? await serviceSetSetting(state, key, parsed)
      : withOfflineSettings(dataDir, true, cli.err, (settings) => {
        settings.set(key, parsed, { actor: 'cli' });
        return settings.list({ includeInternal: true });
      });
    const updated = entries.find((item) => item.key === key)!;
    if (asJson) {
      cli.out(JSON.stringify(updated, null, 2));
      return 0;
    }
    cli.out(`已设置 ${updated.key} = ${formatValue(updated)}${updated.restart ? '（重启服务后生效）' : ''}`);
    return 0;
  }

  if (action === 'reset') {
    if (positional.length !== 1) {
      cli.err('tycho config reset 需要指定一个配置键名。用法见 tycho config help。');
      return 2;
    }
    const key = settingKey(positional[0]!);
    const entries = state.state === 'running'
      ? await serviceResetSetting(state, key)
      : withOfflineSettings(dataDir, true, cli.err, (settings) => {
        settings.reset(key, { actor: 'cli' });
        return settings.list({ includeInternal: true });
      });
    const updated = entries.find((item) => item.key === key)!;
    if (asJson) {
      cli.out(JSON.stringify(updated, null, 2));
      return 0;
    }
    cli.out(`已重置 ${updated.key} 为默认值 ${formatValue(updated)}`);
    return 0;
  }

  cli.err(`不认识的子命令：tycho config ${action}。用法见 tycho config help。`);
  return 2;
}
