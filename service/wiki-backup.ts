// The snapshot selects the managed repositories. Git snapshots refs and objects together;
// filesystem copies of .git could pair a new ref with an incomplete object database.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { openStoppedLedger } from './db.ts';

const run = promisify(execFile);
export interface WikiBundle {
  id: string;
  location: 'default' | 'vault';
  head: string;
  branch: string | null;
}

interface Vault {
  id: string;
  repo_path: string;
  branch: string;
  remote_url: string | null;
  published_commit: string | null;
}

function repository(dataDir: string, { location, id }: Pick<WikiBundle, 'id' | 'location'>): string {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw new Error('Wiki 备份的编号无效');
  if (location !== 'default' && location !== 'vault') throw new Error('Wiki 备份目录类型无效');
  return location === 'default' ? join(dataDir, 'wiki') : join(dataDir, 'wikis', id);
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

export async function backupWikis(dataDir: string, stage: string): Promise<WikiBundle[]> {
  const db = openStoppedLedger(join(stage, 'ledger.db'));
  let vaults: Vault[];
  let pins: { id: string; sha: string }[];
  try {
    vaults = db.prepare('SELECT * FROM wiki_vault ORDER BY id').all() as unknown as Vault[];
    pins = db.prepare(`SELECT id, published_commit AS sha FROM wiki_vault WHERE published_commit IS NOT NULL
      UNION SELECT vault_id, pinned_commit FROM wiki_grant WHERE pinned_commit IS NOT NULL
      UNION SELECT vault_id, base_commit FROM wiki_proposal WHERE status = 'pending'`).all() as unknown as typeof pins;
  } finally { db.close(); }
  const bundles: WikiBundle[] = [];
  for (const vault of vaults) {
    const location = relative(join(dataDir, 'wiki'), vault.repo_path) === '' ? 'default' : 'vault';
    if (relative(repository(dataDir, { id: vault.id, location }), vault.repo_path) !== '') continue;
    const top = git(vault.repo_path, 'rev-parse', '--show-toplevel');
    if (relative(realpathSync(top), realpathSync(vault.repo_path)) !== '') throw new Error('托管 Wiki 缺少独立 Git 仓库');
    const dir = join(stage, 'wikis');
    mkdirSync(dir, { recursive: true });
    const bundle = join(dir, vault.id + '.bundle');
    await run('git', ['-C', vault.repo_path, 'bundle', 'create', bundle, '--all'], { windowsHide: true });
    const refs = git(vault.repo_path, 'bundle', 'list-heads', bundle).split('\n').map(line => line.trim().split(' '));
    const head = refs.find(([, name]) => name === 'HEAD')?.[0] ?? '';
    const currentBranch = git(vault.repo_path, 'branch', '--show-current');
    const branch = refs.some(([oid, ref]) => oid === head && ref === 'refs/heads/' + currentBranch) ? currentBranch : null;
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error('Wiki 备份缺少 HEAD');
    const required = pins.filter(pin => pin.id === vault.id).map(pin => pin.sha);
    if (required.length) {
      // A concurrent force-push may have dropped a commit the sealed SQLite copy still
      // references. Test the tips actually in the bundle, rather than today's live refs.
      const revisions = [...required, ...refs.map(([sha]) => '^' + sha)].join('\n') + '\n';
      const missing = execFileSync('git', ['-C', vault.repo_path, 'rev-list', '--max-count=1', '--stdin'], {
        input: revisions, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }).trim();
      if (missing) throw new Error('Wiki 备份缺少账本引用的提交：' + missing);
    }
    bundles.push({ id: vault.id, location, head, branch });
  }
  return bundles;
}

function restoreRepository(copy: string, bundle: string, item: WikiBundle, vault: Vault): void {
  git(copy, 'init', '--quiet', '-b', item.branch ?? vault.branch);
  git(copy, 'bundle', 'verify', bundle);
  git(copy, 'fetch', '--quiet', '--no-tags', '--update-head-ok', bundle, '+refs/*:refs/*', 'HEAD');
  git(copy, 'fsck', '--full');
  const head = git(copy, 'bundle', 'list-heads', bundle, 'HEAD').split(' ')[0];
  if (item.head !== head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.head)) throw new Error('Wiki 备份提交与清单不符');
  if (vault.published_commit) git(copy, 'cat-file', '-e', vault.published_commit + '^{commit}');
  if (item.branch && git(copy, 'rev-parse', 'HEAD') === head) git(copy, 'reset', '--hard', 'HEAD');
  else git(copy, 'checkout', '--detach', item.head);
  if (vault.remote_url) git(copy, 'remote', 'add', 'origin', vault.remote_url);
}

// Install only after every bundle passes verification. Existing checkouts (including
// untracked owner files) are parked intact so a restore can be reversed.
export function withRestoredWikis<T>(dataDir: string, source: string, prepared: string, replaceLedger: () => T): T {
  if (basename(source) !== 'ledger.db') return replaceLedger();
  const directory = dirname(source);
  const report = join(directory, 'backup.json');
  const wikiDir = join(directory, 'wikis');
  const files = existsSync(wikiDir) ? readdirSync(wikiDir).filter(name => name.endsWith('.bundle')) : [];
  if (!existsSync(report)) {
    if (files.length) throw new Error('Wiki 备份缺少清单');
    return replaceLedger();
  }
  const { wiki_bundles: bundles } = JSON.parse(readFileSync(report, 'utf8')) as { wiki_bundles?: WikiBundle[] };
  if (bundles === undefined && !files.length) return replaceLedger();
  if (!Array.isArray(bundles) || !bundles.length || files.length !== bundles.length ||
      files.some(name => !bundles.some(item => name === item.id + '.bundle'))) throw new Error('Wiki 备份文件与清单不符');
  const stage = mkdtempSync(join(dataDir, '.wiki-restore-'));
  const replacements: { copy: string; target: string; old?: string; installed?: boolean }[] = [];
  try {
    const db = new DatabaseSync(prepared);
    try {
      for (const item of bundles) {
        const target = repository(resolve(dataDir), item);
        const vault = db.prepare('SELECT * FROM wiki_vault WHERE id = ?').get(item.id) as unknown as Vault | undefined;
        if (!vault || replacements.some(r => r.target === target)) throw new Error('Wiki 备份清单与账本不符');
        const parent = dirname(target);
        mkdirSync(parent, { recursive: true });
        if (relative(realpathSync(dataDir), realpathSync(parent)) !== relative(resolve(dataDir), parent)) throw new Error('Wiki 恢复目录经过外部链接');
        const copy = join(stage, item.id);
        mkdirSync(copy);
        const bundle = resolve(directory, 'wikis', item.id + '.bundle');
        restoreRepository(copy, bundle, item, vault);
        db.prepare('UPDATE wiki_vault SET repo_path = ? WHERE id = ?').run(target, item.id);
        replacements.push({ copy, target });
      }
    } finally { db.close(); }
    try {
      for (const item of replacements) {
        if (lstatSync(item.target, { throwIfNoEntry: false })) {
          const park = mkdtempSync(join(dirname(item.target), 'wiki.before-restore-'));
          const old = join(park, 'repo');
          renameSync(item.target, old);
          item.old = old;
        }
        renameSync(item.copy, item.target);
        item.installed = true;
      }
      return replaceLedger();
    } catch (err) {
      for (const item of replacements.reverse()) {
        if (item.installed) renameSync(item.target, item.copy);
        if (item.old) renameSync(item.old, item.target);
      }
      throw err;
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
