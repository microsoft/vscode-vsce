import * as fs from 'fs/promises';
import * as path from 'path';
import type { IDependencyFolder } from './packageManager';

export interface PackageJson {
	readonly name: string;
	readonly version: string;
	readonly dependencies?: Record<string, string>;
	readonly optionalDependencies?: Record<string, string>;
	readonly peerDependencies?: Record<string, string>;
}

interface Listing<T> {
	readonly dependencies?: Record<string, T>;
	readonly optionalDependencies?: Record<string, T>;
}

interface InstallMetadata<T> {
	readonly project?: T;
	expand(node?: T): T | undefined;
	dependencies(manifest: PackageJson, listed: T | undefined, isRoot: boolean): Promise<Set<string>>;
	ignores(dir: string): string[];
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

// Start at the real package directory, as Node does after following a link.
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

// Multiple virtual packages may resolve to one hoisted directory. Visit each
// distinct expansion there, but place the directory once.
async function getInstalledGraph<T extends Listing<T>>(
	cwd: string, manager: string, entryPoints?: string[], metadata?: InstallMetadata<T>
): Promise<InstalledPackage[]> {
	const installed = new Map<string, InstalledPackage & { listings: Set<T> }>();
	const pending: { pkg: InstalledPackage; listed?: T }[] = [];
	const get = (realPath: string, node?: T) => {
		const listed = metadata?.expand(node);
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

	const root = get(cwd, metadata?.project);
	for (const { pkg, listed } of pending) {
		const manifest: PackageJson = JSON.parse(await fs.readFile(path.join(pkg.realPath, 'package.json'), 'utf8'));
		const dependencies = metadata
			? await metadata.dependencies(manifest, listed, pkg === root)
			: new Set(Object.keys(manifest.dependencies ?? {}));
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
				throw new Error(`Missing dependency '${name}' of ${pkg.realPath}. Run '${manager} install' before packaging.`);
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

// Reserve a shared instance before nesting conflicting versions. Otherwise
// every path through a diamond can create another copy of the same module.
function sharedDependencies(graph: InstalledPackage[]): Map<string, InstalledPackage> {
	const root = new Map(graph[0].dependencies);
	const unavailable = new Set(graph.flatMap(pkg => [...pkg.missing]));
	const seen = new Map<InstalledPackage, string>();
	for (const pkg of graph) {
		for (const [name, dep] of pkg.dependencies) {
			if (seen.get(dep) === name && !root.has(name) && !unavailable.has(name)) {
				root.set(name, dep);
			}
			seen.set(dep, name);
		}
	}
	return root;
}

/**
 * A VSIX has no symlinks. Turn the installed production graph into a regular
 * node_modules tree, without copying the virtual store or mutating the install.
 */
export async function getProductionDependencies<T extends Listing<T>>(
	cwd: string, manager: 'pnpm' | 'bun', entryPoints?: string[], metadata?: InstallMetadata<T>
): Promise<IDependencyFolder[]> {
	const folder = (dir: string, prefix: string): IDependencyFolder => ({
		dir, prefix, ignore: metadata ? metadata.ignores(dir) : ['**/node_modules/**', '.bun-tag'],
	});
	if (entryPoints?.length === 0) {
		return [folder(cwd, '')];
	}
	const graph = await getInstalledGraph(cwd, manager, entryPoints, metadata);
	// Keep pnpm's existing paths stable for files lists and .vscodeignore rules.
	const packages = layoutPackages(graph, cwd, manager === 'bun' ? sharedDependencies(graph) : graph[0].dependencies);
	return packages.map(pkg => {
		if (manager === 'bun') {
			for (const name of pkg.source.missing) {
				if (findDependency(pkg, name)) {
					throw new Error(`Cannot preserve missing optional dependency '${name}' of ${pkg.source.realPath} without symlinks. Bundle the extension instead.`);
				}
			}
		}
		return folder(pkg.source.realPath, path.relative(cwd, pkg.packagedPath));
	});
}

export function layoutPackages(graph: InstalledPackage[], cwd: string, rootDependencies = graph[0].dependencies): Package[] {
	const local = getLocalPackages(graph);
	const root: Package = { source: graph[0], packagedPath: cwd, children: new Map() };
	const packages = [root];

	// Breadth first: reserve all direct names before hoisting transitive dependencies.
	for (const pkg of packages) {
		for (const [name, source] of pkg === root ? rootDependencies : pkg.source.dependencies) {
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
