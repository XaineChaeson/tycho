#!/bin/sh
set -eu

cd "$(dirname "$0")/../../.."
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
version=0.2.2-rc.5
install="$scratch/install"
scoped="$install/node_modules/@deepseek-ai"
npm install --prefix "$install" --no-audit --no-fund "@deepseek-ai/dsh@$version" "@deepseek-ai/dsh-scope@$version"
node --input-type=module - "$version" "$scoped" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [, , version, scoped] = process.argv;
for (const name of ['dsh', 'dsh-acp', 'dsh-scope', 'dsh-mcp-client']) {
  assert.equal(JSON.parse(readFileSync(`${scoped}/${name}/package.json`, 'utf8')).version, version, name);
}
JS
cli="$install/node_modules/.bin/dsh"
test "$(HOME="$scratch" DSH_HOME="$scratch/dsh" "$cli" --version)" = "$version"
for package in dsh-acp dsh-mcp-client; do
  patch -s -f -F 0 -d "$scoped/$package" -p1 < "docs/spike/dsh-lead-preview/$package-$version.patch"
done
TYCHO_TEST_DSH_LEAD_CLI="$cli" npm test -- tests/dsh-router-protocol.test.ts tests/dsh-native-lead.test.ts
