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

import * as os from 'os';
import { detectPnpm, findExecutable, getPnpmCommand, getPnpmDependencyPaths, pnpmListArgs, quoteWindowsShellArgument, runCommand, toSpawnCommand } from '../npm';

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
