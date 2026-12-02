// Which GitHub repository an address names, and the address a machine fetches it over
// (docs/design/code-sources.md §2). The host holds one managed GitHub token for the owner
// (service/github.ts); a project whose code source is a repository on github.com is what that
// token is for (service/http.ts runNeedsGitHubToken), and the machine that fetches that
// repository reaches it over the token's own transport rather than the address the owner typed.
//
// The reading of "is this address that repository on github.com" is here once, because the host
// (the Router's GitHub tools, the routing of inbound events, the token decision) and a machine
// (node/source.ts, node/source-head.ts) must not come to different answers about it: a machine
// that took a non-GitHub address for GitHub's would send the owner's token to another host, and
// one that took GitHub's for another's would leave the token unused and fail on an SSH host key.
//
// `parseGitHubRepo` is also what the Router's GitHub tools accept from the model, so it reads the
// bare `owner/repo` shorthand those tools are given as well as the addresses a source may carry.

const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

function validRepoSegment(segment: string): boolean {
  return segment !== '.' && segment !== '..' && REPO_SEGMENT.test(segment);
}

// Accepts `owner/repo`, `https://github.com/owner/repo(.git)`, `ssh://git@github.com/owner/repo(.git)`,
// and `git@github.com:owner/repo(.git)`.
export function parseGitHubRepo(input: string): { owner: string; repo: string } | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed === '') return null;

  const scpMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) {
    const owner = scpMatch[1]!;
    const repo = scpMatch[2]!;
    return validRepoSegment(owner) && validRepoSegment(repo) ? { owner, repo } : null;
  }

  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return null;
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (segments.length !== 2) return null;
    const owner = segments[0]!;
    const repo = segments[1]!.replace(/\.git$/i, '');
    return validRepoSegment(owner) && validRepoSegment(repo) ? { owner, repo } : null;
  }

  const slugMatch = /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(trimmed);
  if (slugMatch) {
    const owner = slugMatch[1]!;
    const repo = slugMatch[2]!;
    return validRepoSegment(owner) && validRepoSegment(repo) ? { owner, repo } : null;
  }

  return null;
}

// The address a machine fetches `input` over when the host holds a GitHub token for it: the same
// repository's canonical HTTPS address, which needs no SSH host key and carries no secret. Null
// when `input` names no repository on github.com: a source that is not GitHub's keeps the address
// and the transport the owner gave it, and a token this host holds for GitHub is never offered to
// another host (the one-time helper answers for github.com alone either way).
//
// The token itself is never part of an address: it reaches git in the environment the fetch runs
// in (a one-time GIT_ASKPASS, node/watch.ts), so the address here is what may stand in `origin`,
// in git's own words and in the reason a round reports — none of which ever names it.
export function githubHttpsUrl(input: string): string | null {
  const repo = parseGitHubRepo(input);
  if (repo === null) return null;
  return `https://github.com/${repo.owner}/${repo.repo}.git`;
}
