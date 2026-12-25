#!/usr/bin/env sh
set -eu

VERSION="${TYCHO_VERSION:-latest}"
PREFIX="${TYCHO_PREFIX:-$HOME/.tycho/app}"
BASE_URL="${TYCHO_RELEASE_URL:-https://releases.tycho.local/tycho}"
TARBALL=""
CHECKSUM=""
CHECKSUM_FILE=""
DATA_DIR=""
SKIP_DOCTOR=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]
  --version <ver>        Release version to install (default: latest)
  --prefix <dir>         Install root directory (default: $HOME/.tycho/app)
  --tarball <path>       Install from a local .tar.gz/.tgz tarball
  --checksum <sha256>    Expected SHA-256 hex digest of the tarball
  --checksum-file <path> File containing expected SHA-256 digest
  --base-url <url>       Download base URL when not using --tarball
  --data-dir <dir>       Run 'tycho doctor <dir>' after install
  --skip-doctor          Skip post-install doctor check
  --help                 Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --tarball|--from) TARBALL="$2"; shift 2 ;;
    --checksum) CHECKSUM="$2"; shift 2 ;;
    --checksum-file) CHECKSUM_FILE="$2"; shift 2 ;;
    --base-url) BASE_URL="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --skip-doctor) SKIP_DOCTOR=1; shift 1 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$VERSION" in
  ""|.*|*/*|*..*) echo "Error: invalid version: $VERSION" >&2; exit 2 ;;
esac

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  else
    echo "Error: sha256sum or shasum is required" >&2
    exit 1
  fi
}

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tycho-install.XXXXXX")"
LOCK_DIR="$PREFIX/install.lock.d"
cleanup() {
  rm -rf "$TMP_DIR"
  rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

mkdir -p "$PREFIX/versions"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "Error: another Tycho install is active ($LOCK_DIR)" >&2
  exit 1
fi

ARCHIVE="$TARBALL"
if [ -z "$ARCHIVE" ]; then
  ARCHIVE="$TMP_DIR/tycho-${VERSION}.tar.gz"
  URL="${BASE_URL%/}/tycho-${VERSION}.tar.gz"
  curl -fsSL "$URL" -o "$ARCHIVE"
  if [ -z "$CHECKSUM" ] && [ -z "$CHECKSUM_FILE" ]; then
    CHECKSUM_FILE="$TMP_DIR/tycho-${VERSION}.tar.gz.sha256"
    curl -fsSL "${URL}.sha256" -o "$CHECKSUM_FILE"
  fi
elif [ ! -f "$ARCHIVE" ]; then
  echo "Error: tarball not found: $ARCHIVE" >&2
  exit 1
elif [ -z "$CHECKSUM" ] && [ -z "$CHECKSUM_FILE" ] && [ -f "${ARCHIVE}.sha256" ]; then
  CHECKSUM_FILE="${ARCHIVE}.sha256"
fi

if [ -n "$CHECKSUM_FILE" ]; then
  CHECKSUM="$(awk 'NR==1 {print tolower($1)}' "$CHECKSUM_FILE")"
fi
if [ -z "$CHECKSUM" ]; then
  echo "Error: SHA-256 checksum is required (--checksum or .sha256 file)" >&2
  exit 1
fi

ACTUAL="$(hash_file "$ARCHIVE")"
EXPECTED="$(printf '%s' "$CHECKSUM" | tr '[:upper:]' '[:lower:]')"
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "Error: SHA-256 mismatch (expected $EXPECTED, got $ACTUAL)" >&2
  exit 1
fi

STAGE_DIR="$PREFIX/versions/.staging-${VERSION}-$$"
mkdir -p "$STAGE_DIR"
tar -xzf "$ARCHIVE" -C "$STAGE_DIR"

if [ -f "$STAGE_DIR/SHA256SUMS" ]; then
  (cd "$STAGE_DIR" && while IFS= read -r line; do
    [ -z "$line" ] && continue
    exp="$(printf '%s' "$line" | awk '{print tolower($1)}')"
    rel="$(printf '%s' "$line" | sed -E 's/^[a-fA-F0-9]{64}[[:space:]]+\*?//')"
    case "$rel" in /*|*..*) echo "Error: invalid path in SHA256SUMS: $rel" >&2; exit 1 ;; esac
    got="$(hash_file "$rel")"
    [ "$got" = "$exp" ] || { echo "Error: file SHA-256 mismatch: $rel" >&2; exit 1; }
  done < SHA256SUMS)
fi

TARGET_DIR="$PREFIX/versions/$VERSION"
rm -rf "$TARGET_DIR"
mv "$STAGE_DIR" "$TARGET_DIR"

PREV_VER=""
if [ -L "$PREFIX/current" ]; then
  PREV_TARGET="$(readlink "$PREFIX/current")"
  PREV_VER="$(basename "$PREV_TARGET")"
  if [ "$PREV_VER" != "$VERSION" ] && [ -d "$PREV_TARGET" ]; then
    ln -sfn "$PREV_TARGET" "$PREFIX/previous"
  fi
fi
ln -sfn "$TARGET_DIR" "$PREFIX/current"
printf '{"current":"%s","previous":%s,"updatedAt":"%s"}\n' \
  "$VERSION" \
  "$([ -n "$PREV_VER" ] && [ "$PREV_VER" != "$VERSION" ] && printf '"%s"' "$PREV_VER" || printf 'null')" \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$PREFIX/release-state.json"

echo "Installed Tycho $VERSION -> $PREFIX/current"

if [ "$SKIP_DOCTOR" -eq 0 ] && [ -n "$DATA_DIR" ] && [ -f "$PREFIX/current/main.ts" ] && command -v node >/dev/null 2>&1; then
  node "$PREFIX/current/main.ts" doctor "$DATA_DIR"
fi
