// Built-in generic Git-backed Skill Sources (`skill_source`, schema v57):
// - Manages Git clones under `<dataDir>/skill-sources/<id>` (reusing Tycho's managed GitHub token
//   via temporary GIT_ASKPASS when fetching GitHub HTTPS repos, never leaking tokens to disk/logs).
// - Projects discovered `<subpath>/<slug>/SKILL.md` (or single-skill `<subpath>/SKILL.md`) directories
//   into `<dataDir>/skills/<slug>` via symlinks/junctions without ever overwriting real local directories
//   or slugs owned by another enabled skill source.
// - Fast `git ls-remote` pre-check makes periodic polling near-zero cost; supports instant sync on
//   manual console clicks and signed GitHub `push` webhook deliveries.
import { setTimeout as delay } from 'node:timers/promises';
import { runGitProcess } from './git-process.ts';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Ctx, Db } from './db.ts';
import { nowIso, writeChange } from './db.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import { isUnsafeSlug } from './skill-catalog.ts';
import {
  canonicalGitRepoKey,
  DEFAULT_SKILL_SOURCE_BRANCH,
  DEFAULT_SKILL_SOURCE_INTERVAL_MS,
  isGitHubHttpsSkillUrl,
  MAX_SKILL_SOURCE_INTERVAL_MS,
  MIN_SKILL_SOURCE_INTERVAL_MS,
  normalizeIncludeSlugs,
  normalizeSkillSubpath,
  type SkillSource,
  type SkillSourceSyncResult,
  type SkippedSkillItem,
} from '../shared/skill-sources.ts';

const MAX_NAME_CHARS = 120;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const SYMLINK_TYPE: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';

interface SkillSourceRow {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  remote_url: string;
  branch: string;
  subpath: string;
  include_slugs_json: string;
  auto_sync_interval_ms: number;
  enabled: number;
  repo_path: string;
  published_commit: string | null;
  synced_slugs_json: string;
  skipped_slugs_json: string;
  last_checked_at: string | null;
  last_synced_at: string | null;
  sync_error: string | null;
}

function redactToken(text: string, token: string | null | undefined): string {
  if (!token) return text;
  return text.split(token).join('[REDACTED]');
}

async function withSkillGitEnv<T>(
  remoteUrl: string,
  githubToken: string | null | undefined,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    SSH_ASKPASS_REQUIRE: 'never',
  };
  if (!githubToken || !isGitHubHttpsSkillUrl(remoteUrl)) {
    return fn(baseEnv);
  }
  const scratchDir = mkdtempSync(join(tmpdir(), 'tycho-skill-git-'));
  const isWin = process.platform === 'win32';
  const askpassPath = join(scratchDir, isWin ? 'git-askpass.cmd' : 'git-askpass.sh');
  const script = isWin
    ? '@echo off\r\necho %~1 | findstr /I "github.com" >nul\r\nif not %errorlevel%==0 exit /b 0\r\necho %~1 | findstr /I "username" >nul\r\nif %errorlevel%==0 (\r\n  echo x-access-token\r\n) else (\r\n  echo %TYCHO_GITHUB_TOKEN%\r\n)\r\n'
    : '#!/bin/sh\ncase "$1" in\n  *[Gg][Ii][Tt][Hh][Uu][Bb].[Cc][Oo][Mm]*)\n    case "$1" in\n      *[Uu]sername*) printf \'%s\\n\' \'x-access-token\' ;;\n      *) printf \'%s\\n\' "$TYCHO_GITHUB_TOKEN" ;;\n    esac\n    ;;\n  *) exit 0 ;;\nesac\n';
  try {
    writeFileSync(askpassPath, script, { mode: 0o700 });
    if (!isWin) chmodSync(askpassPath, 0o700);
    return await fn({
      ...baseEnv,
      TYCHO_GITHUB_TOKEN: githubToken,
      GIT_ASKPASS: askpassPath,
    });
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

async function runGit(repoPath: string | null, args: readonly string[], env: NodeJS.ProcessEnv, secret: string | null, signal: AbortSignal): Promise<string> {
  try {
    const fullArgs = repoPath ? ['-C', repoPath, ...args] : [...args];
    const { stdout } = await runGitProcess(fullArgs, {
      maxBuffer: 16 * 1024 * 1024,
      env, signal,
      timeout: 120_000,
    });
    return stdout.trimEnd();
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const stderr = typeof e.stderr === 'string' ? e.stderr : e.stderr?.toString('utf8') ?? '';
    const detail = redactToken((stderr || e.message || String(err)).trim(), secret);
    throw new InputError(`Git 操作失败（git ${args.slice(0, 3).join(' ')}）：${detail}`);
  }
}

function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string') throw new InputError('技能源名称不能为空');
  const trimmed = raw.trim();
  if (!trimmed) throw new InputError('技能源名称不能为空');
  if (trimmed.length > MAX_NAME_CHARS) throw new InputError(`技能源名称最多 ${MAX_NAME_CHARS} 个字符`);
  return trimmed;
}

function normalizeRemoteUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new InputError('技能源仓库地址不能为空');
  const trimmed = raw.trim();
  if (!trimmed) throw new InputError('技能源仓库地址不能为空');
  if (/[\r\n\0]/.test(trimmed) || trimmed.startsWith('-')) {
    throw new InputError(`技能源仓库地址不合法：${trimmed}`);
  }
  if (/^https?:\/\//i.test(trimmed) || /^git@[^:\s]+:.+/.test(trimmed) || /^ssh:\/\//i.test(trimmed) || /^file:\/\//i.test(trimmed) || existsSync(trimmed)) {
    return trimmed;
  }
  throw new InputError('技能源仓库地址须为 HTTPS / SSH Git URL 或本机存在的 Git 目录');
}

function normalizeBranch(raw: unknown): string {
  const b = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : DEFAULT_SKILL_SOURCE_BRANCH;
  if (!BRANCH_RE.test(b) || b.includes('..') || b.startsWith('-') || b.startsWith('/') || b.endsWith('/')) {
    throw new InputError(`分支名不合法：${b}`);
  }
  return b;
}

function normalizeIntervalMs(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_SKILL_SOURCE_INTERVAL_MS;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new InputError('自动同步间隔必须是非负毫秒数（0 表示仅手动/Webhook 同步）');
  if (n === 0) return 0;
  return Math.max(MIN_SKILL_SOURCE_INTERVAL_MS, Math.min(MAX_SKILL_SOURCE_INTERVAL_MS, Math.round(n)));
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseSkipped(raw: string | null | undefined): SkippedSkillItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is SkippedSkillItem =>
      Boolean(x && typeof x === 'object' && typeof (x as SkippedSkillItem).slug === 'string' && typeof (x as SkippedSkillItem).reason === 'string'),
    );
  } catch {
    return [];
  }
}

function rowToView(row: SkillSourceRow): SkillSource {
  return {
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    name: row.name,
    remote_url: row.remote_url,
    branch: row.branch,
    subpath: row.subpath,
    include_slugs: parseJsonStringArray(row.include_slugs_json),
    auto_sync_interval_ms: row.auto_sync_interval_ms,
    enabled: row.enabled === 1,
    repo_path: row.repo_path,
    published_commit: row.published_commit,
    synced_slugs: parseJsonStringArray(row.synced_slugs_json),
    skipped_slugs: parseSkipped(row.skipped_slugs_json),
    last_checked_at: row.last_checked_at,
    last_synced_at: row.last_synced_at,
    sync_error: row.sync_error,
  };
}

function pathInside(parent: string, child: string): boolean {
  const normParent = resolve(parent);
  const normChild = resolve(child);
  if (normChild === normParent) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`;
  return process.platform === 'win32'
    ? normChild.toLowerCase().startsWith(prefix.toLowerCase())
    : normChild.startsWith(prefix);
}

export interface CreateSkillSourcesOptions {
  dataDir: string;
  skillsDir: string | null;
  githubToken?: () => string | null;
  readOnly?: boolean;
  onChanged?: () => void;
}

export function createSkillSources(db: Db, write: <T>(fn: () => T) => T, options: CreateSkillSourcesOptions) {
  const sourcesRoot = join(options.dataDir, 'skill-sources');
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const queues = new Map<string, Promise<void>>();

  // Checkout, publication, reconfiguration and deletion operate on the same clone.
  function serialized<T>(id: string, operation: () => T | Promise<T>): Promise<T> {
    const result = (queues.get(id) ?? Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return operation();
    });
    const tail = result.then(() => {}, () => {});
    queues.set(id, tail);
    void tail.then(() => { if (queues.get(id) === tail) queues.delete(id); });
    return result;
  }

  function requireRow(id: string): SkillSourceRow {
    const row = db.get<SkillSourceRow>('SELECT * FROM skill_source WHERE id = ?', id);
    if (!row) throw new InputError(`技能源不存在：${id}`);
    return row;
  }

  function listRows(): SkillSourceRow[] {
    return db.all<SkillSourceRow>('SELECT * FROM skill_source ORDER BY created_at ASC, rowid ASC');
  }

  function ownedSlugSources(excludeId?: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const row of listRows()) {
      if (row.id === excludeId || row.enabled !== 1) continue;
      for (const slug of parseJsonStringArray(row.synced_slugs_json)) {
        map.set(slug, row.name);
      }
    }
    return map;
  }

  function pruneOwnedSymlinks(repoPath: string, slugs: readonly string[]): void {
    if (!options.skillsDir || options.readOnly) return;
    for (const slug of slugs) {
      if (isUnsafeSlug(slug)) continue;
      const linkPath = join(options.skillsDir, slug);
      const st = lstatSync(linkPath, { throwIfNoEntry: false });
      if (!st || !st.isSymbolicLink()) continue;
      try {
        const target = resolve(dirname(linkPath), readlinkSync(linkPath));
        if (pathInside(repoPath, target)) {
          unlinkSync(linkPath);
        }
      } catch {
        // Best-effort cleanup of broken symlink belonging to this source.
        try { unlinkSync(linkPath); } catch { /* ignore */ }
      }
    }
  }

  function discoverSkills(
    repoPath: string,
    remoteUrl: string,
    subpath: string,
    includeSlugs: readonly string[],
  ): Map<string, string> {
    const desired = new Map<string, string>();
    const allowSet = includeSlugs.length > 0 ? new Set(includeSlugs) : null;
    const normRepo = resolve(repoPath);
    const baseDir = subpath ? resolve(repoPath, subpath) : normRepo;
    if (!pathInside(repoPath, baseDir) || !existsSync(baseDir)) {
      return desired;
    }

    // Support pointing subpath directly at a single skill directory containing SKILL.md.
    if (existsSync(join(baseDir, 'SKILL.md'))) {
      let slug = basename(baseDir);
      if (baseDir === normRepo) {
        const key = canonicalGitRepoKey(remoteUrl);
        const repoLeaf = key?.split('/').pop() ?? basename(remoteUrl.replace(/[/\\]+$/, '').replace(/\.git$/i, ''));
        slug = includeSlugs[0] ?? repoLeaf;
      }
      if (slug && !isUnsafeSlug(slug) && (!allowSet || allowSet.has(slug))) {
        desired.set(slug, baseDir);
      }
      return desired;
    }

    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (isUnsafeSlug(entry.name)) continue;
      if (allowSet && !allowSet.has(entry.name)) continue;
      const skillDir = join(baseDir, entry.name);
      if (existsSync(join(skillDir, 'SKILL.md'))) {
        desired.set(entry.name, skillDir);
      }
    }
    return desired;
  }

  function allLinksIntact(repoPath: string, slugs: readonly string[]): boolean {
    if (!options.skillsDir) return true;
    for (const slug of slugs) {
      const linkPath = join(options.skillsDir, slug);
      const st = lstatSync(linkPath, { throwIfNoEntry: false });
      if (!st || !st.isSymbolicLink()) return false;
      try {
        const target = resolve(dirname(linkPath), readlinkSync(linkPath));
        if (!pathInside(repoPath, target) || !existsSync(join(target, 'SKILL.md'))) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  function projectSkills(
    sourceId: string,
    repoPath: string,
    desired: Map<string, string>,
    prevSynced: readonly string[],
  ): { synced: string[]; skipped: SkippedSkillItem[]; linksChanged: boolean } {
    if (!options.skillsDir || options.readOnly) {
      return { synced: [...desired.keys()].sort(), skipped: [], linksChanged: false };
    }
    mkdirSync(options.skillsDir, { recursive: true });
    const otherOwners = ownedSlugSources(sourceId);
    const synced: string[] = [];
    const skipped: SkippedSkillItem[] = [];
    let linksChanged = false;

    for (const [slug, srcDir] of [...desired.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const foreignOwner = otherOwners.get(slug);
      if (foreignOwner) {
        skipped.push({ slug, reason: `已被其他技能源「${foreignOwner}」托管` });
        continue;
      }
      const linkPath = join(options.skillsDir, slug);
      const st = lstatSync(linkPath, { throwIfNoEntry: false });
      if (st) {
        if (!st.isSymbolicLink()) {
          skipped.push({ slug, reason: '本地已存在同名非软链目录，已保留本地版本' });
          continue;
        }
        try {
          const existingTarget = resolve(dirname(linkPath), readlinkSync(linkPath));
          if (existingTarget === resolve(srcDir)) {
            synced.push(slug);
            continue;
          }
        } catch {
          // Broken symlink; replace below.
        }
        unlinkSync(linkPath);
        linksChanged = true;
      }
      symlinkSync(srcDir, linkPath, SYMLINK_TYPE);
      synced.push(slug);
      linksChanged = true;
    }

    const syncedSet = new Set(synced);
    for (const oldSlug of prevSynced) {
      if (syncedSet.has(oldSlug)) continue;
      pruneOwnedSymlinks(repoPath, [oldSlug]);
      linksChanged = true;
    }

    return { synced, skipped, linksChanged };
  }

  async function checkout(row: SkillSourceRow, ctx: Ctx, force: boolean): Promise<SkillSourceSyncResult> {
    if (options.readOnly) throw new InputError('只读模式下不能同步技能源');
    const prevSynced = parseJsonStringArray(row.synced_slugs_json);
    const includeSlugs = parseJsonStringArray(row.include_slugs_json);
    const token = options.githubToken?.() ?? null;
    const at = nowIso();

    try {
      const result = await withSkillGitEnv(row.remote_url, token, async (env) => {
        const cloned = existsSync(join(row.repo_path, '.git'));
        if (!force && cloned && row.published_commit && allLinksIntact(row.repo_path, prevSynced)) {
          // Lightweight pre-check: avoid full fetch/reset when remote branch HEAD is unchanged.
          const lsOut = await runGit(null, ['ls-remote', row.remote_url, `refs/heads/${row.branch}`], env, token, signal);
          const remoteSha = lsOut.split(/\s+/)[0]?.trim() || '';
          if (remoteSha && remoteSha === row.published_commit) {
            return { unchanged: true as const, commit: remoteSha };
          }
        }

        mkdirSync(sourcesRoot, { recursive: true });
        if (!cloned) {
          if (existsSync(row.repo_path)) rmSync(row.repo_path, { recursive: true, force: true });
          await runGit(null, ['clone', '--depth', '1', '--branch', row.branch, row.remote_url, row.repo_path], env, token, signal);
        } else {
          await runGit(row.repo_path, ['remote', 'set-url', 'origin', row.remote_url], env, token, signal);
          await runGit(row.repo_path, ['fetch', '--depth', '1', 'origin', row.branch], env, token, signal);
          await runGit(row.repo_path, ['reset', '--hard', 'FETCH_HEAD'], env, token, signal);
        }
        const commit = (await runGit(row.repo_path, ['rev-parse', 'HEAD'], env, token, signal)).trim();
        return { unchanged: false as const, commit };
      });

      signal.throwIfAborted();
      if (result.unchanged) {
        const updated = write(() => {
          db.run(
            'UPDATE skill_source SET last_checked_at = ?, sync_error = NULL, updated_at = ? WHERE id = ?',
            at, at, row.id,
          );
          return rowToView(requireRow(row.id));
        });
        return {
          source: updated,
          changed: false,
          commit: result.commit,
          synced_slugs: updated.synced_slugs,
          skipped: updated.skipped_slugs,
        };
      }

      const desired = discoverSkills(row.repo_path, row.remote_url, row.subpath, includeSlugs);
      const { synced, skipped, linksChanged } = projectSkills(row.id, row.repo_path, desired, prevSynced);
      const changed = result.commit !== row.published_commit || linksChanged || JSON.stringify(synced) !== JSON.stringify(prevSynced);

      const updated = write(() => {
        db.run(
          `UPDATE skill_source
           SET published_commit = ?, synced_slugs_json = ?, skipped_slugs_json = ?,
               last_checked_at = ?, last_synced_at = ?, sync_error = NULL, updated_at = ?
           WHERE id = ?`,
          result.commit,
          JSON.stringify(synced),
          JSON.stringify(skipped),
          at,
          at,
          at,
          row.id,
        );
        if (changed) {
          writeChange(db, 'skill_source.sync', ctx, {}, {
            source_id: row.id,
            name: row.name,
            commit: result.commit,
            synced_slugs: synced,
            skipped_count: skipped.length,
          });
        }
        return rowToView(requireRow(row.id));
      });

      if (changed) options.onChanged?.();
      return {
        source: updated,
        changed,
        commit: result.commit,
        synced_slugs: synced,
        skipped,
      };
    } catch (err) {
      signal.throwIfAborted();
      const msg = redactToken(err instanceof Error ? err.message : String(err), token);
      const updated = write(() => {
        db.run(
          'UPDATE skill_source SET last_checked_at = ?, sync_error = ?, updated_at = ? WHERE id = ?',
          at, msg, at, row.id,
        );
        return rowToView(requireRow(row.id));
      });
      return {
        source: updated,
        changed: false,
        commit: updated.published_commit,
        synced_slugs: updated.synced_slugs,
        skipped: updated.skipped_slugs,
        error: msg,
      };
    }
  }

  function syncSource(id: string, ctx: Ctx, opts: { force?: boolean } = {}): Promise<SkillSourceSyncResult> {
    return serialized(id, () => checkout(requireRow(id), ctx, !!opts.force));
  }

  async function syncMatching(ctx: Ctx, matches: (row: SkillSourceRow) => boolean, force: boolean, stagger = false): Promise<SkillSourceSyncResult[]> {
    signal.throwIfAborted();
    const results: SkillSourceSyncResult[] = [];
    for (const candidate of listRows().filter(matches)) {
      if (stagger && results.length) await delay(100, undefined, { signal });
      const result = await serialized(candidate.id, () => {
        signal.throwIfAborted();
        // A preceding Git operation yielded to HTTP. Recheck deletion, disable, branch and cadence.
        const row = db.get<SkillSourceRow>('SELECT * FROM skill_source WHERE id = ?', candidate.id);
        return row && matches(row) ? checkout(row, ctx, force) : undefined;
      });
      if (result) results.push(result);
    }
    return results;
  }

  const sources = {
    listSources(): SkillSource[] {
      return listRows().map(rowToView);
    },

    getSource(id: string): SkillSource {
      return rowToView(requireRow(id));
    },

    async createSource(
      fields: {
        name: unknown;
        remote_url: unknown;
        branch?: unknown;
        subpath?: unknown;
        include_slugs?: unknown;
        auto_sync_interval_ms?: unknown;
        enabled?: unknown;
        auto_sync?: boolean;
      },
      ctx: Ctx,
    ): Promise<{ source: SkillSource; sync?: SkillSourceSyncResult }> {
      signal.throwIfAborted();
      const name = normalizeName(fields.name);
      const remoteUrl = normalizeRemoteUrl(fields.remote_url);
      const branch = normalizeBranch(fields.branch);
      const subpath = (() => {
        try { return normalizeSkillSubpath(fields.subpath); }
        catch (e) { throw new InputError(e instanceof Error ? e.message : String(e)); }
      })();
      const includeSlugs = (() => {
        try { return normalizeIncludeSlugs(fields.include_slugs); }
        catch (e) { throw new InputError(e instanceof Error ? e.message : String(e)); }
      })();
      const intervalMs = normalizeIntervalMs(fields.auto_sync_interval_ms);
      const enabled = fields.enabled === false ? 0 : 1;
      const id = ulid();
      const repoPath = join(sourcesRoot, id);
      const at = nowIso();

      const created = write(() => {
        if (db.get('SELECT 1 FROM skill_source WHERE name = ?', name)) {
          throw new InputError(`已存在同名技能源：${name}`);
        }
        db.run(
          `INSERT INTO skill_source (
             id, created_at, updated_at, name, remote_url, branch, subpath,
             include_slugs_json, auto_sync_interval_ms, enabled, repo_path
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, at, at, name, remoteUrl, branch, subpath,
          JSON.stringify(includeSlugs), intervalMs, enabled, repoPath,
        );
        writeChange(db, 'skill_source.create', ctx, {}, { source_id: id, name, remote_url: remoteUrl, branch, subpath });
        return rowToView(requireRow(id));
      });

      if (fields.auto_sync !== false && enabled === 1 && !options.readOnly) {
        const sync = await syncSource(id, ctx, { force: true });
        return { source: sync.source, sync };
      }
      return { source: created };
    },

    updateSource(
      id: string,
      patch: {
        name?: unknown;
        remote_url?: unknown;
        branch?: unknown;
        subpath?: unknown;
        include_slugs?: unknown;
        auto_sync_interval_ms?: unknown;
        enabled?: unknown;
      },
      ctx: Ctx,
    ): SkillSource {
      const existing = requireRow(id);
      const nextName = patch.name !== undefined ? normalizeName(patch.name) : existing.name;
      const nextRemoteUrl = patch.remote_url !== undefined ? normalizeRemoteUrl(patch.remote_url) : existing.remote_url;
      const nextBranch = patch.branch !== undefined ? normalizeBranch(patch.branch) : existing.branch;
      const nextSubpath = patch.subpath !== undefined
        ? (() => {
          try { return normalizeSkillSubpath(patch.subpath); }
          catch (e) { throw new InputError(e instanceof Error ? e.message : String(e)); }
        })()
        : existing.subpath;
      const nextIncludeSlugs = patch.include_slugs !== undefined
        ? (() => {
          try { return normalizeIncludeSlugs(patch.include_slugs); }
          catch (e) { throw new InputError(e instanceof Error ? e.message : String(e)); }
        })()
        : parseJsonStringArray(existing.include_slugs_json);
      const nextInterval = patch.auto_sync_interval_ms !== undefined
        ? normalizeIntervalMs(patch.auto_sync_interval_ms)
        : existing.auto_sync_interval_ms;
      const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;

      const remoteChanged = nextRemoteUrl !== existing.remote_url || nextBranch !== existing.branch;
      const disabledNow = existing.enabled === 1 && nextEnabled === 0;
      const prevSynced = parseJsonStringArray(existing.synced_slugs_json);
      const at = nowIso();

      const updated = write(() => {
        if (nextName !== existing.name && db.get('SELECT 1 FROM skill_source WHERE name = ? AND id != ?', nextName, id)) {
          throw new InputError(`已存在同名技能源：${nextName}`);
        }
        db.run(
          `UPDATE skill_source
           SET name = ?, remote_url = ?, branch = ?, subpath = ?,
               include_slugs_json = ?, auto_sync_interval_ms = ?, enabled = ?,
               published_commit = ?, synced_slugs_json = ?, sync_error = NULL, updated_at = ?
           WHERE id = ?`,
          nextName,
          nextRemoteUrl,
          nextBranch,
          nextSubpath,
          JSON.stringify(nextIncludeSlugs),
          nextInterval,
          nextEnabled,
          remoteChanged ? null : existing.published_commit,
          disabledNow ? '[]' : existing.synced_slugs_json,
          at,
          id,
        );
        writeChange(db, 'skill_source.update', ctx, {}, { source_id: id, name: nextName, enabled: nextEnabled === 1 });
        return rowToView(requireRow(id));
      });

      if (disabledNow) {
        pruneOwnedSymlinks(existing.repo_path, prevSynced);
        options.onChanged?.();
      } else if (remoteChanged && existsSync(existing.repo_path)) {
        try { rmSync(existing.repo_path, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      return updated;
    },

    deleteSource(id: string, ctx: Ctx): void {
      const existing = requireRow(id);
      const prevSynced = parseJsonStringArray(existing.synced_slugs_json);
      write(() => {
        db.run('DELETE FROM skill_source WHERE id = ?', id);
        writeChange(db, 'skill_source.delete', ctx, {}, { source_id: id, name: existing.name });
      });
      pruneOwnedSymlinks(existing.repo_path, prevSynced);
      if (existsSync(existing.repo_path)) {
        try { rmSync(existing.repo_path, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      options.onChanged?.();
    },

  };

  return {
    ownedSlugSources,
    listSources: sources.listSources,
    getSource: sources.getSource,
    createSource: sources.createSource,
    updateSource(id: string, patch: Parameters<typeof sources.updateSource>[1] & { sync?: boolean }, ctx: Ctx) {
      return serialized(id, async () => {
        const source = sources.updateSource(id, patch, ctx);
        if (!patch.sync || !source.enabled) return { source };
        const sync = await checkout(requireRow(id), ctx, true);
        return { source: sync.source, sync };
      });
    },
    deleteSource(id: string, ctx: Ctx) {
      return serialized(id, () => sources.deleteSource(id, ctx));
    },
    syncSource,

    syncAll(ctx: Ctx, opts: { force?: boolean } = {}) {
      return syncMatching(ctx, (row) => row.enabled === 1, !!opts.force);
    },

    pollDue(ctx: Ctx, nowMs = Date.now()) {
      return syncMatching(ctx, (row) => {
        if (row.enabled !== 1 || row.auto_sync_interval_ms <= 0) return false;
        const lastMs = row.last_checked_at ? Date.parse(row.last_checked_at) : 0;
        return !Number.isFinite(lastMs) || lastMs <= 0 || nowMs - lastMs >= row.auto_sync_interval_ms;
      }, false, true);
    },

    async syncMatchingGithubPush(repoFullName: string, ref: string | null, ctx: Ctx) {
      const targetKey = canonicalGitRepoKey(repoFullName);
      if (!targetKey) return [];
      const pushedBranch = ref && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
      return syncMatching(ctx, (row) => row.enabled === 1 && canonicalGitRepoKey(row.remote_url) === targetKey
        && (!pushedBranch || row.branch === pushedBranch), true);
    },

    async stop(): Promise<void> {
      shutdown.abort();
      await Promise.all(queues.values());
    },
  };
}

export type SkillSources = ReturnType<typeof createSkillSources>;
