// The small reading helpers `service/triggers.ts` uses on what a caller sent: the digest an
// occurrence is deduplicated by, the rule's own text and explanation, the `{{name}}` placeholders
// of an instruction, and the zone a rule's moments are read in. They are pure and depend on
// nothing of the trigger tables, so they live here rather than in the (ceilinged) trigger service.
import { createHash } from 'node:crypto';
import { hostZone, type Schedule } from './schedule.ts';
import { InputError } from './errors.ts';

export const sha256 = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex');

export const iso = (date: Date): string => date.toISOString();
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function text(value: unknown, what: string, limit: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw new InputError(`${what}不能为空`);
  if (value.length > limit) throw new InputError(`${what}最多 ${limit} 个字`);
  return value.trim();
}

// An optional explanation: empty is no explanation.
export function optionalText(value: unknown, what: string, limit: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new InputError(`${what}要是一段文字`);
  const trimmed = value.trim();
  if (trimmed.length > limit) throw new InputError(`${what}最多 ${limit} 个字`);
  return trimmed;
}

// `{{name}}` takes a scalar of the event's data; nothing else is evaluated or fetched (§3).
export function substitute(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (whole, key: string) => {
    const value = data[key];
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : whole;
  });
}

export const zoneOf = (schedule: Schedule): string => (schedule.kind === 'cron' ? schedule.zone : hostZone());
