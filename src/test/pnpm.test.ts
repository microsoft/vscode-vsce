import * as assert from 'assert';
import { execFileSync, execSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { listFiles, PackageManager } from '../api';
import { getPackageManager } from '../packageManager';
import { listFiles as list, pack } from '../package';
import { InstalledPackage, layoutPackages } from '../dependencyGraph';
import { readZip } from '../zip';
import { fakePackageManager, runVsce } from './cli';

describe('pnpm', function () {
	this.timeout(30_000);
	let root: string;
	let cwd: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'vsce-pnpm-'));
		cwd = path.join(root, 'packages', 'extension');
		fs.mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	function writePackage(dir: string, fields: object, code?: string): void {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
			name: path.basename(dir), version: '1.0.0', engines: { vscode: '*' }, ...fields,
		}));
		if (code) {
			fs.writeFileSync(path.join(dir, 'index.js'), code);
		}
	}

	function link(modules: string, name: string, target: string): void {
		const dest = path.join(modules, name);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.symlinkSync(target, dest, 'junction');
	}

	async function runPackage() {
		const packagePath = path.join(root, 'extension.vsix');
		await pack({ cwd, packagePath, allowMissingRepository: true, skipLicense: true });
		const unpacked = path.join(root, 'unpacked');
		const entries = await readZip(packagePath, name => name.startsWith('extension/'));
		for (const [name, bytes] of entries) {
			const target = path.join(unpacked, name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, bytes);
		}
		const files = [...entries.keys()].map(name => name.slice('extension/'.length)).sort();
		const stdout = execFileSync(process.execPath, ['extension/index.js'], { cwd: unpacked, encoding: 'utf8' }).trim();
		return { files, stdout };
	}

	it('detects pnpm projects and workspaces without overriding npm or Yarn selections', async () => {
		const detect = (packageManager?: string) => getPackageManager(cwd, { packageManager }, {});
		fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), '');
		assert.strictEqual(await detect(), 'npm');
		assert.strictEqual(await detect('pnpm@10.0.0'), 'pnpm');
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]');
		assert.strictEqual(await detect(), 'pnpm');
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*", "!packages/extension"]');
		assert.strictEqual(await detect(), 'npm');
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]');
		assert.strictEqual(await detect('npm@11.0.0'), 'npm');
		assert.strictEqual(await getPackageManager(cwd, {}, { useYarn: false }), 'npm');
		assert.strictEqual(await getPackageManager(cwd, {}, { usePnpm: false }), 'npm');
		fs.writeFileSync(path.join(cwd, 'npm-shrinkwrap.json'), '{}');
		assert.strictEqual(await detect(), 'npm');
		fs.unlinkSync(path.join(cwd, 'npm-shrinkwrap.json'));
		fs.writeFileSync(path.join(cwd, 'package-lock.json'), '{}');
		assert.strictEqual(await detect(), 'npm');
		fs.writeFileSync(path.join(cwd, 'yarn.lock'), '');
		assert.strictEqual(await detect(), 'yarn');
		assert.strictEqual(await getPackageManager(cwd, {}, { usePnpm: true }), 'pnpm');
		await assert.rejects(getPackageManager(cwd, {}, { useYarn: true, usePnpm: true }), /both pnpm and Yarn/);
	});

	it('accepts negative CLI switches without treating them as conflicting selections', async () => {
		writePackage(cwd, {});
		for (const flags of [['--no-pnpm', '--yarn'], ['--pnpm', '--no-yarn'], ['--no-pnpm', '--no-yarn']]) {
			const { stdout } = await runVsce(cwd, ['ls', '--no-dependencies', ...flags]);
			assert.strictEqual(stdout.trim(), 'package.json');
		}
		await assert.rejects(runVsce(cwd, ['ls', '--pnpm', '--yarn']), (err: { stdout: string; stderr: string }) =>
			/both pnpm and Yarn/.test(err.stdout + err.stderr)
		);
	});

	it('uses the first pnpm on PATH for prepublish, versioning and listing from a path with spaces', async () => {
		writePackage(cwd, {
			publisher: 'test', packageManager: 'pnpm@11.0.0', scripts: { 'vscode:prepublish': 'exit 1' },
			files: ['index.js'],
		}, 'exports.activate = () => {};');
		fs.mkdirSync(path.join(cwd, 'node_modules'));
		fs.writeFileSync(path.join(cwd, 'node_modules', '.modules.yaml'), '{}');
		const tools = path.join(root, 'my tools');
		fs.mkdirSync(tools);
		const env = fakePackageManager(tools, 'pnpm', `
			const fs = require('fs');
			const args = process.argv.slice(2);
			fs.appendFileSync('calls.log', args.join(' ') + '\\n');
			if (args[0] === 'list') {
				console.log(JSON.stringify([{ path: process.cwd() }]));
			}
		`);
		await runVsce(cwd, ['package', 'patch', '--no-git-tag-version', '--skip-license', '--allow-missing-repository'], env);
		assert.deepStrictEqual(fs.readFileSync(path.join(cwd, 'calls.log'), 'utf8').trim().split('\n'), [
			'run vscode:prepublish', 'version patch --no-git-tag-version', 'list --prod --json --depth=99999',
		]);
	});

	it('fails rather than packaging another workspace member or ignoring a pnpm error', async () => {
		writePackage(cwd, {});
		fs.mkdirSync(path.join(cwd, 'node_modules'));
		fs.writeFileSync(path.join(cwd, 'node_modules', '.modules.yaml'), '{}');
		const env = fakePackageManager(root, 'pnpm', `
			if (process.env.FAIL_LIST) {
				console.error('pnpm failed to read the lockfile');
				process.exit(1);
			}
			console.log(JSON.stringify([{ path: process.cwd() + '/sibling' }]));
		`);
		const ls = (extra: NodeJS.ProcessEnv) => runVsce(cwd, ['ls'], { ...env, ...extra });
		await assert.rejects(ls({}), (err: { stdout: string; stderr: string }) =>
			/pnpm list did not return the project/.test(err.stdout + err.stderr));
		await assert.rejects(ls({ FAIL_LIST: '1' }), (err: { stdout: string; stderr: string }) =>
			/pnpm failed to read the lockfile/.test(err.stdout + err.stderr));
	});

	it('runs an extracted VSIX with aliases, conflicting versions, peers, assets and a cycle', async () => {
		// Reproduce pnpm's isolated layout without requiring pnpm or a registry in CI.
		const modules = path.join(cwd, 'node_modules');
		const store = (id: string) => path.join(modules, '.pnpm', id, 'node_modules');
		const lib = path.join(store('@scope+lib@1'), '@scope', 'lib');
		const oldHost = path.join(store('host@1'), 'host');
		const newHost = path.join(store('host@2'), 'host');
		const plugin = path.join(store('plugin@1_host@1'), 'plugin');
		const middle = path.join(store('middle@1_host@1'), 'middle');
		writePackage(cwd, {
			publisher: 'test', main: './index.js', activationEvents: [],
			dependencies: { alias: 'npm:@scope/lib@1', host: '2' },
			optionalDependencies: { absent: '*' },
			devDependencies: { dev: '*' },
			files: ['index.js', 'node_modules/alias', 'node_modules/host'],
		}, `const lib = require('alias'); console.log([require('host').n, lib.n, lib.same, lib.asset].join(':'));`);
		fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), '');
		fs.writeFileSync(path.join(cwd, 'LICENSE'), 'MIT');
		writePackage(lib, { name: '@scope/lib', dependencies: { middle: '1', host: '1' } }, `
			exports.n = require('host').n;
			exports.same = require('middle') === require('host');
			exports.asset = require('fs').readFileSync(__dirname + '/asset.txt', 'utf8');
		`);
		fs.writeFileSync(path.join(lib, 'asset.txt'), 'ok');
		writePackage(oldHost, {}, 'exports.n = 1;');
		writePackage(newHost, { version: '2.0.0' }, 'exports.n = 2;');
		writePackage(middle, { dependencies: { plugin: '1' } }, `module.exports = require('plugin');`);
		writePackage(plugin, { peerDependencies: { host: '*' }, dependencies: { alias: '*' } },
			`require('alias'); module.exports = require('host');`);
		writePackage(path.join(modules, 'dev'), {});
		link(modules, 'alias', lib);
		link(modules, 'host', newHost);
		link(store('@scope+lib@1'), 'middle', middle);
		link(store('middle@1_host@1'), 'plugin', plugin);
		link(store('@scope+lib@1'), 'host', oldHost);
		link(store('plugin@1_host@1'), 'host', oldHost);
		link(store('plugin@1_host@1'), 'alias', lib);

		const { files, stdout } = await runPackage();
		assert.strictEqual(stdout, '2:1:true:ok');
		assert.deepStrictEqual(files, (await list({ cwd, followSymlinks: true })).map(f => f === 'LICENSE' ? 'license.txt' : f).sort());
		assert.ok(!files.some(name => name.includes('.pnpm') || name.includes('..') || name.includes('/dev/')));
	});

	it('keeps the same plugin version bound to each of its installed peer providers', async () => {
		writePackage(cwd, { publisher: 'test', dependencies: { a: '*', b: '*' }, files: ['index.js', 'node_modules'] },
			`console.log(require('a'), require('b'));`);
		for (const [name, version] of [['a', '1'], ['b', '2']]) {
			const loader = path.join(cwd, 'node_modules', name);
			const modules = path.join(loader, 'node_modules');
			writePackage(loader, { dependencies: { plugin: '1', host: version } },
				`module.exports = require('plugin') === require('host') && require('plugin').version;`);
			writePackage(path.join(modules, 'host'), { version: `${version}.0.0` }, `exports.version = ${version};`);
			writePackage(path.join(modules, 'plugin'), { peerDependencies: { host: '*' } }, `module.exports = require('host');`);
		}
		fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), '');
		assert.strictEqual((await runPackage()).stdout, '1 2');
	});

	it('uses the full subtree of a deduped hoisted copy even when its branch was not selected', async () => {
		writePackage(cwd, { dependencies: { first: '*', second: '*' } });
		const modules = path.join(cwd, 'node_modules');
		writePackage(path.join(modules, 'second'), { dependencies: { shared: '1' } });
		writePackage(path.join(modules, 'second/node_modules/shared'), {});
		writePackage(path.join(modules, 'injected'), {});
		fs.writeFileSync(path.join(modules, '.modules.yaml'), 'nodeLinker: hoisted');
		const env = fakePackageManager(root, 'pnpm', `
			const shared = { from: 'shared', version: '1.0.0' };
			const second = { path: '/second', version: '1', dependencies: {
				shared: { ...shared, path: '/second/node_modules/shared', deduped: true },
			} };
			const first = { path: '/first', version: '1', dependencies: {
				shared: { ...shared, path: '/first/node_modules/shared', dependencies: {
					injected: { path: '/injected', version: '1' },
				} },
			} };
			console.log(JSON.stringify([{ path: process.cwd(), dependencies: { second, first } }]));
		`);
		const { stdout } = await runVsce(cwd, ['ls', '--packagedDependencies', 'second'], env);
		assert.deepStrictEqual(stdout.trim().split(/\r?\n/).sort(), [
			'node_modules/injected/package.json', 'node_modules/second/package.json', 'node_modules/shared/package.json', 'package.json',
		]);
	});

	describe('offline installs', function () {
		this.timeout(120_000);

		before(function () {
			if (!process.env.VSCE_TEST_REQUIRE_PNPM && spawnSync('pnpm --version', { shell: true }).status !== 0) {
				this.skip();
			}
		});

		for (const linker of ['isolated', 'hoisted']) {
			it(`packages a standalone extension with shared file: dependencies and conflicting versions (${linker})`, async () => {
				const sibling = (name: string) => path.join(cwd, '..', name);
				const hoisted = linker === 'hoisted';
				writePackage(cwd, {
					publisher: 'test', files: ['index.js', 'node_modules'],
					dependencies: { first: 'file:../first', second: 'file:../second', shared: 'file:../v2' },
					devDependencies: hoisted ? { leaf: 'file:../leaf' } : {},
				}, `console.log(require('first'), require('second'), require('shared'));`);
				for (const name of ['first', 'second']) {
					writePackage(sibling(name), { dependencies: { shared: 'file:../v1' } }, `module.exports = require('shared');`);
				}
				writePackage(sibling('v1'), { name: 'shared', dependencies: hoisted ? {} : { leaf: 'file:../leaf' } },
					`module.exports = require('leaf');`);
				writePackage(sibling('v2'), { name: 'shared', version: '2.0.0' }, 'module.exports = 2;');
				writePackage(sibling('leaf'), {}, 'module.exports = 1;');
				if (hoisted) {
					// Only the expanded pnpm list entry names this production dependency.
					fs.writeFileSync(path.join(cwd, 'pnpm-workspace.yaml'),
						'nodeLinker: hoisted\npackageExtensions:\n  "shared@1":\n    dependencies:\n      leaf: "file:../leaf"\n');
				}
				execSync('pnpm install --offline --ignore-scripts --config.store-dir=../store', { cwd });
				const options = { cwd, packageManager: PackageManager.Pnpm };
				for (const name of ['first', 'second']) {
					const files = await listFiles({ ...options, packagedDependencies: [name] });
					assert.deepStrictEqual(files.filter(f => f.endsWith('index.js')).sort(), [
						'index.js', `node_modules/${name}/index.js`, 'node_modules/leaf/index.js', 'node_modules/shared/index.js',
					].sort());
				}
				// Some pnpm 11 releases hoist both file: references to the same
				// version. Match what Node actually loads from this installation.
				const installed = execFileSync(process.execPath, ['index.js'], { cwd, encoding: 'utf8' }).trim();
				assert.strictEqual((await runPackage()).stdout, installed);
			});

			it(`packages a workspace cycle, installed optional dependency and filtered assets (${linker})`, async () => {
				fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), `packages: ['packages/*']\nnodeLinker: ${linker}\n`);
				const member = (name: string) => path.join(root, 'packages', name);
				writePackage(cwd, {
					publisher: 'test', dependencies: { a: 'workspace:*', b: 'workspace:*' },
					optionalDependencies: { optional: 'workspace:*' }, devDependencies: { dev: 'workspace:*' },
					files: ['index.js', 'node_modules/**', '!node_modules/a/skip.js'],
				}, `console.log(require('a') === require('b'), require('optional'));`);
				for (const name of ['a', 'b']) {
					writePackage(member(name), { dependencies: { '@scope/shared': 'workspace:*' } }, `module.exports = require('@scope/shared');`);
				}
				fs.writeFileSync(path.join(member('a'), 'skip.js'), '');
				writePackage(member('shared'), { name: '@scope/shared', dependencies: { a: 'workspace:*' } }, `require('a');`);
				writePackage(member('optional'), {}, 'module.exports = 42;');
				writePackage(member('dev'), {});
				writePackage(member('empty'), {});
				execSync('pnpm install --offline --ignore-scripts --config.store-dir=store', { cwd: root });

				const expected = ['index.js', 'package.json', ...['a', 'b', '@scope/shared', 'optional'].flatMap(name =>
					[`node_modules/${name}/index.js`, `node_modules/${name}/package.json`])].sort();
				assert.deepStrictEqual((await list({ cwd })).sort(), expected);
				assert.deepStrictEqual((await listFiles({ cwd, packageManager: PackageManager.Pnpm, packagedDependencies: ['optional'] })).sort(),
					['index.js', 'node_modules/optional/index.js', 'node_modules/optional/package.json', 'package.json']);
				assert.deepStrictEqual(await list({ cwd: member('empty') }), ['package.json']);
				const { files, stdout } = await runPackage();
				assert.deepStrictEqual(files, expected);
				assert.strictEqual(stdout, 'true 42');
			});
		}
	});

	it('uses pnpm list for packageExtensions and overrides but resolves the actual hoisted files', async () => {
		const modules = path.join(cwd, 'node_modules');
		writePackage(cwd, { dependencies: { lib: '*' }, devDependencies: { removed: '*' } });
		writePackage(path.join(modules, 'lib'), { dependencies: { removed: '*' } });
		writePackage(path.join(modules, 'removed'), {});
		writePackage(path.join(modules, 'injected'), {});
		fs.writeFileSync(path.join(modules, '.modules.yaml'), 'nodeLinker: hoisted');
		const env = fakePackageManager(root, 'pnpm', `
			require('assert').deepStrictEqual(process.argv.slice(2), ['list', '--prod', '--json', '--depth=99999']);
			const injected = { version: '1.0.0', path: '.pnpm/injected@1/node_modules/injected' };
			const lib = { version: '1.0.0', path: '.pnpm/lib@1/node_modules/lib', dependencies: { injected } };
			console.log(JSON.stringify([{ path: process.cwd(), dependencies: { lib } }]));
		`);
		const { stdout } = await runVsce(cwd, ['ls'], env);
		assert.deepStrictEqual(stdout.trim().split(/\r?\n/).sort(), [
			'node_modules/injected/package.json', 'node_modules/lib/package.json', 'package.json',
		]);
	});

	it('does not hoist a transitive dependency over a missing optional dependency', async () => {
		const modules = path.join(cwd, 'node_modules');
		writePackage(cwd, { dependencies: { lib: '*' }, optionalDependencies: { opt: '*' } });
		writePackage(path.join(modules, 'lib'), { dependencies: { opt: '*' } });
		writePackage(path.join(modules, 'lib', 'node_modules', 'opt'), {});
		assert.deepStrictEqual((await list({ cwd, usePnpm: true })).sort(), [
			'node_modules/lib/node_modules/opt/package.json', 'node_modules/lib/package.json', 'package.json',
		]);
	});

	it('distinguishes overrides removing direct and linked dependencies from a stale install', async () => {
		writePackage(cwd, { dependencies: { lib: 'workspace:*', removed: '*' } });
		const lib = path.join(root, 'packages', 'lib');
		writePackage(lib, { name: '@scope/lib', dependencies: { '@scope/removed': '^1.2.0' } });
		link(path.join(cwd, 'node_modules'), 'lib', lib);
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]');
		const lockfile = path.join(root, 'pnpm-lock.yaml');
		fs.writeFileSync(lockfile, "overrides:\n  removed: '-'\n  '@scope/lib@1>@scope/removed@>=1': '-'\n");
		assert.deepStrictEqual((await list({ cwd })).sort(), ['node_modules/lib/package.json', 'package.json']);

		for (const selector of ['other>@scope/removed', '@scope/lib@2>@scope/removed', '@scope/removed@2']) {
			fs.writeFileSync(lockfile, `overrides:\n  removed: '-'\n  '${selector}': '-'\n`);
			await assert.rejects(list({ cwd }), /Missing dependency '@scope\/removed'/, selector);
		}
	});

	it('rejects an alias cycle that would load a second instance of the same package', async () => {
		const lib = path.join(root, 'lib');
		const child = path.join(root, 'child');
		writePackage(cwd, { dependencies: { alias: 'npm:lib@1' } });
		writePackage(lib, { dependencies: { child: '*' } });
		writePackage(child, { dependencies: { lib: '*' } });
		link(path.join(cwd, 'node_modules'), 'alias', lib);
		link(path.join(lib, 'node_modules'), 'child', child);
		link(path.join(child, 'node_modules'), 'lib', lib);
		await assert.rejects(list({ cwd, usePnpm: true }), /circular dependency 'lib'.*Bundle/);
	});

	it('packages only selected workspace dependencies, including hoisted and optional dependencies', async () => {
		const lib = path.join(root, 'packages', 'lib');
		const modules = path.join(root, 'node_modules');
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]');
		writePackage(cwd, { dependencies: { '@scope/lib': 'workspace:*', other: '*' } });
		writePackage(lib, {
			name: '@scope/lib', dependencies: { shared: '*' }, devDependencies: { dev: '*' },
			optionalDependencies: { available: '*', unavailable: '*' },
		});
		fs.writeFileSync(path.join(cwd, '.vscodeignore'), 'node_modules/@scope/lib/ignore/**\n');
		fs.mkdirSync(path.join(lib, 'ignore'));
		fs.writeFileSync(path.join(lib, 'ignore', 'debug.txt'), '');
		link(path.join(cwd, 'node_modules'), '@scope/lib', lib);
		for (const name of ['dev', 'available', 'unrelated']) {
			writePackage(path.join(modules, name), {});
		}
		writePackage(path.join(modules, 'shared'), { peerDependencies: {} });
		writePackage(path.join(modules, 'other'), { dependencies: { shared: '*' } });
		const selected = ['node_modules/@scope/lib/package.json', 'node_modules/available/package.json', 'node_modules/shared/package.json', 'package.json'];
		const options = { cwd, packageManager: PackageManager.Pnpm };
		assert.deepStrictEqual((await list({ cwd })).sort(), [...selected, 'node_modules/other/package.json'].sort());
		assert.deepStrictEqual((await listFiles({ ...options, packagedDependencies: ['@scope/lib'] })).sort(), selected);
		assert.deepStrictEqual(await listFiles({ ...options, packagedDependencies: [] }), ['package.json']);
		await assert.rejects(listFiles({ ...options, packagedDependencies: ['dev'] }), /Could not find dependency: dev/);
	});

	it('does not crawl other workspace installs when packaging the workspace root', async () => {
		writePackage(root, {});
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]');
		writePackage(cwd, { devDependencies: { dev: '*' } });
		const dev = path.join(root, 'node_modules', '.pnpm', 'dev@1', 'node_modules', 'dev');
		writePackage(dev, {});
		link(path.join(cwd, 'node_modules'), 'dev', dev);
		const files = ['package.json', 'packages/extension/package.json'];
		for (const options of [{}, { dependencies: false }, { followSymlinks: true }]) {
			assert.deepStrictEqual((await list({ cwd: root, ...options })).sort(), files);
		}
		assert.deepStrictEqual((await listFiles({ cwd: root, packageManager: PackageManager.None })).sort(), files);
	});

	it('keeps custom pnpm stores out of bundled extensions, even with glob characters in their names', async () => {
		writePackage(cwd, {});
		fs.mkdirSync(path.join(cwd, 'node_modules'));
		fs.writeFileSync(path.join(cwd, 'node_modules', '.modules.yaml'), 'storeDir: ../store [local]\nvirtualStoreDir: ../virtual\n');
		writePackage(path.join(cwd, 'store [local]'), {});
		writePackage(path.join(cwd, 'store l'), {});
		writePackage(path.join(cwd, 'virtual'), {});
		assert.deepStrictEqual((await list({ cwd, dependencies: false })).sort(), ['package.json', 'store l/package.json']);
	});

	it('excludes stores inside the extension configured at the workspace root', async () => {
		writePackage(cwd, {});
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]');
		const modules = path.join(root, 'node_modules');
		fs.mkdirSync(modules);
		link(root, 'extension-link', cwd);
		fs.mkdirSync(path.join(cwd, 'cache', 'v11'), { recursive: true });
		fs.writeFileSync(path.join(cwd, 'cache', 'v11', 'index.db'), '');
		fs.mkdirSync(path.join(cwd, 'virtual'));
		fs.writeFileSync(path.join(cwd, 'virtual', 'lock.yaml'), '');
		for (const dir of [cwd, path.join(root, 'extension-link')]) {
			fs.writeFileSync(path.join(modules, '.modules.yaml'), JSON.stringify({
				storeDir: path.join(dir, 'cache', 'v11'),
				virtualStoreDir: '../packages/extension/virtual',
			}));
			assert.deepStrictEqual(await listFiles({ cwd, packageManager: PackageManager.None }), ['package.json']);
		}
	});

	it('rejects missing required packages and invalid names but honors --no-dependencies', async () => {
		writePackage(cwd, { dependencies: { 'not-installed': '*' } });
		fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), '');
		await assert.rejects(list({ cwd }), /Missing dependency 'not-installed'.*pnpm install/);
		assert.deepStrictEqual(await list({ cwd, dependencies: false }), ['package.json']);
		assert.deepStrictEqual(await listFiles({ cwd, packageManager: PackageManager.None }), ['package.json']);
		writePackage(cwd, { dependencies: { '../outside': '*' } });
		await assert.rejects(list({ cwd }), /Invalid dependency name/);
	});
});

describe('pnpm dependency layout', () => {
	const pkg = (realPath: string): InstalledPackage => ({ realPath, dependencies: new Map(), missing: new Set() });

	it('rejects a cycle that would shadow an earlier version instead of emitting a broken tree', () => {
		const [root, a1, b1, a2, b2] = ['root', 'a@1', 'b@1', 'a@2', 'b@2'].map(pkg);
		root.dependencies.set('a', a1).set('b', b2);
		a1.dependencies.set('b', b1);
		b1.dependencies.set('a', a2);
		a2.dependencies.set('b', b2);
		b2.dependencies.set('a', a1);
		assert.throws(() => layoutPackages([root, a1, b1, a2, b2], 'ext'), /circular dependency.*Bundle/);
	});

	it('preserves Node resolution for every dependency in 500 generated graphs', () => {
		let seed = 42;
		const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
		const names = ['a', 'b', 'c', 'd', 'e', 'f'];
		for (let run = 0; run < 500; run++) {
			const graph = [{ ...pkg('root'), level: -1, version: 0 }];
			// Pairs can form cycles within a version. Edges to later pairs can
			// pick any version, so conflicts never require a symlink to close a cycle.
			const versions = names.map((name, i) => [0, 1, 2].map(version => ({
				...pkg(`${name}@${version}`), level: Math.floor(i / 2), version,
			})));
			for (const parent of graph) {
				for (const [i, name] of names.entries()) {
					const level = Math.floor(i / 2);
					if (level < parent.level || random() >= 0.4) {
						continue;
					}
					const child = versions[i][level === parent.level ? parent.version : Math.floor(random() * 3)];
					parent.dependencies.set(name, child);
					if (!graph.includes(child)) {
						graph.push(child);
					}
				}
			}
			const packages = layoutPackages(graph, 'ext');
			const placed = new Map(packages.map(p => [p.packagedPath, p.source]));
			assert.strictEqual(placed.size, packages.length, `duplicate destination in graph ${run}`);
			for (const [location, source] of placed) {
				for (const [name, expected] of source.dependencies) {
					let actual: InstalledPackage | undefined;
					for (let dir = location; dir !== '.'; dir = path.dirname(dir)) {
						actual = placed.get(path.join(dir, 'node_modules', name));
						if (actual) {
							break;
						}
					}
					assert.strictEqual(actual, expected, `graph ${run}: ${name} from ${location} should resolve ${expected.realPath}`);
				}
			}
		}
	});
});
