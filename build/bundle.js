const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { minifySync } = require('oxc-minify');

const root = path.resolve(__dirname, '..');
const outdir = path.join(root, 'out');
const bundledFiles = new Set(['main.js', 'api.js', 'core.js', 'vsce.d.ts']);
// Some ESM dependencies use import.meta.url. CommonJS output has no import.meta,
// so point it at the bundle file, which is what require() resolves from.
const importMetaUrl = '__vsceImportMetaUrl';

async function main() {
	await esbuild.build({
		absWorkingDir: root,
		stdin: {
			contents: "const main = require('./src/main'); const api = require('./src/api'); module.exports = { main, api };",
			resolveDir: root,
			loader: 'js',
		},
		outfile: 'out/core.js',
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node22',
		sourcemap: false,
		external: ['@napi-rs/keyring', '@napi-rs/keyring/*', '@vscode/vsce-sign'],
		// The UMD build passes its own require() into a factory, which leaves
		// dynamic relative requires that a bundle cannot resolve.
		alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
		define: { 'import.meta.url': importMetaUrl },
		banner: { js: `var ${importMetaUrl} = require('url').pathToFileURL(__filename).href;` },
		logLevel: 'info',
	});

	// Minify the shared bundle with Oxc. Oxc does not bundle modules, so esbuild
	// still resolves and joins them; Oxc handles compression and mangling.
	const file = path.join(outdir, 'core.js');
	const result = minifySync('core.js', fs.readFileSync(file, 'utf8'), {
		compress: { target: 'node22' },
		mangle: { toplevel: true, reserved: ['exports', 'module'] },
		codegen: { removeWhitespace: true, legalComments: 'none' },
		sourcemap: false,
	});
	if (result.errors.length > 0) {
		throw new Error(`Oxc minify failed for ${file}: ${result.errors.map(err => err.message).join('; ')}`);
	}
	fs.writeFileSync(file, `${result.code}\n`);

	// Keep both published entry points thin and share all code in core.js.
	fs.writeFileSync(path.join(outdir, 'main.js'), "module.exports = require('./core.js').main;\n");
	fs.writeFileSync(path.join(outdir, 'api.js'), "module.exports = require('./core.js').api;\n");

	// tsc also emits one file per source module. Remove those files so the
	// published package ships only the bundled entry points and type declarations.
	const removeExtraFiles = dir => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				removeExtraFiles(full);
				if (fs.readdirSync(full).length === 0) {
					fs.rmdirSync(full);
				}
			} else if (/(\.js|\.js\.map|\.d\.ts)$/.test(entry.name) &&
				!bundledFiles.has(path.relative(outdir, full).split(path.sep).join('/'))) {
				fs.unlinkSync(full);
			}
		}
	};
	removeExtraFiles(outdir);
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
