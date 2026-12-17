import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

// Only the child CLI sees this executable; no global installation or network needed.
export function fakePackageManager(directory: string, manager: 'pnpm' | 'bun', script: string): NodeJS.ProcessEnv {
	const bin = path.join(directory, `${manager}-bin`);
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, `${manager}.cjs`), script);
	fs.writeFileSync(path.join(bin, manager), `#!/bin/sh\nnode "$(dirname "$0")/${manager}.cjs" "$@"\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(bin, `${manager}.cmd`), `@node "%~dp0${manager}.cjs" %*\r\n`);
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
