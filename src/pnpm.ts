import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as semver from 'semver';
import { promisify } from 'util';
import { convertPathToPattern } from 'tinyglobby';
import { exists, findPnpmWorkspace, IDependencyFolder } from './packageManager';

interface PackageJson {
	readonly name: string;
	readonly version: string;
	readonly dependencies?: Record<string, string>;
	readonly optionalDependencies?: Record<string, string>;
	readonly peerDependencies?: Record<string, string>;
}

interface PnpmListNode {
	readonly path: string;
	readonly version: string;
	readonly from?: string;
	readonly deduped?: boolean;
	readonly dependencies?: Record<string, PnpmListNode>;
	readonly optionalDependencies?: Record<string, PnpmListNode>;
}

export interface InstalledPackage {
	readonly realPath: string;
	readonly dependencies: Map<string, InstalledPackage>;
	readonly missing: Set<string>;
}

interface Package {
	readonly source: InstalledPackage;
	readonly packagedPath: string;
	readonly parent?: Package;
	readonly children: Map<string, Package>;
}

// Start at the real package directory, as Node does after following a pnpm link.
// Looking up the folder rather than require.resolve() also works for packages
// with no main entry point or with an exports map hiding package.json.
async function resolveDependency(from: string, name: string): Promise<string | undefined> {
	if (!/^(?:@[^/\\:]+\/)?(?!\.|@)[^/\\:]+$/.test(name)) {
		throw new Error(`Invalid dependency name '${name}' in ${from}`);
	}
	for (let dir = from; ; dir = path.dirname(dir)) {
		if (path.basename(dir) !== 'node_modules') {
			try {
				return await fs.realpath(path.join(dir, 'node_modules', name));
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
					throw err;
				}
			}
		}
		if (path.dirname(dir) === dir) {
			return undefined;
		}
	}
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

// pnpm 11 can describe multiple virtual packages that resolve to one hoisted
// directory. Visit each distinct expansion there, but place the directory once.
async function getInstalledGraph(cwd: string, lockfileDir: string, project?: PnpmListNode, entryPoints?: string[]): Promise<InstalledPackage[]> {
	const installed = new Map<string, InstalledPackage & { listings: Set<PnpmListNode> }>();
	const pending: { pkg: InstalledPackage; listed?: PnpmListNode }[] = [];
	const expanded = project && indexDependencies(project);
	const get = (realPath: string, listed?: PnpmListNode) => {
		if (listed && expanded && !listed.dependencies && !listed.optionalDependencies) {
			listed = expanded.get(listed.path) ?? listed;
			if (listed.deduped) {
				listed = expanded.get(`${listed.from}@${listed.version}`);
			}
		}
		let pkg = installed.get(realPath);
		if (!pkg) {
			pkg = { realPath, dependencies: new Map(), missing: new Set(), listings: new Set() };
			installed.set(realPath, pkg);
		} else if (!listed || (!listed.dependencies && !listed.optionalDependencies) || pkg.listings.has(listed)) {
			return pkg;
		}
		if (listed) {
			pkg.listings.add(listed);
		}
		pending.push({ pkg, listed });
		return pkg;
	};

	const root = get(cwd, project);
	let removals: string[] | undefined;
	for (const { pkg, listed } of pending) {
		const manifest: PackageJson = JSON.parse(await fs.readFile(path.join(pkg.realPath, 'package.json'), 'utf8'));
		// Older pnpm releases don't expand workspace links. Check the extension's
		// own manifest too, so a missing install can't produce an incomplete VSIX.
		const useManifest = pkg === root || !listed || listed.version.startsWith('link:');
		const dependencies = new Set(Object.keys(listed?.dependencies ?? {}));
		if (useManifest) {
			for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
				if (dependencies.has(name)) {
					continue;
				}
				removals ??= await removalSelectors(lockfileDir);
				if (!removals.some(key => matchesRemoval(key, manifest, name, spec))) {
					dependencies.add(name);
				}
			}
		}
		const optional = { ...manifest.optionalDependencies, ...listed?.optionalDependencies };
		const names = new Set([
			...dependencies, ...Object.keys(optional), ...Object.keys(manifest.peerDependencies ?? {}),
		]);
		const selected = pkg === root && entryPoints ? new Set(entryPoints) : names;
		const resolved = await Promise.all([...selected].map(async name => {
			if (!names.has(name)) {
				throw new Error(`Could not find dependency: ${name}`);
			}
			return { name, realPath: await resolveDependency(pkg.realPath, name) };
		}));
		for (const { name, realPath } of resolved) {
			if (realPath) {
				pkg.dependencies.set(name, get(realPath, listed?.dependencies?.[name] ?? listed?.optionalDependencies?.[name]));
			} else if (dependencies.has(name) && !Object.hasOwn(optional, name)) {
				throw new Error(`Missing dependency '${name}' of ${pkg.realPath}. Run 'pnpm install' before packaging.`);
			} else {
				pkg.missing.add(name);
			}
		}
	}
	return [...installed.values()];
}

// A name can be shared at the root only if it denotes the same installed
// package everywhere. Keep its consumers local too, including intermediaries
// between a plugin and the package providing its peer.
function getLocalPackages(graph: InstalledPackage[]): Set<InstalledPackage> {
	const providers = new Map<string, InstalledPackage | undefined>();
	const names = new Map<InstalledPackage, string>();
	const consumers = new Map<InstalledPackage, InstalledPackage[]>();
	const local = new Set<InstalledPackage>();
	for (const pkg of graph) {
		for (const name of pkg.missing) {
			providers.set(name, undefined);
		}
		for (const [name, dep] of pkg.dependencies) {
			// Keep both sides of an alias cycle together so a back edge can't
			// silently load a second copy of an ancestor under another name.
			if (names.has(dep) && names.get(dep) !== name) {
				local.add(dep);
			}
			names.set(dep, name);
			if (!providers.has(name)) {
				providers.set(name, dep);
			} else if (providers.get(name) !== dep) {
				providers.set(name, undefined);
			}
			const parents = consumers.get(dep) ?? [];
			parents.push(pkg);
			consumers.set(dep, parents);
		}
	}
	for (const pkg of graph) {
		for (const [name, dep] of pkg.dependencies) {
			if (!providers.get(name)) {
				local.add(dep);
			}
		}
	}
	for (const dep of local) {
		for (const parent of consumers.get(dep) ?? []) {
			local.add(parent);
		}
	}
	return local;
}

function findDependency(from: Package, name: string): Package | undefined {
	for (let pkg: Package | undefined = from; pkg; pkg = pkg.parent) {
		const child = pkg.children.get(name);
		if (child) {
			return child;
		}
	}
	return undefined;
}

// Store paths are relative to the node_modules containing the metadata, which
// can be at the workspace root even when the stores are inside a member.
async function getInstall(cwd: string, workspace?: string) {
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

/**
 * A VSIX has no symlinks. Turn the installed production graph into a regular
 * node_modules tree, without copying the virtual store or mutating the install.
 */
export async function getPnpmDependencies(cwd: string, entryPoints?: string[]): Promise<IDependencyFolder[]> {
	const realPath = await fs.realpath(cwd);
	const workspace = await findPnpmWorkspace(realPath);
	const { stores, hasMetadata } = await getInstall(realPath, workspace);
	if (entryPoints?.length === 0) {
		return [{ dir: realPath, prefix: '', ignore: getIgnores(realPath, stores) }];
	}
	// Linked-only workspaces and copied installations may have no pnpm metadata.
	const project = hasMetadata ? await listProductionDependencies(realPath, workspace) : undefined;
	const graph = await getInstalledGraph(realPath, workspace ?? realPath, project, entryPoints);
	return layoutPnpmPackages(graph, cwd).map(({ source, packagedPath }) => ({
		dir: source.realPath, prefix: path.relative(cwd, packagedPath), ignore: getIgnores(source.realPath, stores),
	}));
}

export function layoutPnpmPackages(graph: InstalledPackage[], cwd: string): Package[] {
	const local = getLocalPackages(graph);
	const root: Package = { source: graph[0], packagedPath: cwd, children: new Map() };
	const packages = [root];

	// Breadth first: reserve all direct names before hoisting transitive dependencies.
	for (const pkg of packages) {
		for (const [name, source] of pkg.source.dependencies) {
			const visible = findDependency(pkg, name);
			if (visible?.source === source) {
				continue;
			}

			const parent = local.has(source) ? pkg : root;
			const packagedPath = path.join(parent.packagedPath, 'node_modules', name);
			for (let ancestor: Package | undefined = pkg; ancestor; ancestor = ancestor.parent) {
				if (ancestor.source === source) {
					throw new Error(`Cannot package circular dependency '${name}' at ${packagedPath} without symlinks. Bundle the extension instead.`);
				}
			}
			const child = { source, packagedPath, parent, children: new Map<string, Package>() };
			parent.children.set(name, child);
			packages.push(child);
		}
	}
	return packages;
}
