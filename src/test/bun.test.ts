import * as assert from 'assert';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { createVSIX, listFiles, PackageManager } from '../api';
import { getPackageManager, PackageManagerOptions } from '../packageManager';
import { readZip } from '../zip';
import { fakePackageManager, runVsce } from './cli';

describe('Bun', function () {
	this.timeout(30_000);
	let root: string;
	let cwd: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'vsce-bun-'));
		cwd = path.join(root, 'test project');
		fs.mkdirSync(cwd);
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	function writePackage(dir: string, fields: object, code?: string) {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
			name: 'ext', publisher: 'test', version: '1.0.0', engines: { vscode: '*' }, ...fields,
		}));
		if (code) {
			fs.writeFileSync(path.join(dir, 'index.js'), code);
		}
	}

	async function runVSIX(vsix: string) {
		const entries = await readZip(vsix, name => name.startsWith('extension/'));
		for (const [name, content] of entries) {
			const target = path.join(root, name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, content);
		}
		const stdout = execFileSync(process.execPath, ['extension/index.js'], { cwd: root, encoding: 'utf8' }).trim();
		return { files: [...entries.keys()].sort(), stdout };
	}

	it('detects Bun without taking over existing npm, Yarn or pnpm projects', async () => {
		const detect = (packageManager?: string, options: PackageManagerOptions = {}) =>
			getPackageManager(cwd, { packageManager }, options, false);
		fs.writeFileSync(path.join(root, 'bun.lock'), '');
		assert.strictEqual(await detect(), 'npm');
		assert.strictEqual(await detect('bun@1.3.0'), 'bun');
		assert.strictEqual(await detect('bun@1.3.0', { useBun: false }), 'npm');
		assert.strictEqual(await detect('bunyan@1'), 'npm');
		for (const name of ['bun.lockb', 'bun.lock']) {
			fs.writeFileSync(path.join(cwd, name), '');
			assert.strictEqual(await detect(), 'bun');
			assert.strictEqual(await detect(undefined, { useBun: false }), 'npm');
			fs.unlinkSync(path.join(cwd, name));
		}
		fs.writeFileSync(path.join(cwd, 'bun.lock'), '');
		assert.strictEqual(await detect('npm@11'), 'npm');
		assert.strictEqual(await detect('pnpm@11'), 'pnpm');
		assert.strictEqual(await detect('bun@1', { useYarn: false }), 'npm');
		assert.strictEqual(await detect('bun@1', { useYarn: true }), 'yarn');
		assert.strictEqual(await detect('bun@1', { usePnpm: true }), 'pnpm');
		for (const [name, manager] of [
			['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'], ['yarn.lock', 'yarn'], ['pnpm-lock.yaml', 'pnpm'],
		]) {
			fs.writeFileSync(path.join(cwd, name), '');
			assert.strictEqual(await detect(), manager);
			assert.strictEqual(await detect(undefined, { useBun: true }), 'bun');
			fs.unlinkSync(path.join(cwd, name));
		}
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: ["test project"]');
		assert.strictEqual(await detect(), 'pnpm');
		assert.strictEqual(await detect(undefined, { usePnpm: false }), 'npm');
		assert.strictEqual(await detect(undefined, { usePnpm: false, useBun: true }), 'bun');
	});

	it('uses vsce.bun, respects explicit selections, and fails on conflicting managers', async () => {
		writePackage(cwd, { vsce: { bun: true }, dependencies: { 'missing-lib': '*' } });
		const fails = (flags: string[], message: RegExp) =>
			assert.rejects(runVsce(cwd, ['ls', ...flags]), (err: { stdout: string; stderr: string }) =>
				message.test(err.stdout + err.stderr));
		await fails([], /Missing dependency 'missing-lib'.*bun install/);
		await fails(['--no-bun'], /npm list --production/);
		await fails(['--pnpm'], /Missing dependency 'missing-lib'.*pnpm install/);
		await fails(['--bun', '--pnpm'], /both Bun and pnpm/);
		await fails(['--yarn', '--bun'], /both Bun and Yarn/);
		const { stdout } = await runVsce(cwd, ['ls', '--bun', '--no-yarn', '--no-pnpm', '--no-dependencies']);
		assert.strictEqual(stdout.trim(), 'package.json');

		writePackage(cwd, { vsce: { pnpm: true }, dependencies: { 'missing-lib': '*' } });
		await fails(['--no-bun'], /Missing dependency 'missing-lib'.*pnpm install/);
		writePackage(cwd, { vsce: { bun: false }, packageManager: 'bun@1', dependencies: { 'missing-lib': '*' } });
		await fails(['--no-pnpm'], /npm list --production/);
	});

	it('lists only the selected runtime graph, including installed peers and optional packages', async () => {
		writePackage(cwd, { dependencies: { lib: '*', other: '*' }, vsce: { yarn: true } });
		const modules = path.join(cwd, 'node_modules');
		writePackage(path.join(modules, 'lib'), {
			dependencies: { '@scope/leaf': '*' }, devDependencies: { dev: '*' },
			optionalDependencies: { optional: '*', absent: '*' }, peerDependencies: { peer: '*' },
		});
		for (const name of ['@scope/leaf', 'other', 'optional', 'peer', 'dev']) {
			writePackage(path.join(modules, name), { name });
		}
		fs.writeFileSync(path.join(modules, '@scope/leaf/.bun-tag'), '');
		const expected = ['@scope/leaf', 'lib', 'optional', 'peer'].map(name => `node_modules/${name}/package.json`).concat('package.json');
		const options = { cwd, packageManager: PackageManager.Bun };
		assert.deepStrictEqual((await listFiles({ ...options, packagedDependencies: ['lib'] })).sort(), expected);
		assert.deepStrictEqual(await listFiles({ ...options, packagedDependencies: [] }), ['package.json']);
		await assert.rejects(listFiles({ ...options, packagedDependencies: ['dev'] }), /Could not find dependency: dev/);
		const { stdout } = await runVsce(cwd, ['ls', '--bun', '--packagedDependencies', 'lib']);
		assert.deepStrictEqual(stdout.trim().split(/\r?\n/).sort(), expected);
		fs.rmSync(path.join(modules, '@scope/leaf'), { recursive: true });
		await assert.rejects(listFiles(options), /Missing dependency '@scope\/leaf'.*bun install/);
	});

	it('keeps the public listFiles default on npm and honors None in a Bun project', async () => {
		writePackage(cwd, { packageManager: 'bun@1', dependencies: { missing: '*' } });
		await assert.rejects(listFiles({ cwd }), /npm list --production/);
		await assert.rejects(listFiles({ cwd, packageManager: PackageManager.Bun }), /Missing dependency 'missing'.*bun install/);
		assert.deepStrictEqual(await listFiles({ cwd, packageManager: PackageManager.None }), ['package.json']);
	});

	it('preserves the identity of shared modules without multiplying a diamond of dependencies', async () => {
		const modules = path.join(cwd, 'node_modules');
		writePackage(cwd, { dependencies: { left0: '*', right0: '*', other: '*' } },
			`console.log(require('left0') === require('right0'), require('other'));`);
		for (let i = 0; i < 12; i++) {
			for (const side of ['left', 'right']) {
				const next = i === 11 ? ['shared'] : [`left${i + 1}`, `right${i + 1}`];
				writePackage(path.join(modules, `${side}${i}`), { dependencies: Object.fromEntries(next.map(name => [name, '*'])) },
					`module.exports = require('${side === 'left' ? next[0] : next.at(-1)}');`);
			}
		}
		writePackage(path.join(modules, 'shared'), {}, 'module.exports = {};');
		writePackage(path.join(modules, 'other'), { dependencies: { shared: '2' } }, `module.exports = require('shared');`);
		writePackage(path.join(modules, 'other/node_modules/shared'), { version: '2.0.0' }, 'module.exports = 2;');

		const packagePath = path.join(root, 'diamond.vsix');
		await createVSIX({ cwd, useBun: true, packagePath, allowMissingRepository: true, skipLicense: true });
		const { files, stdout } = await runVSIX(packagePath);
		assert.strictEqual(stdout, 'true 2');
		assert.strictEqual(files.filter(name => name.endsWith('/index.js')).length, 28);
	});

	it('does not silently introduce an absent optional peer into a linked package', async () => {
		const lib = path.join(root, 'sibling');
		const modules = path.join(cwd, 'node_modules');
		writePackage(cwd, { dependencies: { lib: 'workspace:*', host: '*' } });
		writePackage(path.join(modules, 'host'), {});
		writePackage(lib, { peerDependencies: { host: '*' }, peerDependenciesMeta: { host: { optional: true } } });
		fs.symlinkSync(lib, path.join(modules, 'lib'), 'junction');
		await assert.rejects(listFiles({ cwd, packageManager: PackageManager.Bun }), /missing optional dependency 'host'.*Bundle/);
	});

	it('keeps the detected manager when prepublish creates a competing lockfile', async () => {
		writePackage(cwd, { scripts: { 'vscode:prepublish': 'exit 1' } });
		fs.writeFileSync(path.join(cwd, 'bun.lock'), '');
		const env = fakePackageManager(root, 'bun', `
			const fs = require('fs');
			if (process.argv[2] === 'run') {
				fs.writeFileSync('package-lock.json', '{}');
			} else {
				require('assert').deepStrictEqual(process.argv.slice(2), ['pm', 'version', 'patch', '--no-git-tag-version']);
				fs.writeFileSync('versioned', '');
			}
		`);
		const vsix = path.join(root, 'extension.vsix');
		await runVsce(cwd, ['package', 'patch', '--no-git-tag-version', '--skip-license', '--allow-missing-repository', '--out', vsix], env);
		const entries = await readZip(vsix, name => name.startsWith('extension/'));
		assert.deepStrictEqual([...entries.keys()].sort(), ['extension/package.json', 'extension/versioned']);
	});

	it('preserves post-build pnpm detection in an existing npm pipeline', async () => {
		writePackage(cwd, {
			scripts: { 'vscode:prepublish': `node -e "require('fs').writeFileSync('pnpm-lock.yaml', '')"` },
			dependencies: { missing: '*' },
		});
		await assert.rejects(runVsce(cwd, ['package', '--skip-license', '--allow-missing-repository']),
			(err: { stdout: string; stderr: string }) => /Missing dependency 'missing'.*pnpm install/.test(err.stdout + err.stderr));
	});

	it('runs Bun prepublish and versioning even when bundled, and stops on a failed build', async () => {
		writePackage(cwd, { scripts: { 'vscode:prepublish': 'exit 1' }, dependencies: { missing: '*' } });
		const env = fakePackageManager(root, 'bun', `
			const args = process.argv.slice(2);
			require('fs').appendFileSync('calls.log', JSON.stringify(args) + '\\n');
			if (process.env.FAIL_BUILD) process.exit(42);
		`);
		const args = ['package', 'patch', '--bun', '--no-dependencies', '-m', 'Release %s',
			'--no-git-tag-version', '--skip-license', '--allow-missing-repository'];
		await assert.rejects(runVsce(cwd, args, { ...env, FAIL_BUILD: '1' }), (err: { stderr: string; stdout: string }) =>
			/bun failed with exit code 42/.test(err.stderr + err.stdout));
		assert.ok(!fs.readdirSync(cwd).some(name => name.endsWith('.vsix')));
		await runVsce(cwd, args, env);
		assert.deepStrictEqual(fs.readFileSync(path.join(cwd, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
			['run', 'vscode:prepublish'], ['run', 'vscode:prepublish'], ['pm', 'version', 'patch', '-m', 'Release %s', '--no-git-tag-version'],
		]);
	});

	function install(dir: string, linker: string) {
		execFileSync('bun', [
			'install', '--ignore-scripts', '--linker', linker,
			'--cache-dir', path.join(root, 'cache'), '--registry', 'http://127.0.0.1:1',
		], { cwd: dir, stdio: 'pipe' });
	}

	describe('offline installs', () => {
		before(function () {
			if (!process.env.VSCE_TEST_REQUIRE_BUN && spawnSync('bun', ['--version']).status !== 0) {
				this.skip();
			}
		});

		for (const linker of ['isolated', 'hoisted']) {
			it(`preserves conflicting versions and shared module identity (${linker})`, () => testFixture(linker));
			it(`runs an extracted VSIX built from a Bun workspace (${linker})`, () => testWorkspace(linker));
		}

		async function testFixture(linker: string) {
			fs.cpSync(path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'bun'), cwd, { recursive: true });
			// Local tarballs exercise Bun's store like registry packages, unlike file: directory links.
			for (const name of ['runtime-v1', 'runtime-v2', 'shared', 'legacy', 'dev-only']) {
				execFileSync('bun', ['pm', 'pack', '--ignore-scripts', '--filename', `../${name}.tgz`], { cwd: path.join(cwd, name) });
			}
			const extension = path.join(cwd, 'extension');
			install(extension, linker);
			const modules = path.join(extension, 'node_modules');
			assert.ok(fs.existsSync(path.join(modules, 'dev-only/package.json')));
			if (linker === 'isolated') {
				assert.ok(fs.realpathSync(path.join(modules, 'legacy')).startsWith(path.join(modules, '.bun') + path.sep));
			}
			const installed = execFileSync(process.execPath, ['index.js'], { cwd: extension, encoding: 'utf8' }).trim();
			assert.strictEqual(installed, '1.0.0 2.0.0 true');

			const { stdout: listing } = await runVsce(extension, ['ls']);
			const vsix = path.join(root, 'fixture.vsix');
			await runVsce(extension, ['package', '--out', vsix, '--skip-license', '--allow-missing-repository']);
			const { files, stdout } = await runVSIX(vsix);
			assert.strictEqual(stdout, installed);
			assert.deepStrictEqual(listing.trim().split(/\r?\n/).map(name => `extension/${name}`).sort(), files);
			assert.deepStrictEqual(files, [
				'extension/index.js',
				'extension/node_modules/@fixture/shared/index.js',
				'extension/node_modules/@fixture/shared/package.json',
				'extension/node_modules/legacy/index.js',
				'extension/node_modules/legacy/node_modules/runtime/package.json',
				'extension/node_modules/legacy/package.json',
				'extension/node_modules/runtime/package.json',
				'extension/package.json',
			]);
		}

		async function testWorkspace(linker: string) {
			const member = (name: string) => path.join(cwd, 'packages', name);
			writePackage(cwd, { name: 'workspace', private: true, workspaces: ['packages/*'] });
			writePackage(member('ext'), {
				main: './index.js', activationEvents: [], dependencies: { lib: 'workspace:*' }, devDependencies: { dev: 'workspace:*' },
				scripts: { 'vscode:prepublish': 'bun build.cjs' },
			});
			fs.writeFileSync(path.join(member('ext'), 'build.cjs'), `Bun.write('index.js', "console.log(require('lib'))");`);
			writePackage(member('lib'), { name: 'lib', dependencies: { '@scope/leaf': 'workspace:*' } }, `module.exports = require('@scope/leaf');`);
			writePackage(member('leaf'), { name: '@scope/leaf' }, 'module.exports = 42;');
			writePackage(member('dev'), { name: 'dev' });
			install(cwd, linker);

			const vsix = path.join(root, 'test.vsix');
			await runVsce(member('ext'), ['package', '--bun', '--out', vsix, '--skip-license', '--allow-missing-repository']);
			const { files, stdout } = await runVSIX(vsix);
			assert.deepStrictEqual(files.filter(name => name.includes('node_modules')), [
				'extension/node_modules/@scope/leaf/index.js', 'extension/node_modules/@scope/leaf/package.json',
				'extension/node_modules/lib/index.js', 'extension/node_modules/lib/package.json',
			]);
			assert.strictEqual(stdout, '42');
		}
	});
});
