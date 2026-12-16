import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as assert from 'assert';
import { getDependencyFolders } from '../npm';

describe('getDependencyFolders', () => {
	let root: string;
	let ext: string;

	const dir = (relativePath: string) => {
		fs.mkdirSync(path.join(root, relativePath), { recursive: true });
		return path.join(root, relativePath);
	};
	const link = (target: string, linkPath: string) => {
		fs.mkdirSync(path.dirname(path.join(root, linkPath)), { recursive: true });
		fs.symlinkSync(path.join(root, target), path.join(root, linkPath), 'junction');
		return path.join(root, linkPath);
	};
	const prefixes = async (dirs: string[]) =>
		(await getDependencyFolders(ext, dirs)).map(f => f.prefix.split(path.sep).join('/'));

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsce-npm-')));
		ext = dir('packages/ext');
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it('should keep folders inside the extension folder as they are', async () => {
		const folders = await getDependencyFolders(ext, [ext, dir('packages/ext/node_modules/a'), dir('packages/ext/node_modules/a/node_modules/b')]);

		assert.deepStrictEqual(folders, [
			{ dir: ext, prefix: '' },
			{ dir: path.join(ext, 'node_modules/a'), prefix: path.join('node_modules', 'a') },
			{ dir: path.join(ext, 'node_modules/a/node_modules/b'), prefix: path.join('node_modules', 'a', 'node_modules', 'b') },
		]);
	});

	it('should place workspace packages nested in each other by their link', async () => {
		dir('packages/lib/sub');
		const self = link('packages/ext', 'node_modules/ext');
		const lib = link('packages/lib', 'node_modules/lib');
		const sub = link('packages/lib/sub', 'node_modules/sub');

		assert.deepStrictEqual(await prefixes([root, self, sub, lib]), ['', 'node_modules/sub', 'node_modules/lib']);
		assert.deepStrictEqual(await prefixes([root, self, lib, sub]), ['', 'node_modules/lib', 'node_modules/sub']);
	});

	it('should nest the dependencies of a workspace package under each of its links, in any order', async () => {
		const nested = dir('packages/lib/node_modules/a');
		const self = link('packages/ext', 'node_modules/ext');
		const lib = link('packages/lib', 'node_modules/lib');
		const alias = link('packages/lib', 'node_modules/alias');

		assert.deepStrictEqual(await prefixes([root, self, lib, nested, alias]), [
			'',
			'node_modules/lib',
			'node_modules/lib/node_modules/a',
			'node_modules/alias/node_modules/a',
			'node_modules/alias',
		]);
	});

	it('should accept the extension folder given through its workspace link', async () => {
		dir('node_modules/a');
		const self = link('packages/ext', 'node_modules/ext');
		const folders = await getDependencyFolders(self, [root, self, path.join(root, 'node_modules/a')]);

		assert.deepStrictEqual(folders.map(f => f.prefix), ['', path.join('node_modules', 'a')]);
	});

	it('should package a workspace package that contains the extension folder', async () => {
		const tools = link('packages', 'node_modules/tools');

		assert.deepStrictEqual(await prefixes([root, link('packages/ext', 'node_modules/ext'), tools]), ['', 'node_modules/tools']);
	});

	it('should nest the dependencies of a workspace package inside the extension folder under its link', async () => {
		dir('packages/ext/server/node_modules/a');
		const server = link('packages/ext/server', 'node_modules/server');

		assert.deepStrictEqual(await prefixes([root, link('packages/ext', 'node_modules/ext'), server, path.join(ext, 'server/node_modules/a')]), [
			'',
			'node_modules/server',
			'node_modules/server/node_modules/a',
		]);
	});

	it('should fail when npm does not list the extension in its workspace', async () => {
		await assert.rejects(getDependencyFolders(ext, [root]), /npm did not list the dependencies of the extension/);
	});

	it('should fail when two dependencies would be packaged in the same folder', async () => {
		await assert.rejects(
			getDependencyFolders(ext, [root, link('packages/ext', 'node_modules/ext'), dir('packages/ext/node_modules/a'), dir('node_modules/a')]),
			/would both be packaged in 'node_modules.a'/
		);
	});
});
