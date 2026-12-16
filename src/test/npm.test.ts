import * as assert from 'assert';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { getInstalledPackageVersion } from '../npm';

describe('getInstalledPackageVersion', () => {
	let root: string;

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'vsce-installed-')));
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	function install(dir: string, name: string, packageJson: string): void {
		const packageDir = path.join(dir, 'node_modules', name);
		fs.mkdirSync(packageDir, { recursive: true });
		fs.writeFileSync(path.join(packageDir, 'package.json'), packageJson);
	}

	it('should read the version from the local node_modules', () => {
		install(root, '@types/vscode', JSON.stringify({ name: '@types/vscode', version: '1.94.0' }));

		assert.strictEqual(getInstalledPackageVersion(root, '@types/vscode'), '1.94.0');
	});

	it('should find a package hoisted to a parent folder', () => {
		const extension = path.join(root, 'packages', 'extension');
		fs.mkdirSync(extension, { recursive: true });
		install(root, '@types/vscode', JSON.stringify({ version: '1.94.0' }));

		assert.strictEqual(getInstalledPackageVersion(extension, '@types/vscode'), '1.94.0');
	});

	it('should prefer the nearest node_modules', () => {
		const extension = path.join(root, 'packages', 'extension');
		install(root, '@types/vscode', JSON.stringify({ version: '1.94.0' }));
		install(extension, '@types/vscode', JSON.stringify({ version: '1.84.0' }));

		assert.strictEqual(getInstalledPackageVersion(extension, '@types/vscode'), '1.84.0');
	});

	it('should follow symlinked packages', () => {
		const store = path.join(root, 'node_modules', '.pnpm', '@types+vscode@1.94.0', 'node_modules', '@types', 'vscode');
		fs.mkdirSync(store, { recursive: true });
		fs.writeFileSync(path.join(store, 'package.json'), JSON.stringify({ version: '1.94.0' }));
		fs.mkdirSync(path.join(root, 'node_modules', '@types'), { recursive: true });
		fs.symlinkSync(store, path.join(root, 'node_modules', '@types', 'vscode'), 'junction');

		assert.strictEqual(getInstalledPackageVersion(root, '@types/vscode'), '1.94.0');
	});

	it('should return undefined when the package is not installed', () => {
		install(root, '@types/node', JSON.stringify({ version: '22.0.0' }));

		assert.strictEqual(getInstalledPackageVersion(root, '@types/vscode'), undefined);
	});

	it('should return undefined when package.json is invalid', () => {
		install(root, '@types/vscode', '{ not json');

		assert.strictEqual(getInstalledPackageVersion(root, '@types/vscode'), undefined);
	});

	it('should return undefined when package.json has no version', () => {
		install(root, '@types/vscode', JSON.stringify({ name: '@types/vscode', version: 1 }));

		assert.strictEqual(getInstalledPackageVersion(root, '@types/vscode'), undefined);
	});

	it('should return undefined when a parent folder cannot be accessed', () => {
		const nodeFs: typeof fs = require('fs');
		const existsSync = nodeFs.existsSync;
		nodeFs.existsSync = (p: fs.PathLike) => {
			if (!String(p).startsWith(root)) {
				throw Object.assign(new Error('Access to this API has been restricted'), { code: 'ERR_ACCESS_DENIED' });
			}
			return existsSync(p);
		};

		try {
			assert.strictEqual(getInstalledPackageVersion(root, '@types/vscode'), undefined);
		} finally {
			nodeFs.existsSync = existsSync;
		}
	});
});

import * as os from 'os';
import * as path from 'path';
import { PackageManager } from '../api';
import { listFileEntries, pack, prepublish } from '../package';
import { patchOptionsWithManifest } from '../util';
import { detectPnpm, findExecutable, getPnpmCommand, getPnpmDependencyPaths, pnpmListArgs, quoteWindowsShellArgument, runCommand, toSpawnCommand } from '../npm';

interface TestDependency {
	name?: string;
	from?: string;
	version?: string;
	path: string;
	deduped?: boolean;
	dependencies?: Record<string, TestDependency>;
}

describe('pnpm dependencies', () => {
	const root = (dependencies: Record<string, TestDependency>): TestDependency => ({
		name: 'extension',
		version: '1.0.0',
		path: '/extension',
		dependencies,
	});
	const dep = (id: string, dependencies?: Record<string, TestDependency>): TestDependency => {
		const [name, version] = id.split('@');
		return { from: name, version, path: `/store/${id}`, dependencies };
	};
	const deduped = (id: string): TestDependency => ({ ...dep(id), deduped: true });
	const paths = (result: { localPath: string; path: string }[]) =>
		result.map(({ localPath, path }) => `${path || '.'} <- ${localPath}`);
	const noWarnings = (message: string) => assert.fail(message);

	it('places a shared dependency once, at the top', () => {
		const result = getPnpmDependencyPaths(
			[root({ first: dep('first@1', { shared: dep('shared@1') }), second: dep('second@1', { shared: deduped('shared@1') }) })],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(result, [
			{ localPath: '/extension', path: '' },
			{ localPath: '/store/first@1', path: 'node_modules/first' },
			{ localPath: '/store/second@1', path: 'node_modules/second' },
			{ localPath: '/store/shared@1', path: 'node_modules/shared' },
		]);
	});

	it('nests a dependency only when another version is in the way', () => {
		const result = getPnpmDependencyPaths(
			[
				root({
					a: dep('a@1', { c: dep('c@1', { d: dep('d@1') }) }),
					b: dep('b@1', { c: dep('c@1', { d: deduped('d@1') }) }),
					c: dep('c@2', { d: dep('d@2') }),
				}),
			],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/a <- /store/a@1',
			'node_modules/b <- /store/b@1',
			'node_modules/c <- /store/c@2',
			'node_modules/a/node_modules/c <- /store/c@1',
			'node_modules/b/node_modules/c <- /store/c@1',
			'node_modules/d <- /store/d@2',
			'node_modules/a/node_modules/d <- /store/d@1',
			'node_modules/b/node_modules/d <- /store/d@1',
		]);
	});

	it('keeps the top-level folder for the version most packages depend on', () => {
		const result = getPnpmDependencyPaths(
			[
				root({
					editor: dep('editor@1', { entities: dep('entities@6') }),
					'markdown-it': dep('markdown-it@1', { entities: dep('entities@4') }),
					parser: dep('parser@1', { serializer: dep('serializer@1', { entities: deduped('entities@4') }) }),
				}),
			],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/editor <- /store/editor@1',
			'node_modules/markdown-it <- /store/markdown-it@1',
			'node_modules/parser <- /store/parser@1',
			'node_modules/editor/node_modules/entities <- /store/entities@6',
			'node_modules/entities <- /store/entities@4',
			'node_modules/serializer <- /store/serializer@1',
		]);
	});

	it('keeps the top-level folder for the version the extension depends on', () => {
		const result = getPnpmDependencyPaths(
			[root({ a: dep('a@1', { x: dep('x@1') }), b: dep('b@1', { x: deduped('x@1') }), x: dep('x@2') })],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/a <- /store/a@1',
			'node_modules/b <- /store/b@1',
			'node_modules/x <- /store/x@2',
			'node_modules/a/node_modules/x <- /store/x@1',
			'node_modules/b/node_modules/x <- /store/x@1',
		]);
	});

	it('uses the dependencies of deduped packages from their first occurrence', () => {
		const result = getPnpmDependencyPaths(
			[root({ a: dep('a@1', { shared: deduped('shared@1') }), b: dep('b@1', { shared: dep('shared@1', { leaf: dep('leaf@1') }) }) })],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/a <- /store/a@1',
			'node_modules/b <- /store/b@1',
			'node_modules/shared <- /store/shared@1',
			'node_modules/leaf <- /store/leaf@1',
		]);
	});

	it('terminates on dependency cycles', () => {
		// pnpm prints the package that closes a cycle without its dependencies.
		const result = getPnpmDependencyPaths(
			[root({ a: dep('a@1', { b: dep('b@1', { a: dep('a@1'), c: dep('c@1', { b: dep('b@1') }) }) }) })],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/a <- /store/a@1',
			'node_modules/b <- /store/b@1',
			'node_modules/c <- /store/c@1',
		]);
	});

	it('terminates on a dependency cycle through another version', () => {
		const result = getPnpmDependencyPaths(
			[root({ a: dep('a@2', { b: dep('b@1', { a: dep('a@1', { b: deduped('b@1') }) }) }) })],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/a <- /store/a@2',
			'node_modules/b <- /store/b@1',
			'node_modules/b/node_modules/a <- /store/a@1',
		]);
	});

	it('stops nesting and warns when versions alternate in a cycle', () => {
		const warnings: string[] = [];
		const result = getPnpmDependencyPaths(
			[
				root({
					a: dep('a@1', { b: dep('b@1', { a: dep('a@2', { b: dep('b@2', { a: deduped('a@1') }) }) }) }),
					b: deduped('b@2'),
				}),
			],
			undefined,
			message => warnings.push(message)
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/a <- /store/a@1',
			'node_modules/b <- /store/b@2',
			'node_modules/a/node_modules/b <- /store/b@1',
			'node_modules/a/node_modules/a <- /store/a@2',
			'node_modules/a/node_modules/a/node_modules/b <- /store/b@2',
		]);
		assert.deepStrictEqual(warnings, [
			'Could not place a (a@1) in node_modules for node_modules/a/node_modules/a/node_modules/b.',
		]);
	});

	it('does not hide a version that an already placed package resolves', () => {
		const result = getPnpmDependencyPaths(
			[
				root({
					a: dep('a@1', { b: dep('b@1', { n: dep('n@1'), p: dep('p@1', { n: dep('n@2') }) }) }),
					b: dep('b@2'),
					n: deduped('n@1'),
					p: dep('p@2'),
				}),
			],
			undefined,
			noWarnings
		);

		// n@2 can't go to node_modules/a/node_modules/n, because b@1 there resolves n@1 from the top.
		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/a <- /store/a@1',
			'node_modules/b <- /store/b@2',
			'node_modules/n <- /store/n@1',
			'node_modules/p <- /store/p@2',
			'node_modules/a/node_modules/b <- /store/b@1',
			'node_modules/a/node_modules/p <- /store/p@1',
			'node_modules/a/node_modules/p/node_modules/n <- /store/n@2',
		]);
	});

	it('skips packages that pnpm lists but did not install', () => {
		const result = getPnpmDependencyPaths(
			[root({ canvas: dep('canvas@1', { 'canvas-darwin': dep('canvas-darwin@1'), 'canvas-linux': dep('canvas-linux@1') }) })],
			undefined,
			noWarnings,
			dependency => dependency.path !== '/store/canvas-linux@1'
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/canvas <- /store/canvas@1',
			'node_modules/canvas-darwin <- /store/canvas-darwin@1',
		]);
	});

	it('places aliased dependencies under their alias', () => {
		const result = getPnpmDependencyPaths(
			[root({ alias: { ...dep('real@1'), from: 'real' }, real: dep('real@2') })],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), [
			'. <- /extension',
			'node_modules/alias <- /store/real@1',
			'node_modules/real <- /store/real@2',
		]);
	});

	it('identifies local packages by folder and skips references to the extension itself', () => {
		const result = getPnpmDependencyPaths(
			[
				root({
					lib: {
						from: 'lib',
						version: 'link:../lib',
						path: '/lib',
						dependencies: { extension: { from: 'extension', version: 'link:../extension', path: '/extension' } },
					},
				}),
			],
			undefined,
			noWarnings
		);

		assert.deepStrictEqual(paths(result), ['. <- /extension', 'node_modules/lib <- /lib']);
	});

	it('collects selected dependency closures', () => {
		const result = getPnpmDependencyPaths(
			[root({ first: dep('first@1', { child: dep('child@1') }), second: dep('second@1') })],
			['first'],
			noWarnings
		);

		assert.deepStrictEqual(result, [
			{ localPath: '/extension', path: '' },
			{ localPath: '/store/first@1', path: 'node_modules/first' },
			{ localPath: '/store/child@1', path: 'node_modules/child' },
		]);
	});

	it('supports an empty selected dependency list', () => {
		assert.deepStrictEqual(getPnpmDependencyPaths([root({ first: dep('first@1') })], []), [
			{ localPath: '/extension', path: '' },
		]);
	});

	it('supports a project without dependencies', () => {
		assert.deepStrictEqual(getPnpmDependencyPaths([{ name: 'extension', path: '/extension' }]), [
			{ localPath: '/extension', path: '' },
		]);
	});

	it('rejects missing selected dependencies', () => {
		assert.throws(() => getPnpmDependencyPaths([root({})], ['missing']), /Could not find dependency: missing/);
	});

	it('rejects multiple projects', () => {
		assert.throws(() => getPnpmDependencyPaths([root({}), root({})]), /Expected pnpm to return one project/);
	});

	it('resolves every dependency to the right version in random dependency graphs', () => {
		let seed = 42;
		const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
		const names = ['a', 'b', 'c', 'd', 'e', 'f'];
		let runsWithWarnings = 0;

		for (let run = 0; run < 500; run++) {
			// A dense random graph: every name@version depends on random versions of other names, with many cycles.
			const graph = new Map<string, Map<string, string>>();
			for (const name of names) {
				for (let version = 1; version <= 3; version++) {
					const dependencies = new Map<string, string>();
					for (const other of names) {
						if (other !== name && random() < 0.25) {
							dependencies.set(other, `${other}@${1 + Math.floor(random() * 3)}`);
						}
					}
					graph.set(`${name}@${version}`, dependencies);
				}
			}
			const rootDependencies = new Map<string, string>();
			for (const name of names) {
				if (random() < 0.4) {
					rootDependencies.set(name, `${name}@${1 + Math.floor(random() * 3)}`);
				}
			}

			// Print it like pnpm: dependencies once per package, cycles cut.
			const printed = new Set<string>();
			const print = (dependencies: Map<string, string>, ancestors: string[]): Record<string, TestDependency> => {
				const result: Record<string, TestDependency> = {};
				for (const [name, id] of [...dependencies].sort()) {
					if (ancestors.includes(id)) {
						result[name] = dep(id);
					} else if (printed.has(id)) {
						result[name] = deduped(id);
					} else {
						printed.add(id);
						result[name] = dep(id, print(graph.get(id)!, [...ancestors, id]));
					}
				}
				return result;
			};

			// Warnings name the dependencies that can't be resolved, as `npm ls` would report them invalid.
			const unresolved = new Set<string>();
			const result = getPnpmDependencyPaths([root(print(rootDependencies, []))], undefined, message => {
				const [, name, location] = /^Could not place (\S+) \(.*\) in node_modules for (.*)\.$/.exec(message)!;
				unresolved.add(`${location} ${name}`);
			});
			if (unresolved.size > 0) {
				runsWithWarnings++;
			}

			const placed = new Map(result.map(({ path, localPath }) => [path, localPath]));
			assert.strictEqual(placed.size, result.length, 'every folder is used once');

			const check = (location: string, dependencies: Map<string, string>) => {
				for (const [name, id] of dependencies) {
					if (unresolved.has(`${location || 'the extension'} ${name}`)) {
						continue;
					}
					let found: string | undefined;
					for (let level = location; found === undefined; level = level.replace(/\/?node_modules\/[^/]+$/, '')) {
						found = placed.get(level ? `${level}/node_modules/${name}` : `node_modules/${name}`);
						if (!level) {
							break;
						}
					}
					assert.strictEqual(found, `/store/${id}`, `run ${run}: ${name} from ${location || '.'}`);
				}
			};
			check('', rootDependencies);
			for (const { path, localPath } of result.slice(1)) {
				check(path, graph.get(localPath.slice('/store/'.length))!);
			}
		}

		assert.ok(runsWithWarnings < 250, `${runsWithWarnings} runs had cycles through alternating versions`);
	});
});

describe('pnpm list fixtures', () => {
	// Captured with src/test/fixtures/pnpm/capture.sh from pnpm 11.28.8 and 12.15.0.
	const read = (version: string, name: string): TestDependency[] =>
		JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'pnpm', version, `${name}.json`), 'utf8'));
	const noWarnings = (message: string) => assert.fail(message);

	// Where each package goes in the extension, and which version. This is the tree npm installs for
	// the same extension, except for `ms`: npm links `file:` dependencies and doesn't install their
	// dependencies, so npm-based packaging would miss it.
	const extension: [string, string | undefined][] = [
		['', undefined],
		['node_modules/@vscode/l10n', '0.0.18'],
		['node_modules/chalk', '4.1.2'],
		['node_modules/es5-ext', '0.10.64'],
		['node_modules/lib', undefined],
		['node_modules/strip-ansi', '7.1.0'],
		['node_modules/wrap-ansi', '7.0.0'],
		['node_modules/ansi-styles', '4.3.0'],
		['node_modules/supports-color', '7.2.0'],
		['node_modules/es6-iterator', '2.0.3'],
		['node_modules/es6-symbol', '3.1.4'],
		['node_modules/esniff', '2.0.1'],
		['node_modules/next-tick', '1.1.0'],
		['node_modules/ms', '2.1.3'],
		['node_modules/ansi-regex', '6.4.0'],
		['node_modules/string-width', '4.2.3'],
		['node_modules/wrap-ansi/node_modules/strip-ansi', '6.0.1'],
		['node_modules/color-convert', '2.0.1'],
		['node_modules/has-flag', '4.0.0'],
		['node_modules/d', '1.0.2'],
		['node_modules/ext', '1.7.0'],
		['node_modules/event-emitter', '0.3.5'],
		['node_modules/type', '2.7.3'],
		['node_modules/emoji-regex', '8.0.0'],
		['node_modules/is-fullwidth-code-point', '3.0.0'],
		['node_modules/string-width/node_modules/strip-ansi', '6.0.1'],
		['node_modules/wrap-ansi/node_modules/ansi-regex', '5.0.1'],
		['node_modules/color-name', '1.1.4'],
		['node_modules/string-width/node_modules/ansi-regex', '5.0.1'],
	];

	function withVersions(fixture: TestDependency[], result: { localPath: string; path: string }[]) {
		const versions = new Map<string, string>();
		const collect = (dependency: TestDependency) => {
			for (const child of Object.values(dependency.dependencies ?? {})) {
				if (!/^(link|file):/.test(child.version!)) {
					versions.set(child.path, child.version!);
				}
				collect(child);
			}
		};
		collect(fixture[0]);
		return result.map(({ path, localPath }): [string, string | undefined] => [path, versions.get(localPath)]);
	}

	for (const version of ['11', '12']) {
		describe(`pnpm ${version}`, () => {
			for (const layout of ['workspace-hoisted', 'workspace-isolated', 'standalone-hoisted', 'standalone-isolated']) {
				it(`places the dependencies of a project like npm (${layout})`, () => {
					const fixture = read(version, layout);
					const result = getPnpmDependencyPaths(fixture, undefined, noWarnings);

					assert.deepStrictEqual(withVersions(fixture, result), extension);
					assert.strictEqual(result[0].localPath, fixture[0].path);
					const lib = result.find(({ path }) => path === 'node_modules/lib')!.localPath;
					assert.ok(layout.startsWith('workspace') ? lib.endsWith(`/${layout}/lib`) : lib.endsWith('/node_modules/lib'), lib);
				});
			}

			for (const fixture of ['standalone-no-dependencies', 'workspace-hoisted-no-dependencies', 'workspace-isolated-no-dependencies']) {
				it(`supports a project without dependencies (${fixture})`, () => {
					const [root] = read(version, fixture);
					assert.deepStrictEqual(getPnpmDependencyPaths([root], undefined, noWarnings), [{ localPath: root.path, path: '' }]);
				});
			}

			it('selects packaged dependencies', () => {
				const fixture = read(version, 'packaged-dependencies');

				// The fixture's manifest has `"vsce": { "dependencyEntryPoints": ["which"] }`.
				assert.deepStrictEqual(withVersions(fixture, getPnpmDependencyPaths(fixture, ['which'], noWarnings)), [
					['', undefined],
					['node_modules/which', '1.3.1'],
					['node_modules/isexe', '2.0.0'],
				]);
				assert.deepStrictEqual(withVersions(fixture, getPnpmDependencyPaths(fixture, ['isexe'], noWarnings)), [
					['', undefined],
					['node_modules/isexe', '1.0.0'],
				]);
				assert.deepStrictEqual(withVersions(fixture, getPnpmDependencyPaths(fixture, undefined, noWarnings)), [
					['', undefined],
					['node_modules/isexe', '1.0.0'],
					['node_modules/which', '1.3.1'],
					['node_modules/which/node_modules/isexe', '2.0.0'],
				]);
				assert.throws(() => getPnpmDependencyPaths(fixture, ['missing']), /Could not find dependency: missing/);
			});
		});
	}

	it('gives the same result for pnpm 11 and pnpm 12', () => {
		for (const name of fs.readdirSync(path.join(__dirname, 'fixtures', 'pnpm', '11'))) {
			const fixture = name.replace(/\.json$/, '');
			assert.deepStrictEqual(getPnpmDependencyPaths(read('12', fixture)), getPnpmDependencyPaths(read('11', fixture)), fixture);
		}
	});
});

describe('pnpm command', () => {
	const windows = (files: string[], env: NodeJS.ProcessEnv = {}) => ({
		platform: 'win32' as const,
		env: { Path: 'C:\\Program Files\\nodejs;C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD', ...env },
		execPath: 'C:\\Program Files\\nodejs\\node.exe',
		isExecutable: (file: string) => files.includes(file),
	});
	const posix = (files: string[], env: NodeJS.ProcessEnv = {}) => ({
		platform: 'linux' as const,
		env: { PATH: '/usr/local/bin:/usr/bin', ...env },
		execPath: '/usr/local/bin/node',
		isExecutable: (file: string) => files.includes(file),
	});

	it('runs pnpm from PATH directly on POSIX', () => {
		assert.deepStrictEqual(getPnpmCommand(pnpmListArgs, posix(['/usr/bin/pnpm'])), {
			command: '/usr/bin/pnpm',
			args: pnpmListArgs,
			shell: false,
		});
	});

	it('runs a pnpm.cmd shim through cmd.exe with a quoted command line on Windows', () => {
		assert.deepStrictEqual(getPnpmCommand(pnpmListArgs, windows(['C:\\Program Files\\nodejs\\pnpm.cmd'])), {
			command: '"C:\\Program Files\\nodejs\\pnpm.cmd" list --prod --json --depth Infinity --filter .',
			args: [],
			shell: true,
		});
	});

	it('runs a native pnpm.exe directly on Windows', () => {
		assert.deepStrictEqual(getPnpmCommand(pnpmListArgs, windows(['C:\\tools\\pnpm.exe', 'C:\\tools\\pnpm.cmd'])), {
			command: 'C:\\tools\\pnpm.exe',
			args: pnpmListArgs,
			shell: false,
		});
	});

	it('follows PATH order and PATHEXT order on Windows', () => {
		const files = ['C:\\Program Files\\nodejs\\pnpm.cmd', 'C:\\tools\\pnpm.exe'];
		assert.strictEqual(findExecutable('pnpm', windows(files)), 'C:\\Program Files\\nodejs\\pnpm.cmd');
		assert.strictEqual(
			findExecutable('pnpm', windows(['C:\\tools\\pnpm.cmd', 'C:\\tools\\pnpm.exe'])),
			'C:\\tools\\pnpm.exe'
		);
	});

	it('reads PATH case-insensitively, ignores quotes and empty entries, and never uses the bare name on Windows', () => {
		const context = {
			...windows(['C:\\my tools\\pnpm.bat']),
			env: { PATH: ';"C:\\my tools";', PATHEXT: '' },
		};
		assert.strictEqual(findExecutable('pnpm', context), 'C:\\my tools\\pnpm.bat');
		assert.strictEqual(findExecutable('pnpm', windows(['C:\\tools\\pnpm'])), undefined);
	});

	it('uses the pnpm that started the process (npm_execpath) with the current Node.js', () => {
		const context = posix(['/usr/bin/pnpm'], { npm_execpath: '/opt/pnpm/bin/pnpm.cjs' });
		assert.deepStrictEqual(getPnpmCommand(pnpmListArgs, context), {
			command: '/usr/local/bin/node',
			args: ['/opt/pnpm/bin/pnpm.cjs', ...pnpmListArgs],
			shell: false,
			env: { ELECTRON_RUN_AS_NODE: '1' },
		});
	});

	it('uses a native pnpm from npm_execpath on Windows', () => {
		const context = windows([], { npm_execpath: 'C:\\pnpm\\pnpm.exe' });
		assert.deepStrictEqual(getPnpmCommand(['--version'], context), {
			command: 'C:\\pnpm\\pnpm.exe',
			args: ['--version'],
			shell: false,
		});
	});

	it('ignores an extensionless npm_execpath on Windows', () => {
		const context = windows(['C:\\tools\\pnpm.cmd'], { npm_execpath: 'C:\\tools\\pnpm' });
		assert.strictEqual(getPnpmCommand(pnpmListArgs, context)?.command, '"C:\\tools\\pnpm.cmd" list --prod --json --depth Infinity --filter .');
	});

	it('ignores npm_execpath when it is not pnpm', () => {
		const context = posix(['/usr/bin/pnpm'], { npm_execpath: '/usr/lib/node_modules/npm/bin/npm-cli.js' });
		assert.strictEqual(getPnpmCommand(pnpmListArgs, context)?.command, '/usr/bin/pnpm');
	});

	it('falls back to corepack.cmd without a download prompt on Windows', () => {
		assert.deepStrictEqual(getPnpmCommand(pnpmListArgs, windows(['C:\\Program Files\\nodejs\\corepack.cmd'])), {
			command: '"C:\\Program Files\\nodejs\\corepack.cmd" pnpm list --prod --json --depth Infinity --filter .',
			args: [],
			shell: true,
			env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
		});
	});

	it('falls back to corepack on POSIX', () => {
		assert.deepStrictEqual(getPnpmCommand(['--version'], posix(['/usr/bin/corepack'])), {
			command: '/usr/bin/corepack',
			args: ['pnpm', '--version'],
			shell: false,
			env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
		});
	});

	it('returns undefined when neither pnpm nor corepack is found', () => {
		assert.strictEqual(getPnpmCommand(pnpmListArgs, windows([])), undefined);
		assert.strictEqual(getPnpmCommand(pnpmListArgs, posix([])), undefined);
	});

	it('quotes cmd.exe arguments only when needed and rejects unsafe characters', () => {
		assert.strictEqual(quoteWindowsShellArgument('--filter'), '--filter');
		assert.strictEqual(quoteWindowsShellArgument('.'), '.');
		assert.strictEqual(quoteWindowsShellArgument('a b'), '"a b"');
		assert.strictEqual(quoteWindowsShellArgument('a&b'), '"a&b"');
		assert.strictEqual(quoteWindowsShellArgument('a', true), '"a"');
		assert.throws(() => quoteWindowsShellArgument('%PATH%'), /Unsupported character/);
		assert.throws(() => quoteWindowsShellArgument('a"b'), /Unsupported character/);
	});

	it('runs .bat files through cmd.exe and leaves POSIX scripts alone', () => {
		assert.deepStrictEqual(toSpawnCommand('C:\\x\\pnpm.bat', ['a b'], { platform: 'win32' }), {
			command: '"C:\\x\\pnpm.bat" "a b"',
			args: [],
			shell: true,
		});
		assert.deepStrictEqual(toSpawnCommand('/x/pnpm.cmd', ['a b'], { platform: 'darwin' }), {
			command: '/x/pnpm.cmd',
			args: ['a b'],
			shell: false,
		});
	});

	it('runs the pnpm found on this machine', async function () {
		const command = getPnpmCommand(['--version']);
		if (!command) {
			if (process.env['VSCE_TEST_REQUIRE_PNPM']) {
				assert.fail('pnpm was not found');
			}
			this.skip();
		}

		const result = await runCommand(command, process.cwd());
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
	});
});

describe('detectPnpm', () => {
	let root: string;

	beforeEach(async () => {
		root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vsce-detect-pnpm-'));
	});

	afterEach(async () => {
		await fs.promises.rm(root, { recursive: true, force: true });
	});

	async function create(files: string[]): Promise<void> {
		for (const file of files) {
			const filePath = path.join(root, file);
			await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
			await fs.promises.writeFile(filePath, file.endsWith('package.json') ? '{}' : '');
		}
	}

	it('detects pnpm-lock.yaml in the current folder', async () => {
		await create(['ext/package.json', 'ext/pnpm-lock.yaml']);
		assert.strictEqual(await detectPnpm(path.join(root, 'ext')), true);
	});

	it('detects the workspace root of a workspace member', async () => {
		await create(['pnpm-workspace.yaml', 'pnpm-lock.yaml', 'extensions/ext/package.json']);
		assert.strictEqual(await detectPnpm(path.join(root, 'extensions', 'ext')), true);
	});

	it('detects a workspace root that has no lockfile yet', async () => {
		await create(['pnpm-workspace.yaml', 'extensions/ext/package.json']);
		assert.strictEqual(await detectPnpm(path.join(root, 'extensions', 'ext')), true);
	});

	it('detects a pnpm-lock.yaml in a parent folder', async () => {
		await create(['pnpm-lock.yaml', 'a/b/ext/package.json']);
		assert.strictEqual(await detectPnpm(path.join(root, 'a', 'b', 'ext')), true);
	});

	it('works with relative paths', async () => {
		await create(['pnpm-workspace.yaml', 'ext/package.json']);
		assert.strictEqual(await detectPnpm(path.relative(process.cwd(), path.join(root, 'ext'))), true);
	});

	for (const lockfile of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock']) {
		it(`stops at a nearer ${lockfile}`, async () => {
			await create(['pnpm-workspace.yaml', 'pnpm-lock.yaml', `ext/${lockfile}`, 'ext/package.json']);
			assert.strictEqual(await detectPnpm(path.join(root, 'ext')), false);
		});
	}

	it('prefers pnpm files over other lockfiles in the same folder', async () => {
		await create(['ext/package-lock.json', 'ext/pnpm-lock.yaml']);
		assert.strictEqual(await detectPnpm(path.join(root, 'ext')), true);
	});

	it('returns false when there are no pnpm files', async () => {
		await create(['ext/package.json']);
		assert.strictEqual(await detectPnpm(path.join(root, 'ext')), false);
	});
});

describe('pnpm packaging', function () {
	this.timeout(120000);
	let root: string;

	beforeEach(async function () {
		if (!getPnpmCommand(['--version'])) {
			if (process.env['VSCE_TEST_REQUIRE_PNPM']) {
				assert.fail('pnpm was not found');
			}
			this.skip();
		}
		root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vsce-pnpm-'));
	});

	afterEach(async () => {
		if (root) {
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	async function write(files: Record<string, unknown>): Promise<void> {
		for (const [file, content] of Object.entries(files)) {
			const filePath = path.join(root, file);
			await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
			await fs.promises.writeFile(filePath, typeof content === 'string' ? content : JSON.stringify(content));
		}
	}

	for (const nodeLinker of ['hoisted', 'isolated']) {
		it(`lists the files of a workspace member with real pnpm (${nodeLinker})`, async () => {
			// Only workspace packages, so the install works offline. `shared` closes a cycle.
			const member = (name: string, dependencies: string[]) => ({
				[`${name}/package.json`]: {
					name,
					version: '1.0.0',
					dependencies: Object.fromEntries(dependencies.map(dependency => [dependency, 'workspace:*'])),
				},
				[`${name}/index.js`]: '',
			});
			await write({
				'pnpm-workspace.yaml': `packages:\n  - '*'\nnodeLinker: ${nodeLinker}\n`,
				'ext/package.json': {
					name: 'ext',
					publisher: 'test',
					version: '1.0.0',
					engines: { vscode: '*' },
					dependencies: { a: 'workspace:*', b: 'workspace:*' },
					files: ['index.js', 'node_modules/**', '!node_modules/a/dist/skip.js'],
				},
				'ext/index.js': '',
				...member('a', ['shared']),
				'a/dist/keep.js': 'module.exports = 42;',
				'a/dist/skip.js': '',
				...member('b', ['shared']),
				...member('shared', ['a']),
			});

			const install = getPnpmCommand(['install', '--offline', `--config.store-dir=${path.join(root, 'store')}`])!;
			const result = await runCommand(install, root);
			assert.strictEqual(result.status, 0, result.stdout + result.stderr);

			const cwd = path.join(root, 'ext');
			// The native realpath also expands Windows 8.3 names (RUNNER~1) in the temp folder.
			const realRoot = fs.realpathSync.native(root);
			const describe = (files: { path: string; localPath: string }[]) =>
				files
					.map(file => `${file.path} <- ${path.relative(realRoot, fs.realpathSync.native(file.localPath)).replace(/\\/g, '/')}`)
					.sort();
			const expected = [
				'index.js <- ext/index.js',
				'node_modules/a/dist/keep.js <- a/dist/keep.js',
				'node_modules/a/index.js <- a/index.js',
				'node_modules/a/package.json <- a/package.json',
				'node_modules/b/index.js <- b/index.js',
				'node_modules/b/package.json <- b/package.json',
				'node_modules/shared/index.js <- shared/index.js',
				'node_modules/shared/package.json <- shared/package.json',
				'package.json <- ext/package.json',
			];

			assert.deepStrictEqual(describe(await listFileEntries({ cwd, usePnpm: true })), expected);
			assert.deepStrictEqual(describe(await listFileEntries({ cwd })), expected, 'detects pnpm from the workspace root');

			const { files } = await pack({ cwd, usePnpm: true, packagePath: path.join(root, 'ext.vsix'), skipLicense: true, allowMissingRepository: true });
			assert.ok(files.some(file => file.path === 'extension/node_modules/a/dist/keep.js'));
			assert.ok(!files.some(file => file.path.endsWith('skip.js')));
		});
	}
});

describe('pnpm options', () => {
	it('keeps the values of the existing PackageManager members', () => {
		assert.deepStrictEqual(
			[PackageManager.Npm, PackageManager.Yarn, PackageManager.None, PackageManager.Pnpm],
			[0, 1, 2, 3]
		);
	});

	it('reads `vsce.pnpm` from the manifest', () => {
		const options: { usePnpm?: boolean } = {};
		patchOptionsWithManifest(options, { name: 'a', version: '1.0.0', publisher: 'p', engines: { vscode: '*' }, vsce: { pnpm: true } });
		assert.strictEqual(options.usePnpm, true);
	});

	it('rejects using yarn and pnpm together', async () => {
		const cwd = path.join(__dirname, 'fixtures', 'uuid');
		await assert.rejects(listFileEntries({ cwd, useYarn: true, usePnpm: true }), /Cannot use both yarn and pnpm/);
		const manifest = { name: 'a', version: '1.0.0', publisher: 'p', engines: { vscode: '*' }, scripts: { 'vscode:prepublish': 'x' } };
		await assert.rejects(prepublish(cwd, manifest, true, true), /Cannot use both yarn and pnpm/);
	});
});
