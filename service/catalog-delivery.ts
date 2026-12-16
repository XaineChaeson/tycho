// Only a confirmed projection can suppress another delivery. Native clients need a
// self-contained way back to the current index even when they dropped earlier turns.
import { createHash } from 'node:crypto';
import { InputError } from './errors.ts';
import type { ContextRow } from './messages.ts';
import type { Ledger } from './ledger.ts';
import type { Material, RouterMaterial } from './router-material.ts';
import { heldLaunch } from './router-context-launch.ts';

export const catalogVersion = (text: string) => createHash('sha256').update(text).digest('hex');
const bytes = (text: string) => Buffer.byteLength(text);
export type CatalogFit = { mode: 'full' | 'partial' | 'none' | 'empty'; version: string; text: string };

export function catalogPage(catalog: string, version: string, offset = 0) {
  const current = catalogVersion(catalog);
  if (version !== current && !(version === 'current' && offset === 0)) throw new InputError('目录版本或授权已变，用 catalog_version=current 从头读取。');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > catalog.length || /[\uDC00-\uDFFF]/.test(catalog.charAt(offset))) {
    throw new InputError('请使用上页返回的 next_offset');
  }
  let end = offset;
  let room = 8192;
  for (const c of catalog.slice(offset)) {
    room -= bytes(c);
    if (room < 0) break;
    end += c.length;
  }
  return { catalog_version: current, text: catalog.slice(offset, end), next_offset: end === catalog.length ? null : end };
}

export function fitCatalog({catalog, skills = ''}: RouterMaterial, room: number, previous?: string): CatalogFit {
  const version = catalogVersion(catalog);
  if (!catalog) return { mode: 'empty', version, text: '' };
  const full = { mode: 'full', version, text: catalog } as const;
  if (previous === undefined && bytes(catalog) <= room) return full;
  const rows = catalog.split('\n');
  const count = rows.filter(line => line.startsWith('- ')).length;
  const pending = rows.filter(line => line.includes('[待复核]')).length;
  let text = '[tycho] ' + (previous === undefined ? '' : '目录已更新，旧条目失效。')
    + 'Wiki 与技能目录 ' + count + ' 项' + (pending ? '，待复核 ' + pending : '')
    + '。list_wiki(catalog_version="' + version + '") 读全，按 next_offset 填 offset 续读。正文用 read_wiki。';
  const max = Math.min(room, 2048);
  if (previous !== undefined) {
    const before = new Set(previous.split('\n'));
    const now = new Set(rows);
    const removed = [...before].filter(row => row.startsWith('- ') && !now.has(row)).length;
    const added = rows.filter(row => row.startsWith('- ') && !before.has(row));
    text += ' 替换或撤下 ' + removed + ' 行，新增或改写 ' + added.length + ' 行。';
    if (added.length && bytes(text + '\n' + added.join('\n')) <= max) text += '\n' + added.join('\n');
  }
  if (skills && !text.endsWith(skills) && bytes(text + '\n' + skills) <= max) text += '\n' + skills;
  if (bytes(catalog) <= room && bytes(text) >= bytes(catalog)) return full;
  return bytes(text) <= room ? { mode: 'partial', version, text } : { mode: 'none', version, text: '' };
}

export function planCatalog(knowledge: RouterMaterial, room: number, prior?: string, material?: CatalogFit): CatalogFit {
  const version = catalogVersion(knowledge.catalog);
  if (material?.version === version) return { ...material, text: '' };
  if (!knowledge.catalog && prior) {
    const text = '[tycho] Wiki 与技能目录已清空，旧条目全部失效。';
    return { version, mode: bytes(text) <= room ? 'empty' : 'none', text: bytes(text) <= room ? text : '' };
  }
  return fitCatalog(knowledge, room, prior);
}

function key(context: ContextRow, mode: string, version: string) {
  return mode + ':' + catalogVersion(JSON.stringify([context.id, context.project_id, context.lead_id, context.login_id,
    context.session_ref, heldLaunch(context).privilege_domain, mode, version]));
}

export function catalogMemory(ledger: Pick<Ledger, 'setContextCatalog'>, limit: () => number) {
  const previous = new Map<string, string>();
  const issued = new Map<string, symbol>();
  function plan(context: ContextRow, knowledge: RouterMaterial, material?: Material | null) {
    const held = heldLaunch(context).catalog_digest;
    const version = catalogVersion(knowledge.catalog);
    const ticket = { nonce: Symbol(), session: context.session_ref, held };
    issued.set(context.id, ticket.nonce);
    if (issued.size > 512) issued.delete(issued.keys().next().value!);
    if (!material && context.session_ref && typeof held === 'string') {
      const mode = (['full', 'partial', 'empty'] as const).find(m => key(context, m, version) === held);
      if (mode) return { mode, version, text: '', ticket };
    }
    // An unrecognized digest authorizes no delta. Clear stale entries on legacy resumes too.
    const old = previous.get(String(held));
    const matched = old && ['full', 'partial', 'empty'].some(mode => key(context, mode, catalogVersion(old)) === held);
    const prior = material || !held ? undefined : matched ? old : knowledge.catalog ? undefined : 'unknown';
    const room = Math.max(0, limit() - bytes(material?.text ?? '') - 7);
    return { ...planCatalog(knowledge, room, prior, material?.catalogFit), ticket };
  }
  function confirm(context: ContextRow, knowledge: RouterMaterial, fit: ReturnType<typeof plan>) {
    if (issued.get(context.id) !== fit.ticket.nonce) return;
    issued.delete(context.id);
    if (fit.ticket.session && context.session_ref !== fit.ticket.session) return;
    if (!context.session_ref || fit.mode === 'none' || fit.version !== catalogVersion(knowledge.catalog)) return;
    const digest = key(context, fit.mode, fit.version);
    const launch = heldLaunch(context);
    if (digest === launch.catalog_digest) return;
    if (fit.ticket.held !== launch.catalog_digest ||
        !ledger.setContextCatalog(context.id, context.session_ref, digest, typeof launch.catalog_digest === 'string' ? launch.catalog_digest : null)) return;
    context.launch_json = JSON.stringify({ ...launch, catalog_digest: digest });
    if (typeof launch.catalog_digest === 'string') previous.delete(launch.catalog_digest);
    if (bytes(knowledge.catalog) <= 128 * 1024) previous.set(digest, knowledge.catalog);
    if (previous.size > 64) previous.delete(previous.keys().next().value!);
  }
  return { plan, confirm };
}
