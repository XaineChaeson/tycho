// What a round's receipt says of a pull request, declared once: the shape an address must have
// and the words the entrances refuse it with. The receipt is the round's own words, and the
// address goes into another round's brief, so anything that could read as an option or an
// instruction there is refused where it enters, not warned against in the brief. Read by the
// merge entry, the task page and the settlement that takes a round's delivery, so none of them
// can come to a different conclusion about the same receipt.

import { onLocaleChange, t } from './i18n.ts';

// Basic URL hygiene for a pull/merge request address: valid http(s) URL without whitespace or control chars.
const UNSAFE_URL_CHARS = /[\s\u0000-\u001F\u007F]/;
const RAW_CANONICAL_FORBIDDEN = /[?#\\@]/;
const RAW_DOT_SEGMENT = /(?:^|\/)\.\.?(?:\/|$)/;
const RAW_EMPTY_SEGMENT = /\/\//;
const VALID_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const FULL_COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const MERGED_COMMIT_REF = /^[0-9a-f]{7,64}$/i;
const DEFAULT_WEB_PORT: Record<string, string> = { http: '80', https: '443' };

function isValidPullRequestUrl(link: string): boolean {
  if (link.length === 0 || UNSAFE_URL_CHARS.test(link)) return false;
  try {
    const parsed = new URL(link);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function validSegment(segment: string): boolean {
  return segment !== '' && segment !== '.' && segment !== '..' && VALID_PATH_SEGMENT.test(segment);
}

export interface ParsedPullRequest {
  platform: 'github' | 'gitlab';
  scheme: 'http' | 'https';
  host: string;
  port: string;
  repoPath: string;
  number: string;
  repoUrl: string;
}

// Strict structural parser for full GitHub PR and GitLab MR web URLs. Rejects query strings,
// fragments, credentials, backslashes, raw dot segments, and extra subpaths so remote-only merge
// decisions rest on proven shape without WHATWG URL normalization surprises.
export function parsePullRequestUrl(link: string): ParsedPullRequest | null {
  const trimmed = link.trim();
  if (!isValidPullRequestUrl(trimmed) || RAW_CANONICAL_FORBIDDEN.test(trimmed)) return null;
  const rawPathMatch = /^https?:\/\/[^/?#\\]+(\/[^?#\\]*)?$/i.exec(trimmed);
  if (!rawPathMatch) return null;
  const rawPath = rawPathMatch[1] ?? '/';
  if (RAW_DOT_SEGMENT.test(rawPath) || RAW_EMPTY_SEGMENT.test(rawPath)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') return null;
  const scheme = parsed.protocol.slice(0, -1).toLowerCase() as 'http' | 'https';
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port !== '' && parsed.port !== DEFAULT_WEB_PORT[scheme] ? parsed.port : '';
  if ((host === 'github.com' || host === 'gitlab.com') && (scheme !== 'https' || port !== '')) return null;
  const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (segments.length === 4 && segments[2] === 'pull' && POSITIVE_INT.test(segments[3]!)) {
    const [owner, repo] = segments;
    if (!validSegment(owner!) || !validSegment(repo!)) return null;
    const repoPath = `${owner}/${repo}`.toLowerCase();
    return {
      platform: 'github',
      scheme,
      host,
      port,
      repoPath,
      number: segments[3]!,
      repoUrl: `${parsed.protocol}//${parsed.host}/${owner}/${repo}`,
    };
  }
  if (
    segments.length >= 5
    && segments.at(-3) === '-'
    && segments.at(-2) === 'merge_requests'
    && POSITIVE_INT.test(segments.at(-1)!)
  ) {
    const repoSegments = segments.slice(0, -3);
    if (repoSegments.length < 2 || !repoSegments.every(validSegment)) return null;
    const repoPath = repoSegments.join('/').toLowerCase();
    return {
      platform: 'gitlab',
      scheme,
      host,
      port,
      repoPath,
      number: segments.at(-1)!,
      repoUrl: `${parsed.protocol}//${parsed.host}/${repoSegments.join('/')}`,
    };
  }
  return null;
}

export interface ParsedRepoIdentity {
  host: string;
  scheme: 'http' | 'https' | 'ssh' | 'git';
  port: string;
  sshPort: string;
  repoPath: string;
  isFqdn: boolean;
}

function isFqdnHost(host: string): boolean {
  return host.includes('.') || host === 'localhost' || host.includes(':');
}

export function parseRepoIdentity(remoteUrl: string): ParsedRepoIdentity | null {
  const trimmed = remoteUrl.trim();
  if (trimmed === '' || UNSAFE_URL_CHARS.test(trimmed) || /[?#\\]/.test(trimmed)) return null;
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    const rawPathMatch = /^(?:https?|ssh|git):\/\/[^/]+(\/.*)?$/i.exec(trimmed);
    const rawPath = rawPathMatch?.[1] ?? '';
    if (!rawPathMatch || RAW_DOT_SEGMENT.test(rawPath) || RAW_EMPTY_SEGMENT.test(rawPath)) return null;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const scheme = parsed.protocol.slice(0, -1).toLowerCase() as 'http' | 'https' | 'ssh' | 'git';
    const host = parsed.hostname.toLowerCase();
    if (!host) return null;
    const port = (scheme === 'http' || scheme === 'https') && parsed.port !== '' && parsed.port !== DEFAULT_WEB_PORT[scheme]
      ? parsed.port
      : '';
    const sshPort = scheme === 'ssh' && parsed.port !== '' && parsed.port !== '22' ? parsed.port : '';
    const cleaned = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const segments = cleaned === '' ? [] : cleaned.split('/');
    if (segments.length === 0 || !segments.every(validSegment)) return null;
    return { host, scheme, port, sshPort, repoPath: segments.join('/').toLowerCase(), isFqdn: isFqdnHost(host) };
  }
  const scp = /^(?:([^@/\\:]+)@)?([^@/\\:]+):([^:].*)$/.exec(trimmed);
  if (!scp) return null;
  const host = scp[2]!.toLowerCase();
  if (host.length < 2 || host.startsWith('-')) return null;
  if (RAW_DOT_SEGMENT.test(scp[3]!) || RAW_EMPTY_SEGMENT.test(scp[3]!)) return null;
  const cleaned = scp[3]!.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const segments = cleaned === '' ? [] : cleaned.split('/');
  if (segments.length === 0 || !segments.every(validSegment)) return null;
  return { host, scheme: 'ssh', port: '', sshPort: '', repoPath: segments.join('/').toLowerCase(), isFqdn: isFqdnHost(host) };
}

function extractLoosePrRepoPath(pathname: string): string | null {
  const segments = pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (segments.length >= 4 && segments[2] === 'pull' && POSITIVE_INT.test(segments[3]!)) {
    if (validSegment(segments[0]!) && validSegment(segments[1]!)) {
      return `${segments[0]}/${segments[1]}`.toLowerCase();
    }
  }
  const mrIdx = segments.indexOf('merge_requests');
  if (mrIdx >= 2 && mrIdx + 1 < segments.length && POSITIVE_INT.test(segments[mrIdx + 1]!)) {
    const repoEnd = segments[mrIdx - 1] === '-' ? mrIdx - 1 : mrIdx;
    const repoSegments = segments.slice(0, repoEnd);
    if (repoSegments.length >= 2 && repoSegments.every(validSegment)) {
      return repoSegments.join('/').toLowerCase();
    }
  }
  return null;
}

export type PullRequestRepoMatch = 'match' | 'mismatch' | 'unverifiable';

export function comparePullRequestToRepo(prUrl: string, repoUrl: string): PullRequestRepoMatch {
  const repo = parseRepoIdentity(repoUrl);
  if (repo === null) return 'unverifiable';
  const trimmed = prUrl.trim();
  const pr = parsePullRequestUrl(trimmed);
  if (pr !== null) {
    if (pr.repoPath !== repo.repoPath) return 'mismatch';
    if (pr.host !== repo.host) return repo.isFqdn ? 'mismatch' : 'unverifiable';
    if ((pr.host === 'github.com' || pr.host === 'gitlab.com') && (pr.scheme !== 'https' || pr.port !== '' || repo.sshPort !== '')) {
      return 'mismatch';
    }
    if (repo.scheme === 'https' && pr.scheme === 'http') return 'mismatch';
    if ((repo.scheme === 'http' || repo.scheme === 'https') && pr.port !== repo.port) return 'mismatch';
    return 'match';
  }
  // Non-canonical PR URL (query, fragment, /files, legacy GitLab path, http downgrade,
  // dot-segment trick, or foreign forge): never pure-remote, yet must still be rejected as
  // 'mismatch' whenever host, port, scheme, traversal, or recognizable repo path conflicts.
  if (!isValidPullRequestUrl(trimmed)) return 'unverifiable';
  const rawAuthority = /^https?:\/\/([^/?#]*)/i.exec(trimmed)?.[1] ?? '';
  const rawPath = /^https?:\/\/[^/?#]+(\/[^?#]*)?/i.exec(trimmed)?.[1] ?? '/';
  if (
    trimmed.includes('\\')
    || rawAuthority.includes('@')
    || RAW_DOT_SEGMENT.test(rawPath)
    || RAW_EMPTY_SEGMENT.test(rawPath)
    || rawPath.includes('%')
  ) {
    return 'mismatch';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'unverifiable';
  }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase() as 'http' | 'https';
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port !== '' && parsed.port !== DEFAULT_WEB_PORT[scheme] ? parsed.port : '';
  const looseRepoPath = extractLoosePrRepoPath(parsed.pathname);
  if (looseRepoPath !== null && looseRepoPath !== repo.repoPath) return 'mismatch';
  if (host !== repo.host) return repo.isFqdn ? 'mismatch' : 'unverifiable';
  if ((host === 'github.com' || host === 'gitlab.com') && (scheme !== 'https' || port !== '' || repo.sshPort !== '')) {
    return 'mismatch';
  }
  if (repo.scheme === 'https' && scheme === 'http') return 'mismatch';
  if ((repo.scheme === 'http' || repo.scheme === 'https') && port !== repo.port) return 'mismatch';
  if ((host === 'github.com' || host === 'gitlab.com') && looseRepoPath === null && !parsed.pathname.toLowerCase().startsWith(`/${repo.repoPath}/`)) {
    return 'mismatch';
  }
  return 'unverifiable';
}

export function canonicalPullRequestKey(link: string): string {
  const parsed = parsePullRequestUrl(link);
  if (parsed !== null) return `${parsed.platform}:${parsed.scheme}:${parsed.host}:${parsed.port}:${parsed.repoPath}:${parsed.number}`;
  return link.trim();
}

export function isFullCommitSha(value: string): boolean {
  return FULL_COMMIT_SHA.test(value.trim());
}

export function isMergedCommitRef(value: string): boolean {
  return MERGED_COMMIT_REF.test(value.trim());
}

export let PULL_REQUEST_FORM: string = t('sh.pullRequest.form');
export const pullRequestCountText = (count: number): string => t('sh.pullRequest.count', { count });
export let pullRequestShapeText: string = t('sh.pullRequest.shape', { form: PULL_REQUEST_FORM });

onLocaleChange(() => {
  PULL_REQUEST_FORM = t('sh.pullRequest.form');
  pullRequestShapeText = t('sh.pullRequest.shape', { form: PULL_REQUEST_FORM });
});

// The one pull request a receipt names, why what it names cannot be told, or none. More than
// one is a problem, not a choice for the caller to make.
export type PullRequestReading = { url: string } | { problem: string } | null;

export function pullRequestReading(receipt: unknown): PullRequestReading {
  const artifacts = (receipt as { artifacts?: unknown } | null)?.artifacts;
  const links = Array.isArray(artifacts)
    ? artifacts.filter((each) => (each as { kind?: unknown })?.kind === 'pr').map((each) => (each as { ref?: unknown }).ref)
    : [];
  if (links.length > 1) return { problem: pullRequestCountText(links.length) };
  if (links.length === 0) return null;
  const [link] = links;
  if (typeof link !== 'string' || !isValidPullRequestUrl(link)) return { problem: pullRequestShapeText };
  return { url: link };
}

// Why a receipt's pull request cannot be used, or null when it names none or a usable one.
export function pullRequestProblem(receipt: unknown): string | null {
  const reading = pullRequestReading(receipt);
  return reading !== null && 'problem' in reading ? reading.problem : null;
}
