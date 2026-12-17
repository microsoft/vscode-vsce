import * as assert from 'assert';
import { randomBytes } from 'crypto';
import { once } from 'events';
// The module object itself rather than an import * copy, so tests can replace fs.createReadStream.
import fs = require('fs');
import { createServer, IncomingMessage, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { GalleryApi } from 'azure-devops-node-api/GalleryApi';
import { getBasicHandler } from 'azure-devops-node-api/WebApi';
import { ManifestPublish } from '../manifest';
import { pack } from '../package';
import { publish, publishToGallery } from '../publish';
import { readZip } from '../zip';
import { fakePackageManager, runVsce } from './cli';
import * as util from '../util';

describe('publish', function () {
	this.timeout(60_000);

	const galleryDescriptor = Object.getOwnPropertyDescriptor(util, 'getGalleryAPI')!;
	const originalInfo = util.log.info;
	const originalDone = util.log.done;
	let dir: string;
	let packagePath: string;
	let sigzipPath: string;
	let done: string[];

	before(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsce-publish-'));
		packagePath = path.join(dir, 'uuid.vsix');
		sigzipPath = path.join(dir, 'uuid.sigzip');
		fs.writeFileSync(sigzipPath, 'signature');
		await pack({ cwd: path.join(__dirname, 'fixtures', 'uuid'), packagePath });
	});

	after(() => fs.rmSync(dir, { recursive: true, force: true }));

	beforeEach(() => {
		done = [];
		util.log.info = () => undefined;
		util.log.done = message => done.push(message);
	});

	afterEach(() => {
		util.log.info = originalInfo;
		util.log.done = originalDone;
		Object.defineProperty(util, 'getGalleryAPI', galleryDescriptor);
	});

	// typed-rest-client resolves an HTTP 404 to a null result instead of rejecting.
	function useGallery(existing: boolean, uploadResult: unknown) {
		const upload = async () => uploadResult;
		const api = {
			getExtension: async () => (existing ? { versions: [{ version: '1.0.0' }] } : null),
			createExtension: upload,
			updateExtension: upload,
			publishExtensionWithPublisherSignature: upload,
		};
		Object.defineProperty(util, 'getGalleryAPI', { ...galleryDescriptor, value: async () => api });
	}

	for (const existing of [false, true]) {
		for (const signed of [false, true]) {
			const scenario = `${existing ? 'updating' : 'creating'} ${signed ? 'a signed' : 'an'} extension`;
			const options = () => ({ packagePath: [packagePath], sigzipPath: signed ? [sigzipPath] : undefined, pat: 'pat' });

			it(`fails when the Marketplace rejects ${scenario} with 404`, async () => {
				useGallery(existing, null);
				await assert.rejects(publish(options()), /Failed to publish joaomoreno\.uuid v100\.0\.0/);
				assert.deepStrictEqual(done, []);
			});

			it(`reports success when the Marketplace accepts ${scenario}`, async () => {
				useGallery(existing, { extensionName: 'uuid' });
				await publish(options());
				assert.deepStrictEqual(done, ['Published joaomoreno.uuid v100.0.0.']);
			});
		}
	}
});

/**
 * How the fake Marketplace answers one request.
 * - `ok`: answer like the Marketplace would
 * - `hang`: read the request and never answer, so the client's socket times out; uploads are not stored
 * - `accept-and-hang`: store the upload and never answer
 * - `accept-hidden-and-hang`: store the upload without showing it in lookups until a conflicting upload, and never answer
 * - `reset`: drop the connection (uploads: after the first chunk of the body)
 * - a number: answer with that HTTP status
 */
type Behavior = 'ok' | 'hang' | 'accept-and-hang' | 'accept-hidden-and-hang' | 'reset' | number;
type RequestKind = 'lookup' | 'update' | 'create' | 'signed';

interface Version {
	readonly version: string;
	readonly targetPlatform?: string;
}

interface RecordedRequest {
	readonly kind: RequestKind;
	readonly path: string;
	readonly authorization?: string;
	body: Buffer;
	status?: number;
}

const LOCATIONS = {
	value: [
		['e11ea35a-16fe-4b80-ab11-c4cab88a0966', '_apis/gallery/publishers/{publisherName}/extensions/{extensionName}'],
		['a41192c8-9525-4b58-bc86-179fa549d80d', '_apis/gallery/extensions'],
		['e11ea35a-16fe-4b80-ab11-c4cab88a0969', '_apis/gallery/publishers/{publisherName}/extensions/{extensionName}/publishWithPublisherSignature'],
	].map(([id, routeTemplate]) => ({
		id,
		area: 'gallery',
		resourceName: 'extensions',
		routeTemplate,
		resourceVersion: 2,
		minVersion: '1.0',
		maxVersion: '7.2',
		releasedVersion: '0.0',
	})),
};

const STATUS_MESSAGES: Record<number, string> = {
	400: 'The extension manifest is invalid.',
	401: 'Access Denied: The Personal Access Token used has expired.',
	403: 'Access Denied: the token does not have the Marketplace (publish) scope.',
	408: 'Request Timeout',
	409: 'Another version of this extension is being processed.',
	429: 'Too Many Requests',
	500: 'Internal Server Error',
	502: 'Bad Gateway',
	503: 'Service Unavailable',
	504: 'Gateway Timeout',
};

/** A local stand-in for the Marketplace Gallery REST API used by `vsce publish`. */
class FakeMarketplace {
	discoveryRequests = 0;
	readonly requests: RecordedRequest[] = [];
	readonly lookupBehaviors: Behavior[] = [];
	readonly uploadBehaviors: Behavior[] = [];
	/** Whether the extension exists before anything is uploaded. */
	extensionExists = true;
	readonly published: (Version & { visible: boolean })[] = [{ version: '0.9.0', visible: true }];
	/** Whether lookups return universal versions with `targetPlatform: null` rather than without it. */
	nullTargets = false;
	/** The version and platform of the package that uploads carry. */
	uploading: Version = { version: '1.0.0' };
	url = '';

	private readonly server = createServer((req, res) => void this.handle(req, res));

	async start(): Promise<void> {
		this.server.listen(0, '127.0.0.1');
		await once(this.server, 'listening');
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	async stop(): Promise<void> {
		this.server.closeAllConnections();
		this.server.close();
		await once(this.server, 'close');
	}

	ofKind(...kinds: RequestKind[]): RecordedRequest[] {
		return this.requests.filter(r => kinds.includes(r.kind));
	}

	get uploads(): RecordedRequest[] {
		return this.ofKind('update', 'create', 'signed');
	}

	get lookups(): RecordedRequest[] {
		return this.ofKind('lookup');
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url!, 'http://localhost');

		if (req.method === 'OPTIONS') {
			this.discoveryRequests++;
			return reply(res, 200, LOCATIONS);
		}

		const kind: RequestKind =
			req.method === 'GET'
				? 'lookup'
				: url.pathname.endsWith('/publishWithPublisherSignature')
					? 'signed'
					: req.method === 'POST'
						? 'create'
						: 'update';
		const behavior = (kind === 'lookup' ? this.lookupBehaviors : this.uploadBehaviors).shift() ?? 'ok';
		const record: RecordedRequest = { kind, path: url.pathname, authorization: req.headers.authorization, body: Buffer.alloc(0) };
		this.requests.push(record);

		const send = (status: number, body: unknown) => {
			record.status = status;
			reply(res, status, body);
		};

		if (behavior === 'reset') {
			if (kind === 'lookup') {
				req.socket.destroy();
			} else {
				req.once('data', (chunk: Buffer) => {
					record.body = chunk;
					req.socket.destroy();
				});
			}
			return;
		}

		record.body = await readBody(req);

		if (behavior === 'hang') {
			return;
		}

		if (typeof behavior === 'number') {
			return send(behavior, { message: STATUS_MESSAGES[behavior] ?? `HTTP ${behavior}` });
		}

		if (kind === 'lookup') {
			const versions = this.published
				.filter(p => p.visible)
				.map(({ version, targetPlatform }) => ({ version, targetPlatform: targetPlatform ?? (this.nullTargets ? null : undefined) }));
			if (!this.extensionExists && versions.length === 0) {
				return send(404, { message: 'Extension pub.ext does not exist.' });
			}
			return send(200, { extensionName: 'ext', publisher: { publisherName: 'pub' }, versions });
		}

		const { version, targetPlatform } = this.uploading;
		const existing = this.published.find(p => p.version === version && p.targetPlatform === targetPlatform);
		if (existing) {
			// The earlier upload has finished processing by now.
			existing.visible = true;
			return send(409, { message: `Version ${version} already exists for this extension.` });
		}

		this.published.push({ version, targetPlatform, visible: behavior !== 'accept-hidden-and-hang' });

		if (behavior === 'ok') {
			send(200, { extensionName: 'ext', publisher: { publisherName: 'pub' } });
		}
	}
}

function reply(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { 'Content-Type': 'application/json' });
	res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

function captureLogs(): { messages: string[]; restore(): void } {
	const original = { ...util.log };
	const messages: string[] = [];
	for (const type of ['done', 'info', 'warn', 'error'] as const) {
		util.log[type] = (msg: any) => messages.push(`${type}: ${msg}`);
	}
	return { messages, restore: () => Object.assign(util.log, original) };
}

/** Records every package stream that publishing opens, to check each attempt reads a fresh one and closes it. */
function trackReadStreams(): { streams: fs.ReadStream[]; restore(): void } {
	const original = fs.createReadStream;
	const streams: fs.ReadStream[] = [];
	(fs as any).createReadStream = (...args: Parameters<typeof fs.createReadStream>) => {
		const stream = original(...args);
		streams.push(stream);
		return stream;
	};
	return { streams, restore: () => ((fs as any).createReadStream = original) };
}

function assertClosed(streams: fs.ReadStream[]): void {
	assert.deepStrictEqual(
		streams.map(s => s.closed),
		streams.map(() => true),
		'every package stream is closed'
	);
}

const SOCKET_TIMEOUT_MS = 250;
const NO_DELAYS = [0, 0, 0];

describe('publishToGallery against a fake Marketplace', function () {
	this.timeout(15_000);

	let directory: string;
	let vsixPath: string;
	let sigzipPath: string;
	let vsix: Buffer;
	let sigzip: Buffer;
	let marketplace: FakeMarketplace;
	let logs: ReturnType<typeof captureLogs>;

	before(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vsce-publish-retry-'));
		vsixPath = path.join(directory, 'pub.ext-1.0.0.vsix');
		sigzipPath = path.join(directory, 'pub.ext-1.0.0.sigzip');
		vsix = randomBytes(300 * 1024);
		sigzip = randomBytes(2 * 1024);
		fs.writeFileSync(vsixPath, vsix);
		fs.writeFileSync(sigzipPath, sigzip);
	});

	// On Windows this also fails if a package stream was left open.
	after(() => fs.rmSync(directory, { recursive: true }));

	beforeEach(async () => {
		marketplace = new FakeMarketplace();
		await marketplace.start();
		logs = captureLogs();
	});

	afterEach(async () => {
		logs.restore();
		await marketplace.stop();
	});

	function publish(options: { target?: string; signed?: boolean; skipDuplicate?: boolean; packagePath?: string } = {}) {
		const manifest = { publisher: 'pub', name: 'ext', version: '1.0.0', engines: { vscode: '*' } } as ManifestPublish;
		marketplace.uploading = { version: manifest.version, targetPlatform: options.target };
		const api = new GalleryApi(marketplace.url, [getBasicHandler('OAuth', 'fake-token')], { socketTimeout: SOCKET_TIMEOUT_MS });
		return publishToGallery(
			api,
			options.packagePath ?? vsixPath,
			options.signed ? sigzipPath : undefined,
			manifest,
			{ target: options.target, skipDuplicate: options.skipDuplicate },
			NO_DELAYS
		);
	}

	const published = (target?: string) =>
		marketplace.published.some(p => p.version === '1.0.0' && p.targetPlatform === target);
	const acceptedEarlier = (description = 'pub.ext v1.0.0') =>
		logs.messages.includes(`info: An earlier attempt to publish '${description}' was accepted by the Marketplace.`);

	it('verifies a pre-release VSIX locally and only contacts the Marketplace when publishing the same bytes', async () => {
		const cwd = fs.mkdtempSync(path.join(directory, 'verify-'));
		const env = { VSCE_MARKETPLACE_URL: marketplace.url, VSCE_STORE: 'file', VSCE_PAT: '' };
		const file = path.join(cwd, 'web extension.vsix');
		fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
			name: 'ext', publisher: 'pub', version: '1.0.0', engines: { vscode: '^1.80.0' },
			displayName: '%title%', browser: './web', files: ['web.js', 'package.nls.json'],
			contributes: { commands: [{ command: 'ext.run', title: 'Run' }] },
			scripts: { 'vscode:prepublish': 'exit 1' },
		}));
		fs.writeFileSync(path.join(cwd, 'package.nls.json'), JSON.stringify({ title: 'A & B <Preview>' }));
		fs.writeFileSync(path.join(cwd, 'web.js'), 'throw new Error("Do not run extension code");');
		await pack({
			cwd, packagePath: file, target: 'web', preRelease: true, dependencies: false,
			allowMissingRepository: true, skipLicense: true,
		});
		const original = fs.readFileSync(file);
		const before = fs.readdirSync(cwd);

		await runVsce(cwd, ['verify', '-i', file], env);
		await assert.rejects(runVsce(cwd, ['verify', vsixPath], env), (err: { stdout: string; stderr: string }) =>
			/Cannot read VSIX/.test(err.stderr + err.stdout)
		);
		assert.strictEqual(marketplace.discoveryRequests, 0);
		assert.strictEqual(marketplace.requests.length, 0);
		assert.deepStrictEqual(fs.readdirSync(cwd), before);
		assert.deepStrictEqual(fs.readFileSync(file), original);

		marketplace.uploading = { version: '1.0.0', targetPlatform: 'web' };
		await runVsce(cwd, ['publish', '-i', file, '--pre-release', '--pat', 'fake-token'], env);
		assert.deepStrictEqual(marketplace.requests.map(request => request.kind), ['lookup', 'update']);
		assert.deepStrictEqual(marketplace.uploads[0].body, original);
	});

	for (const manager of ['pnpm', 'bun'] as const) {
		it(`publishes a ${manager} extension from source and runs ${manager} prepublish even for a bundled extension`, () =>
			publishFromSource(manager));
	}

	async function publishFromSource(manager: 'pnpm' | 'bun') {
		const cwd = path.join(directory, `${manager} project`);
		fs.mkdirSync(cwd);
		const tools = fakePackageManager(directory, manager, `
			require('assert').deepStrictEqual(process.argv.slice(2), ['run', 'vscode:prepublish']);
			require('fs').appendFileSync('extension.js', 'built\\n');
		`);
		fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
			name: 'ext', publisher: 'pub', version: '1.0.0', engines: { vscode: '*' },
			main: './extension.js', activationEvents: [], repository: 'https://github.com/example/ext',
			scripts: { 'vscode:prepublish': 'exit 1' }, dependencies: { library: '1.0.0' },
		}));
		const lockfile = manager === 'pnpm' ? 'pnpm-lock.yaml' : 'bun.lock';
		fs.writeFileSync(path.join(cwd, lockfile), '');
		fs.writeFileSync(path.join(cwd, '.vscodeignore'), '');
		const modules = path.join(cwd, 'node_modules');
		const library = path.join(modules, `.${manager}`, 'library@1.0.0', 'node_modules', 'library');
		fs.mkdirSync(library, { recursive: true });
		fs.writeFileSync(path.join(library, 'package.json'), '{"name":"library","version":"1.0.0"}');
		fs.symlinkSync(library, path.join(modules, 'library'), 'junction');

		const env = {
			...tools,
			VSCE_MARKETPLACE_URL: marketplace.url,
			VSCE_STORE: 'file',
		};
		marketplace.extensionExists = false;
		marketplace.published.length = 0;
		for (const bundled of [false, true]) {
			if (bundled) {
				fs.unlinkSync(path.join(cwd, lockfile));
			}
			const args = bundled ? [`--${manager}`, '--no-dependencies', '--target', 'linux-x64'] : [];
			marketplace.uploading = { version: '1.0.0', targetPlatform: bundled ? 'linux-x64' : undefined };
			await runVsce(cwd, ['publish', '--pat', 'fake-token', '--skip-license', ...args], env);
			const upload = marketplace.uploads.at(-1)!;
			assert.strictEqual(upload.kind, bundled ? 'update' : 'create');
			const file = path.join(directory, 'uploaded.vsix');
			fs.writeFileSync(file, upload.body);
			const entries = await readZip(file, name => name.startsWith('extension/'));
			assert.strictEqual(entries.get('extension/extension.js')?.toString(), 'built\n'.repeat(bundled ? 2 : 1));
			assert.strictEqual(entries.has('extension/node_modules/library/package.json'), !bundled);
			assert.ok(![...entries.keys()].some(name => name.includes(`.${manager}`) || name.endsWith(lockfile)));
		}
	}

	it('does not contact the Marketplace if Bun prepublish or dependency collection fails', async () => {
		const cwd = path.join(directory, 'incomplete');
		fs.mkdirSync(cwd);
		const manifest = {
			name: 'ext', publisher: 'pub', version: '1.0.0', engines: { vscode: '*' },
			repository: 'https://github.com/example/ext', packageManager: 'bun@1.3.0',
			scripts: { 'vscode:prepublish': 'exit 1' }, dependencies: { missing: '*' },
		};
		const file = path.join(cwd, 'package.json');
		fs.writeFileSync(file, JSON.stringify(manifest));
		const env = {
			...fakePackageManager(cwd, 'bun', `process.exit(42);`),
			VSCE_MARKETPLACE_URL: marketplace.url,
			VSCE_STORE: 'file',
		};
		const args = ['publish', '--pat', 'fake-token', '--skip-license'];
		await assert.rejects(runVsce(cwd, [...args, '--no-dependencies'], env), (err: { stdout: string; stderr: string }) =>
			/bun failed with exit code 42/.test(err.stdout + err.stderr));
		fs.writeFileSync(file, JSON.stringify({ ...manifest, scripts: {} }));
		await assert.rejects(runVsce(cwd, args, env), (err: { stdout: string; stderr: string }) =>
			/Missing dependency 'missing'.*bun install/.test(err.stdout + err.stderr));
		assert.deepStrictEqual(marketplace.requests, []);
	});

	describe('updating an existing extension', () => {
		it('uploads the whole package once', async () => {
			await publish();

			assert.deepStrictEqual(
				marketplace.requests.map(r => [r.kind, r.path]),
				[
					['lookup', '/_apis/gallery/publishers/pub/extensions/ext'],
					['update', '/_apis/gallery/publishers/pub/extensions/ext'],
				]
			);
			assert.ok(marketplace.uploads[0].body.equals(vsix));
			assert.strictEqual(marketplace.uploads[0].authorization, `Basic ${Buffer.from('OAuth:fake-token').toString('base64')}`);
			assert.ok(logs.messages.includes('done: Published pub.ext v1.0.0.'));
			assert.ok(!logs.messages.some(m => m.startsWith('warn:')));
		});

		for (const failure of [408, 429, 502, 503, 504, 'reset', 'hang'] as const) {
			it(`uploads the whole package again after a transient failure (${failure})`, async () => {
				marketplace.uploadBehaviors.push(failure);

				await publish();

				assert.strictEqual(marketplace.uploads.length, 2);
				assert.ok(marketplace.uploads[1].body.equals(vsix), 'the retry sends the whole package');
				assert.ok(published());
				assert.ok(logs.messages.some(m => m.startsWith(`warn: Publishing 'pub.ext v1.0.0' failed:`)));
				assert.ok(logs.messages.includes('done: Published pub.ext v1.0.0.'));
			});
		}

		it('does not upload again when a timed out upload was accepted (#1303)', async () => {
			marketplace.uploadBehaviors.push('accept-and-hang');

			await publish();

			assert.deepStrictEqual(
				marketplace.requests.map(r => r.kind),
				['lookup', 'update', 'lookup']
			);
			assert.ok(acceptedEarlier());
			assert.ok(logs.messages.includes('done: Published pub.ext v1.0.0.'));
		});

		it('treats a conflict on a retry as success when the Marketplace then has the version', async () => {
			marketplace.uploadBehaviors.push('accept-hidden-and-hang');

			await publish();

			assert.deepStrictEqual(
				marketplace.uploads.map(r => r.status),
				[undefined, 409]
			);
			assert.ok(acceptedEarlier());
			assert.ok(logs.messages.includes('done: Published pub.ext v1.0.0.'));
		});

		it('gives up after four uploads when the Marketplace keeps failing', async () => {
			marketplace.uploadBehaviors.push(503, 503, 503, 503);

			await assert.rejects(publish(), /Service Unavailable/);

			assert.strictEqual(marketplace.uploads.length, 4);
			assert.ok(!logs.messages.some(m => m.startsWith('done:')));
		});

		it('gives up after four uploads when every upload times out', async () => {
			marketplace.uploadBehaviors.push('hang', 'hang', 'hang', 'hang');

			await assert.rejects(publish(), /Request timeout: \/_apis\/gallery\/publishers\/pub\/extensions\/ext/);

			assert.strictEqual(marketplace.uploads.length, 4);
			assert.strictEqual(marketplace.lookups.length, 5, 'checks before every retry and after the last attempt');
		});

		it('reports success when the last upload was accepted but timed out', async () => {
			marketplace.uploadBehaviors.push(503, 503, 503, 'accept-and-hang');

			await publish();

			assert.strictEqual(marketplace.uploads.length, 4);
			assert.ok(acceptedEarlier());
			assert.ok(logs.messages.includes('done: Published pub.ext v1.0.0.'));
		});

		it('does not report success for a conflict on a retry that the Marketplace does not confirm', async () => {
			marketplace.uploadBehaviors.push(503, 409);

			await assert.rejects(publish(), /Another version of this extension is being processed/);

			assert.strictEqual(marketplace.uploads.length, 2);
			assert.ok(!acceptedEarlier());
			assert.ok(!published());
		});

		it('does not skip an unconfirmed conflict on a retry with --skip-duplicate', async () => {
			marketplace.uploadBehaviors.push(503, 409);

			await assert.rejects(publish({ skipDuplicate: true }), /Another version of this extension is being processed/);

			assert.ok(!logs.messages.some(m => m.startsWith('done:')));
		});

		it('does not upload again after a conflict on a retry when the check after it fails', async () => {
			marketplace.uploadBehaviors.push(503, 409);
			marketplace.lookupBehaviors.push('ok', 'ok', 503);

			await assert.rejects(publish(), /Another version of this extension is being processed/);

			assert.strictEqual(marketplace.uploads.length, 2);
		});

		it('does not take a failed check for a duplicate version with --skip-duplicate', async () => {
			marketplace.uploadBehaviors.push(503);
			marketplace.lookupBehaviors.push('ok', 409);

			await assert.rejects(publish({ skipDuplicate: true }), /Another version of this extension is being processed/);

			assert.ok(!logs.messages.some(m => m.startsWith('done:')));
		});

		for (const status of [400, 401, 403, 500]) {
			it(`fails at once on a permanent error (${status})`, async () => {
				marketplace.uploadBehaviors.push(status);

				await assert.rejects(publish(), (err: Error) => err.message.includes(STATUS_MESSAGES[status]));

				assert.strictEqual(marketplace.uploads.length, 1);
				assert.ok(!logs.messages.some(m => m.startsWith('warn:')));
			});
		}

		it('still explains an expired token', async () => {
			marketplace.uploadBehaviors.push(401);

			await assert.rejects(publish(), /You're using an expired Personal Access Token, please get a new PAT/);
		});

		it('fails at once when the Marketplace rejects the upload with 404 (#1354)', async () => {
			marketplace.uploadBehaviors.push(404);

			await assert.rejects(publish(), /Failed to publish pub\.ext v1\.0\.0/);

			assert.strictEqual(marketplace.uploads.length, 1);
			assert.ok(!logs.messages.some(m => m.startsWith('done:')));
		});

		it('fails when a retried upload is rejected with 404 (#1354)', async () => {
			marketplace.uploadBehaviors.push('hang', 404);

			await assert.rejects(publish(), /Failed to publish pub\.ext v1\.0\.0/);

			assert.strictEqual(marketplace.uploads.length, 2);
			assert.ok(!logs.messages.some(m => m.startsWith('done:')));
		});

		it('still fails on a conflict on the first upload', async () => {
			marketplace.uploadBehaviors.push(409);

			await assert.rejects(publish(), /^Error: pub\.ext v1\.0\.0 already exists\.$/);

			assert.strictEqual(marketplace.uploads.length, 1);
		});

		it('still skips a conflict on the first upload with --skip-duplicate', async () => {
			marketplace.uploadBehaviors.push(409);

			await publish({ skipDuplicate: true });

			assert.strictEqual(marketplace.uploads.length, 1);
			assert.ok(logs.messages.includes('done: Version 1.0.0 is already published. Skipping publish.'));
		});

		it('still fails without uploading when the version is already published', async () => {
			marketplace.published.push({ version: '1.0.0', visible: true });

			await assert.rejects(publish(), /pub\.ext v1\.0\.0 already exists\./);

			assert.strictEqual(marketplace.uploads.length, 0);
		});

		it('still skips without uploading an already published version with --skip-duplicate', async () => {
			marketplace.published.push({ version: '1.0.0', visible: true });

			await publish({ skipDuplicate: true });

			assert.strictEqual(marketplace.uploads.length, 0);
			assert.ok(logs.messages.includes('done: Version 1.0.0 is already published. Skipping publish.'));
		});
	});

	describe('looking up the extension', () => {
		for (const failure of [503, 429, 'reset', 'hang'] as const) {
			it(`retries a transient lookup failure (${failure})`, async () => {
				marketplace.lookupBehaviors.push(failure);

				await publish();

				assert.deepStrictEqual(
					marketplace.requests.map(r => r.kind),
					['lookup', 'lookup', 'update']
				);
				assert.ok(logs.messages.some(m => m.startsWith(`warn: Looking up 'pub.ext' failed:`)));
			});
		}

		it('gives up after four lookups without uploading', async () => {
			marketplace.lookupBehaviors.push(503, 503, 503, 503);

			await assert.rejects(publish(), /Service Unavailable/);

			assert.strictEqual(marketplace.lookups.length, 4);
			assert.strictEqual(marketplace.uploads.length, 0);
		});

		it('fails at once when the lookup is not authorized', async () => {
			marketplace.lookupBehaviors.push(401);

			await assert.rejects(publish(), /You're using an expired Personal Access Token/);

			assert.strictEqual(marketplace.lookups.length, 1);
			assert.strictEqual(marketplace.uploads.length, 0);
		});

		it('retries when the check after a timed out upload fails transiently', async () => {
			marketplace.uploadBehaviors.push('accept-and-hang');
			marketplace.lookupBehaviors.push('ok', 503);

			await publish();

			assert.deepStrictEqual(
				marketplace.requests.map(r => r.kind),
				['lookup', 'update', 'lookup', 'lookup']
			);
			assert.ok(acceptedEarlier());
		});
	});

	describe('platform-specific packages', () => {
		it('publishes a platform when another platform already has the version', async () => {
			marketplace.published.push({ version: '1.0.0', targetPlatform: 'linux-x64', visible: true });

			await publish({ target: 'linux-arm64' });

			assert.strictEqual(marketplace.uploads.length, 1);
			assert.ok(published('linux-arm64'));
		});

		it('does not mistake another platform for its own timed out upload', async () => {
			marketplace.published.push({ version: '1.0.0', targetPlatform: 'linux-x64', visible: true });
			marketplace.uploadBehaviors.push('hang');

			await publish({ target: 'linux-arm64' });

			assert.strictEqual(marketplace.uploads.length, 2);
			assert.ok(!acceptedEarlier('pub.ext (linux-arm64) v1.0.0'));
			assert.ok(published('linux-arm64'));
		});

		it('does not mistake a platform for a timed out universal upload', async () => {
			marketplace.published.push({ version: '1.0.0', targetPlatform: 'linux-x64', visible: true });
			marketplace.uploadBehaviors.push('hang');

			await publish();

			assert.strictEqual(marketplace.uploads.length, 2);
			assert.ok(published(undefined));
		});

		it('recognizes a timed out universal upload that the Marketplace lists with a null platform', async () => {
			marketplace.nullTargets = true;
			marketplace.uploadBehaviors.push('accept-and-hang');

			await publish();

			assert.strictEqual(marketplace.uploads.length, 1);
			assert.ok(acceptedEarlier());
		});

		it('still fails without uploading when the version is listed with a null platform', async () => {
			marketplace.nullTargets = true;
			marketplace.published.push({ version: '1.0.0', visible: true });

			await assert.rejects(publish(), /pub\.ext v1\.0\.0 already exists\./);

			assert.strictEqual(marketplace.uploads.length, 0);
		});

		it('recognizes its own timed out upload', async () => {
			marketplace.uploadBehaviors.push('accept-and-hang');

			await publish({ target: 'linux-arm64' });

			assert.strictEqual(marketplace.uploads.length, 1);
			assert.ok(acceptedEarlier('pub.ext (linux-arm64) v1.0.0'));
		});

		it('publishes every platform when one upload times out on the way (#1303)', async () => {
			await publish({ target: 'linux-armhf' });
			marketplace.uploadBehaviors.push('accept-and-hang');
			await publish({ target: 'linux-x64' });
			await publish({ target: 'darwin-arm64' });

			assert.deepStrictEqual(
				['linux-armhf', 'linux-x64', 'darwin-arm64'].map(published),
				[true, true, true]
			);
			assert.strictEqual(marketplace.uploads.length, 3);
			assert.ok(logs.messages.includes('done: Published pub.ext (linux-x64) v1.0.0.'));
		});
	});

	describe('creating a new extension', () => {
		beforeEach(() => {
			marketplace.extensionExists = false;
			marketplace.published.length = 0;
		});

		it('creates the extension with one upload', async () => {
			await publish();

			assert.deepStrictEqual(
				marketplace.requests.map(r => [r.kind, r.path]),
				[
					['lookup', '/_apis/gallery/publishers/pub/extensions/ext'],
					['create', '/_apis/gallery/extensions'],
				]
			);
			assert.ok(marketplace.uploads[0].body.equals(vsix));
		});

		for (const failure of ['hang', 'reset', 503] as const) {
			it(`creates the extension again after a transient failure (${failure})`, async () => {
				marketplace.uploadBehaviors.push(failure);

				await publish();

				assert.deepStrictEqual(
					marketplace.uploads.map(r => r.kind),
					['create', 'create']
				);
				assert.ok(marketplace.uploads[1].body.equals(vsix));
			});
		}

		it('does not create the extension again when a timed out create was accepted', async () => {
			marketplace.uploadBehaviors.push('accept-and-hang');

			await publish();

			assert.deepStrictEqual(
				marketplace.requests.map(r => r.kind),
				['lookup', 'create', 'lookup']
			);
			assert.ok(acceptedEarlier());
		});

		it('fails with the conflict when a retried create conflicts and the Marketplace does not confirm it', async () => {
			marketplace.uploadBehaviors.push(503, 409);

			await assert.rejects(publish(), /Another version of this extension is being processed/);

			assert.strictEqual(marketplace.uploads.length, 2);
		});

		it('treats a conflict on a retried create as success', async () => {
			marketplace.uploadBehaviors.push('accept-hidden-and-hang');

			await publish();

			assert.deepStrictEqual(
				marketplace.uploads.map(r => r.status),
				[undefined, 409]
			);
			assert.ok(acceptedEarlier());
		});
	});

	describe('signed packages', () => {
		it('uploads the package and its signature together once', async () => {
			await publish({ signed: true });

			assert.deepStrictEqual(
				marketplace.requests.map(r => [r.kind, r.path]),
				[
					['lookup', '/_apis/gallery/publishers/pub/extensions/ext'],
					['signed', '/_apis/gallery/publishers/pub/extensions/ext/publishWithPublisherSignature'],
				]
			);
			const body = marketplace.uploads[0].body;
			assert.ok(body.includes(vsix) && body.includes(sigzip), 'the body contains the package and the signature');
		});

		it('still uploads again after a timed out signed upload was lost', async () => {
			marketplace.uploadBehaviors.push('hang');

			await publish({ signed: true });

			assert.strictEqual(marketplace.uploads.length, 2);
			const body = marketplace.uploads[1].body;
			assert.ok(body.includes(vsix) && body.includes(sigzip), 'the retry sends the package and the signature');
		});

		it('does not fail with a conflict when a timed out signed upload was accepted', async () => {
			marketplace.uploadBehaviors.push('accept-and-hang');

			await publish({ signed: true });

			assert.strictEqual(marketplace.uploads.length, 1);
			assert.ok(acceptedEarlier());
		});

		it('retries a signed upload whose connection was reset', async () => {
			marketplace.uploadBehaviors.push('reset');

			await publish({ signed: true });

			assert.strictEqual(marketplace.uploads.length, 2);
		});

		it('uses the signed upload for a new extension', async () => {
			marketplace.extensionExists = false;
			marketplace.published.length = 0;

			await publish({ signed: true });

			assert.deepStrictEqual(
				marketplace.uploads.map(r => r.kind),
				['signed']
			);
		});

		it('fails with the conflict when a retried signed upload conflicts and the Marketplace does not confirm it', async () => {
			marketplace.uploadBehaviors.push(503, 409);

			await assert.rejects(publish({ signed: true }), /Another version of this extension is being processed/);

			assert.strictEqual(marketplace.uploads.length, 2);
		});

		it('fails at once on a permanent signed upload error', async () => {
			marketplace.uploadBehaviors.push(400);

			await assert.rejects(publish({ signed: true }), /The extension manifest is invalid/);

			assert.strictEqual(marketplace.uploads.length, 1);
		});
	});

	describe('package streams', () => {
		let tracked: ReturnType<typeof trackReadStreams>;
		beforeEach(() => (tracked = trackReadStreams()));
		afterEach(() => tracked.restore());

		it('reads the package from a fresh stream for every attempt and closes each one', async () => {
			marketplace.uploadBehaviors.push('reset', 'hang', 503);

			await publish();

			assert.strictEqual(tracked.streams.length, 4);
			assert.strictEqual(new Set(tracked.streams).size, 4);
			assert.ok(marketplace.uploads[3].body.equals(vsix));
			assertClosed(tracked.streams);
		});

		it('closes every stream when publishing fails', async () => {
			marketplace.uploadBehaviors.push('reset', 'hang', 'reset', 503);

			await assert.rejects(publish(), /Service Unavailable/);

			assert.strictEqual(tracked.streams.length, 4);
			assertClosed(tracked.streams);
		});

		it('closes the package and signature streams of every signed attempt', async () => {
			marketplace.uploadBehaviors.push('reset', 'hang');

			await publish({ signed: true });

			assert.strictEqual(tracked.streams.length, 6, 'a package and a signature stream per attempt');
			assertClosed(tracked.streams);
		});

		it('fails instead of crashing when the package cannot be read', async () => {
			await assert.rejects(publish({ packagePath: path.join(directory, 'missing.vsix') }), /ENOENT/);

			assertClosed(tracked.streams);
		});

		it('fails instead of crashing when the signature cannot be read', async () => {
			const original = sigzipPath;
			sigzipPath = path.join(directory, 'missing.sigzip');
			try {
				await assert.rejects(publish({ signed: true }), /ENOENT/);
			} finally {
				sigzipPath = original;
			}

			assertClosed(tracked.streams);
		});

		it('uploads a large package again from the start after a reset', async () => {
			const largePath = path.join(directory, 'large.vsix');
			const large = randomBytes(8 * 1024 * 1024);
			fs.writeFileSync(largePath, large);
			marketplace.uploadBehaviors.push('reset');

			await publish({ packagePath: largePath });

			assert.ok(marketplace.uploads[0].body.length < large.length, 'the first upload was cut off');
			assert.ok(marketplace.uploads[1].body.equals(large));
			assertClosed(tracked.streams);
		});
	});
});
