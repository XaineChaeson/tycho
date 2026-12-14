import { normalizePoolId } from '../shared/node-pools.ts';
import { InputError } from './errors.ts';

export function normalizeMachineId(machineId: string | null | undefined): string | null | undefined {
  if (machineId === undefined || machineId === null) return machineId;
  const trimmed = machineId.trim();
  if (trimmed === '') throw new InputError('目标机器不能为空字符串；取消固定请传 null');
  return trimmed;
}

export function matchesTaskPin(task: { machine_id: string | null; machine_uid?: string | null },
  machine: { id: string; uid?: string } | undefined): boolean {
  return task.machine_id === null || (!!task.machine_uid && task.machine_id === machine?.id && task.machine_uid === machine.uid);
}

export function normalizePoolIdOpt(poolId: string | null | undefined): string | null | undefined {
  if (poolId === undefined || poolId === null) return poolId;
  const trimmed = normalizePoolId(poolId);
  if (trimmed === '') throw new InputError('目标算力池不能为空字符串；取消指定请传 null');
  return trimmed;
}
