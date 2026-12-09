import { normalizeWikiPathPrefixes, wikiPathMatchesPrefixes, wikiPathRoom, type WikiDefaultAccess, type WikiGrant } from '@shared/wiki.ts';

export interface AccessNode {
  prefix: string;
  name: string;
  kind: 'dir' | 'file';
  total_pages: number;
  resident_pages: number;
  sample_titles: string[];
  children: AccessNode[];
}
export interface AccessTree {
  head_commit: string | null;
  shared_tree: AccessNode[];
}
export type Level = 'none' | 'read' | 'write';
export interface Scope {
  all: boolean;
  read: string[];
  write: string[];
}
export interface AccessPolicy {
  default_access: WikiDefaultAccess;
  default_path_prefixes: string[];
}

const ownRoom = 'projects/{project_slug}/';
export const noScope: Scope = { all: false, read: [], write: [] };

export function grantScope(grant: WikiGrant | undefined): Scope {
  return grant ? { all: !grant.path_prefixes.length, read: grant.path_prefixes, write: grant.write_path_prefixes } : noScope;
}

export function policyScope(policy: AccessPolicy): Scope {
  return policy.default_access === 'all_projects'
    ? { all: !policy.default_path_prefixes.length, read: policy.default_path_prefixes, write: [] } : noScope;
}

export function readPayload(scope: Scope) {
  // [] opens the whole vault. The existing own-room prefix mounts it without any shared pages.
  return scope.all ? [] : scope.read.length ? scope.read : [ownRoom];
}

export function effectiveScope(policy: Scope, grant: Scope, project: string): Scope {
  const shared = (entries: string[]) => [...new Set(entries.map(p => p.replaceAll('{project_slug}', project)).filter(p => !wikiPathRoom(p)))];
  return {all: policy.all || grant.all, read: shared([...policy.read, ...grant.read]), write: shared(grant.write)};
}

const matches = (path: string, prefixes: string[]) => prefixes.length > 0 && wikiPathMatchesPrefixes(path, prefixes);

export function readableAt(scope: Scope, path: string) {
  return scope.all || matches(path, scope.read);
}

export function includeWritableReads(scope: Scope, original: Scope): Scope {
  if (scope.all) return scope;
  const read = [...scope.read];
  for (const path of scope.write) {
    // Retain genuinely asymmetric legacy grants until the owner changes that path.
    if (original.write.includes(path) && !readableAt(original, path)) continue;
    if (!matches(path, read)) read.push(path);
  }
  return {...scope, read:normalizeWikiPathPrefixes(read)};
}

export function levelAt(scope: Scope, path: string): Level {
  if (matches(path, scope.write)) return 'write';
  return scope.all || matches(path, scope.read) ? 'read' : 'none';
}

export function inheritedLevel(scope: Scope, base: Scope, path: string): Level {
  return levelAt({
    all: scope.all || base.all,
    read: [...base.read, ...scope.read.filter(p => p !== path)],
    write: scope.write.filter(p => p !== path),
  }, path);
}

export function changeLevel(scope: Scope, base: Scope, path: string, level: Level): Scope {
  const outside = (prefix: string) => !wikiPathMatchesPrefixes(prefix, [path]);
  const read = scope.read.filter(outside);
  const write = scope.write.filter(outside);
  if (level !== 'none' && !scope.all && !matches(path, read) && (level === 'write' || !readableAt(base, path))) read.push(path);
  if (level === 'write' && !matches(path, write)) write.push(path);
  return {all:scope.all, read:normalizeWikiPathPrefixes(read), write:normalizeWikiPathPrefixes(write)};
}

export function countCoverage(roots: AccessNode[], scope: Scope) {
  let pages = 0;
  let resident = 0;
  function visit(node: AccessNode) {
    if (scope.all || matches(node.prefix, scope.read)) {
      pages += node.total_pages;
      resident += node.resident_pages;
    } else {
      node.children.forEach(visit);
    }
  }
  roots.forEach(visit);
  return {pages, resident};
}
