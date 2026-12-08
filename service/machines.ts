// Machines join by themselves (docs/design/nodes.md §1.1): their name, hostname and identity
// come from their own client. What the owner writes about one is its note and (optionally) its
// Host-owned external execution isolation trust record; removing one is revoking it.
import type { MachineStore } from '../runner/snapshot.ts';
import type { Ctx, Ledger, MachineRecord } from './ledger.ts';
import { DegradedError, InputError } from './errors.ts';
import { IsolationError, parseNodeTrustRecord, type NodeTrustRecord } from './execution-isolation.ts';

const NOTE_CHARS = 200;

export function createMachines({ ledger }: {
  ledger: Pick<Ledger, 'getMachine' | 'listMachines' | 'setMachineNote' | 'deleteMachine' | 'dispatchConditions'>
    & Partial<Pick<Ledger, 'setMachineIsolationTrust'>>;
}) {
  // The console and the Router's tools both write through here, so the owner's rule that
  // what the service is set up with stands until an inventory is done is kept here once,
  // rather than beside each caller. Reads stay open: an inventory reads, it does not write.
  function steady(): void {
    if (ledger.dispatchConditions().recovering) throw new DegradedError('服务正在恢复清点，现在不能改机器');
  }
  return {
    get: (id: string): MachineRecord | undefined => ledger.getMachine(id),
    list: (): MachineRecord[] => ledger.listMachines(),
    getIsolationTrust(id: string): NodeTrustRecord | null {
      return ledger.getMachine(id)?.externalIsolationTrust ?? null;
    },
    setNote(id: string, note: unknown, ctx: Ctx): MachineRecord {
      if (note !== null && typeof note !== 'string') throw new InputError('备注应为文字');
      if (typeof note === 'string' && note.trim().length > NOTE_CHARS) throw new InputError(`备注最多 ${NOTE_CHARS} 个字`);
      steady();
      ledger.setMachineNote(id, note, ctx);
      return ledger.getMachine(id)!;
    },
    setIsolationTrust(id: string, rawTrust: unknown, ctx: Ctx): MachineRecord {
      const existing = ledger.getMachine(id);
      if (!existing) throw new InputError(`机器不存在：${id}`);
      if (!ledger.setMachineIsolationTrust) throw new InputError('当前账本不支持写入外部隔离信任配置');
      let parsed: NodeTrustRecord | null = null;
      if (rawTrust !== null) {
        if (typeof rawTrust !== 'object' || Array.isArray(rawTrust)) {
          throw new InputError('外部隔离信任配置应为对象或 null');
        }
        const raw = rawTrust as Record<string, unknown>;
        const candidate = Object.hasOwn(raw, 'nodeId') ? raw : { ...raw, nodeId: existing.nodeId };
        try {
          parsed = parseNodeTrustRecord(candidate);
        } catch (err) {
          if (err instanceof IsolationError) throw new InputError(`外部隔离信任配置无效：${err.message}`);
          throw err;
        }
        if (parsed.nodeId !== existing.nodeId) {
          throw new InputError(`外部隔离信任配置的节点标识（${parsed.nodeId}）与机器 ${id} 的注册标识（${existing.nodeId}）不一致`);
        }
      }
      steady();
      ledger.setMachineIsolationTrust(id, parsed, ctx);
      return ledger.getMachine(id)!;
    },
    remove(id: string, ctx: Ctx, options: { confirmed?: boolean } = {}): void {
      steady();
      ledger.deleteMachine(id, ctx, options);
    },
  } satisfies MachineStore & Record<string, unknown>;
}
export type Machines = ReturnType<typeof createMachines>;
