// git's one-time credential helper (docs/design/code-sources.md §2): what a git command answers
// git's prompt with when the host has a managed GitHub token for the round.
//
// It answers for one endpoint and for nothing else — `https` on `github.com` itself, with the
// default port written out or left out. What git is asking for is read from the prompt's own prefix
// (`Username for '…'` / `Password for '…'`), never searched for in the address: a repository is
// entitled to be called `username-tools`, and `credential.useHttpPath` puts exactly that in the
// prompt. The address is then split the way a URL is — scheme://authority/path — and only the
// authority decides the host, so an `@` in a path belongs to the path and cannot stand in for one.
// `http://`, `github.com.evil.com`, `www.github.com`, `github.com:8443` and anything else get no
// answer at all: the owner's token is never offered to a host it is not for.
//
// It is a shell script on every platform. git runs a shebang script with the sh it ships (Git for
// Windows included), and a shell makes the parse possible without another interpreter on the
// machine. The token is not in this text: it is read from `TYCHO_GITHUB_TOKEN`, the environment the
// round was handed it in, so the file may be written where anyone could read it and still hold
// nothing.
export const GITHUB_ASKPASS_SCRIPT = [
  '#!/bin/sh',
  '# What git is asking for, from the prompt\'s own prefix — never from the words in the address.',
  'prompt="$1"',
  'case "$prompt" in',
  '  [Uu]sername\\ for\\ *) kind=username ;;',
  '  [Pp]assword\\ for\\ *) kind=password ;;',
  '  *) exit 0 ;;',
  'esac',
  '# The address between the prompt\'s quotes, split as scheme://authority/path.',
  'case "$prompt" in',
  '  *"\'"*"\'"*) ;;',
  '  *) exit 0 ;;',
  'esac',
  'url=${prompt#*\\\'}',
  'url=${url%%\\\'*}',
  'case "$url" in',
  '  https://*) rest=${url#https://} ;;',
  '  *) exit 0 ;;',
  'esac',
  '# The authority is what stands before the first `/`: a user part here is a user part, and an `@`',
  '# after the first `/` is in the path and does not name the host.',
  'authority=${rest%%/*}',
  'host=${authority#*@}',
  'case "$host" in',
  '  github.com|github.com:443) ;;',
  '  *) exit 0 ;;',
  'esac',
  'case "$kind" in',
  '  username) printf \'%s\\n\' \'x-access-token\' ;;',
  '  *) printf \'%s\\n\' "$TYCHO_GITHUB_TOKEN" ;;',
  'esac',
  '',
].join('\n');
