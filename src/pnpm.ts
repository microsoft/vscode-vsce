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
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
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

export async function getPnpmDependencies(cwd: string, packagedDependencies?: string[]): Promise<DependencyPath[]> {
	// pnpm matches `--filter .` against real workspace paths, not Windows short names like RUNNER~1.
	const projectDir = await fs.promises.realpath(cwd);
	const stdout = await runPnpm(projectDir, ['list', '--prod', '--json', '--depth', 'Infinity', '--filter', '.']);
	const [root, ...dependencies] = getPnpmDependencyPaths(
		JSON.parse(stdout),
		packagedDependencies,
		undefined,
		dependency => fs.existsSync(dependency.path)
	);
	// pnpm reports real paths; keep the extension's own files relative to `cwd`, as with npm and yarn.
	return [{ ...root, localPath: cwd }, ...dependencies];
}
