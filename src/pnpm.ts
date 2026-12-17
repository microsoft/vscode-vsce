import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as semver from 'semver';
import { promisify } from 'util';
import { convertPathToPattern } from 'tinyglobby';
import { exists, findPnpmWorkspace } from './packageManager';
import type { PackageJson } from './dependencyGraph';

export interface PnpmListNode {
	readonly path: string;
	readonly version: string;
	readonly from?: string;
	readonly deduped?: boolean;
	readonly dependencies?: Record<string, PnpmListNode>;
	readonly optionalDependencies?: Record<string, PnpmListNode>;
}

// pnpm's installed graph includes packageExtensions and overrides, which don't
// change package.json. Use the names, not the virtual paths reported for hoisted installs.
async function listProductionDependencies(cwd: string, workspace?: string): Promise<PnpmListNode> {
	const filter = workspace ? '--filter . ' : '';
	const { stdout } = await promisify(exec)(`pnpm ${filter}list --prod --json --depth=99999`, {
		cwd, maxBuffer: 256 * 1024 * 1024,
	});
	const projects: PnpmListNode[] = JSON.parse(stdout);
	const project = projects.find(project => path.relative(cwd, project.path) === '');
	if (!project) {
		throw new Error(`pnpm list did not return the project at ${cwd}. Run 'pnpm install' before packaging.`);
	}
	return project;
}

// pnpm expands a shared subtree once, possibly under an unselected entry point.
// Hoisted copies can have different paths. Share only their dependency metadata,
// never their installed directories: the same version can have different peers.
function indexDependencies(project: PnpmListNode): Map<string, PnpmListNode> {
	const expanded = new Map<string, PnpmListNode>();
	const visit = (node: PnpmListNode) => {
		if (!node.dependencies && !node.optionalDependencies) {
			return;
		}
		expanded.set(node.path, node);
		if (node.from && !node.version.startsWith('link:')) {
			expanded.set(`${node.from}@${node.version}`, node);
		}
		Object.values(node.dependencies ?? {}).forEach(visit);
		Object.values(node.optionalDependencies ?? {}).forEach(visit);
	};
	visit(project);
	return expanded;
}

// A missing direct dependency can be an intentional removal (`overrides: { foo: '-' }`)
// or a stale install. Only consult the lockfile when pnpm and a local manifest disagree.
async function removalSelectors(cwd: string): Promise<string[]> {
	const lockfile = path.join(cwd, 'pnpm-lock.yaml');
	if (!await exists(lockfile)) {
		return [];
	}
	const { parse } = await import('yaml');
	const lock = parse(await fs.readFile(lockfile, 'utf8'));
	return Object.keys(lock?.overrides ?? {}).filter(key => lock.overrides[key] === '-');
}

function matchesRemoval(selector: string, parent: PackageJson, name: string, spec: string): boolean {
	// In `parent@^1>child@>=2`, only the first `>` separates the packages.
	const separator = selector.search(/(?<![@\s|])>/);
	if (separator !== -1) {
		const from = selector.slice(0, separator);
		if (from !== parent.name && !(from.startsWith(`${parent.name}@`) &&
			semver.satisfies(parent.version, from.slice(parent.name.length + 1)))) {
			return false;
		}
		selector = selector.slice(separator + 1);
	}
	if (!selector.startsWith(`${name}@`)) {
		return selector === name;
	}
	const range = selector.slice(name.length + 1);
	return range === spec || (semver.validRange(range) !== null && semver.validRange(spec) !== null && semver.intersects(range, spec));
}

// Store paths are relative to the node_modules containing the metadata, which
// can be at the workspace root even when the stores are inside a member.
async function getStores(cwd: string, workspace?: string) {
	const stores = new Set<string>();
	let hasMetadata = false;
	for (const dir of new Set([cwd, workspace ?? cwd])) {
		const modules = path.join(dir, 'node_modules');
		const metadata = path.join(modules, '.modules.yaml');
		if (!await exists(metadata)) {
			continue;
		}
		hasMetadata = true;
		const { parse } = await import('yaml');
		const settings = parse(await fs.readFile(metadata, 'utf8'));
		for (const store of [settings?.storeDir, settings?.virtualStoreDir]) {
			if (typeof store === 'string') {
				const location = path.resolve(modules, store);
				stores.add(location);
				// Match the real paths used by the crawler even for junctions and Windows short names.
				if (await exists(location)) {
					stores.add(await fs.realpath(location));
				}
			}
		}
	}
	return { stores, hasMetadata };
}

function getIgnores(folder: string, stores: Set<string>): string[] {
	const ignore = ['**/node_modules/**', '.pnpm/**', '.pnpm-store/**'];
	for (const store of stores) {
		const relative = path.relative(folder, store);
		if (relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
			ignore.push(`${convertPathToPattern(relative)}/**`);
		}
	}
	return ignore;
}

export async function getPnpmInstall(cwd: string, includeDependencies: boolean) {
	const workspace = await findPnpmWorkspace(cwd);
	const { stores, hasMetadata } = await getStores(cwd, workspace);
	// Linked-only workspaces and copied installations may have no pnpm metadata.
	const project = includeDependencies && hasMetadata ? await listProductionDependencies(cwd, workspace) : undefined;
	const expanded = project && indexDependencies(project);
	let removals: string[] | undefined;

	function expand(node?: PnpmListNode): PnpmListNode | undefined {
		if (!node || !expanded || node.dependencies || node.optionalDependencies) {
			return node;
		}
		const listed = expanded.get(node.path) ?? node;
		return listed.deduped ? expanded.get(`${listed.from}@${listed.version}`) : listed;
	}

	async function dependencies(manifest: PackageJson, listed: PnpmListNode | undefined, isRoot: boolean): Promise<Set<string>> {
		const names = new Set(Object.keys(listed?.dependencies ?? {}));
		// Older pnpm releases don't expand workspace links. Check the extension's
		// own manifest too, so a missing install can't produce an incomplete VSIX.
		if (isRoot || !listed || listed.version.startsWith('link:')) {
			for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
				if (!names.has(name)) {
					removals ??= await removalSelectors(workspace ?? cwd);
					if (!removals.some(key => matchesRemoval(key, manifest, name, spec))) {
						names.add(name);
					}
				}
			}
		}
		return names;
	}

	return { project, expand, dependencies, ignores: (dir: string) => getIgnores(dir, stores) };
}
