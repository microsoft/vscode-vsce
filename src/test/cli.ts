import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

// Only the child CLI sees this executable; no global pnpm or network needed in CI.
export function fakePnpm(directory: string, script: string): NodeJS.ProcessEnv {
	const bin = path.join(directory, 'bin');
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, 'pnpm.cjs'), script);
	fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\nnode "$(dirname "$0")/pnpm.cjs" "$@"\n', { mode: 0o755 });
	fs.writeFileSync(path.join(bin, 'pnpm.cmd'), '@node "%~dp0pnpm.cjs" %*\r\n');
	return { PATH: bin + path.delimiter + process.env.PATH };
}

// CI runs tests straight from TypeScript without building the CLI first.
export function runVsce(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
	const main = path.join(__dirname, '..', 'main');
	return promisify(execFile)(process.execPath, [
		'-r', require.resolve('ts-node/register'),
		'-e', `require(${JSON.stringify(main)})(['node', 'vsce', ...process.argv.slice(1)])`,
		...args,
	], {
		cwd,
		encoding: 'utf8',
		env: {
			...process.env,
			TS_NODE_PROJECT: path.join(__dirname, '..', '..', 'tsconfig.json'),
			TS_NODE_TRANSPILE_ONLY: 'true',
			...env,
		},
	});
}
