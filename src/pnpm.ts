import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
import type { DependencyPath } from './npm';
import { log } from './util';

/**
 * A dependency in the output of `pnpm list --json`. pnpm prints the dependencies of a package
 * only once: later occurrences have `deduped: true` and no `dependencies`, and a package that
 * closes a dependency cycle is printed without `dependencies`.
 */
export interface PnpmDependency {
	name?: string;
	from?: string;
	version?: string;
	path: string;
	deduped?: boolean;
	dependencies?: Record<string, PnpmDependency>;
	optionalDependencies?: Record<string, PnpmDependency>;
}

interface PnpmPackage {
	readonly localPath: string;
	readonly dependencies: Map<string, string>;
}

interface PlacedPackage {
	readonly id: string;
	readonly location: string;
	readonly parent: PlacedPackage | undefined;
	readonly depth: number;
	readonly children: Map<string, PlacedPackage>;
}

interface ResolvedDependency {
	readonly from: PlacedPackage;
	readonly target: PlacedPackage;
}

const rootPackageId = '\0root';

function getPnpmPackageId(name: string, dependency: PnpmDependency): string {
	const version = dependency.version ?? '';
	// Local packages (workspace members, `file:` and `link:` dependencies) are identified by folder.
	return !version || /^(link|file):/.test(version) ? dependency.path : `${dependency.from ?? name}@${version}`;
}

function compareNames(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isAncestorOrSelf(ancestor: PlacedPackage, node: PlacedPackage): boolean {
	for (let current: PlacedPackage | undefined = node; current; current = current.parent) {
		if (current === ancestor) {
			return true;
		}
	}
	return false;
}

/**
 * Maps the output of `pnpm list --prod --json --depth Infinity --filter .` to the folders of an
 * npm-like `node_modules` tree inside the package. `localPath` is where a package is on disk
 * (pnpm's store, a hoisted `node_modules` folder, or a workspace member) and `path` is where it
 * goes in the package.
 *
 * Like npm, each package is placed in the highest `node_modules` folder where Node.js resolves
 * it for every package that depends on it, and is only nested when another version of it is
 * already in the way. When there are several versions of a package, the top-level folder goes to
 * the one the extension depends on, or else to the one most packages depend on. Packages are
 * identified by name and version, so dependency cycles and packages that pnpm lists more than
 * once are placed once per folder.
 */
export function getPnpmDependencyPaths(
	roots: PnpmDependency[],
	packagedDependencies?: string[],
	warn: (message: string) => void = message => log.warn(message),
	isInstalled: (dependency: PnpmDependency) => boolean = () => true
): DependencyPath[] {
	if (roots.length !== 1) {
		throw new Error(`Expected pnpm to return one project, received ${roots.length}.`);
	}

	const root = roots[0];

	// Merge every occurrence of a package, so deduped and cycle-closing entries get their dependencies.
	const packages = new Map<string, PnpmPackage>();
	const visitedNodes = new Set<PnpmDependency>();
	const getId = (name: string, dependency: PnpmDependency) =>
		dependency.path === root.path ? rootPackageId : getPnpmPackageId(name, dependency);
	// Sorted, because pnpm 11 doesn't sort dependencies and a package can be in several folders.
	const collect = (dependency: PnpmDependency, pnpmPackage: PnpmPackage) => {
		if (visitedNodes.has(dependency)) {
			return;
		}
		visitedNodes.add(dependency);
		const children = Object.entries({ ...dependency.dependencies, ...dependency.optionalDependencies }).sort(([a], [b]) => compareNames(a, b));
		for (const [childName, child] of children) {
			// pnpm also lists optional dependencies it didn't install, such as binaries for other platforms.
			if (!isInstalled(child)) {
				continue;
			}
			const childId = getId(childName, child);
			if (!pnpmPackage.dependencies.has(childName)) {
				pnpmPackage.dependencies.set(childName, childId);
			}
			if (childId === rootPackageId) {
				continue;
			}
			let childPackage = packages.get(childId);
			if (!childPackage) {
				childPackage = { localPath: child.path, dependencies: new Map() };
				packages.set(childId, childPackage);
			}
			collect(child, childPackage);
		}
	};
	const rootPackage: PnpmPackage = { localPath: root.path, dependencies: new Map() };
	collect(root, rootPackage);

	let rootDependencies = rootPackage.dependencies;
	if (packagedDependencies) {
		rootDependencies = new Map();
		for (const name of packagedDependencies) {
			const id = rootPackage.dependencies.get(name);
			if (!id) {
				throw new Error(`Could not find dependency: ${name}`);
			}
			rootDependencies.set(name, id);
		}
	}

	// The top-level folder of a name is kept for the version the extension depends on, or else for
	// the version most packages depend on (if there is one), which saves copies of the others.
	const topLevel = new Map<string, string>();
	const dependents = new Map<string, Map<string, number>>();
	const visited = new Set<string>();
	const stack = [...rootDependencies.values()];
	while (stack.length > 0) {
		const id = stack.pop()!;
		if (id === rootPackageId || visited.has(id)) {
			continue;
		}
		visited.add(id);
		for (const [name, dependencyId] of packages.get(id)!.dependencies) {
			if (!dependents.has(name)) {
				dependents.set(name, new Map());
			}
			const counts = dependents.get(name)!;
			counts.set(dependencyId, (counts.get(dependencyId) ?? 0) + 1);
			stack.push(dependencyId);
		}
	}
	for (const [name, counts] of dependents) {
		const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
		if (second && first[1] > second[1]) {
			topLevel.set(name, first[0]);
		}
	}
	for (const [name, id] of rootDependencies) {
		topLevel.set(name, id);
	}

	// Place packages breadth-first, as npm does.
	const result: DependencyPath[] = [{ localPath: root.path, path: '' }];
	const rootNode: PlacedPackage = { id: rootPackageId, location: '', parent: undefined, depth: 0, children: new Map() };
	const resolved = new Map<string, ResolvedDependency[]>();
	const queue: [PlacedPackage, Map<string, string>][] = [[rootNode, rootDependencies]];

	const canPlace = (name: string, id: string, level: PlacedPackage) =>
		// Placing the package here must not hide another version from a package that already uses it.
		(resolved.get(name) ?? []).every(
			({ from, target }) => target.id === id || target.parent!.depth >= level.depth || !isAncestorOrSelf(level, from)
		);

	for (let index = 0; index < queue.length; index++) {
		const [node, dependencies] = queue[index];

		for (const name of [...dependencies.keys()].sort(compareNames)) {
			const id = dependencies.get(name)!;
			if (id === rootPackageId) {
				continue;
			}

			// Resolve `name` from this folder the way Node.js does.
			let found: PlacedPackage | undefined;
			for (let level: PlacedPackage | undefined = node; level && !found; level = level.parent) {
				found = level.children.get(name);
			}

			if (found?.id === id) {
				resolved.get(name)!.push({ from: node, target: found });
				continue;
			}

			// Candidate folders, from the highest one below the conflicting version down to this one.
			const levels: PlacedPackage[] = [];
			for (let level: PlacedPackage | undefined = node; level && level !== found?.parent; level = level.parent) {
				levels.unshift(level);
			}

			const level = levels.find(
				level => (level !== rootNode || (topLevel.get(name) ?? id) === id) && canPlace(name, id, level)
			);
			let ancestor: PlacedPackage | undefined = level;
			while (ancestor && ancestor.id !== id) {
				ancestor = ancestor.parent;
			}
			if (!level || ancestor) {
				// Only possible in cycles where versions alternate; nesting further would never end.
				warn(`Could not place ${name} (${id}) in node_modules for ${node.location || 'the extension'}.`);
				continue;
			}

			const placed: PlacedPackage = {
				id,
				location: path.posix.join(level.location, 'node_modules', name),
				parent: level,
				depth: level.depth + 1,
				children: new Map(),
			};
			level.children.set(name, placed);
			if (!resolved.has(name)) {
				resolved.set(name, []);
			}
			resolved.get(name)!.push({ from: node, target: placed });
			result.push({ localPath: packages.get(id)!.localPath, path: placed.location });
			queue.push([placed, packages.get(id)!.dependencies]);
		}
	}

	return result;
}

/**
 * How to start a child process. When `shell` is true, `command` is a complete, already quoted
 * command line for `cmd.exe` and `args` is empty.
 */
export interface SpawnCommand {
	readonly command: string;
	readonly args: string[];
	readonly shell: boolean;
	readonly env?: NodeJS.ProcessEnv;
}

/**
 * The environment used to find pnpm. Every field defaults to the current process, and exists so
 * tests can build Windows commands on any platform.
 */
export interface CommandContext {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly execPath?: string;
	readonly isExecutable?: (file: string) => boolean;
}

export const pnpmListArgs = ['list', '--prod', '--json', '--depth', 'Infinity', '--filter', '.'];

function getEnv(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== 'win32') {
		return env[name];
	}

	// Environment variable names are case-insensitive on Windows (`Path` vs `PATH`).
	const key = Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase());
	return key === undefined ? undefined : env[key];
}

function isExecutableFile(file: string, platform: NodeJS.Platform): boolean {
	try {
		if (!fs.statSync(file).isFile()) {
			return false;
		}
		if (platform !== 'win32') {
			fs.accessSync(file, fs.constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Finds an executable on `PATH` without running a shell. On Windows this tries each `PATHEXT`
 * extension and never looks in the current directory, unlike `cmd.exe`.
 */
export function findExecutable(name: string, context: CommandContext = {}): string | undefined {
	const platform = context.platform ?? process.platform;
	const env = context.env ?? process.env;
	const isExecutable = context.isExecutable ?? ((file: string) => isExecutableFile(file, platform));
	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const directories = (getEnv(env, 'PATH', platform) ?? '')
		.split(platform === 'win32' ? ';' : ':')
		.map(directory => directory.trim().replace(/^"(.*)"$/, '$1'))
		.filter(directory => !!directory);
	const extensions =
		platform === 'win32'
			? (getEnv(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD').split(';').filter(extension => !!extension)
			: [''];

	for (const directory of directories) {
		for (const extension of extensions) {
			const candidate = pathApi.join(directory, name + extension.toLowerCase());
			if (isExecutable(candidate)) {
				return candidate;
			}
		}
	}

	return undefined;
}

/**
 * Quotes an argument for a `cmd.exe` command line. `%` is rejected because `cmd.exe` expands it
 * even inside double quotes.
 */
export function quoteWindowsShellArgument(argument: string, force = false): string {
	if (/[%"\r\n]/.test(argument)) {
		throw new Error(`Unsupported character in command line argument: ${argument}`);
	}
	return force || !/^[\w\-.:\\/=@+,]+$/.test(argument) ? `"${argument}"` : argument;
}

/**
 * Builds the command that runs an executable file with the given arguments:
 * - JavaScript entry points run with the current Node.js binary.
 * - Windows batch files (`.cmd`, `.bat`) run through `cmd.exe`, because Node.js refuses to spawn
 *   them without a shell since the CVE-2024-27980 fix.
 * - Anything else runs directly.
 */
export function toSpawnCommand(file: string, args: string[], context: CommandContext = {}): SpawnCommand {
	const platform = context.platform ?? process.platform;
	const extension = (platform === 'win32' ? path.win32 : path.posix).extname(file).toLowerCase();

	if (extension === '.js' || extension === '.cjs' || extension === '.mjs') {
		// When the API runs inside Electron, `process.execPath` is Electron itself.
		return {
			command: context.execPath ?? process.execPath,
			args: [file, ...args],
			shell: false,
			env: { ELECTRON_RUN_AS_NODE: '1' },
		};
	}

	if (platform === 'win32' && (extension === '.cmd' || extension === '.bat')) {
		const commandLine = [
			quoteWindowsShellArgument(file, true),
			...args.map(argument => quoteWindowsShellArgument(argument)),
		].join(' ');
		return { command: commandLine, args: [], shell: true };
	}

	return { command: file, args, shell: false };
}

/**
 * Finds pnpm and returns the command that runs it with the given arguments. In order:
 * 1. The pnpm that started this process (`npm_execpath`, set by `pnpm run`/`pnpm exec`).
 * 2. `pnpm` on `PATH`.
 * 3. `corepack pnpm`, on a best-effort basis (Corepack isn't bundled with Node.js 25 and later).
 */
export function getPnpmCommand(args: string[], context: CommandContext = {}): SpawnCommand | undefined {
	const platform = context.platform ?? process.platform;
	const env = context.env ?? process.env;
	const execPath = getEnv(env, 'npm_execpath', platform);

	if (execPath) {
		const name = (platform === 'win32' ? path.win32 : path.posix).basename(execPath).toLowerCase();
		// On Windows, an extensionless `pnpm` is a shell script that can't be spawned.
		const pattern = platform === 'win32' ? /^pnpm\.(c?js|mjs|exe|cmd)$/ : /^pnpm(\.c?js|\.mjs)?$/;
		if (pattern.test(name)) {
			return toSpawnCommand(execPath, args, context);
		}
	}

	const pnpm = findExecutable('pnpm', context);
	if (pnpm) {
		return toSpawnCommand(pnpm, args, context);
	}

	const corepack = findExecutable('corepack', context);
	if (corepack) {
		const command = toSpawnCommand(corepack, ['pnpm', ...args], context);
		return { ...command, env: { ...command.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' } };
	}

	return undefined;
}

export function runCommand(command: SpawnCommand, cwd: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((c, e) => {
		const child = cp.spawn(command.command, command.args, {
			cwd,
			shell: command.shell,
			windowsHide: true,
			env: command.env ? { ...process.env, ...command.env } : process.env,
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout.on('data', (data: Buffer) => stdout.push(data));
		child.stderr.on('data', (data: Buffer) => stderr.push(data));
		child.on('error', e);
		child.on('close', status =>
			c({ status, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') })
		);
	});
}

export async function getPnpmDependencies(cwd: string, packagedDependencies?: string[]): Promise<DependencyPath[]> {
	const command = getPnpmCommand(pnpmListArgs);
	if (!command) {
		throw new Error('Could not find pnpm. Install pnpm (https://pnpm.io/installation) and make sure it is on PATH.');
	}

	const result = await runCommand(command, cwd);
	if (result.status !== 0) {
		throw new Error(`'pnpm ${pnpmListArgs.join(' ')}' failed with exit code ${result.status}: ${result.stderr}`);
	}
	const [root, ...dependencies] = getPnpmDependencyPaths(
		JSON.parse(result.stdout) as PnpmDependency[],
		packagedDependencies,
		undefined,
		dependency => fs.existsSync(dependency.path)
	);
	// pnpm reports real paths; keep the extension's own files relative to `cwd`, as with npm and yarn.
	return [{ ...root, localPath: cwd }, ...dependencies];
}
