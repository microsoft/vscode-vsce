import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
import { promisify } from 'util';
import { CancellationToken, log, nonnull } from './util';
import { parsePackageSpec } from './packageSpec';

const exists = (file: string) =>
	fs.promises.stat(file).then(
		_ => true,
		_ => false
	);

interface IOptions {
	cwd?: string;
	stdio?: any;
	customFds?: any;
	env?: any;
	timeout?: number;
	maxBuffer?: number;
	killSignal?: string;
}

export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'none';

function parseStdout({ stdout }: { stdout: string }): string {
	return stdout.split(/[\r\n]/).filter(line => !!line)[0];
}

function exec(
	command: string,
	options: IOptions = {},
	cancellationToken?: CancellationToken
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((c, e) => {
		let disposeCancellationListener: Function | null = null;

		const child = cp.exec(command, { ...options, encoding: 'utf8' } as any, (err, stdout: string, stderr: string) => {
			if (disposeCancellationListener) {
				disposeCancellationListener();
				disposeCancellationListener = null;
			}

			if (err) {
				return e(err);
			}
			c({ stdout, stderr });
		});

		if (cancellationToken) {
			disposeCancellationListener = cancellationToken.subscribe((err: any) => {
				child.kill();
				e(err);
			});
		}
	});
}

async function checkNPM(cancellationToken?: CancellationToken): Promise<void> {
	const { stdout } = await exec('npm -v', {}, cancellationToken);
	const version = stdout.trim();

	if (/^3\.7\.[0123]$/.test(version)) {
		throw new Error(`npm@${version} doesn't work with vsce. Please update npm: npm install -g npm`);
	}
}

/** A package in the output of `npm list --json --long`. */
interface NpmListNode {
	readonly path?: string;
	/** The `dependencies` and `optionalDependencies` of its `package.json`. */
	readonly _dependencies?: Record<string, string>;
	readonly devDependencies?: Record<string, string>;
	readonly peerDependencies?: Record<string, string>;
	/** The installed dependencies, listed only where `npm list` first reaches the package. */
	readonly dependencies?: Record<string, NpmListNode>;
}

/** A folder whose packages are packaged under `packagedPath`. */
interface PackagedFolder {
	readonly realPath: string;
	readonly packagedPath: string;
}

// Unlike `fs.promises.realpath`, this resolves only links, the way npm does
const realpath = promisify(fs.realpath);

function contains(folder: string, file: string): boolean {
	const relativePath = path.relative(folder, file);
	return relativePath === '' || (relativePath.split(path.sep)[0] !== '..' && !path.isAbsolute(relativePath));
}

function isSamePath(a: string, b: string): boolean {
	return path.relative(a, b) === '';
}

function isDevOnlyDependency(node: NpmListNode, name: string): boolean {
	const has = (dependencies: Record<string, string> | undefined) => !!dependencies && Object.hasOwn(dependencies, name);
	return has(node.devDependencies) && !has(node._dependencies) && !has(node.peerDependencies);
}

function getPackagedPath(npmPath: string, folders: PackagedFolder[]): string {
	const folder = folders
		.filter(folder => contains(folder.realPath, npmPath))
		.sort((a, b) => b.realPath.length - a.realPath.length)[0];

	return folder ? path.join(folder.packagedPath, path.relative(folder.realPath, npmPath)) : npmPath;
}

/** Splits `<folder>/node_modules/<name>` into the folder and the package name, which can be scoped. */
function splitPackagePath(packagePath: string): { folder: string; name: string } | undefined {
	const segments = packagePath.split(path.sep);
	const index = segments.lastIndexOf('node_modules');

	if (index < 0) {
		return undefined;
	}

	return { folder: segments.slice(0, index).join(path.sep), name: segments.slice(index + 1).join(path.sep) };
}

/**
 * Whether Node.js finds `target` from the package that has `link` in its `node_modules`: `target` is in
 * the `node_modules` of a parent folder and no nearer `node_modules` folder has a package with that name.
 */
async function isFoundFrom(link: string, target: string): Promise<boolean> {
	const from = splitPackagePath(link);
	const found = splitPackagePath(target);

	if (!from || !found || from.name !== found.name) {
		return false;
	}

	if (isSamePath(from.folder, found.folder) || !contains(found.folder, from.folder)) {
		return false;
	}

	for (let folder = path.dirname(from.folder); !isSamePath(folder, found.folder); folder = path.dirname(folder)) {
		if (path.basename(folder) !== 'node_modules' && (await exists(path.join(folder, 'node_modules', from.name)))) {
			return false;
		}
	}

	return true;
}

/**
 * `npm list --production` leaves out only the devDependencies of the extension itself. For a linked
 * package (`npm link`, `file:` folders, workspaces) it also lists its devDependencies, and it lists the
 * packages installed for it at their real location, which can be outside of the extension. Leave out
 * those devDependencies and package the linked package's packages under its link in `node_modules`,
 * where Node.js finds them once the extension is packaged without links.
 */
async function getNpmProductionDependencies(cwd: string, tree: NpmListNode): Promise<string[]> {
	const nodes = new Map<string, NpmListNode>();
	const index = (node: NpmListNode) => {
		if (node.path && !nodes.get(node.path)?.dependencies) {
			nodes.set(node.path, node);
		}
		Object.values(node.dependencies ?? {}).forEach(index);
	};
	index(tree);

	const result = new Set<string>();
	const visit = async (npmPath: string, folders: PackagedFolder[]): Promise<void> => {
		const packagedPath = getPackagedPath(npmPath, folders);
		const node = nodes.get(npmPath);

		if (result.has(packagedPath) || !node) {
			return;
		}

		const isLink = await fs.promises.lstat(npmPath).then(stat => stat.isSymbolicLink(), () => false);

		if (isLink) {
			const realPath = await realpath(npmPath);
			const linkedFolder = folders.find(folder => isSamePath(folder.realPath, realPath));

			// A link back to a linked package that contains it: Node.js loads the same package, as it does with links
			if (linkedFolder && (await isFoundFrom(packagedPath, linkedFolder.packagedPath))) {
				return;
			}

			// Links to the extension or one of its parent folders, as in npm workspaces, keep the current folders
			if (!folders.some(folder => contains(realPath, folder.realPath))) {
				folders = [...folders, { realPath, packagedPath }];
			}
		}

		result.add(packagedPath);

		for (const [name, child] of Object.entries(node.dependencies ?? {})) {
			// npm lists devDependencies only for linked packages and the extension, whose devDependencies it leaves out
			if (child.path && !(isLink && isDevOnlyDependency(node, name))) {
				await visit(child.path, folders);
			}
		}
	};

	if (tree.path) {
		await visit(tree.path, [{ realPath: await realpath(cwd), packagedPath: cwd }]);
	}

	return [...result];
}

async function getNpmDependencies(cwd: string): Promise<string[]> {
	await checkNPM();
	// `--long` is needed for the paths and the devDependencies; the output is usually much smaller than this
	const { stdout } = await exec('npm list --production --json --long --depth=99999 --loglevel=error', {
		cwd,
		maxBuffer: 256 * 1024 * 1024,
	});

	return await getNpmProductionDependencies(cwd, JSON.parse(stdout));
}

interface YarnTreeNode {
	name: string;
	children: YarnTreeNode[];
}

export interface YarnDependency {
	name: string;
	path: string;
	children: YarnDependency[];
}

function asYarnDependency(prefix: string, tree: YarnTreeNode, prune: boolean): YarnDependency | null {
	if (prune && /@[\^~]/.test(tree.name)) {
		return null;
	}

	let name: string;

	try {
		const parseResult = parsePackageSpec(tree.name);
		name = parseResult.name;
	} catch (err) {
		name = tree.name.replace(/^([^@+])@.*$/, '$1');
	}

	const dependencyPath = path.join(prefix, name);
	const children: YarnDependency[] = [];

	for (const child of tree.children || []) {
		const dep = asYarnDependency(path.join(prefix, name, 'node_modules'), child, prune);

		if (dep) {
			children.push(dep);
		}
	}

	return { name, path: dependencyPath, children };
}

function selectYarnDependencies(deps: YarnDependency[], packagedDependencies: string[]): YarnDependency[] {
	const index = new (class {
		private data: { [name: string]: YarnDependency } = Object.create(null);
		constructor() {
			for (const dep of deps) {
				if (this.data[dep.name]) {
					throw Error(`Dependency seen more than once: ${dep.name}`);
				}
				this.data[dep.name] = dep;
			}
		}
		find(name: string): YarnDependency {
			let result = this.data[name];
			if (!result) {
				throw new Error(`Could not find dependency: ${name}`);
			}
			return result;
		}
	})();

	const reached = new (class {
		values: YarnDependency[] = [];
		add(dep: YarnDependency): boolean {
			if (this.values.indexOf(dep) < 0) {
				this.values.push(dep);
				return true;
			}
			return false;
		}
	})();

	const visit = (name: string) => {
		let dep = index.find(name);
		if (!reached.add(dep)) {
			// already seen -> done
			return;
		}
		for (const child of dep.children) {
			visit(child.name);
		}
	};
	packagedDependencies.forEach(visit);
	return reached.values;
}

async function getYarnProductionDependencies(cwd: string, packagedDependencies?: string[]): Promise<YarnDependency[]> {
	const raw = await new Promise<string>((c, e) =>
		cp.exec(
			'yarn list --prod --json',
			{ cwd, encoding: 'utf8', env: { DISABLE_V8_COMPILE_CACHE: "1", ...process.env }, maxBuffer: 5000 * 1024 },
			(err, stdout) => (err ? e(err) : c(stdout))
		)
	);
	const match = /^{"type":"tree".*$/m.exec(raw);

	if (!match || match.length !== 1) {
		throw new Error('Could not parse result of `yarn list --json`');
	}

	const usingPackagedDependencies = Array.isArray(packagedDependencies);
	const trees = JSON.parse(match[0]).data.trees as YarnTreeNode[];

	let result = trees
		.map(tree => asYarnDependency(path.join(cwd, 'node_modules'), tree, !usingPackagedDependencies))
		.filter(nonnull);

	if (usingPackagedDependencies) {
		result = selectYarnDependencies(result, packagedDependencies!);
	}

	return result;
}

async function getYarnDependencies(cwd: string, packagedDependencies?: string[]): Promise<string[]> {
	const result = new Set([cwd]);

	const deps = await getYarnProductionDependencies(cwd, packagedDependencies);
	const flatten = (dep: YarnDependency) => {
		result.add(dep.path);
		dep.children.forEach(flatten);
	};
	deps.forEach(flatten);

	return [...result];
}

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
}

export interface DependencyPath {
	localPath: string;
	path: string;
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
	const getId = (name: string, dependency: PnpmDependency) =>
		dependency.path === root.path ? rootPackageId : getPnpmPackageId(name, dependency);
	// Sorted, because pnpm 11 doesn't sort dependencies and a package can be in several folders.
	const collect = (dependency: PnpmDependency, pnpmPackage: PnpmPackage) => {
		const children = Object.entries(dependency.dependencies ?? {}).sort(([a], [b]) => compareNames(a, b));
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

export async function detectYarn(cwd: string): Promise<boolean> {
	for (const name of ['yarn.lock', '.yarnrc', '.yarnrc.yaml', '.pnp.cjs', '.yarn']) {
		if (await exists(path.join(cwd, name))) {
			if (!process.env['VSCE_TESTS']) {
				log.info(
					`Detected presence of ${name}. Using 'yarn' instead of 'npm' (to override this pass '--no-yarn' on the command line).`
				);
			}
			return true;
		}
	}
	return false;
}

/**
 * Detects whether `cwd` is managed by pnpm, by walking up to the nearest folder that contains
 * `pnpm-workspace.yaml` or `pnpm-lock.yaml` (workspace members keep both in the workspace root).
 * The search stops at a folder that has another package manager's lockfile, so an npm or yarn
 * project nested inside a pnpm repository isn't treated as a pnpm project.
 */
export async function detectPnpm(cwd: string): Promise<boolean> {
	let directory = path.resolve(cwd);

	while (true) {
		for (const name of ['pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
			const file = path.join(directory, name);
			if (await exists(file)) {
				if (!process.env['VSCE_TESTS']) {
					log.info(`Detected ${file}. Using 'pnpm' instead of 'npm' (to override this pass '--no-yarn' on the command line).`);
				}
				return true;
			}
		}

		for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock']) {
			if (await exists(path.join(directory, name))) {
				return false;
			}
		}

		const parent = path.dirname(directory);
		if (parent === directory) {
			return false;
		}
		directory = parent;
	}
}

export async function getDependencies(
	cwd: string,
	dependencies: Exclude<PackageManager, 'pnpm'> | undefined,
	packagedDependencies?: string[]
): Promise<string[]> {
	if (dependencies === 'none') {
		return [cwd];
	} else if (dependencies === 'yarn' || (dependencies === undefined && (await detectYarn(cwd)))) {
		return await getYarnDependencies(cwd, packagedDependencies);
	} else {
		return await getNpmDependencies(cwd);
	}
}

export function getLatestVersion(name: string, cancellationToken?: CancellationToken): Promise<string> {
	return checkNPM(cancellationToken)
		.then(() => exec(`npm show ${name} version`, {}, cancellationToken))
		.then(parseStdout);
}

/**
 * Returns the version of `packageName` installed in the nearest `node_modules` folder of `cwd`
 * or one of its parents, or `undefined` if it isn't installed or can't be read.
 */
export function getInstalledPackageVersion(cwd: string, packageName: string): string | undefined {
	try {
		for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
			const packageJsonPath = path.join(dir, 'node_modules', packageName, 'package.json');

			if (fs.existsSync(packageJsonPath)) {
				const { version } = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
				return typeof version === 'string' ? version : undefined;
			}

			if (path.dirname(dir) === dir) {
				return undefined;
			}
		}
	} catch {
		// Invalid JSON, or a folder we aren't allowed to read (e.g. Node's permission model)
		return undefined;
	}
}
