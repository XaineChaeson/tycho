// git's one-time credential helper (docs/design/code-sources.md §2): what a git command answers
// git's prompt with when the host has a managed GitHub token for the round.
//
// It answers for one endpoint and for nothing else — `https` on `github.com` itself, with the
// default port written out or left out. The address inside the prompt is parsed, not searched for a
// substring: `http://`, `github.com.evil.com`, `www.github.com`, `github.com:8443` and any other
// endpoint get no answer at all, so the owner's token is never offered to a host it is not for (a
// look-alike is exactly what a token handed to the wrong host looks like).
//
// It is a shell script on every platform. git runs a shebang script with the sh it ships (Git for
// Windows included), and a shell makes the parse possible without another interpreter on the
// machine. The token is not in this text: it is read from `TYCHO_GITHUB_TOKEN`, the environment the
// round was handed it in, so the file may be written where anyone could read it and still hold
// nothing.
export const GITHUB_ASKPASS_SCRIPT = [
  '#!/bin/sh',
  '# Only the endpoint this round\'s token is for: https, github.com itself, its default port.',
  'prompt="$1"',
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
  '# The user part an address may carry (git shows it back on the password prompt) is not the host.',
  'rest=${rest#*@}',
  'case "$rest" in',
  '  github.com|github.com:443|github.com/*|github.com:443/*) ;;',
  '  *) exit 0 ;;',
  'esac',
  'case "$prompt" in',
  '  *[Uu]sername*) printf \'%s\\n\' \'x-access-token\' ;;',
  '  *) printf \'%s\\n\' "$TYCHO_GITHUB_TOKEN" ;;',
  'esac',
  '',
].join('\n');
