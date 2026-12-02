// Which GitHub repository an address names, and the address a machine fetches it over
// (docs/design/code-sources.md §2). The host holds one managed GitHub token for the owner
// (service/github.ts); a project whose code source is a repository on github.com is what that
// token is for (service/http.ts runNeedsGitHubToken), and the machine that fetches that
// repository reaches it over the token's own transport rather than the address the owner typed.
//
// Two readings live here, and they are deliberately not the same one:
//
//   - `parseGitHubRepo` is what the Router's GitHub tools accept from the model: the bare
//     `owner/repo` shorthand, a look-alike `www.` host, anything that names the repository well
//     enough to talk to the API about. It decides no credential and no transport.
//   - `strictGitHubRepo` is the one the token is issued on and the transport is rewritten by
//     (service/http.ts, node/source.ts, node/ssh-bridge.ts): the address has to be the repository
//     on github.com itself — exactly that host, on the default port of its scheme. A look-alike
//     host or another port is another endpoint, and rewriting it to `https://github.com/...` would
//     fetch from somewhere the owner never named (and hand the owner's token to it).
//
// Both are here, and not in the host, because a machine reads them too: a machine that took a
// non-GitHub address for GitHub's would send the owner's token to another host, and one that took
// GitHub's for another's would leave the token unused and fail on an SSH host key.

const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

function validRepoSegment(segment: string): boolean {
  return segment !== '.' && segment !== '..' && REPO_SEGMENT.test(segment);
}

// `owner` and `repo`, with the `.git` suffix the address may carry taken off, or null for a
// segment that could not be a repository's.
function repoOf(owner: string, repo: string): { owner: string; repo: string } | null {
  const name = repo.replace(/\.git$/i, '');
  return validRepoSegment(owner) && validRepoSegment(name) ? { owner, repo: name } : null;
}

// The address, read as `owner/repo` when `strict` is off (the tools' shorthand), and only as an
// address a machine may fetch when it is on.
function addressOf(input: string, strict: boolean): { owner: string; repo: string } | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed === '') return null;

  // git's own scp-like form. A port cannot be written here, and a segment carrying `:` is not a
  // repository's name (it would be an attempt to smuggle one in).
  const scpMatch = /^git@github\.com:([^/\s:]+)\/([^/\s:]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) return repoOf(scpMatch[1]!, scpMatch[2]!);

  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (strict ? host !== 'github.com' : host !== 'github.com' && host !== 'www.github.com') return null;
    // An explicit non-default port is another endpoint (a `new URL` keeps the port out of `.port`
    // when it is the scheme's default, so this refuses only what really is another one).
    if (strict && parsed.port !== '') return null;
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (segments.length !== 2) return null;
    return repoOf(segments[0]!, segments[1]!);
  }

  // The tools' shorthand. Never an address: nothing a machine could fetch, and nothing the token
  // is issued on.
  if (strict) return null;
  const slugMatch = /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(trimmed);
  return slugMatch === null ? null : repoOf(slugMatch[1]!, slugMatch[2]!);
}

// Accepts `owner/repo`, `https://github.com/owner/repo(.git)`, `ssh://git@github.com/owner/repo(.git)`,
// and `git@github.com:owner/repo(.git)`.
export function parseGitHubRepo(input: string): { owner: string; repo: string } | null {
  return addressOf(input, false);
}

// The repository as `github.com` itself, on the default port of its scheme:
// `git@github.com:owner/repo(.git)`, `ssh://git@github.com/owner/repo(.git)`,
// `https://github.com/owner/repo(.git)`. What is refused here — `www.github.com`, an explicit
// port, a `git://` address, the bare `owner/repo` shorthand — is fetched as the owner gave it and
// is given no token.
export function strictGitHubRepo(input: string): { owner: string; repo: string } | null {
  return addressOf(input, true);
}

// The address a machine fetches `input` over when the host holds a GitHub token for it: the same
// repository's canonical HTTPS address, which needs no SSH host key and carries no secret. Null
// when `input` is not strictly that repository on github.com: a source that is not is fetched as
// the owner gave it, and a token this host holds for GitHub is never offered to another host (the
// one-time helper answers for github.com alone either way).
//
// The token itself is never part of an address: it reaches git in the environment the fetch runs
// in (a one-time GIT_ASKPASS, node/watch.ts), so the address here is what may stand in `origin`,
// in git's own words and in the reason a round reports — none of which ever names it.
export function githubHttpsUrl(input: string): string | null {
  const repo = strictGitHubRepo(input);
  if (repo === null) return null;
  return `https://github.com/${repo.owner}/${repo.repo}.git`;
}
