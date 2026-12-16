#!/usr/bin/env bash
# The Node guard cannot cover native helpers, browser background traffic or environments
# rebuilt from scratch. Enter a fresh CI network namespace before running any test code.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && $EUID != 0 ]] || exit 1
browser=
if [[ ${1:-} == --browser ]]; then browser=chromium; shift; fi
sandbox=$(mktemp -d /tmp/ty-ci.XXXXXXXX)
trap 'rm -rf -- "$sandbox"' EXIT
mkdir -p "$sandbox"/{home,tmp,data,prefix}
# Only fixed system commands run as root. The workspace command and its environment
# are separate arguments passed through to env after dropping privileges.
# Server tests inspect the service user's open descriptors. Never inspect unrelated
# runner processes or require access to their descriptors.
isolation=(--net)
if [[ ${1:-} == npm && ${2:-} == test ]]; then
  isolation+=(--pid --fork --mount-proc)
fi
sudo -n /usr/bin/unshare "${isolation[@]}" -- /bin/sh -ec '
  /usr/sbin/ip link set dev lo up
  test "$(/usr/sbin/ip -o link show | /usr/bin/cut -d: -f2)" = " lo"
  uid=$1 gid=$2
  shift 2
  exec /usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- /usr/bin/env -i "$@"
' ci-loopback "$(id -u)" "$(id -g)" \
  PATH="$PATH" HOME="$sandbox/home" TMPDIR="$sandbox/tmp" LANG=C.UTF-8 CI=true TYCHO_CI_BROWSER="$browser" \
  TYCHO_DATA="$sandbox/data" TYCHO_PREFIX="$sandbox/prefix" TYCHO_DISABLE_UPDATE_CHECK=1 \
  GIT_TERMINAL_PROMPT=0 npm_config_offline=true npm_config_update_notifier=false \
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" \
  CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" "$@"
