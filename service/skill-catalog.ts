import { ADAPTERS } from '../adapters/all.ts';
import type { NodeSkillsManifest, NodeSkillsReport } from '../shared/node-protocol.ts';
// Native <dataDir>/skills/ directory catalog, top-level Registry Map validation, and
// Project x Machine effective context calculator. Zero runtime dependencies (Node 24 built-ins only).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { WIKI_LOADINGS, type WikiLoading } from '../shared/wiki.ts';
import type { ContextEffectiveMode, ContextFitDiagnostic, ContextFitDiagnostics } from '../shared/collaboration.ts';
import {
  DEFAULT_SKILL_BINDING,
  directorySkillId,
  type DirectorySkill,
  type IgnoredSkillEntry,
  type SkillDirectoryScan,
  type SkillRegistryBinding,
  type SkillRegistryMap,
} from '../shared/skill-catalog.ts';
import { InputError } from './errors.ts';
import { fittedText } from './wiki-brief.ts';
import type { WikiLimits } from './wiki-limits.ts';

export const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_FALLBACK_DESC_CHARS = 300;
const RESERVED_WINDOWS_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const BLOCK_SCALAR_HEADER_RE = /^([|>])(?:([+-])(\d*)|(\d*)([+-]?))(?:[ \t]+#.*)?$/;

export interface ParsedSkillMarkdown {
  name: string;
  description: string;
  body: string;
}

const compareCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

const WINDOWS_ILLEGAL_SLUG_RE = /[<>:"|?*\x00-\x1f]/;

export function isUnsafeSlug(slug: string): boolean {
  return (
    slug === '' ||
    slug !== slug.trim() ||
    slug.length > 128 ||
    slug.startsWith('.') ||
    slug.includes('/') ||
    slug.includes('\\') ||
    slug.includes('..') ||
    slug.includes('\0') ||
    WINDOWS_ILLEGAL_SLUG_RE.test(slug) ||
    slug === '__proto__' ||
    slug === 'constructor' ||
    slug === 'prototype'
  );
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('"')) {
    let end = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === '\\') {
        i += 1;
        continue;
      }
      if (trimmed[i] === '"') {
        end = i;
        break;
      }
    }
    if (end !== -1) {
      const quoted = trimmed.slice(0, end + 1);
      try {
        return JSON.parse(quoted) as string;
      } catch {
        return quoted
          .slice(1, -1)
          .replace(/\\(["\\\/bfnrt])/g, (_m, ch: string) => {
            if (ch === 'n') return '\n';
            if (ch === 'r') return '\r';
            if (ch === 't') return '\t';
            if (ch === 'b') return '\b';
            if (ch === 'f') return '\f';
            return ch;
          });
      }
    }
  }
  if (trimmed.startsWith("'")) {
    let end = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          i += 1;
          continue;
        }
        end = i;
        break;
      }
    }
    if (end !== -1) {
      return trimmed.slice(1, end).replace(/''/g, "'");
    }
  }
  return trimmed.replace(/[ \t]+#.*$/, '').trim();
}

function decodeBlockScalar(lines: readonly string[], style: '|' | '>', explicitIndent: number): string {
  let baseIndent = explicitIndent;
  if (baseIndent <= 0) {
    for (const line of lines) {
      if (line.trim() === '') continue;
      if (line.startsWith('\t')) {
        baseIndent = 1;
      } else {
        baseIndent = /^ */.exec(line)![0]!.length;
      }
      break;
    }
  }
  const stripped = lines.map((line) => {
    if (line.trim() === '') return '';
    if (line.startsWith('\t') && baseIndent === 1) return line.slice(1);
    const spaces = /^ */.exec(line)![0]!.length;
    return line.slice(Math.min(spaces, baseIndent));
  });
  while (stripped.length > 0 && stripped.at(-1) === '') stripped.pop();
  if (stripped.length === 0) return '';
  if (style === '|') return stripped.join('\n').trim();

  // Folded scalar (`>`, `>-`, `>+`): fold single newlines between normal-indent lines into spaces,
  // preserve paragraph breaks (empty lines) and newlines around more-indented lines.
  let out = '';
  let emptyCount = 0;
  let prevKind: 'none' | 'normal' | 'more' = 'none';
  for (const line of stripped) {
    if (line === '') {
      if (prevKind !== 'none') emptyCount += 1;
      continue;
    }
    const isMore = line.startsWith(' ') || line.startsWith('\t');
    if (prevKind === 'none') {
      out = line;
    } else if (!isMore && prevKind === 'normal') {
      out += emptyCount === 0 ? ` ${line}` : `${'\n'.repeat(emptyCount)}${line}`;
    } else {
      out += `${'\n'.repeat(emptyCount + 1)}${line}`;
    }
    emptyCount = 0;
    prevKind = isMore ? 'more' : 'normal';
  }
  return out.trim();
}

function parseFrontmatterFields(frontmatter: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === '' || /^[ \t]*#/.test(line)) continue;
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const rest = match[2]!.trimEnd();
    const blockMatch = BLOCK_SCALAR_HEADER_RE.exec(rest.trim());
    if (blockMatch) {
      const style = blockMatch[1] as '|' | '>';
      const indentStr = blockMatch[3] || blockMatch[4] || '';
      const explicitIndent = indentStr === '' ? 0 : Number.parseInt(indentStr, 10);
      const blockLines: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (next.trim() === '') {
          blockLines.push(next);
          i += 1;
          continue;
        }
        if (/^[ \t]/.test(next)) {
          blockLines.push(next);
          i += 1;
          continue;
        }
        break;
      }
      fields[key] = decodeBlockScalar(blockLines, style, explicitIndent);
      continue;
    }
    fields[key] = unquoteYamlScalar(rest);
  }
  return fields;
}

function fallbackDescription(body: string, fallbackName: string): string {
  const lines = body.split(/\r?\n/).map((line) => line.trim());
  const prose = lines.find(
    (line) =>
      line !== '' &&
      !line.startsWith('#') &&
      !line.startsWith('```') &&
      !line.startsWith('<!--') &&
      !line.startsWith('---') &&
      !line.startsWith('***'),
  );
  return prose ? clip(prose, MAX_FALLBACK_DESC_CHARS) : fallbackName;
}

export function parseSkillMarkdown(raw: string, fallbackName: string): ParsedSkillMarkdown {
  // A file may carry a BOM or leading blank lines; the frontmatter is only read from the top.
  const text = (raw.startsWith('\uFEFF') ? raw.slice(1) : raw).replace(/^(?:[ \t]*\r?\n)+/, '');

  let fields: Record<string, string> = {};
  let bodyRaw = text;

  const fmMatch = /^---[ \t]*\r?\n(?:---[ \t]*(?:\r?\n|$)|([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (fmMatch) {
    const fmContent = fmMatch[1] ?? '';
    fields = parseFrontmatterFields(fmContent);
    bodyRaw = text.slice(fmMatch[0].length);
  }

  const body = bodyRaw.trim();
  const name = fields.name?.trim() || fallbackName;
  const description = fields.description?.trim() || fallbackDescription(body, fallbackName);

  return { name, description, body };
}

// ---- Registry Map normalization & validation ----

export function normalizeBinding(raw: unknown): SkillRegistryBinding {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      enabled: DEFAULT_SKILL_BINDING.enabled,
      loading: DEFAULT_SKILL_BINDING.loading,
      project_ids: DEFAULT_SKILL_BINDING.project_ids,
      machine_ids: DEFAULT_SKILL_BINDING.machine_ids,
    };
  }
  const obj = raw as Record<string, unknown>;
  let enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_SKILL_BINDING.enabled;
  const loading: WikiLoading = (WIKI_LOADINGS as readonly unknown[]).includes(obj.loading)
    ? (obj.loading as WikiLoading)
    : DEFAULT_SKILL_BINDING.loading;

  let projectIds: string[] | null = null;
  if (obj.project_ids === null) {
    projectIds = null;
  } else if (Array.isArray(obj.project_ids)) {
    const cleaned = [...new Set(obj.project_ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))].sort(compareCodePoint);
    projectIds = cleaned;
    if (cleaned.length === 0 || obj.project_ids.some((id) => typeof id !== 'string' || id.trim() === '')) enabled = false;
  } else if (Object.hasOwn(obj, 'project_ids')) {
    enabled = false;
    projectIds = [];
  }

  let machineIds: string[] | null = null;
  if (obj.machine_ids === null || obj.machine_ids === undefined) {
    machineIds = null;
  } else if (Array.isArray(obj.machine_ids)) {
    machineIds = [...new Set(obj.machine_ids.filter((id): id is string => typeof id === 'string' && id.trim() !== ''))].sort(compareCodePoint);
  }

  return { enabled, loading, project_ids: projectIds, machine_ids: machineIds };
}

export function parseSkillRegistry(raw: unknown, explicitOnly = false): SkillRegistryMap {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const map: SkillRegistryMap = {};
  for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isUnsafeSlug(slug)) continue;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    // Legacy defaults used for local discovery do not constitute an explicit remote grant.
    if (explicitOnly) {
      const { enabled, project_ids, machine_ids, loading } = value as Partial<SkillRegistryBinding>;
      if (enabled !== true || !loading || !WIKI_LOADINGS.includes(loading) ||
          ![project_ids, machine_ids].every(ids => ids === null || (Array.isArray(ids) &&
            ids.every(id => typeof id === 'string' && id !== '' && id === id.trim())))) continue;
    }
    map[slug] = normalizeBinding(value);
  }
  return map;
}

export function validateMachineIds(input: unknown, knownMachines: readonly string[]): string[] | null {
  if (input === null) return null;
  if (!Array.isArray(input)) {
    throw new InputError('machine_ids 必须为 null（全部机器）或机器编号数组');
  }
  if (input.some((id) => typeof id !== 'string' || id === '')) {
    throw new InputError('machine_ids 必须为 null（全部机器）或非空机器编号列表');
  }
  if (input.length === 0) {
    throw new InputError('指定机器时 machine_ids 至少包含一台机器；全部机器请填 null');
  }
  const machineSet = new Set(knownMachines);
  const machineIds = [...new Set(input as string[])].sort(compareCodePoint);
  for (const id of machineIds) {
    if (!machineSet.has(id)) throw new InputError(`机器不存在：${id}`);
  }
  return machineIds;
}

export function validateSkillBinding(
  input: unknown,
  knownProjects: readonly string[],
  knownMachines: readonly string[] = [],
): SkillRegistryBinding {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new InputError('技能绑定配置必须是一个对象');
  }
  const obj = input as Record<string, unknown>;

  if (typeof obj.enabled !== 'boolean') {
    throw new InputError('enabled 必须是布尔值');
  }

  if (!(WIKI_LOADINGS as readonly unknown[]).includes(obj.loading)) {
    throw new InputError(`加载方式只能是 ${WIKI_LOADINGS.join('、')}`);
  }
  const loading = obj.loading as WikiLoading;

  const projectSet = new Set(knownProjects);
  let projectIds: string[] | null;
  if (obj.project_ids === null) {
    projectIds = null;
  } else if (Array.isArray(obj.project_ids)) {
    if (obj.project_ids.some((id) => typeof id !== 'string' || id === '')) {
      throw new InputError('project_ids 必须为 null（全局）或非空项目编号列表');
    }
    if (obj.project_ids.length === 0) {
      throw new InputError('指定项目时 project_ids 至少包含一个项目编号；全局适用请填 null');
    }
    projectIds = [...new Set(obj.project_ids as string[])].sort(compareCodePoint);
    for (const id of projectIds) {
      if (!projectSet.has(id)) throw new InputError(`项目不存在：${id}`);
    }
  } else {
    throw new InputError('project_ids 必须为 null（全局）或项目编号数组');
  }

  const machineIds = obj.machine_ids === undefined ? null : validateMachineIds(obj.machine_ids, knownMachines);

  return { enabled: obj.enabled, loading, project_ids: projectIds, machine_ids: machineIds };
}

// ---- Safe read-only directory scanner ----

export function scanSkillDirectory(skillsDir: string, registry: SkillRegistryMap): SkillDirectoryScan {
  const skills: DirectorySkill[] = [];
  const ignored: IgnoredSkillEntry[] = [];

  let entries: Dirent[];
  try {
    const dirStat = statSync(skillsDir);
    if (!dirStat.isDirectory()) return { dir: skillsDir, skills, ignored };
    entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => compareCodePoint(a.name, b.name));
  } catch {
    return { dir: skillsDir, skills, ignored };
  }

  for (const entry of entries) {
    const slug = entry.name;
    if (slug.startsWith('.')) continue;
    if (isUnsafeSlug(slug)) {
      ignored.push({ name: slug, reason: '技能目录名包含非法路径字符（已忽略）' });
      continue;
    }

    const childPath = join(skillsDir, slug);
    let childStat;
    try {
      childStat = statSync(childPath);
    } catch {
      ignored.push({ name: slug, reason: '链接目标不存在或无法读取' });
      continue;
    }

    if (!childStat.isDirectory()) {
      if (slug.toLowerCase().endsWith('.md')) {
        ignored.push({ name: slug, reason: '非标准技能目录（需为 <技能名>/SKILL.md）' });
      }
      continue;
    }

    const skillFile = join(childPath, 'SKILL.md');
    let fileStat;
    try {
      fileStat = statSync(skillFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const reason = code === 'EACCES' || code === 'EPERM' ? '链接目标不存在或无法读取' : '目录内缺少 SKILL.md（已忽略）';
      ignored.push({ name: slug, reason });
      continue;
    }

    if (!fileStat.isFile()) {
      ignored.push({ name: slug, reason: '目录内缺少 SKILL.md（已忽略）' });
      continue;
    }

    if (fileStat.size > MAX_SKILL_FILE_BYTES) {
      ignored.push({ name: slug, reason: 'SKILL.md 超过 256 KiB 上限（已忽略）' });
      continue;
    }

    let raw: string;
    try {
      raw = readFileSync(skillFile, 'utf8');
    } catch {
      ignored.push({ name: slug, reason: '链接目标不存在或无法读取' });
      continue;
    }

    if (utf8Bytes(raw) > MAX_SKILL_FILE_BYTES) {
      ignored.push({ name: slug, reason: 'SKILL.md 超过 256 KiB 上限（已忽略）' });
      continue;
    }

    const parsed = parseSkillMarkdown(raw, slug);
    const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
    const rawBinding = Object.hasOwn(registry, slug) ? registry[slug] : undefined;
    const binding = normalizeBinding(rawBinding);

    skills.push({
      slug,
      id: directorySkillId(slug),
      name: parsed.name,
      description: parsed.description,
      body: parsed.body,
      bytes: utf8Bytes(parsed.body),
      sha256,
      rel_path: `skills/${slug}/SKILL.md`,
      binding,
      // No SKILL.md is written by tycho any more; kept for the shared shape only.
    });
  }

  return { dir: skillsDir, skills, ignored };
}

// ---- Directory skills: revisions, applicability and the effective context over them ----

// Deterministic positive integer derived from the first 7 hex chars of sha256 (max 0x0fffffff).
export function revisionFromHash(sha256: string): number {
  const parsed = Number.parseInt(sha256.slice(0, 7), 16);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

// Effective revision for a directory skill: combines content sha256 AND active loading mode so
// toggling on_demand <-> resident invalidates in-flight snapshots and cached executor sessions.
export function revisionForDirectorySkill(sha256: string, loading: WikiLoading): number {
  const combined = createHash('sha256').update(`${sha256}\0${loading}`, 'utf8').digest('hex');
  return revisionFromHash(combined);
}

export function skillApplies(binding: SkillRegistryBinding, project: string | null, machine: string | null): boolean {
  const { enabled, project_ids: projects, machine_ids: machines } = binding;
  return enabled && (projects === null || (project !== null && projects.includes(project)))
    && (machines === null || (machines.length > 0 && (machine === null || machines.includes(machine))));
}

// The directory skills this project and machine may use, global ones first and each group by
// slug. A skill bound to machines is only offered on one of them; an empty machine list is
// fail-closed.
export function applicableDirectorySkills(
  skillsDir: string,
  registry: SkillRegistryMap,
  projectId: string | null,
  machineId: string | null = null,
): DirectorySkill[] {
  const { skills } = scanSkillDirectory(skillsDir, registry);
  const matched = skills.filter(skill => skillApplies(skill.binding, projectId, machineId));

  const rank = ({ binding }: DirectorySkill): number =>
    binding.project_ids === null ? 0 : 1;

  matched.sort((a, b) => rank(a) - rank(b) || compareCodePoint(a.slug, b.slug));
  return matched;
}

// A project-wide reader has no selected machine. Show only bindings a machine in its range could use.
export function projectSkillMachines(binding: SkillRegistryBinding, machines: { has(id: string): boolean }): string[] | null {
  return binding.machine_ids === null ? null : binding.machine_ids.filter(id => machines.has(id));
}

// Deterministic, filesystem-safe directory name a migration gives a skill it places on disk.
export function slugForLedgerEntry(title: string, id: string): string {
  const suffix = id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-6) || 'ledger';
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  if (ascii.length < 2 || RESERVED_WINDOWS_NAMES.test(ascii)) {
    return `tycho-k-${suffix}`;
  }
  return ascii;
}

// ---- Effective Context Calculator ----

const SKILL_RULE = '以下为本任务适用的技能（引用写 `编号@修订号`）；与任务目标或验收标准冲突时以验收标准为准。';
const SKILL_CATALOG_RULE = '需要时读取本文件同目录下对应技能文件：';
const CATALOG_TRIGGER_CHARS = 120;

// Keep catalog lines compact so verbose skill descriptions never bloat every round's brief.
export function compactTrigger(raw: string, maxChars = CATALOG_TRIGGER_CHARS): string {
  const limit = Math.max(16, Math.floor(maxChars));
  const single = raw.replace(/\s+/g, ' ').trim();
  if (single.length <= limit) return single;
  return `${single.slice(0, limit - 1).trimEnd()}…`;
}

const citationOf = (skill: DirectorySkill): string =>
  `${skill.id}@${revisionForDirectorySkill(skill.sha256, skill.binding.loading)}`;

function skillText(skill: DirectorySkill, level = '###'): string {
  return `${level} ${skill.name}（${citationOf(skill)}）\n\n什么时候用：${skill.description}\n\n${skill.body.trim()}\n`;
}

// Where a round's snapshot carries a skill's text: the path its catalog line names. One path, so a
// line never points at a file the snapshot did not write.
export const skillFile = (skill: Pick<DirectorySkill, 'slug'>): string => `skills/${skill.slug}/SKILL.md`;

type Delivery = { summary: string; version: string; text: string; cards: Map<string, string>; reader: boolean };
const catalogLine = (skill: DirectorySkill, omitted = false, delivery?: Delivery): string =>
  delivery?.reader ? '- ' + delivery.summary : omitted
    ? `- ${skill.name}（${citationOf(skill)}）：${compactTrigger(skill.description)}（快照体积受限，正文未附带）`
    : `- ${skill.name}（${citationOf(skill)}）：${compactTrigger(skill.description)}。正文：本文件同目录的 \`${skillFile(skill)}\``;

interface SkillShaping {
  delivery?: ReadonlyMap<string, Delivery>;
  nativeSlugs?: ReadonlySet<string>;
  foldedIds?: ReadonlySet<string>;
  omittedIds?: ReadonlySet<string>;
}

const heldNatively = (skill: DirectorySkill, shaping: SkillShaping): boolean =>
  skill.binding.project_ids === null && (shaping.nativeSlugs?.has(skill.slug) ?? false);

const scopedResident = ({ binding }: DirectorySkill): boolean =>
  binding.project_ids !== null && binding.loading === 'resident';

const fullText = (skill: DirectorySkill, shaping: SkillShaping): boolean =>
  scopedResident(skill) && !(shaping.foldedIds?.has(skill.id) ?? false);

export function skillSections(
  entries: readonly DirectorySkill[],
  projectName: string,
  shaping: SkillShaping = {},
): string {
  const carried = entries.filter((skill) => !heldNatively(skill, shaping));
  const resident = carried.filter((skill) => fullText(skill, shaping));
  const listed = carried.filter((skill) => !fullText(skill, shaping));
  const residentText = (skill: DirectorySkill) => {
    const d = shaping.delivery?.get(skill.slug);
    return skillText(skill) + (d?.reader ? '用 read_skill 查引用卡，skill_id 为 host:' + skill.slug + '，version 为 ' + d.version + '\n' : '');
  };
  const rule = listed.some(s => shaping.delivery?.get(s.slug)?.reader)
    ? '需要时用 read_skill 传 skill_id 和 version，按返回的 references 选读操作卡。' : SKILL_CATALOG_RULE;
  const part = (heading: string, list: readonly DirectorySkill[]): string =>
    list.length === 0 ? '' : `## ${heading}\n\n${list.map(residentText).join('\n')}\n`;
  const catalogSection = listed.length === 0 ? ''
    : `## 技能\n\n${rule}\n\n${listed.map((skill) => catalogLine(skill, shaping.omittedIds?.has(skill.id) ?? false, shaping.delivery?.get(skill.slug))).join('\n')}\n\n`;
  const body = part(`项目技能（${projectName}）`, resident) + catalogSection;
  return body === '' ? '' : resident.length === 0 && listed.every(s => shaping.delivery?.get(s.slug)?.reader)
    ? body : `${SKILL_RULE}\n\n${body}`;
}

export interface FittedSkills {
  citations?: string[];
  native?: { slug: string; digest: string }[];
  reader?: boolean;
  // The brief's skill material, fitted to what the round's Wiki left of the budget.
  sections: string;
  // The skill texts this snapshot carries, for a skill the target machine has no native copy of.
  files: { path: string; text: string }[];
  // Intersection of machine scopes for the frozen delivery. Null means any eligible machine.
  machine_ids: string[] | null;
  // Asked for by the console's context preview: what each skill of the scope became. A round
  // itself never asks, so a snapshot records what was delivered and not the fitting report.
  diagnostics?: ContextFitDiagnostics;
}

export function nativeSkillRoot(report: NodeSkillsReport | null | undefined, executor: string | null, managed: boolean) {
  const support = executor === null || !Object.hasOwn(ADAPTERS, executor) ? null : ADAPTERS[executor]!.nativeSkills;
  if (executor === null || !support || (managed && !support.managed)) return;
  return report?.native?.[executor];
}

// A local directory owns its name, never the team's version. The receipt covers the entire
// authorized manifest, so a mismatch cannot prove even one of its linked items is current.
export function nativeSkillSlugs(report: NodeSkillsReport | null | undefined, executor: string | null,
  managed: boolean, manifest?: NodeSkillsManifest): Set<string> {
  const root = nativeSkillRoot(report, executor, managed);
  if (!root || !report?.digest || report.error !== undefined || report.digest !== manifest?.digest) return new Set();
  return new Set(manifest.items.map(item => item.slug).filter(slug =>
    root.linked.includes(slug) && report.synced.includes(slug) && !root.local.includes(slug)));
}

export interface FitSkillsInput {
  delivery?: SkillShaping['delivery'];
  // The skills this project x this machine may use (applicableDirectorySkills).
  entries: readonly DirectorySkill[];
  projectName: string;
  nativeSlugs?: ReadonlySet<string>;
  limits: WikiLimits;
  // What the round's Wiki took of the same budgets, so one setting governs both (§4.1).
  taken?: { briefBytes?: number; snapshotBytes?: number };
  diagnostics?: boolean;
}

// Fits one round's skills within the budgets the Wiki already took its share of (§4.1). A single
// body over the per-body cap is cut, the longest resident bodies become catalog lines, and what
// still does not fit is cut — each step saying so in the brief. Fitting never blocks a dispatch,
// and native entries are diagnosed without spending the brief budget.
export function fitSkillsForRound(input: FitSkillsInput): FittedSkills {
  const briefBytes = Math.max(0, input.limits.briefBytes - (input.taken?.briefBytes ?? 0));
  const snapshotBytes = Math.max(0, input.limits.snapshotBytes - (input.taken?.snapshotBytes ?? 0));
  // A scope with no skill still reports its empty fitting: "nothing applies" is an answer, and the
  // preview must be able to say so rather than show an unknown.
  if (input.entries.length === 0) {
    return {
      sections: '', files: [], machine_ids: null,
      ...(input.diagnostics === true
        ? { diagnostics: { brief_bytes: 0, brief_limit_bytes: briefBytes, snapshot_bytes: 0, snapshot_limit_bytes: snapshotBytes, entries: [] } }
        : {}),
    };
  }
  // The whole body of each skill before any cut, for the preview's own report.
  const rawBytesOf = new Map(input.entries.map((skill) => [skill.id, utf8Bytes(skill.body)]));
  const clipped = new Set<string>();

  const warnings: string[] = [];
  const entries = input.entries.map((skill) => {
    if (heldNatively(skill, input) || (input.delivery?.get(skill.slug)?.reader && !scopedResident(skill)) || utf8Bytes(skill.body) <= input.limits.entryBytes) return skill;
    warnings.push(`${citationOf(skill)} 正文超出单条上限，已由 Tycho 截断`);
    clipped.add(skill.id);
    return { ...skill, body: fittedText(skill.body, input.limits.entryBytes) };
  });

  const folded = new Set<string>();
  const shaping: SkillShaping = {
    ...(input.nativeSlugs === undefined ? {} : { nativeSlugs: input.nativeSlugs }),
    foldedIds: folded, delivery: input.delivery,
  };
  const sectionsOf = (omittedIds?: ReadonlySet<string>): string =>
    skillSections(entries, input.projectName, omittedIds === undefined ? shaping : { ...shaping, omittedIds });
  let sections = sectionsOf();
  if (utf8Bytes(sections) > briefBytes) {
    // The longest resident bodies go to catalog lines first, the way the Wiki's own fitting works.
    const residents = entries
      .filter(scopedResident)
      .sort((a, b) => utf8Bytes(b.body) - utf8Bytes(a.body));
    const foldedNames: string[] = [];
    for (const skill of residents) {
      if (utf8Bytes(sections) <= briefBytes) break;
      folded.add(skill.id);
      foldedNames.push(citationOf(skill));
      sections = sectionsOf();
    }
    if (foldedNames.length > 0) warnings.push(`常驻技能超出说明上限，已将 ${foldedNames.join('、')} 转为按需目录`);
  }

  const carried = entries.filter((skill) => !heldNatively(skill, shaping));
  const files: { path: string; text: string }[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const skill of carried) {
    const delivery = input.delivery?.get(skill.slug);
    if (delivery?.reader) continue;
    const group = fullText(skill, shaping) ? [] : [{ path: skillFile(skill),
      text: delivery && !clipped.has(skill.id) ? delivery.text : skillText(skill, '#') }];
    for (const [path, text] of delivery?.cards ?? []) group.push({ path: 'skills/' + skill.slug + '/' + path, text });
    const bytes = group.reduce((n, f) => n + utf8Bytes(f.text), 0);
    if (used + bytes > snapshotBytes) {
      omitted.push(skill.id);
      continue;
    }
    used += bytes;
    files.push(...group);
  }
  if (omitted.length > 0) {
    const names = omitted.map((id) => citationOf(entries.find((skill) => skill.id === id)!));
    warnings.push(`快照技能文件超出上限，已省略 ${names.join('、')} 的正文或引用卡文件`);
    sections = sectionsOf(new Set(omitted));
  }

  if (utf8Bytes(sections) > briefBytes) warnings.push('技能说明超出上限，已由 Tycho 截断');
  const warning = warnings.length > 0 ? warnings.join('；') : undefined;
  if (warning !== undefined) sections = `> 注意：${warning}。\n\n${sections}`;
  const truncated = utf8Bytes(sections) > briefBytes;
  if (truncated) sections = fittedText(sections, briefBytes);
  let machineIds: string[] | null = null;
  const written = new Set(files.map(({ path }) => skillSlugOf(path)));
  for (const skill of entries) {
    const { binding, slug } = skill;
    if (binding.machine_ids === null || heldNatively(skill, shaping)) continue;
    if (!fullText(skill, shaping) && !written.has(slug) && !input.delivery?.get(slug)?.reader) continue;
    const allowed = binding.machine_ids;
    machineIds = machineIds === null ? allowed : machineIds.filter((machine) => allowed.includes(machine));
  }
  return {
    sections, files, machine_ids: machineIds,
    ...(!truncated && carried.some(s => input.delivery?.get(s.slug)?.reader) ? { reader: true } : {}),
    ...(input.diagnostics === true
      ? {
        diagnostics: skillDiagnostics({
          entries, shaping, folded, clipped,
          omitted: new Set(omitted), files, rawBytesOf, sections, briefBytes, snapshotBytes,
        }),
      }
      : {}),
  };
}

// What each skill of the scope became in this round's input, as the context preview reports it.
// `effective_mode` says how the skill reached the round; `loading` keeps the binding's own fact.
function skillDiagnostics(input: {
  entries: readonly DirectorySkill[];
  shaping: SkillShaping;
  folded: ReadonlySet<string>;
  clipped: ReadonlySet<string>;
  omitted: ReadonlySet<string>;
  files: readonly { path: string; text: string }[];
  rawBytesOf: ReadonlyMap<string, number>;
  sections: string;
  briefBytes: number;
  snapshotBytes: number;
}): ContextFitDiagnostics {
  const fileOf = new Map(input.files.filter(file => file.path.split('/').length === 3).map((file) => [skillSlugOf(file.path), file.text]));
  const entries: ContextFitDiagnostic[] = input.entries.map((skill) => {
    const native = heldNatively(skill, input.shaping);
    const fileText = fileOf.get(skill.slug);
    let mode: ContextEffectiveMode;
    let reason: string | undefined;
    if (input.folded.has(skill.id)) {
      mode = 'folded_to_catalog';
      reason = '常驻正文超出说明上限，已转为目录行';
    } else if (input.clipped.has(skill.id)) {
      mode = 'clipped';
      reason = '正文超出单条上限，已由 Tycho 截断';
    } else if (native) {
      mode = 'native_synced';
      reason = '由目标执行器原生发现';
    } else if (fileText !== undefined) {
      mode = 'snapshot_file';
    } else if (fullText(skill, input.shaping)) {
      mode = 'resident';
    } else {
      // Every other skill keeps its catalog line, so it is never absent from the round; only its
      // text may not have fit the snapshot, and the line says so.
      mode = 'catalog';
      if (input.shaping.delivery?.get(skill.slug)?.reader) reason = '按本轮目录用 read_skill 读取正文及引用卡。';
      if (input.omitted.has(skill.id)) reason = '快照预算不够，正文没有随本轮送出；目录行已注明';
    }
    // The bytes of this skill's own rendering that reach the round: its text, its snapshot file or
    // its catalog line — never a second measure of the same thing.
    let fitted: number;
    if (input.omitted.has(skill.id) && fileText === undefined && !input.folded.has(skill.id)) {
      fitted = utf8Bytes(catalogLine(skill, true));
    } else if (fileText !== undefined) {
      fitted = utf8Bytes(fileText);
    } else if (mode === 'native_synced') {
      fitted = 0;
    } else if (mode === 'catalog' || mode === 'folded_to_catalog') {
      fitted = utf8Bytes(catalogLine(skill, input.omitted.has(skill.id), input.shaping.delivery?.get(skill.slug)));
    } else {
      fitted = utf8Bytes(skillText(skill));
    }
    return {
      id: skill.id, kind: 'skill', title: skill.name, loading: scopedResident(skill) ? 'resident' : 'on_demand',
      effective_mode: mode, raw_bytes: input.rawBytesOf.get(skill.id) ?? utf8Bytes(skill.body),
      fitted_bytes: fitted, ...(reason === undefined ? {} : { reason }),
    };
  });
  return {
    brief_bytes: utf8Bytes(input.sections),
    brief_limit_bytes: input.briefBytes,
    snapshot_bytes: input.files.reduce((sum, file) => sum + utf8Bytes(file.text), 0),
    snapshot_limit_bytes: input.snapshotBytes,
    entries,
  };
}

// The slug a skill file path names: `skills/<slug>/SKILL.md` (`skillFile`).
const skillSlugOf = (path: string): string => path.split('/')[1] ?? path;

// Leads see the project-only summary. The Worker receives the authorized material.
export function routerSkillsCatalog(
  entries: readonly DirectorySkill[],
  options: { catalogTriggerMaxChars?: number } = {},
): string {
  const scoped = entries.filter(({ binding }) => binding.project_ids !== null);
  if (scoped.length === 0) return '';
  const maxChars = options.catalogTriggerMaxChars ?? CATALOG_TRIGGER_CHARS;
  const lines = scoped.map((skill) => `- ${skill.name}：${compactTrigger(skill.description, maxChars)}（${citationOf(skill)}）`);
  return `[tycho 技能] 项目技能（按适用范围随轮次提供）：\n${lines.join('\n')}`;
}
