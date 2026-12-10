// Reading a project's old code address while migrating it (docs/design/code-sources.md §8): what a
// directory's `origin` says, and the redacted form the audit may carry. Split out of `service/db.ts`
// so the ledger keeps its ratchet; the behaviour is unchanged.
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machineRemote } from '../shared/remote.ts';

// A project's old code directory as its `origin` names it, when the machine may be handed that
// address: read from git, and null for a directory that is not a repository, has no origin, or
// cannot be asked (no git, no such directory). The migration degrades to a folder source alone.
export function oldFolderRemote(dir: string): string | null {
  let scratch: string | undefined;
  try {
    // The answer goes to a file rather than a pipe: a confined process may not open one,
    // and a migration must degrade instead of failing there (tests/git-repo.ts does the same).
    scratch = mkdtempSync(join(tmpdir(), 'tycho-origin-'));
    const out = join(scratch, 'out');
    const fd = openSync(out, 'w');
    try {
      execFileSync('git', ['-C', dir, 'config', '--get', 'remote.origin.url'], { stdio: ['ignore', fd, 'ignore'], timeout: 5000, windowsHide: true });
    } finally {
      closeSync(fd);
    }
    return machineRemote(readFileSync(out, 'utf8').trim());
  } catch {
    return null;
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}

// A project's old remote as the migration may write it down when a machine cannot be handed it
// at all: the same parts machineRemote would drop are dropped here too, so the audit names what
// was thrown away without repeating a login, a password or a query string. Anything still not
// parseable as a URL is cut at its first `?` or `#` for the same reason.
export function redactedRemote(value: string): string {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1').split(/[?#]/)[0]!;
  }
}
