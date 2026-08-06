import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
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

import { getPnpmDependencyPaths } from '../npm';

interface TestDependency {
	name?: string;
	from?: string;
	path: string;
	dependencies?: Record<string, TestDependency>;
}

describe('pnpm dependencies', () => {
	const root = (dependencies: Record<string, TestDependency>): TestDependency => ({
		name: 'extension',
		path: '/extension',
		dependencies,
	});

	it('collects the full production dependency closure', () => {
		const shared = { from: 'shared', path: '/store/shared' };
		const result = getPnpmDependencyPaths([root({
			first: { from: 'first', path: '/store/first', dependencies: { shared } },
			second: { from: 'second', path: '/store/second', dependencies: { shared } },
		})]);

		assert.deepStrictEqual(result, [
			{ localPath: '/extension', path: '' },
			{ localPath: '/store/first', path: 'node_modules/first' },
			{ localPath: '/store/shared', path: 'node_modules/first/node_modules/shared' },
			{ localPath: '/store/second', path: 'node_modules/second' },
			{ localPath: '/store/shared', path: 'node_modules/second/node_modules/shared' },
		]);
	});

	it('collects selected dependency closures', () => {
		const result = getPnpmDependencyPaths([root({
			first: { from: 'first', path: '/store/first', dependencies: { child: { from: 'child', path: '/store/child' } } },
			second: { from: 'second', path: '/store/second' },
		})], ['first']);

		assert.deepStrictEqual(result, [
			{ localPath: '/extension', path: '' },
			{ localPath: '/store/first', path: 'node_modules/first' },
			{ localPath: '/store/child', path: 'node_modules/first/node_modules/child' },
		]);
	});

	it('supports an empty selected dependency list', () => {
		assert.deepStrictEqual(getPnpmDependencyPaths([root({ first: { path: '/store/first' } })], []), [{ localPath: '/extension', path: '' }]);
	});

	it('rejects missing selected dependencies', () => {
		assert.throws(() => getPnpmDependencyPaths([root({})], ['missing']), /Could not find dependency: missing/);
	});

	it('rejects multiple projects', () => {
		assert.throws(() => getPnpmDependencyPaths([root({}), root({})]), /Expected pnpm to return one project/);
	});
});
