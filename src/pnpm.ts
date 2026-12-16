import * as cp from 'child_process';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as semver from 'semver';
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
	peerDependencies?: Record<string, string>;
}

interface Package {
	readonly source: InstalledPackage;
	readonly packagedPath: string;
	readonly parent?: Package;
	readonly resolved: Map<string, InstalledPackage>;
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
	const filter = workspace ? ['--filter', '.'] : [];
	const stdout = await runPnpm(cwd, [...filter, 'list', '--prod', '--json', '--depth=99999']);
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
		pkg.peerDependencies = manifest.peerDependencies;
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
		const resolved = await Promise.all([...selected].sort().map(async name => {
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

function getPlacementRules(graph: InstalledPackage[]) {
	const providers = new Map<string, Map<InstalledPackage, number>>();
	const missing = new Set<string>();
	const peers = new Set<string>();
	const preferred = new Map(graph[0].dependencies);
	const names = new Map<InstalledPackage, string>();
	const consumers = new Map<InstalledPackage, InstalledPackage[]>();
	const local = new Set<InstalledPackage>();
	for (const pkg of graph) {
		for (const name of pkg.missing) {
			missing.add(name);
		}
		for (const name of Object.keys(pkg.peerDependencies ?? {})) {
			peers.add(name);
		}
		for (const [name, dep] of pkg.dependencies) {
			// Keep both sides of an alias cycle together so a back edge can't
			// silently load a second copy of an ancestor under another name.
			if (names.has(dep) && names.get(dep) !== name) {
				local.add(dep);
			}
			names.set(dep, name);
			const counts = providers.get(name) ?? new Map<InstalledPackage, number>();
			counts.set(dep, (counts.get(dep) ?? 0) + 1);
			providers.set(name, counts);
			const parents = consumers.get(dep) ?? [];
			parents.push(pkg);
			consumers.set(dep, parents);
		}
	}
	for (const [name, counts] of providers) {
		// Keep conflicting peer providers and their consumers together. Hoisting a
		// missing optional dependency would also change what Node resolves.
		if (missing.has(name) || (peers.has(name) && counts.size > 1)) {
			for (const dep of counts.keys()) {
				local.add(dep);
			}
		} else if (!preferred.has(name) && counts.size > 1) {
			const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
			if (first[1] > second[1]) {
				preferred.set(name, first[0]);
			}
		}
	}
	for (const dep of local) {
		for (const parent of consumers.get(dep) ?? []) {
			local.add(parent);
		}
	}
	return { local, preferred };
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
	// pnpm matches --filter . against real workspace paths, not Windows short names.
	const realPath = await fs.realpath(cwd);
	const workspace = await findPnpmWorkspace(realPath);
	const { stores, hasMetadata } = await getInstall(realPath, workspace);
	if (entryPoints?.length === 0) {
		return [{ dir: cwd, prefix: '', ignore: getIgnores(realPath, stores) }];
	}
	// Linked-only workspaces and copied installations may have no pnpm metadata.
	const project = hasMetadata ? await listProductionDependencies(realPath, workspace) : undefined;
	const graph = await getInstalledGraph(realPath, workspace ?? realPath, project, entryPoints);
	return layoutPnpmPackages(graph, cwd).map(({ source, packagedPath }) => ({
		dir: source === graph[0] ? cwd : source.realPath,
		prefix: path.relative(cwd, packagedPath),
		ignore: getIgnores(source.realPath, stores),
	}));
}

export function layoutPnpmPackages(graph: InstalledPackage[], cwd: string): Package[] {
	const { local, preferred } = getPlacementRules(graph);
	const root: Package = { source: graph[0], packagedPath: cwd, resolved: new Map() };
	const packages = [root];

	// Breadth first: reserve all direct names before hoisting transitive dependencies.
	for (const pkg of packages) {
		for (const [name, source] of pkg.source.dependencies) {
			const free: Package[] = [];
			let level: Package | undefined = pkg;
			while (level && !level.resolved.has(name)) {
				if (level === root && preferred.has(name) && preferred.get(name) !== source) {
					break;
				}
				free.push(level);
				level = level.parent;
			}

			if (level?.resolved.get(name) !== source) {
				const parent = local.has(source) ? pkg : free.at(-1);
				if (!parent) {
					throw new Error(`Cannot resolve conflicting dependency '${name}' at ${pkg.packagedPath}.`);
				}
				const packagedPath = path.join(parent.packagedPath, 'node_modules', name);
				for (let ancestor: Package | undefined = pkg; ancestor; ancestor = ancestor.parent) {
					if (ancestor.source === source) {
						throw new Error(`Cannot package circular dependency '${name}' at ${packagedPath} without symlinks. Bundle the extension instead.`);
					}
				}
				packages.push({ source, packagedPath, parent, resolved: new Map() });
				parent.resolved.set(name, source);
				if (parent === pkg) {
					continue;
				}
			}
			// A later placement must not shadow a dependency resolved from an ancestor.
			for (const folder of free) {
				folder.resolved.set(name, source);
			}
		}
	}
	return packages;
}

interface SpawnCommand {
	readonly command: string;
	readonly args: string[];
	readonly shell: boolean;
	readonly env?: NodeJS.ProcessEnv;
}

interface CommandContext {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly execPath?: string;
	readonly isExecutable?: (file: string) => boolean;
}

function isExecutableFile(file: string): boolean {
	try {
		fsSync.accessSync(file, fsSync.constants.X_OK);
		return fsSync.statSync(file).isFile();
	} catch (error) {
		if (error instanceof Error && 'code' in error && ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(String(error.code))) {
			return false;
		}
		throw error;
	}
}

function quoteWindowsShellArgument(argument: string, force = false): string {
	if (/[%"\r\n]/.test(argument)) {
		throw new Error(`Unsupported character in command line argument: ${argument}`);
	}
	return force || !/^[\w\-.:\\/=@+,]+$/.test(argument) ? `"${argument}"` : argument;
}

export function getPnpmCommand(
	args: string[],
	{ platform = process.platform, env = process.env, execPath = process.execPath, isExecutable = isExecutableFile }: CommandContext = {}
): SpawnCommand | undefined {
	const windows = platform === 'win32';
	const paths = windows ? path.win32 : path.posix;
	const variable = (name: string) => {
		const key = windows ? Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase()) : name;
		return key && env[key];
	};
	const directories = (variable('PATH') ?? '').split(paths.delimiter);
	const extensions = windows ? (variable('PATHEXT') || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean) : [''];
	function find(name: string): string | undefined {
		for (const entry of directories) {
			const directory = entry.trim().replace(/^"(.*)"$/, '$1');
			if (!directory) {
				continue;
			}
			for (const extension of extensions) {
				const file = paths.join(directory, name + extension);
				if (isExecutable(file)) {
					return file;
				}
			}
		}
		return undefined;
	}

	// Prefer the invoking pnpm. On Windows its extensionless shim is a POSIX script.
	const invoking = variable('npm_execpath');
	const pattern = windows ? /^pnpm\.(c?js|mjs|exe|cmd)$/i : /^pnpm(\.[cm]?js)?$/i;
	const pnpm = invoking && pattern.test(paths.basename(invoking)) ? invoking : find('pnpm');
	const file = pnpm ?? find('corepack');
	if (!file) {
		return undefined;
	}
	const argv = pnpm ? args : ['pnpm', ...args];
	const options = pnpm ? {} : { env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' } };
	if (/\.[cm]?js$/i.test(file)) {
		// process.execPath may be Electron when vsce is used as a library.
		return { command: execPath, args: [file, ...argv], shell: false, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } };
	}
	if (windows && /\.(cmd|bat)$/i.test(file)) {
		// Node requires a shell for batch files, and deprecates passing a separate args array to it.
		const command = [quoteWindowsShellArgument(file, true), ...argv.map(arg => quoteWindowsShellArgument(arg))].join(' ');
		return { command, args: [], shell: true, ...options };
	}
	return { command: file, args: argv, shell: false, ...options };
}

export async function runPnpm(cwd: string, args: string[], stdio: 'pipe' | 'inherit' = 'pipe'): Promise<string> {
	const command = getPnpmCommand(args);
	if (!command) {
		throw new Error('Could not find pnpm. Install pnpm (https://pnpm.io/installation) and make sure it is on PATH.');
	}
	return new Promise((resolve, reject) => {
		const child = cp.spawn(command.command, command.args, {
			cwd,
			shell: command.shell,
			stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
			windowsHide: true,
			env: command.env ? { ...process.env, ...command.env } : process.env,
		});
		let stdout = '';
		let stderr = '';
		child.stdout?.setEncoding('utf8').on('data', data => stdout += data);
		child.stderr?.setEncoding('utf8').on('data', data => stderr += data);
		child.on('error', reject);
		child.on('close', (code, signal) => {
			if (code === 0) {
				resolve(stdout);
			} else {
				reject(new Error(`'pnpm ${args.join(' ')}' failed with ${signal ?? `exit code ${code}`}: ${stderr || stdout}`));
			}
		});
	});
}
