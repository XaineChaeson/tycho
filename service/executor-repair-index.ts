// Retiring a job and preserving its request identity must commit together.
import type { ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import type { Ledger } from './ledger.ts';
import type { CanonicalRepairIntent } from './executor-repair-dispatch.ts';
import { RepairRequestConflictError } from './errors.ts';

const REPAIR_REQUEST_INDEX_KEY = 'wp4_repair_requests_v1';
const REPAIR_REQUEST_INDEX_MAX = 200;
const retiredKey = (id: string) => 'executor_repair_retired.' + id;

interface StoredRepairRequestRecord {
  request_id: string;
  intent_digest: string;
  intent: CanonicalRepairIntent;
  job_id: string;
  job_snapshot: ExecutorUpdateJobView;
  recorded_at: string;
}

type RequestIndexLedger = Partial<Pick<Ledger, 'jobWatermark' | 'noteJobWatermark'>>;

export function readRepairRequestIndex(ledger: RequestIndexLedger): StoredRepairRequestRecord[] {
  const raw = ledger.jobWatermark?.(REPAIR_REQUEST_INDEX_KEY);
  if (raw == null) return [];
  try {
    const parsed = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) throw new Error();
    const valid = parsed.filter(
      (item): item is StoredRepairRequestRecord => Boolean(
        item
        && typeof item === 'object'
        && typeof (item as StoredRepairRequestRecord).request_id === 'string'
        && typeof (item as StoredRepairRequestRecord).intent_digest === 'string'
        && typeof (item as StoredRepairRequestRecord).job_id === 'string'
        && (item as StoredRepairRequestRecord).intent
        && typeof (item as StoredRepairRequestRecord).intent === 'object'
        && (item as StoredRepairRequestRecord).job_snapshot
        && typeof (item as StoredRepairRequestRecord).job_snapshot === 'object',
      ),
    );
    if (valid.length !== parsed.length) throw new Error();
    return valid;
  } catch {
    throw new RepairRequestConflictError('无法核对修复请求历史，已停止提交');
  }
}

export function saveRepairRequestRecord(ledger: RequestIndexLedger, record: StoredRepairRequestRecord): void {
  if (!ledger.noteJobWatermark) return;
  const rest = readRepairRequestIndex(ledger).filter((item) => item.request_id !== record.request_id);
  const next = [record, ...rest].slice(0, REPAIR_REQUEST_INDEX_MAX);
  ledger.noteJobWatermark(REPAIR_REQUEST_INDEX_KEY, JSON.stringify(next));
}

export function checkRetiredRequest(ledger: RequestIndexLedger, id: string): void {
  if (ledger.jobWatermark?.(retiredKey(id)) != null) {
    throw new RepairRequestConflictError('这次修复的详细记录已过期，请先核对原机状态再发起新请求');
  }
}

export function retireRepairJobs(
  jobs: ExecutorUpdateJobView[],
  read: (key: string, fallback: null) => unknown,
  write: (key: string, value: unknown) => void,
): void {
  const retired = jobs.filter(job => job.install_request && job.finished_at);
  if (!retired.length) return;
  const records = readRepairRequestIndex({ jobWatermark: key => read(key, null) });
  let changed = false;
  for (const job of retired) {
    // Keep only a used-ID marker beyond the detailed replay window, never output or credentials.
    write(retiredKey(job.install_request!), job.id);
    const record = records.find(item => item.request_id === job.install_request && item.job_id === job.id);
    if (record) {
      record.job_snapshot = job;
      changed = true;
    }
  }
  if (changed) write(REPAIR_REQUEST_INDEX_KEY, JSON.stringify(records));
}
