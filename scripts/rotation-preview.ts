// Read a completed inventory only. A budget supplied here cannot authorize a filesystem change.
import { readFileSync } from 'node:fs';
import { rotationBudget } from '../service/backup-rotation.ts';

const [, , file, limit] = process.argv;
if (!file || !limit || !/^\d+$/.test(limit)) throw new Error('请提供轮换复扫报告和预算字节数');
const report = JSON.parse(readFileSync(file, 'utf8'));
if (report.action !== 'rescan' || !report.capacity) throw new Error('复扫报告不完整，容量未知');
const { allocated, reclaimable } = report.capacity;
console.log(JSON.stringify({ ...report, capacity: rotationBudget(allocated, reclaimable, Number(limit)) }, null, 2));
