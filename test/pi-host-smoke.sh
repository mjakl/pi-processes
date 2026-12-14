#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || ! $1 =~ ^1\.[0-9]+\.[0-9]+$ || $1 == 1.0.0 ]]; then
  echo "Usage: bash test/pi-host-smoke.sh <exact current stable Pi 1.x version>" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
repo=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Run installs and Pi with no inherited credentials or user configuration.
clean() {
  env -i PATH="$PATH" HOME="$PWD/home" TMPDIR="$PWD/tmp" \
    PI_CODING_AGENT_DIR="$PWD/home/.pi/agent" PI_OFFLINE=1 PI_TELEMETRY=0 \
    npm_config_cache="$work/cache" npm_config_registry=https://registry.npmjs.org \
    npm_config_userconfig=/dev/null npm_config_globalconfig="$work/npmrc" "$@"
}

mkdir -p "$work/pack/home" "$work/pack/tmp"
cd "$work/pack"
archive="$PWD/$(clean npm pack --ignore-scripts --silent "$repo")"
printf 'Testing %s with Node %s, npm %s\n' "${archive##*/}" "$(node --version)" "$(clean npm --version)"

for version in 1.0.0 "$1"; do
  mkdir -p "$work/$version/home" "$work/$version/tmp" "$work/$version/project"
  cd "$work/$version"
  cp "$repo/test/"{pi-host-smoke,settlement-smoke,scripted-provider}.mjs .
  clean node --input-type=module - "$repo/package.json" "$version" "$archive" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const [manifest, version, archive] = process.argv.slice(2);
const { name, pnpm } = JSON.parse(readFileSync(manifest, "utf8"));
writeFileSync("package.json", JSON.stringify({
  private: true,
  dependencies: {
    "@earendil-works/pi-coding-agent": version,
    [name]: `file:${archive}`,
  },
  // Use the coherent 1.0.0 host even though the published host has caret dependencies.
  ...(version === "1.0.0" ? { overrides: pnpm.overrides } : {}),
}));
JS
  clean npm install --package-lock-only --ignore-scripts --legacy-peer-deps --no-audit --no-fund
  clean npm ci --ignore-scripts --legacy-peer-deps --no-audit --no-fund
  test "$(clean ./node_modules/.bin/pi --version)" = "$version"
  clean npm ls @mjakl/pi-processes @earendil-works/pi-coding-agent \
    @earendil-works/pi-agent-core @earendil-works/pi-ai @earendil-works/pi-tui typebox
  clean node --experimental-import-meta-resolve pi-host-smoke.mjs "$version"
  clean node settlement-smoke.mjs "$PWD/node_modules/.bin/pi" "$PWD/node_modules/@mjakl/pi-processes"
done
