import * as assert from 'assert';
import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { ZipFile } from 'yazl';
import { pack, read, validateManifestForPackaging } from '../package';
import { normalize } from '../util';
import { verify } from '../verify';
import { runVsce } from './cli';

async function writeVsix(file: string, files: Record<string, string | Buffer | undefined>): Promise<string> {
	const zip = new ZipFile();
	zip.addEmptyDirectory('extension/');
	for (const [name, contents] of Object.entries(files)) {
		if (contents !== undefined) {
			zip.addBuffer(Buffer.from(contents), name, { compress: false });
		}
	}
	zip.end();
	await pipeline(zip.outputStream, fs.createWriteStream(file));
	return file;
}

describe('package and verify', function () {
	this.timeout(30_000);

	let cwd: string;
	let unpacked: string;
	let extension: string;
	let packagePath: string;

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(tmpdir(), 'vsce-parity-'));
		unpacked = path.join(cwd, 'unpacked');
		extension = path.join(unpacked, 'extension');
		packagePath = path.join(cwd, 'packaged.vsix');
		fs.cpSync(path.join(__dirname, 'fixtures', 'verify'), unpacked, { recursive: true });
	});

	afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

	function runPackage(...args: string[]) {
		return runVsce(extension, ['package', '--no-dependencies', '--skip-license', '--allow-missing-repository', '-o', packagePath, ...args]);
	}

	function removeManifestField(field: string) {
		const file = path.join(extension, 'package.json');
		const manifest: Record<string, unknown> = JSON.parse(fs.readFileSync(file, 'utf8'));
		delete manifest[field];
		fs.writeFileSync(file, JSON.stringify(manifest));
	}

	// A failed package command produces no VSIX. Zip the same inputs without running any packaging checks.
	async function verifyFixture() {
		const files: Record<string, Buffer> = {};
		for (const name of fs.readdirSync(unpacked, { recursive: true, encoding: 'utf8' })) {
			const file = path.join(unpacked, name);
			if (fs.statSync(file).isFile()) {
				files[normalize(name)] = fs.readFileSync(file);
			}
		}
		const file = await writeVsix(path.join(cwd, 'fixture.vsix'), files);
		return runVsce(cwd, ['verify', file]);
	}

	function failsWith(reason: RegExp) {
		return (err: { code: number; stdout: string; stderr: string }) => {
			assert.strictEqual(err.code, 1);
			assert.match(err.stderr + err.stdout, reason);
			return true;
		};
	}

	async function expectBothToReject(reason: RegExp, ...args: string[]) {
		await assert.rejects(runPackage(...args), failsWith(reason));
		assert.ok(!fs.existsSync(packagePath));
		await assert.rejects(verifyFixture(), failsWith(reason));
	}

	it('accepts both the hand-written VSIX and the package built from its source', async () => {
		await verifyFixture();
		await runPackage();
		await runVsce(cwd, ['verify', packagePath]);
	});

	it('rejects a missing entry point in both commands', async () => {
		fs.unlinkSync(path.join(extension, 'main.js'));
		await expectBothToReject(/extension\/main\.js/);
	});

	it('rejects a main entry point without the required activation events in both commands', async () => {
		removeManifestField('activationEvents');
		await expectBothToReject(/needs the 'activationEvents' property/);
	});

	it('rejects a platform target on an unsupported engine in both commands', async () => {
		const file = path.join(unpacked, 'extension.vsixmanifest');
		const xml = fs.readFileSync(file, 'utf8').replace('<Identity ', '<Identity TargetPlatform="linux-x64" ');
		fs.writeFileSync(file, xml);
		await expectBothToReject(/VS Code >=1\.61/, '--target', 'linux-x64');
	});

	it('allows local packaging without a publisher but rejects the resulting VSIX for publishing', async () => {
		removeManifestField('publisher');
		await runPackage();
		await assert.rejects(runVsce(cwd, ['verify', packagePath]), failsWith(/Missing extension "publisher"/));
	});
});

describe('verify', function () {
	this.timeout(30_000);

	const manifest = {
		name: 'example',
		publisher: 'test',
		version: '1.2.3',
		engines: { vscode: '^1.80.0' },
		main: './main',
		browser: './web.js',
		activationEvents: ['onStartupFinished'],
		icon: 'icon.png',
		files: ['main.js', 'web.js', 'icon.png'],
	};
	const json = 'extension/package.json';
	const xml = 'extension.vsixmanifest';
	const types = '[Content_Types].xml';
	const original: Record<string, string> = {};
	let cwd: string;
	let packagePath: string;

	before(async () => {
		cwd = fs.mkdtempSync(path.join(tmpdir(), 'vsce-verify-'));
		packagePath = path.join(cwd, 'test extension.vsix');
		fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify(manifest));
		for (const file of manifest.files) {
			fs.writeFileSync(path.join(cwd, file), 'test');
		}
		const { files } = await pack({
			cwd, packagePath, dependencies: false, skipLicense: true, allowMissingRepository: true, target: 'linux-x64',
		});
		for (const file of files) {
			original[file.path] = await read(file);
		}
		fs.unlinkSync(path.join(cwd, 'package.json'));
	});

	after(() => fs.rmSync(cwd, { recursive: true, force: true }));

	function repack(changes: Record<string, string | Buffer | undefined>): Promise<string> {
		return writeVsix(path.join(cwd, 'modified.vsix'), { ...original, ...changes });
	}

	it('verifies a packaged extension with an implicit .js entry point without reading the project', async () => {
		const { stdout } = await runVsce(cwd, ['verify', path.basename(packagePath)]);
		assert.match(stdout, /Verified test extension\.vsix/);
	});

	it('does not invoke npm for an update check in a terminal', async () => {
		fs.writeFileSync(path.join(cwd, 'terminal.cjs'), `
			require('tty').isatty = () => true;
			require('child_process').exec = command => {
				console.error('Unexpected command: ' + command);
				process.exit(2);
			};
		`);
		await runVsce(cwd, ['verify', '-i', packagePath], { NODE_OPTIONS: '--require ./terminal.cjs' });
	});

	it('reports all missing files and exits non-zero with --packagePath', async () => {
		const file = await repack({ [json]: undefined, [xml]: undefined, [types]: undefined, 'package.json': original[json] });
		await assert.rejects(runVsce(cwd, ['verify', '--packagePath', file]), (err: { code: number; stdout: string; stderr: string }) => {
			assert.strictEqual(err.code, 1);
			const output = err.stderr + err.stdout;
			for (const name of [json, xml, types]) {
				assert.ok(output.includes(`Missing required file: ${name}`), output);
			}
			assert.doesNotMatch(output, /Verified/);
			return true;
		});
	});

	it('requires exactly one package', async () => {
		await assert.rejects(runVsce(cwd, ['verify']), /Missing VSIX package path/);
		await assert.rejects(runVsce(cwd, ['verify', packagePath, '-i', packagePath]), /exactly one VSIX/);
		await assert.rejects(runVsce(cwd, ['verify', '-i', 'missing.vsix', '--packagePath', packagePath]), /exactly one VSIX/);
		await assert.rejects(runVsce(cwd, ['verify', packagePath, packagePath]), /too many arguments/);
	});

	it('explains missing and invalid ZIP archives', async () => {
		await assert.rejects(verify(path.join(cwd, 'missing.vsix')), /Cannot read VSIX .*missing\.vsix.*ENOENT/);
		await assert.rejects(verify(path.join(cwd, 'web.js')), /Cannot read VSIX .*web\.js.*ZIP archive/);
	});

	it('rejects a corrupt ZIP central directory without an uncaught error', async () => {
		const data = fs.readFileSync(packagePath);
		const header = data.indexOf(Buffer.from('PK\x01\x02'));
		assert.ok(header >= 0);
		data[header] = 0;
		const file = path.join(cwd, 'corrupt.vsix');
		fs.writeFileSync(file, data);
		await assert.rejects(verify(file), /Cannot read VSIX .*central directory/i);
	});

	it('names the unreadable file if a compressed entry is corrupt', async () => {
		const data = fs.readFileSync(packagePath);
		// The first local header is followed by the entry name, extra fields and deflated data.
		const nameLength = data.readUInt16LE(26);
		const offset = 30 + nameLength + data.readUInt16LE(28);
		const name = data.toString('utf8', 30, 30 + nameLength);
		data[offset] |= 0x06; // Reserved DEFLATE block type.
		const file = path.join(cwd, 'broken-entry.vsix');
		fs.writeFileSync(file, data);
		await assert.rejects(verify(file), (err: Error) => err.message.includes(`Cannot read '${name}'`));
	});

	it('checks the CRC of non-manifest files, even when their size is unchanged', async () => {
		const payload = 'unique extension payload';
		const file = await repack({ 'extension/main.js': payload });
		const data = fs.readFileSync(file);
		const offset = data.indexOf(payload);
		assert.ok(offset >= 0);
		data[offset] ^= 1;
		fs.writeFileSync(file, data);
		await assert.rejects(verify(file), /extension\/main\.js.*CRC-32/);
	});

	it('accepts a multi-chunk binary payload, directory entries, and XML with a BOM and trailing comment', async () => {
		await verify(await repack({
			'extension/icon.png': Buffer.alloc(1024 * 1024, 0xff),
			[xml]: '\uFEFF' + original[xml] + '<!-- end -->',
		}));
	});

	it('rejects case-insensitive duplicate paths before accepting either copy', async () => {
		const file = await repack({ 'extension/Package.json': original[json] });
		await assert.rejects(verify(file), /same case insensitive path[\s\S]*extension\/Package\.json/);
	});

	it('identifies each malformed metadata file in one run', async () => {
		const file = await repack({ [json]: '{', [xml]: '<broken>', [types]: '<broken>' });
		await assert.rejects(verify(file), (err: Error) => {
			for (const name of [json, xml, types]) {
				assert.ok(err.message.includes(`${name}:`), err.message);
			}
			return true;
		});
	});

	for (const suffix of ['<extra/>', '<extra>', 'extra']) {
		it(`rejects trailing ${suffix} after either XML root`, async () => {
			const file = await repack({ [xml]: original[xml] + suffix, [types]: original[types] + suffix });
			await assert.rejects(verify(file), (err: Error) => {
				assert.ok(err.message.includes(`${xml}:`), err.message);
				assert.ok(err.message.includes(`${types}:`), err.message);
				return true;
			});
		});
	}

	it('does not silently replace invalid UTF-8 in metadata', async () => {
		const data = Buffer.from(original[xml]);
		data[data.indexOf('<DisplayName>') + '<DisplayName>'.length] = 0xff;
		await assert.rejects(verify(await repack({ [xml]: data })), /extension\.vsixmanifest: .*utf-8/i);
	});

	for (const [field, value, message] of [
		['version', 'invalid', /Invalid extension "version"/],
		['engines', undefined, /missing field: engines/],
		['engines', { vscode: [manifest.engines.vscode] }, /"engines.vscode".*string/],
		['publisher', undefined, /Missing extension "publisher"/],
		['main', true, /"main".*string/],
		['activationEvents', 'not-an-array', /"activationEvents".*array/],
		['badges', [null], /"badges".*url/],
	] as const) {
		it(`rejects ${value === undefined ? 'missing' : 'invalid'} package.json ${field}`, async () => {
			const file = await repack({ [json]: JSON.stringify({ ...manifest, [field]: value }) });
			await assert.rejects(verify(file), message);
		});
	}

	for (const [contributes, message] of [
		[{ languages: [null] }, /contributes\.languages/],
		[{ languages: [{ id: 'js', aliases: [null] }] }, /languages\[0\]\.aliases/],
		[{ grammars: {} }, /contributes\.grammars/],
		[{ localizations: true }, /contributes\.localizations/],
		[{ localizations: [{ languageId: 'de', translations: [null] }] }, /localizations\[0\]\.translations/],
	] as const) {
		it(`reports invalid ${JSON.stringify(contributes)} in both verification and packaging`, async () => {
			const raw = JSON.stringify({ ...manifest, contributes });
			assert.throws(() => validateManifestForPackaging(JSON.parse(raw)), message);
			await assert.rejects(verify(await repack({ [json]: raw })), message);
		});
	}

	it('checks declared entry points and the icon against the packaged files', async () => {
		const file = await repack({ 'extension/main.js': undefined, 'extension/web.js': undefined, 'extension/icon.png': undefined });
		await assert.rejects(verify(file), /entry point 'extension\/main'[\s\S]*entry point 'extension\/web.js'[\s\S]*Icon 'extension\/icon.png'/);
	});

	for (const [field, from, to, message] of [
		['root', 'PackageManifest', 'Other', /PackageManifest/],
		['identity', '<Identity ', '<Missing ', /Metadata\/Identity/],
		['description', 'Description', 'Other', /Metadata\/Description/],
		['extension name', 'Id="example"', 'Id="other"', /Identity Id 'other'.*example/],
		['version', 'Version="1.2.3"', 'Version="1.0.0"', /Identity Version '1.0.0'.*1.2.3/],
		['publisher', 'Publisher="test"', 'Publisher="other"', /Identity Publisher 'other'.*test/],
		['duplicate attributes', 'Publisher="test"', 'Publisher="test" Publisher="other"', /Publisher.*redefined/i],
		['platform', 'linux-x64', 'unknown', /'unknown' is not a valid VS Code target/],
		['engine', '^1.80.0', '^1.81.0', /does not match engines.vscode/],
		['missing property id', '<Properties>', '<Properties><Property/>', /Id attribute on Property/],
		['missing property value', '<Properties>', '<Properties><Property Id="Extra"/>', /Extra.*Value/],
		['installation target', 'Id="Microsoft.VisualStudio.Code"', 'Id="Other"', /InstallationTarget/],
		['icon path', '<Icon>extension/icon.png', '<Icon>missing.png', /Metadata\/Icon.*missing.png/],
		['duplicate icon', '</Metadata>', '<Icon>missing.png</Icon></Metadata>', /at most one Metadata\/Icon/],
		['duplicate license', '</Metadata>', '<License>extension/main.js</License><License>missing</License></Metadata>', /at most one Metadata\/License/],
		['package.json asset', `Path="${json}"`, 'Path="other.json"', /Manifest.*extension\/package\.json/],
		['missing asset', 'Path="extension/icon.png"', 'Path="missing.png"', /missing file 'missing.png'/],
	] as const) {
		it(`checks ${field} in the VSIX manifest`, async () => {
			const file = await repack({ [xml]: original[xml].replaceAll(from, to) });
			await assert.rejects(verify(file), message);
		});
	}

	for (const [feature, tooOld, supported, message] of [
		['target', '^1.60.0', '^1.61.0', /VS Code >=1\.61/],
		['pre-release', '^1.62.0', '^1.63.0', /VS Code >=1\.63/],
	] as const) {
		it(`enforces the packaging engine boundary for ${feature}`, async () => {
			const metadata = feature === 'target' ? original[xml] : original[xml]
				.replace('TargetPlatform="linux-x64"', '')
				.replace('<Properties>', '<Properties><Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true"/>');
			const check = async (vscode: string) => verify(await repack({
				[json]: JSON.stringify({ ...manifest, engines: { vscode } }),
				[xml]: metadata.replace(manifest.engines.vscode, vscode),
			}));
			await assert.rejects(check(tooOld), message);
			await check(supported);
		});
	}

	it('requires content types for both manifests and accepts per-file overrides', async () => {
		const withoutJson = original[types].replace('Extension=".json"', 'Extension=".other"');
		await assert.rejects(verify(await repack({ [types]: withoutJson })), /Missing content type for 'extension\/package.json'/);
		const withOverride = withoutJson.replace('</Types>', '<Override PartName="/extension/package.json" ContentType="application/json"/></Types>');
		await verify(await repack({ [types]: withOverride }));
	});
});
