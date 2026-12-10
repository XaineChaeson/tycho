// What became of a machine, in the owner's words: the material it came in under, its drain, its
// evidence, its registration and its instance, one line per fact. Here rather than in the general
// label catalogue because these five facts are one subject, and a page that shows four of them is
// showing something else.
import { localeMap, t } from './i18n.ts';
import { formatTime } from './time.ts';

// The endings of a spawned machine, each its own fact (§1.3). `material` is about the quota
// it came in under: whether any material that could still let a machine in is out there.
export interface MachineEnds {
  material: { live: number; live_until: string | null; ended_at: string | null; ended_why: 'used' | 'expired' | 'revoked' | null };
  drain_at: string | null;
  evidence_at: string | null;
  left_at: string | null;
  left_reason: 'leave' | 'revoked' | 'destroyed' | null;
  destroyed_at: string | null;
  destroyed_by: string | null;
  retained_at?: string | null;
  retained_by?: string | null;
  // The same external instance enrolled again under a new registration (node-pools): this row is
  // the ghost of that instance, told apart from one that was destroyed or deliberately kept.
  superseded_at?: string | null;
  superseded_by_id?: string | null;
  // Its rounds that ended judged gone: their output never comes back, so its evidence is
  // never confirmed, and that is not something still to wait for.
  lost_rounds: number;
}

interface MachineEndLine { key: 'material' | 'drain' | 'evidence' | 'left' | 'destroyed'; label: string; done: boolean; text: string }

const MATERIAL_ENDED: Readonly<Record<'used' | 'expired' | 'revoked', string>> = localeMap({
  used: 'sh.labels.materialEnded.used',
  expired: 'sh.labels.materialEnded.expired',
  revoked: 'sh.labels.materialEnded.revoked',
});
const LEFT_TEXT: Readonly<Record<'leave' | 'revoked' | 'destroyed', string>> = localeMap({
  leave: 'sh.labels.leftReason.leave',
  revoked: 'sh.labels.leftReason.revoked',
  destroyed: 'sh.labels.leftReason.destroyed',
});

// Whether a quota's materials could still let a machine in: said the same on the quota and
// on each machine that came in under it. None live and no ending: no round has been handed
// one yet, which is not a material that lapsed.
const neverHanded = (material: MachineEnds['material']): boolean => material.live === 0 && material.ended_at === null;
export function materialText(material: MachineEnds['material'], now: Date = new Date()): string {
  if (material.live > 0) return t('sh.labels.material.live', { count: material.live, until: formatTime(material.live_until, now) });
  return neverHanded(material)
    ? t('sh.labels.material.neverHanded')
    : t('sh.labels.material.ended', { why: MATERIAL_ENDED[material.ended_why ?? 'expired'], at: formatTime(material.ended_at, now) });
}

function evidenceText(ends: MachineEnds, at: (value: string | null) => string): string {
  if (ends.evidence_at !== null) return t('sh.labels.evidence.confirmed', { at: at(ends.evidence_at) });
  if (ends.lost_rounds > 0) {
    return ends.lost_rounds === 1
      ? t('sh.labels.evidence.lostOne')
      : t('sh.labels.evidence.lostMany', { count: ends.lost_rounds });
  }
  return t('sh.labels.evidence.pending');
}

// One line per fact, in the order they normally come. A fact not reached says so in its own
// words: in particular an ended registration is never read as a released instance — only a
// report from the skill that made it says that. The instance line answers whichever of the three
// endings reached it: a report that it was destroyed, the owner's decision to keep it, or the same
// instance enrolling again under a new registration.
function instanceText(ends: MachineEnds, at: (value: string | null) => string): string {
  if (ends.destroyed_at !== null) return t('sh.labels.machineEnd.destroyed.confirmed', { at: at(ends.destroyed_at), by: ends.destroyed_by ?? '—' });
  if (ends.retained_at) return t('sh.labels.machineEnd.destroyed.retained', { at: at(ends.retained_at), by: ends.retained_by ?? '—' });
  if (ends.superseded_at) return t('sh.labels.machineEnd.destroyed.superseded', { at: at(ends.superseded_at), by: ends.superseded_by_id ?? '—' });
  return t('sh.labels.machineEnd.destroyed.pending');
}

export function machineEndLines(ends: MachineEnds, now: Date = new Date()): MachineEndLine[] {
  const at = (value: string | null): string => formatTime(value, now);
  const { material } = ends;
  return [
    { key: 'material', label: t('sh.labels.machineEnd.material.label'), done: material.live === 0 && !neverHanded(material), text: materialText(material, now) },
    {
      key: 'drain',
      label: t('sh.labels.machineEnd.drain.label'),
      done: ends.drain_at !== null,
      text: ends.drain_at === null ? t('sh.labels.machineEnd.drain.active') : t('sh.labels.machineEnd.drain.stopped', { at: at(ends.drain_at) }),
    },
    { key: 'evidence', label: t('sh.labels.machineEnd.evidence.label'), done: ends.evidence_at !== null, text: evidenceText(ends, at) },
    {
      key: 'left',
      label: t('sh.labels.machineEnd.left.label'),
      done: ends.left_at !== null,
      text: ends.left_at === null
        ? t('sh.labels.machineEnd.left.active')
        : t('sh.labels.machineEnd.left.ended', { at: at(ends.left_at), reason: LEFT_TEXT[ends.left_reason ?? 'leave'] }),
    },
    {
      key: 'destroyed',
      label: t('sh.labels.machineEnd.destroyed.label'),
      done: ends.destroyed_at !== null || (ends.retained_at ?? null) !== null || (ends.superseded_at ?? null) !== null,
      text: instanceText(ends, at),
    },
  ];
}
