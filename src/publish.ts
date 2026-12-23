import * as fs from 'fs';
import * as semver from 'semver';
import { ExtensionQueryFlags, PublishedExtension } from 'azure-devops-node-api/interfaces/GalleryInterfaces';
import { pack, readManifest, preparePackage, signPackage, createSignatureArchive, loadVsceSign } from './package';
import { getPublisher } from './store';
import { getGalleryAPI, read, getPublishedUrl, log, getHubUrl, patchOptionsWithManifest } from './util';
import { ManifestPackage, ManifestPublish } from './manifest';
import { readVSIXPackage } from './zip';
import { validatePublisher } from './validation';
import { IGalleryApi } from 'azure-devops-node-api/GalleryApi';
import { basename, join } from 'path';
import { tmpdir } from 'os';
import { PUBLISH_RETRY_DELAYS, retryTransientErrors, retryUpload } from './publishRetry';
import { getAzureCredentialAccessToken } from './auth';
import { getOIDCCredential } from './oidc';
import { createMultipartStream, runWithStreamError } from './multipart';

async function withTemporaryPackage<T>(fn: (packagePath: string) => Promise<T>): Promise<T> {
	const directory = await fs.promises.mkdtemp(join(tmpdir(), 'vsce-'));

	try {
		return await fn(join(directory, 'extension.vsix'));
	} finally {
		await fs.promises.rm(directory, { recursive: true, force: true });
	}
}

/**
 * Options for the `publish` function.
 * @public
 */
export interface IPublishOptions {
	readonly packagePath?: string[];
	readonly version?: string;
	readonly targets?: string[];
	readonly ignoreOtherTargetFolders?: boolean;
	readonly commitMessage?: string;
	readonly gitTagVersion?: boolean;
	readonly updatePackageJson?: boolean;

	/**
	 * The location of the extension in the file system.
	 *
	 * Defaults to `process.cwd()`.
	 */
	readonly cwd?: string;
	readonly readmePath?: string;
	readonly changelogPath?: string;
	readonly githubBranch?: string;
	readonly gitlabBranch?: string;

	/**
	 * The base URL for links detected in Markdown files.
	 */
	readonly baseContentUrl?: string;

	/**
	 * The base URL for images detected in Markdown files.
	 */
	readonly baseImagesUrl?: string;

	/**
	 * Should use Yarn instead of NPM.
	 */
	readonly useYarn?: boolean;
	/**
	 * Use pnpm for scripts and production dependencies.
	 */
	readonly usePnpm?: boolean;
	/**
	 * Use Bun for scripts, version bumps and production dependencies.
	 */
	readonly useBun?: boolean;
	readonly dependencyEntryPoints?: string[];
	readonly ignoreFile?: string;

	/**
	 * Recurse into symlinked directories instead of treating them as files
	 */
	readonly followSymlinks?: boolean;

	/**
	 * The Personal Access Token to use.
	 *
	 * Defaults to the stored one.
	 */
	readonly pat?: string;
	readonly azureCredential?: boolean;
	/**
	 * Use OpenID Connect trusted publishing to acquire a short-lived Marketplace credential.
	 */
	readonly oidc?: boolean;
	readonly allowProposedApi?: boolean;
	readonly noVerify?: boolean;
	readonly allowProposedApis?: string[];
	readonly allowAllProposedApis?: boolean;
	readonly allowPackageSecrets?: string[];
	readonly allowPackageAllSecrets?: boolean;
	readonly allowPackageEnvFile?: boolean;
	readonly dependencies?: boolean;
	readonly prepublish?: boolean;
	readonly preRelease?: boolean;
	readonly allowStarActivation?: boolean;
	readonly allowMissingRepository?: boolean;
	readonly allowUnusedFilesPattern?: boolean;
	readonly skipDuplicate?: boolean;
	readonly skipLicense?: boolean;

	readonly sigzipPath?: string[];
	readonly manifestPath?: string[];
	readonly signaturePath?: string[];
	readonly signTool?: string;
}

type AuthenticationOptions = Pick<IPublishOptions, 'pat' | 'azureCredential' | 'oidc'>;

export async function publish(options: IPublishOptions = {}): Promise<any> {
	validateAuthenticationOptions(options);

	if (options.packagePath) {
		if (options.version) {
			throw new Error(`Both options not supported simultaneously: 'packagePath' and 'version'.`);
		} else if (options.targets) {
			throw new Error(
				`Both options not supported simultaneously: 'packagePath' and 'target'. Use 'vsce package --target <target>' to first create a platform specific package, then use 'vsce publish --packagePath <path>' to publish it.`
			);
		}

		if (options.manifestPath || options.signaturePath) {
			if (options.packagePath.length !== options.manifestPath?.length || options.packagePath.length !== options.signaturePath?.length) {
				throw new Error(`Either all packages must be signed or none of them.`);
			}
		}

		if (options.signTool && options.packagePath.some((_, index) => !options.sigzipPath?.[index])) {
			// Fail before uploading any package if one of them needs signing and signing can't work.
			loadVsceSign();
		}

		for (let index = 0; index < options.packagePath.length; index++) {
			const packagePath = options.packagePath[index];
			const vsix = await readVSIXPackage(packagePath);
			let target: string | undefined;

			try {
				target = vsix.xmlManifest.PackageManifest.Metadata[0].Identity[0].$.TargetPlatform ?? undefined;
			} catch (err) {
				throw new Error(`Invalid extension VSIX manifest. ${err}`);
			}

			if (options.preRelease) {
				let isPreReleasePackage = false;
				try {
					isPreReleasePackage = !!vsix.xmlManifest.PackageManifest.Metadata[0].Properties[0].Property.some(
						p => p.$.Id === 'Microsoft.VisualStudio.Code.PreRelease'
					);
				} catch (err) {
					throw new Error(`Invalid extension VSIX manifest. ${err}`);
				}
				if (!isPreReleasePackage) {
					throw new Error(
						`Cannot use '--pre-release' flag with a package that was not packaged as pre-release. Please package it using the '--pre-release' flag and publish again.`
					);
				}
			}

			const manifestValidated = validateManifestForPublishing(vsix.manifest, options);

			let sigzipPath: string | undefined;
			if (options.manifestPath?.[index] && options.signaturePath?.[index]) {
				sigzipPath = await createSignatureArchive(options.manifestPath[index], options.signaturePath[index]);
			}

			if (!sigzipPath) {
				sigzipPath = options.sigzipPath?.[index];
			}

			if (!sigzipPath && options.signTool) {
				sigzipPath = await signPackage(packagePath, options.signTool);
			}

			await _publish(packagePath, sigzipPath, manifestValidated, { ...options, target });
		}
	} else {
		const cwd = options.cwd || process.cwd();
		const manifest = await readManifest(cwd);
		patchOptionsWithManifest(options, manifest);

		if (options.signTool) {
			// Fail before running scripts or bumping the version if signing can't work.
			loadVsceSign();
		}

		// Validate marketplace requirements before prepublish to avoid unnecessary work
		validateManifestForPublishing(manifest, options);

		options = await preparePackage(cwd, manifest, options);

		if (options.targets) {
			for (const target of options.targets) {
				await withTemporaryPackage(async packagePath => {
					const packageResult = await pack({ ...options, target, packagePath });
					const manifestValidated = validateManifestForPublishing(packageResult.manifest, options);
					const sigzipPath = options.signTool ? await signPackage(packagePath, options.signTool) : undefined;
					await _publish(packagePath, sigzipPath, manifestValidated, { ...options, target });
				});
			}
		} else {
			await withTemporaryPackage(async packagePath => {
				const packageResult = await pack({ ...options, packagePath });
				const manifestValidated = validateManifestForPublishing(packageResult.manifest, options);
				const sigzipPath = options.signTool ? await signPackage(packagePath, options.signTool) : undefined;
				await _publish(packagePath, sigzipPath, manifestValidated, options);
			});
		}
	}
}

export interface IInternalPublishOptions {
	readonly target?: string;
	readonly pat?: string;
	readonly azureCredential?: boolean;
	readonly oidc?: boolean;
	readonly allowProposedApi?: boolean;
	readonly noVerify?: boolean;
	readonly allowProposedApis?: string[];
	readonly allowAllProposedApis?: boolean;
	readonly skipDuplicate?: boolean;
}

async function _publish(packagePath: string, sigzipPath: string | undefined, manifest: ManifestPublish, options: IInternalPublishOptions) {
	const pat = await getPAT(manifest.publisher, options);
	await publishToGallery(await getGalleryAPI(pat), packagePath, sigzipPath, manifest, options);
}

/**
 * Uploads a package to the Marketplace through `api`. Exported for tests, which pass their own `api` and `retryDelays`.
 */
export async function publishToGallery(
	api: IGalleryApi,
	packagePath: string,
	sigzipPath: string | undefined,
	manifest: ManifestPublish,
	options: IInternalPublishOptions,
	retryDelays: readonly number[] = PUBLISH_RETRY_DELAYS
) {
	const name = `${manifest.publisher}.${manifest.name}`;
	const description = options.target
		? `${name} (${options.target}) v${manifest.version}`
		: `${name} v${manifest.version}`;

	log.info(`Publishing '${description}'...`);

	const getPublishedExtension = async (): Promise<PublishedExtension | null> => {
		try {
			return await api.getExtension(
				null,
				manifest.publisher,
				manifest.name,
				undefined,
				ExtensionQueryFlags.IncludeVersions
			);
		} catch (err: any) {
			if (err?.statusCode !== 404) {
				throw err;
			}
			return null;
		}
	};

	// Universal versions have no target platform, which the Marketplace can also return as null.
	const isVersionPublished = (extension: PublishedExtension | null) =>
		!!extension?.versions?.some(v => v.version === manifest.version && (v.targetPlatform ?? undefined) === options.target);

	const skipOrThrowDuplicate = () => {
		if (!options.skipDuplicate) {
			throw new Error(`${description} already exists.`);
		}
		log.done(`Version ${manifest.version} is already published. Skipping publish.`);
	};

	try {
		const extension = await retryTransientErrors(`Looking up '${name}'`, getPublishedExtension, retryDelays);

		if (isVersionPublished(extension)) {
			return skipOrThrowDuplicate();
		}

		const isUpdate = !!extension?.versions;
		const upload = sigzipPath
			? () => _publishSignedPackage(api, packagePath, sigzipPath, manifest)
			: isUpdate
				? () => withPackageStream(packagePath, stream => api.updateExtension(undefined, stream, manifest.publisher, manifest.name))
				: () => withPackageStream(packagePath, stream => api.createExtension(undefined, stream));

		const { conflict } = await retryUpload(
			description,
			async () => ensurePublished(await upload(), description),
			async () => isVersionPublished(await getPublishedExtension()),
			retryDelays
		);

		if (conflict) {
			// Only a conflict on an unsigned update has been reported as an existing version.
			if (isUpdate && !sigzipPath) {
				return skipOrThrowDuplicate();
			}
			throw conflict;
		}
	} catch (err: any) {
		const message = (err && err.message) || '';

		if (/Personal Access Token used has expired/.test(message)) {
			err.message = `${err.message}\n\nYou're using an expired Personal Access Token, please get a new PAT.\nMore info: https://aka.ms/vscodepat`;
		} else if (/Invalid Resource/.test(message)) {
			err.message = `${err.message}\n\nYou're likely using an expired Personal Access Token, please get a new PAT.\nMore info: https://aka.ms/vscodepat`;
		}

		throw err;
	}

	log.info(`Extension URL (might take a few minutes): ${getPublishedUrl(name)}`);
	log.info(`Hub URL: ${getHubUrl(manifest.publisher, manifest.name)}`);
	log.done(`Published ${description}.`);
}

/**
 * The Marketplace answers a successful upload with the published extension. The REST client used by
 * the gallery API resolves a 404 response to a null result instead of rejecting, so without this check
 * an upload the Marketplace rejected would be reported as published.
 */
function ensurePublished<T>(result: T | null | undefined, description: string): T {
	if (result === null || result === undefined) {
		throw new Error(
			`Failed to publish ${description}: the Marketplace did not return the published extension, so the upload was most likely rejected (for example because the publisher or extension was not found).`
		);
	}

	return result;
}

async function _publishSignedPackage(api: IGalleryApi, packagePath: string, sigzipPath: string, manifest: ManifestPublish) {
	const extensionType = 'Visual Studio Code';

	const vsix = fs.createReadStream(packagePath);
	const signature = fs.createReadStream(sigzipPath);
	const form = createMultipartStream(
		[
			{ name: 'vsix', filename: basename(packagePath), stream: vsix },
			{ name: 'sigzip', filename: basename(sigzipPath), stream: signature },
		],
		'0f411892-ef48-488f-89d3-4f0546e84723'
	);

	try {
		return await runWithStreamError(form, () =>
			api.publishExtensionWithPublisherSignature(undefined, form, manifest.publisher, manifest.name, extensionType)
		);
	} finally {
		// Release the file handles when the request did not consume the whole form, which
		// otherwise keeps the package locked until the process exits.
		if (!form.readableEnded) {
			form.destroy();
		}
		await Promise.all([vsix, signature].map(closeFileStream));
	}
}

async function withPackageStream<T>(packagePath: string, fn: (stream: fs.ReadStream) => Promise<T>): Promise<T> {
	const stream = fs.createReadStream(packagePath);

	try {
		return await runWithStreamError(stream, () => fn(stream));
	} finally {
		await closeFileStream(stream);
	}
}

/**
 * Closes a file stream that a failed request may have left open, and waits until its handle is released so a
 * retry or the temporary package cleanup does not race it (an open handle blocks deleting the file on Windows).
 */
async function closeFileStream(stream: fs.ReadStream): Promise<void> {
	if (!stream.closed) {
		const closed = new Promise<void>(resolve => stream.once('close', () => resolve()));
		stream.destroy();
		await closed;
	}
}

/**
 * Options for the `unpublish` function.
 * @public
 */
export interface IUnpublishOptions extends IPublishOptions {
	id?: string;
	force?: boolean;
}

export async function unpublish(options: IUnpublishOptions = {}): Promise<any> {
	let publisher: string, name: string;

	if (options.id) {
		[publisher, name] = options.id.split('.');
	} else {
		const manifest = await readManifest(options.cwd);
		publisher = validatePublisher(manifest.publisher);
		name = manifest.name;
	}

	const fullName = `${publisher}.${name}`;

	if (!options.force) {
		const answer = await read(`This will delete ALL published versions! Please type '${fullName}' to confirm: `);

		if (answer !== fullName) {
			throw new Error('Aborted');
		}
	}

	const pat = await getPAT(publisher, options);
	const api = await getGalleryAPI(pat);

	await api.deleteExtension(publisher, name);
	log.done(`Deleted extension: ${fullName}!`);
}

function validateManifestForPublishing(manifest: ManifestPackage, options: IInternalPublishOptions): ManifestPublish {
	if (manifest.enableProposedApi && !options.allowAllProposedApis && !options.noVerify) {
		throw new Error(
			"Extensions using proposed API (enableProposedApi: true) can't be published to the Marketplace. Use --allow-all-proposed-apis to bypass. https://code.visualstudio.com/api/advanced-topics/using-proposed-api"
		);
	}

	if (manifest.enabledApiProposals && !options.allowAllProposedApis && !options.noVerify && manifest.enabledApiProposals?.some(p => !options.allowProposedApis?.includes(p))) {
		throw new Error(
			`Extensions using unallowed proposed API (enabledApiProposals: [${manifest.enabledApiProposals}], allowed: [${options.allowProposedApis ?? []}]) can't be published to the Marketplace. Use --allow-proposed-apis <APIS...> or --allow-all-proposed-apis to bypass. https://code.visualstudio.com/api/advanced-topics/using-proposed-api`
		);
	}

	if (semver.prerelease(manifest.version)) {
		throw new Error(`The VS Marketplace doesn't support prerelease versions: '${manifest.version}'. Checkout our pre-release versioning recommendation here: https://code.visualstudio.com/api/working-with-extensions/publishing-extension#prerelease-extensions`);
	}

	return { ...manifest, publisher: validatePublisher(manifest.publisher) };
}

export async function getPAT(publisher: string, options: AuthenticationOptions): Promise<string> {
	validateAuthenticationOptions(options);

	if (options.oidc) {
		return await getOIDCCredential(publisher);
	}

	if (options.pat) {
		return options.pat;
	}

	if (options.azureCredential) {
		return await getAzureCredentialAccessToken();
	}

	return (await getPublisher(publisher)).pat;
}

function validateAuthenticationOptions(options: AuthenticationOptions): void {
	if (!options.oidc) {
		return;
	}

	if (options.pat) {
		throw new Error(`The '--oidc' and '--pat' options cannot be used together.`);
	}

	if (options.azureCredential) {
		throw new Error(`The '--oidc' and '--azure-credential' options cannot be used together.`);
	}
}
