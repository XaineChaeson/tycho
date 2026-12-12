#!/bin/sh
set -eu

cd "$(dirname "$0")/../../.."
exec node scripts/dsh-lead-preview.ts --test
