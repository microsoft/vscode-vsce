import * as fs from 'fs/promises';
import * as path from 'path';
import { minimatch } from 'minimatch';
import { log } from './util';

export interface IDependencyFolder {
	readonly dir: string;
	/** Where `dir` goes inside the extension folder of the package. */
	readonly prefix: string;
	readonly ignore?: string[];
}

export interface PackageManagerOptions {
	readonly useYarn?: boolean;
	readonly usePnpm?: boolean;
	readonly useBun?: boolean;
}

export type PackageManagerName = 'npm' | 'yarn' | 'pnpm' | 'bun';

export async function exists(file: string): Promise<boolean> {
	const stat = await fs.stat(file).catch((err: NodeJS.ErrnoException) => {
		if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
			throw err;
		}
	});
	return !!stat;
}

export async function findPnpmWorkspace(cwd: string): Promise<string | undefined> {
	for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
		if (await exists(path.join(dir, 'pnpm-workspace.yaml'))) {
			return dir;
		}
		if (path.dirname(dir) === dir || await exists(path.join(dir, '.git'))) {
			return undefined;
		}
	}
}

async function isPnpmProject(cwd: string): Promise<boolean> {
	for (const name of ['pnpm-lock.yaml', 'node_modules/.modules.yaml', 'node_modules/.pnpm']) {
		if (await exists(path.join(cwd, name))) {
			return true;
		}
	}
	const workspace = await findPnpmWorkspace(cwd);
	if (!workspace || workspace === path.resolve(cwd)) {
		return !!workspace;
	}

	const { parse } = await import('yaml');
	const config = parse(await fs.readFile(path.join(workspace, 'pnpm-workspace.yaml'), 'utf8'));
	const patterns: string[] | undefined = config?.packages;
	if (!patterns?.length) {
		return true;
	}
	const relative = path.relative(workspace, cwd).replace(/\\/g, '/');
	const matches = (pattern: string) => minimatch(relative, pattern.replace(/^\.\//, '').replace(/\/$/, ''), { nonegate: true });
	return patterns.some(pattern => !pattern.startsWith('!') && matches(pattern))
		&& !patterns.some(pattern => pattern.startsWith('!') && matches(pattern.slice(1)));
}

export async function getPackageManager(
	cwd: string,
	manifest: { packageManager?: string },
	options: PackageManagerOptions,
	logDetection = true
): Promise<PackageManagerName> {
	if (options.usePnpm && options.useYarn) {
		throw new Error('Cannot use both pnpm and Yarn.');
	}
	if (options.useBun && (options.usePnpm || options.useYarn)) {
		throw new Error(`Cannot use both Bun and ${options.usePnpm ? 'pnpm' : 'Yarn'}.`);
	}
	if (options.useBun) {
		return 'bun';
	}
	if (options.usePnpm) {
		return 'pnpm';
	}
	if (options.useYarn !== undefined) {
		return options.useYarn ? 'yarn' : 'npm';
	}
	if (options.usePnpm !== false && /^pnpm(@|$)/.test(manifest.packageManager ?? '')) {
		return 'pnpm';
	}
	if (options.useBun !== false && /^bun(@|$)/.test(manifest.packageManager ?? '')) {
		return 'bun';
	}
	for (const name of ['yarn.lock', '.yarnrc', '.yarnrc.yaml', '.pnp.cjs', '.yarn']) {
		if (await exists(path.join(cwd, name))) {
			if (logDetection && !process.env['VSCE_TESTS']) {
				log.info(
					`Detected presence of ${name}. Using 'yarn' instead of 'npm' (to override this pass '--no-yarn' on the command line).`
				);
			}
			return 'yarn';
		}
	}
	// Preserve --no-pnpm's npm fallback rather than switching existing pipelines to Bun.
	if (options.usePnpm === false || manifest.packageManager ||
		await exists(path.join(cwd, 'package-lock.json')) || await exists(path.join(cwd, 'npm-shrinkwrap.json'))) {
		return 'npm';
	}
	if (await isPnpmProject(cwd)) {
		return 'pnpm';
	}
	// A stray Bun lockfile must not switch an existing npm, Yarn or pnpm project.
	if (options.useBun !== false && (await exists(path.join(cwd, 'bun.lock')) || await exists(path.join(cwd, 'bun.lockb')))) {
		return 'bun';
	}
	return 'npm';
}
