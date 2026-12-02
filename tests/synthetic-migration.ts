import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../service/db.ts';

// Each test starts with recorded DDL, independent of today's schema. For the
// intermediate releases with no fixture, run the original steps from version 42.
export function historicalLedger(path: string, version: 43 | 44 | 45 | 46 | 47 | 53 | 57): DatabaseSync {
  const start = version < 47 ? 42 : version;
  {
    using db = new DatabaseSync(path);
    db.exec(readFileSync(new URL(`./fixtures/ledger/schema-v${start}.sql`, import.meta.url), 'utf8'));
    db.prepare("INSERT INTO setting(id,created_at,key,value_json) VALUES ('schema','then','schema_version',?)").run(String(start));
  }
  if (start !== version) advanceUntil(path, version);
  return new DatabaseSync(path);
}

export function advanceUntil(path: string, version: number): void {
  const stop = new Error('historical schema reached');
  try {
    new Db(path, false, { afterMigrationCommit(from) { if (from + 1 === version) throw stop; } }, { copyBeforeUpgrade: false }).close();
  } catch (error) {
    if (error !== stop) throw error;
  }
}

export const HISTORICAL_ROLES = [
  { id: 'implement', name: '实现', description: '改代码、写测试并交付提交。', default_tier: 'execute', permission: 'write', deliverable: 'commit', needs_review: true },
  { id: 'review', name: '审阅', description: '对已有产物进行独立审阅并给出结论（只读）。', default_tier: 'decide', permission: 'read', deliverable: 'verdict', needs_review: false },
  { id: 'analyse', name: '分析', description: '调研、设计、诊断分析并交付报告（只读）。', default_tier: 'decide', permission: 'read', deliverable: 'report', needs_review: false },
  { id: 'verify', name: '验证', description: '执行测试、复现或运维操作并交付报告。', default_tier: 'execute', permission: 'write', deliverable: 'report', needs_review: false },
] as const;
