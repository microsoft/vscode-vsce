import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as assert from 'assert';
import * as yazl from 'yazl';
import { verifyPackage, verifyPackageFile } from '../verify';

type Files = Record<string, string>;

const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>
`;

function vsixManifest(identity = 'Id="demo" Version="1.0.0" Publisher="acme"', assets = ''): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
<Metadata><Identity Language="en-US" ${identity}/><DisplayName>demo</DisplayName><Description xml:space="preserve"></Description></Metadata>
<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
<Dependencies/>
<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>${assets}</Assets>
</PackageManifest>`;
}

function packageJson(extra: object = {}): string {
	return JSON.stringify({
		name: 'demo',
		publisher: 'acme',
		version: '1.0.0',
		engines: { vscode: '^1.84.0' },
		main: './out/extension',
		activationEvents: ['onStartupFinished'],
		...extra,
	});
}

function validFiles(): Files {
	return {
		'[Content_Types].xml': contentTypes,
		'extension.vsixmanifest': vsixManifest(),
		'extension/package.json': packageJson(),
		'extension/out/extension.js': 'exports.activate = () => {};',
	};
}

describe('verifyPackageFile', () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsce-verify-'));
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function makeVsix(files: Files): Promise<string> {
		const out = path.join(dir, 'test.vsix');
		const zip = new yazl.ZipFile();
		for (const [name, contents] of Object.entries(files)) {
			zip.addBuffer(Buffer.from(contents), name);
		}
		zip.end();
		await new Promise<void>((c, e) =>
			zip.outputStream.pipe(fs.createWriteStream(out)).once('finish', c).once('error', e)
		);
		return out;
	}

	it('reports no problems for a well formed package', async () => {
		assert.deepStrictEqual(await verifyPackageFile(await makeVsix(validFiles())), []);
	});

	it('accepts an extensionless entrypoint backed by .mjs', async () => {
		const files = validFiles();
		delete files['extension/out/extension.js'];
		files['extension/out/extension.mjs'] = 'export const activate = () => {};';
		files['[Content_Types].xml'] = contentTypes.replace('</Types>', '<Default Extension=".mjs" ContentType="text/javascript"/></Types>');
		assert.deepStrictEqual(await verifyPackageFile(await makeVsix(files)), []);
	});

	it('rejects a file that is not a zip archive', async () => {
		const bogus = path.join(dir, 'bogus.vsix');
		fs.writeFileSync(bogus, 'not a zip');
		const problems = await verifyPackageFile(bogus);
		assert.strictEqual(problems.length, 1);
		assert.ok(/not a valid VSIX/.test(problems[0]), problems[0]);
	});

	it('reports every missing required file', async () => {
		const problems = await verifyPackageFile(await makeVsix({ 'readme.md': '# hi' }));
		assert.ok(problems.some(p => p.includes("'[Content_Types].xml' is missing")));
		assert.ok(problems.some(p => p.includes("'extension.vsixmanifest' is missing")));
		assert.ok(problems.some(p => p.includes("'extension/package.json' is missing")));
	});

	it('reports a file extension with no content type', async () => {
		const files = validFiles();
		files['extension/media/logo.png'] = 'png';
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.deepStrictEqual(problems, ["'[Content_Types].xml' has no content type for the '.png' extension."]);
	});

	it('reports an asset that is declared but not packaged', async () => {
		const files = validFiles();
		files['extension.vsixmanifest'] = vsixManifest(
			undefined,
			'<Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/icon.png" Addressable="true"/>'
		);
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.strictEqual(problems.length, 1);
		assert.ok(problems[0].includes("'extension/icon.png'"), problems[0]);
	});

	it('reports an identity that does not match package.json', async () => {
		const files = validFiles();
		files['extension.vsixmanifest'] = vsixManifest('Id="other" Version="2.0.0" Publisher="acme"');
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.strictEqual(problems.length, 2);
		assert.ok(problems.some(p => p.startsWith("The name in 'extension/package.json' ('demo')")));
		assert.ok(problems.some(p => p.startsWith("The version in 'extension/package.json' ('1.0.0')")));
	});

	it('reports a missing identity attribute', async () => {
		const files = validFiles();
		files['extension.vsixmanifest'] = vsixManifest('Id="demo" Version="1.0.0"');
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.deepStrictEqual(problems, ["'extension.vsixmanifest' Identity is missing the 'Publisher' attribute."]);
	});

	it('reports an entrypoint that is not packaged', async () => {
		const files = validFiles();
		files['extension/package.json'] = packageJson({ main: './out/missing.js', browser: './web/missing.js' });
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.deepStrictEqual(problems, [
			"The 'main' entrypoint './out/missing.js' is not in the package.",
			"The 'browser' entrypoint './web/missing.js' is not in the package.",
		]);
	});

	it('reports package.json that is not valid JSON', async () => {
		const files = validFiles();
		files['extension/package.json'] = '{ nope';
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.strictEqual(problems.length, 1);
		assert.ok(problems[0].startsWith("'extension/package.json' is not valid JSON"), problems[0]);
	});

	it('reports a manifest that fails packaging validation', async () => {
		const files = validFiles();
		files['extension/package.json'] = packageJson({ engines: {} });
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.strictEqual(problems.length, 1);
		assert.ok(problems[0].startsWith("'extension/package.json' is invalid"), problems[0]);
	});

	it('reports vsixmanifest that is not valid XML', async () => {
		const files = validFiles();
		files['extension.vsixmanifest'] = '<PackageManifest><oops';
		const problems = await verifyPackageFile(await makeVsix(files));
		assert.ok(problems.some(p => p.startsWith("'extension.vsixmanifest' is not valid XML")), problems.join('\n'));
	});

	it('verifyPackage resolves for a valid package and rejects with all problems otherwise', async () => {
		await verifyPackage(await makeVsix(validFiles()));

		const files = validFiles();
		files['extension/package.json'] = packageJson({ main: './out/missing.js' });
		files['extension/media/logo.png'] = 'png';
		await assert.rejects(
			async () => verifyPackage(await makeVsix(files)),
			(err: Error) => /Found 2 problems/.test(err.message) && /\.png/.test(err.message) && /missing\.js/.test(err.message)
		);
	});
});
