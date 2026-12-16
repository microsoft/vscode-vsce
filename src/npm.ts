import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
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

function getNpmDependencies(cwd: string): Promise<string[]> {
	return checkNPM()
		.then(() =>
			exec('npm list --production --parseable --depth=99999 --loglevel=error', { cwd, maxBuffer: 5000 * 1024 })
		)
		.then(({ stdout }) => stdout.split(/[\r\n]/).filter(dir => path.isAbsolute(dir)));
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

export interface IDependencyFolder {
	readonly dir: string;
	/** Where `dir` goes inside the extension folder of the package. */
	readonly prefix: string;
}

function isInside(folder: string, file: string): boolean {
	const relative = path.relative(folder, file);
	return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const isInNodeModules = (relativePath: string) => relativePath.split(path.sep)[0] === 'node_modules';

/**
 * Maps the folders listed for a dependency tree to where they go in the package.
 *
 * In an npm workspace, `npm list` run in the extension folder lists the workspace root first, then a
 * link to the extension itself, the dependencies hoisted to the root `node_modules` folder and the
 * dependencies nested in workspace packages. Each of those is placed where Node.js resolves it from
 * the packaged extension: at its path in the root `node_modules` folder, or nested in the folder of
 * its parent. Folders inside the extension folder keep their path.
 */
export async function getDependencyFolders(cwd: string, dirs: string[]): Promise<IDependencyFolder[]> {
	const prefixesByDir = new Map<string, string[]>();
	// Prefixes of the folders placed so far, by real path
	const placed = new Map<string, string[]>();

	const place = (dir: string, realDir: string, prefixes: string[]) => {
		prefixesByDir.set(dir, prefixes);
		placed.set(realDir, [...(placed.get(realDir) ?? []), ...prefixes]);
	};

	const nestedPrefixes = (realDir: string): string[] => {
		for (let parent = path.dirname(realDir); parent !== path.dirname(parent); parent = path.dirname(parent)) {
			const relative = path.relative(parent, realDir);
			const prefixes = placed.get(parent);

			if (prefixes && isInNodeModules(relative)) {
				return prefixes.map(prefix => path.join(prefix, relative));
			}
		}
		return [];
	};

	const outside = dirs.filter(dir => !isInside(cwd, dir));

	if (outside.length > 0) {
		const realCwd = await fs.promises.realpath(cwd);
		const realDirs = new Map(await Promise.all(outside.map(async dir => [dir, await fs.promises.realpath(dir)] as const)));
		const nested: string[] = [];
		let workspaceRoot: string | undefined;
		let listsExtension = dirs.some(dir => path.relative(cwd, dir) === '');

		for (const dir of outside) {
			const realDir = realDirs.get(dir)!;
			const fromCwd = path.relative(realCwd, realDir);
			const fromRoot = workspaceRoot === undefined ? undefined : path.relative(workspaceRoot, dir);

			if (realDir === realCwd) {
				listsExtension = true;
			} else if (dir === dirs[0] && isInside(realDir, realCwd)) {
				workspaceRoot = dir;
			} else if (isInNodeModules(fromCwd)) {
				// The extension folder was given through a symbolic link
				place(dir, realDir, [fromCwd]);
			} else if (fromRoot !== undefined && isInNodeModules(fromRoot)) {
				place(dir, realDir, [fromRoot]);
			} else {
				nested.push(dir);
			}
		}

		if (workspaceRoot !== undefined && !listsExtension) {
			throw new Error(
				`npm did not list the dependencies of the extension in the workspace '${workspaceRoot}'. Install them with the 'hoisted', 'nested' or 'shallow' npm install strategy, or package without them using --no-dependencies.`
			);
		}

		// Parents have shorter real paths than the dependencies nested in them
		for (const dir of nested.sort((a, b) => realDirs.get(a)!.length - realDirs.get(b)!.length)) {
			const prefixes = nestedPrefixes(realDirs.get(dir)!);

			if (prefixes.length === 0) {
				throw new Error(`Could not find where to package the dependency '${dir}', which is outside of the extension folder.`);
			}

			place(dir, realDirs.get(dir)!, prefixes);
		}
	}

	const folders: IDependencyFolder[] = [];
	const dirsByPrefix = new Map<string, string>();

	for (const dir of dirs) {
		let prefixes = prefixesByDir.get(dir) ?? [];
		let source = dir;

		if (isInside(cwd, dir)) {
			// A workspace package inside the extension folder takes its nested dependencies along
			const relative = path.relative(cwd, dir);
			const nestedInPlaced = placed.size > 0 ? nestedPrefixes(await fs.promises.realpath(dir)) : [];
			prefixes = nestedInPlaced.length > 0 ? nestedInPlaced : [relative];
			source = path.join(cwd, relative);
		}

		for (const prefix of prefixes) {
			const existing = dirsByPrefix.get(prefix);

			if (existing === undefined) {
				dirsByPrefix.set(prefix, source);
				folders.push({ dir: source, prefix });
			} else if (existing !== source) {
				throw new Error(
					`Dependencies '${existing}' and '${source}' would both be packaged in '${prefix || '.'}'. Use the same version of this dependency in the workspace, or bundle the extension and package it with --no-dependencies.`
				);
			}
		}
	}

	if (!dirsByPrefix.has('')) {
		folders.unshift({ dir: cwd, prefix: '' });
	}

	return folders;
}

export async function getDependencies(
	cwd: string,
	dependencies: 'npm' | 'yarn' | 'none' | undefined,
	packagedDependencies?: string[]
): Promise<IDependencyFolder[]> {
	if (dependencies === 'none') {
		return [{ dir: cwd, prefix: '' }];
	} else if (dependencies === 'yarn' || (dependencies === undefined && (await detectYarn(cwd)))) {
		return await getDependencyFolders(cwd, await getYarnDependencies(cwd, packagedDependencies));
	} else {
		return await getDependencyFolders(cwd, await getNpmDependencies(cwd));
	}
}

export function getLatestVersion(name: string, cancellationToken?: CancellationToken): Promise<string> {
	return checkNPM(cancellationToken)
		.then(() => exec(`npm show ${name} version`, {}, cancellationToken))
		.then(parseStdout);
}
