import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pack } from '../package';
import { publish } from '../publish';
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
