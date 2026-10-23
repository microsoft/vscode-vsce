#!/usr/bin/env bash
# Captures `pnpm list --prod --json --depth Infinity --filter .` output for the fixtures in this
# folder. Needs network access to the npm registry.
#
#   capture.sh <pnpm executable> <output folder>
#
# Absolute paths in the output are replaced with /workspace.

set -euo pipefail

PNPM="$1"
OUT="$(mkdir -p "$2" && cd "$2" && pwd)"
WORK="$(mktemp -d)"
REAL_WORK="$(cd "$WORK" && pwd -P)"
trap 'rm -rf "$WORK"' EXIT

install() {
	(cd "$1" && "$PNPM" install --config.store-dir="$WORK/store" --config.strict-dep-builds=false --reporter=silent)
}

capture() {
	(cd "$1" && "$PNPM" list --prod --json --depth Infinity --filter .) |
		sed -e "s#$REAL_WORK#/workspace#g" -e "s#$WORK#/workspace#g" >"$OUT/$2.json"
}

# An extension with a shared dependency (ansi-styles), a version conflict (strip-ansi 7 and 6,
# ansi-regex 6 and 5), a dependency cycle (es5-ext, es6-iterator, d), a scoped package, a local
# package and a dev dependency that must not be listed.
extension() {
	mkdir -p "$1"
	cat >"$1/package.json" <<EOF
{
	"name": "my-ext",
	"publisher": "test",
	"version": "1.0.0",
	"engines": { "vscode": "^1.90.0" },
	"dependencies": {
		"@vscode/l10n": "0.0.18",
		"chalk": "4.1.2",
		"es5-ext": "0.10.64",
		"lib": "$2",
		"strip-ansi": "7.1.0",
		"wrap-ansi": "7.0.0"
	},
	"devDependencies": { "is-odd": "3.0.1" }
}
EOF
}

library() {
	mkdir -p "$1"
	echo '{ "name": "lib", "version": "1.0.0", "dependencies": { "ansi-styles": "4.3.0", "ms": "2.1.3" } }' >"$1/package.json"
}

# Workspace members, with the hoisted and the isolated layout.
for linker in hoisted isolated; do
	root="$WORK/workspace-$linker"
	mkdir -p "$root"
	printf 'packages:\n  - my-ext\n  - lib\n  - empty\nnodeLinker: %s\n' "$linker" >"$root/pnpm-workspace.yaml"
	echo '{ "name": "root", "version": "0.0.0", "private": true, "dependencies": { "is-number": "7.0.0" } }' >"$root/package.json"
	extension "$root/my-ext" 'workspace:*'
	library "$root/lib"
	mkdir -p "$root/empty"
	echo '{ "name": "empty", "version": "1.0.0" }' >"$root/empty/package.json"
	install "$root"
	capture "$root/my-ext" "workspace-$linker"
	capture "$root/empty" "workspace-$linker-no-dependencies"
done

# A standalone project with its own pnpm-workspace.yaml that only holds settings (like VS Code's
# separate install roots), with the hoisted layout.
root="$WORK/standalone-hoisted"
extension "$root/my-ext" 'file:../lib'
library "$root/lib"
printf 'nodeLinker: hoisted\n' >"$root/my-ext/pnpm-workspace.yaml"
install "$root/my-ext"
capture "$root/my-ext" standalone-hoisted

# A standalone project without pnpm-workspace.yaml, with the default isolated layout.
root="$WORK/standalone-isolated"
extension "$root/my-ext" 'file:../lib'
library "$root/lib"
install "$root/my-ext"
capture "$root/my-ext" standalone-isolated

# A project without dependencies.
mkdir -p "$WORK/no-dependencies"
echo '{ "name": "no-dependencies", "version": "1.0.0" }' >"$WORK/no-dependencies/package.json"
install "$WORK/no-dependencies"
capture "$WORK/no-dependencies" standalone-no-dependencies

# A manifest that selects dependencies with `vsce.dependencyEntryPoints` (packagedDependencies).
# which@1.3.1 depends on isexe@^2, while the extension depends on isexe@1.
mkdir -p "$WORK/packaged-dependencies"
cat >"$WORK/packaged-dependencies/package.json" <<EOF
{
	"name": "packaged-dependencies",
	"version": "1.0.0",
	"dependencies": { "isexe": "1.0.0", "which": "1.3.1" },
	"vsce": { "dependencyEntryPoints": ["which"] }
}
EOF
install "$WORK/packaged-dependencies"
capture "$WORK/packaged-dependencies" packaged-dependencies
