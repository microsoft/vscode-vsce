import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import { convertPathToPattern } from 'tinyglobby';
import { exists, findPnpmWorkspace, PackagedFolder } from './packageManager';

interface PackageJson {
	readonly dependencies?: Record<string, string>;
	readonly optionalDependencies?: Record<string, string>;
	readonly peerDependencies?: Record<string, string>;
}

interface PnpmListNode {
	readonly path: string;
	readonly version: string;
	readonly dependencies?: Record<string, PnpmListNode>;
	readonly optionalDependencies?: Record<string, PnpmListNode>;
}

interface InstalledPackage {
	readonly realPath: string;
	readonly listed?: PnpmListNode;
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
async function listProductionDependencies(cwd: string, workspace?: string): Promise<PnpmListNode | undefined> {
	if (!await exists(path.join(cwd, 'node_modules', '.modules.yaml')) &&
		(!workspace || !await exists(path.join(workspace, 'node_modules', '.modules.yaml')))) {
		// Linked-only workspaces and copied installations may have no pnpm metadata.
		return undefined;
	}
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

// Read each installed package once, including when several paths reach it or there is a cycle.
async function getInstalledGraph(cwd: string, entryPoints?: string[]): Promise<InstalledPackage[]> {
	const installed = new Map<string, InstalledPackage>();
	const get = (realPath: string, listed?: PnpmListNode) => {
		let pkg = installed.get(realPath);
		if (!pkg) {
			pkg = { realPath, listed, dependencies: new Map(), missing: new Set() };
			installed.set(realPath, pkg);
		}
		return pkg;
	};

	const realPath = await fs.realpath(cwd);
	const workspace = await findPnpmWorkspace(realPath);
	const root = get(realPath, await listProductionDependencies(realPath, workspace));
	let removals: string[] | undefined;
	for (const pkg of installed.values()) {
		const manifest: PackageJson = JSON.parse(await fs.readFile(path.join(pkg.realPath, 'package.json'), 'utf8'));
		const { listed } = pkg;
		// Older pnpm releases don't expand workspace links. Check the extension's
		// own manifest too, so a missing install can't produce an incomplete VSIX.
		const useManifest = pkg === root || !listed || listed.version.startsWith('link:');
		const dependencies = new Set(Object.keys(listed?.dependencies ?? {}));
		if (useManifest) {
			for (const name of Object.keys(manifest.dependencies ?? {})) {
				if (dependencies.has(name)) {
					continue;
				}
				removals ??= await removalSelectors(workspace ?? realPath);
				if (!removals.some(key => key === name || key.startsWith(`${name}@`) ||
					key.endsWith(`>${name}`) || key.includes(`>${name}@`))) {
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

// Workspace roots can contain other projects' installs. pnpm also allows both
// stores to be moved out of node_modules, including into the extension itself.
async function getRootIgnores(cwd: string): Promise<string[]> {
	const ignore = ['**/node_modules/**', '.pnpm/**', '.pnpm-store/**'];
	const modules = path.join(cwd, 'node_modules');
	const metadata = path.join(modules, '.modules.yaml');
	if (await exists(metadata)) {
		const { parse } = await import('yaml');
		const settings = parse(await fs.readFile(metadata, 'utf8'));
		for (const dir of [settings?.storeDir, settings?.virtualStoreDir]) {
			if (typeof dir === 'string') {
				const relative = path.relative(cwd, path.resolve(modules, dir));
				if (relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
					ignore.push(`${convertPathToPattern(relative)}/**`);
				}
			}
		}
	}
	return ignore;
}

/**
 * A VSIX has no symlinks. Turn the installed production graph into a regular
 * node_modules tree, without copying the virtual store or mutating the install.
 */
export async function getPnpmDependencies(cwd: string, entryPoints?: string[]): Promise<PackagedFolder[]> {
	const ignore = await getRootIgnores(cwd);
	if (entryPoints?.length === 0) {
		return [{ realPath: cwd, packagedPath: cwd, ignore }];
	}
	const graph = await getInstalledGraph(cwd, entryPoints);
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
	return packages.map(({ source, packagedPath }) => ({
		realPath: source.realPath, packagedPath, ignore: source === root.source ? ignore : ['**/node_modules/**'],
	}));
}
