// A page is a fresh owner read. No cursor holds a connection, titles or an authorization grant.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { USAGE_TASK_PAGE_SIZE, type UsageTaskPage } from '../shared/usage.ts';
import { InputError } from './errors.ts';
import { taskRanking, type UsageQuery } from './usage.ts';

const USAGE_RANGE_MAX_MS = 366 * 24 * 60 * 60 * 1000;

// The range the usage page asks for: two instants and the reader's offset from UTC in minutes,
// so that its days are the reader's (docs/design/usage.md §4).
export function usageQuery(url: URL): UsageQuery {
  const from = url.searchParams.get('from') ?? '';
  const to = url.searchParams.get('to') ?? '';
  const tz = Number(url.searchParams.get('tz') ?? '0');
  for (const [name, value] of [['from', from], ['to', to]] as const) {
    if (Number.isNaN(Date.parse(value))) throw new InputError(`${name} 应为一个时刻`);
  }
  if (!Number.isInteger(tz) || Math.abs(tz) > 14 * 60) throw new InputError('tz 应为与 UTC 相差的分钟数');
  // The page asks for 90 days at most; a year bounds what one read of the ledger sums.
  if (Date.parse(to) - Date.parse(from) > USAGE_RANGE_MAX_MS || Date.parse(to) < Date.parse(from)) throw new InputError('时间范围应在一年以内，且开始早于结束');
  const projectId = url.searchParams.get('project');
  const loginIds = [...new Set(url.searchParams.getAll('login').filter(Boolean))].sort();
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), tzOffsetMinutes: tz,
    ...(projectId ? { projectId } : {}), ...(loginIds.length ? { loginIds } : {}) };
}

export interface TaskPageQuery extends UsageQuery {
  page: number;
  version: string | null;
  anchor: string | null;
}

export function taskPageQuery(url: URL): TaskPageQuery {
  const p = url.searchParams;
  const page = p.get('page') ?? '1';
  const version = p.get('version');
  const anchor = p.get('anchor');
  const logins = p.getAll('login');
  if (['from', 'to', 'tz', 'project', 'page', 'version', 'anchor'].some(key => p.getAll(key).length > 1)
    || !/^[1-9]\d{0,7}$/.test(page) || (version !== null && !/^[a-f0-9]{64}$/.test(version))
    || logins.length > 128 || [...logins, ...p.getAll('project'), ...p.getAll('anchor')].some(id => !id.trim() || id.length > 256)) {
    throw new InputError('任务用量的范围或页码无效');
  }
  return { ...usageQuery(url), page: Number(page), version, anchor };
}

export function readTaskPage(db: DatabaseSync, query: TaskPageQuery, check: () => number): UsageTaskPage {
  const { page, version, anchor, ...filters } = query;
  const ranking = taskRanking(filters, 'perf_check()');
  const hash = createHash('sha256').update(JSON.stringify(filters));
  // Stream the ordered groups, keeping only the first, current and selected pages.
  // A late settlement can change any rank, even when the task count stays constant.
  type Rows = UsageTaskPage['tasks'];
  const first: Rows = [];
  let current = first;
  let selected = first;
  let selectedPage = 1;
  let total = 0;
  for (const raw of db.prepare(ranking.sql).iterate(...ranking.params)) {
    check();
    const row = raw as unknown as Rows[number];
    hash.update(JSON.stringify(row));
    if (current.length === USAGE_TASK_PAGE_SIZE) current = [];
    current.push(row);
    const number = Math.floor(total++ / USAGE_TASK_PAGE_SIZE) + 1;
    if (anchor ? row.task_id === anchor : number === page) {
      selected = current;
      selectedPage = number;
    }
  }
  const actual = hash.digest('hex');
  if (!anchor && version && version !== actual) return { tasks: first, total, page: 1, version: actual };
  return { tasks: selected, total, page: selectedPage, version: actual };
}
