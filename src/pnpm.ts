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
	readonly id: string;
	readonly localPath: string;
	readonly dependencies: Map<string, PnpmPackage>;
}

// Merge all occurrences before selecting entry points: the full subtree of a deduped
// dependency may be in a branch that the extension doesn't package.
function readGraph(root: PnpmDependency, isInstalled: (dependency: PnpmDependency) => boolean): PnpmPackage {
	const packages = new Map<string, PnpmPackage>();
	const seen = new Set<PnpmDependency>();
	function visit(name: string, node: PnpmDependency): PnpmPackage {
		const id = node.version && !/^(link|file):/.test(node.version) ? `${node.from ?? name}@${node.version}` : node.path;
		let pkg = packages.get(id);
		if (!pkg) {
			pkg = { id, localPath: node.path, dependencies: new Map() };
			packages.set(id, pkg);
		}
		if (seen.has(node)) {
			return pkg;
		}
		seen.add(node);
		const children = { ...node.dependencies, ...node.optionalDependencies };
		// pnpm 11 and 12 can report copies of the same version in different orders.
		for (const key of Object.keys(children).sort()) {
			const child = children[key];
			if (child.path === root.path || !isInstalled(child)) {
				continue;
			}
			const dependency = visit(key, child);
			if (!pkg.dependencies.has(key)) {
				pkg.dependencies.set(key, dependency);
			}
		}
		return pkg;
	}
	return visit('', root);
}

// Direct dependencies win. For transitive conflicts prefer the version with the most
// dependents, leaving ties to breadth-first placement.
function preferredVersions(root: PnpmPackage): Map<string, PnpmPackage> {
	const preferred = new Map(root.dependencies);
	const counts = new Map<string, Map<PnpmPackage, number>>();
	const reachable = new Set(root.dependencies.values());
	for (const pkg of reachable) {
		for (const [name, dependency] of pkg.dependencies) {
			reachable.add(dependency);
			const versions = counts.get(name) ?? new Map<PnpmPackage, number>();
			versions.set(dependency, (versions.get(dependency) ?? 0) + 1);
			counts.set(name, versions);
		}
	}
	for (const [name, versions] of counts) {
		const [first, second] = [...versions].sort((a, b) => b[1] - a[1]);
		if (!preferred.has(name) && second && first[1] > second[1]) {
			preferred.set(name, first[0]);
		}
	}
	return preferred;
}

interface Placement {
	readonly pkg: PnpmPackage;
	readonly path: string;
	readonly parent?: Placement;
	readonly resolved: Map<string, PnpmPackage>;
}

export function getPnpmDependencyPaths(
	roots: PnpmDependency[],
	packagedDependencies?: string[],
	warn: (message: string) => void = message => log.warn(message),
	isInstalled: (dependency: PnpmDependency) => boolean = () => true
): DependencyPath[] {
	if (roots.length !== 1) {
		throw new Error(`Expected pnpm to return one project, received ${roots.length}.`);
	}

	const root = readGraph(roots[0], isInstalled);
	if (packagedDependencies) {
		const selected = new Set(packagedDependencies);
		for (const name of selected) {
			if (!root.dependencies.has(name)) {
				throw new Error(`Could not find dependency: ${name}`);
			}
		}
		for (const name of root.dependencies.keys()) {
			if (!selected.has(name)) {
				root.dependencies.delete(name);
			}
		}
	}

	const preferred = preferredVersions(root);
	const queue: Placement[] = [{ pkg: root, path: '', resolved: new Map() }];
	for (const node of queue) {
		for (const [name, pkg] of node.pkg.dependencies) {
			const free: Placement[] = [];
			let level: Placement | undefined = node;
			while (level && !level.resolved.has(name)) {
				if (!level.parent && preferred.has(name) && preferred.get(name) !== pkg) {
					break;
				}
				free.push(level);
				level = level.parent;
			}

			if (level?.resolved.get(name) !== pkg) {
				const parent = free.at(-1);
				let ancestor = parent;
				while (ancestor && ancestor.pkg !== pkg) {
					ancestor = ancestor.parent;
				}
				if (!parent || ancestor) {
					warn(`Could not place ${name} (${pkg.id}) in node_modules for ${node.path || 'the extension'}.`);
					continue;
				}
				queue.push({ pkg, path: path.posix.join(parent.path, 'node_modules', name), parent, resolved: new Map() });
			}
			// Reserve every intervening folder, or a later placement could shadow this resolution.
			for (const folder of free) {
				folder.resolved.set(name, pkg);
			}
		}
	}
	return queue.map(({ pkg, path }) => ({ localPath: pkg.localPath, path }));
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
