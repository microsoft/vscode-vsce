import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import * as cp from 'child_process';
import * as yazl from 'yazl';
import { ExtensionKind, ManifestPackage, UnverifiedManifest } from './manifest';
import { ITranslations, patchNLS } from './nls';
import * as util from './util';
import { glob, type FileSystemAdapter } from 'tinyglobby';
import { minimatch, Minimatch, MinimatchOptions } from 'minimatch';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { marked } from 'marked';
import * as url from 'url';
import { styleText } from 'util';
import mime from 'mime';
import * as semver from 'semver';
import urljoin from 'url-join';
import {
	validateExtensionName,
	validateVersion,
	validateEngineCompatibility,
	validateVSCodeTypesCompatibility,
	validateInstalledVSCodeTypesCompatibility,
	validatePublisher,
	validateExtensionDependencies,
} from './validation';
import { DependencyPath, detectPnpm, detectYarn, getDependencies, getInstalledPackageVersion, getPnpmDependencies } from './npm';
import * as GitHost from 'hosted-git-info';
import * as jsonc from 'jsonc-parser';
import { getRuleNameFromRuleId, lintFiles, lintText, prettyPrintLintResult } from './secretLint';
import { parsePackageSpec } from './packageSpec';

const minimatchOptions: MinimatchOptions = { dot: true };

/**
 * Whether a path relative to the extension root is a license file that vsce
 * picks up when package.json does not point to one with "SEE LICENSE IN".
 */
function isDefaultLicenseFile(filePath: string): boolean {
	return /^licen[cs]e(\.(md|txt))?$/i.test(filePath);
}

export interface IInMemoryFile {
	path: string;
	mode?: number;
	originalPath?: string; // used to track the original path of a file that was renamed
	readonly contents: Buffer | string;
}

export interface ILocalFile {
	path: string;
	mode?: number;
	originalPath?: string; // used to track the original path of a file that was renamed
	readonly localPath: string;
}

export type IFile = IInMemoryFile | ILocalFile;

function isInMemoryFile(file: IFile): file is IInMemoryFile {
	return !!(file as IInMemoryFile).contents;
}

export function read(file: IFile): Promise<string> {
	if (isInMemoryFile(file)) {
		return Promise.resolve(file.contents).then(b => (typeof b === 'string' ? b : b.toString('utf8')));
	} else {
		return fs.promises.readFile(file.localPath, 'utf8');
	}
}

export interface IPackage {
	manifest: ManifestPackage;
	packagePath: string;
}

export interface IPackageResult extends IPackage {
	files: IFile[];
}

export interface IAsset {
	type: string;
	path: string;
}

/**
 * Options for the `createVSIX` function.
 * @public
 */
export interface IPackageOptions {
	/**
	 * The destination of the packaged the VSIX.
	 *
	 * Defaults to `NAME-VERSION.vsix`.
	 */
	readonly packagePath?: string;
	readonly version?: string;

	/**
	 * Optional target the extension should run on.
	 *
	 * https://code.visualstudio.com/api/working-with-extensions/publishing-extension#platformspecific-extensions
	 */
	readonly target?: string;

	/**
	 * Ignore all files inside folders named as other targets. Only relevant when
	 * `target` is set. For example, if `target` is `linux-x64` and there are
	 * folders named `win32-x64`, `darwin-arm64` or `web`, the files inside
	 * those folders will be ignored.
	 *
	 * @returns false by default
	 */
	readonly ignoreOtherTargetFolders?: boolean;

	/**
	 * Recurse into symlinked directories instead of treating them as files.
	 */
	readonly followSymlinks?: boolean;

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

	/**
	 * GitHub branch used to publish the package. Used to automatically infer
	 * the base content and images URI.
	 */
	readonly githubBranch?: string;

	/**
	 * GitLab branch used to publish the package. Used to automatically infer
	 * the base content and images URI.
	 */
	readonly gitlabBranch?: string;

	readonly rewriteRelativeLinks?: boolean;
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
	 * Should use pnpm instead of npm.
	 */
	readonly usePnpm?: boolean;
	readonly dependencyEntryPoints?: string[];
	readonly ignoreFile?: string;
	readonly gitHubIssueLinking?: boolean;
	readonly gitLabIssueLinking?: boolean;
	readonly dependencies?: boolean;

	/**
	 * Mark this package as a pre-release
	 */
	readonly preRelease?: boolean;
	readonly allowStarActivation?: boolean;
	readonly allowMissingRepository?: boolean;
	readonly allowUnusedFilesPattern?: boolean;
	readonly allowPackageSecrets?: string[];
	readonly allowPackageAllSecrets?: boolean;
	readonly allowPackageEnvFile?: boolean;

	readonly skipLicense?: boolean;

	readonly signTool?: string;
}

export interface IProcessor {
	onFile(file: IFile): Promise<IFile>;
	onEnd(): Promise<void>;
	assets: IAsset[];
	tags: string[];
	vsix: any;
}

export interface VSIX {
	id: string;
	displayName: string;
	version: string;
	publisher?: string;
	target?: string;
	engine: string;
	description: string;
	categories: string;
	flags: string;
	icon?: string;
	license?: string;
	assets: IAsset[];
	tags: string;
	links: {
		repository?: string;
		bugs?: string;
		homepage?: string;
		github?: string;
	};
	galleryBanner: NonNullable<ManifestPackage['galleryBanner']>;
	badges?: ManifestPackage['badges'];
	githubMarkdown: boolean;
	enableMarketplaceQnA?: boolean;
	customerQnALink?: ManifestPackage['qna'];
	extensionDependencies: string;
	extensionPack: string;
	extensionKind: string;
	localizedLanguages: string;
	enabledApiProposals: string;
	preRelease: boolean;
	sponsorLink: string;
	pricing: string;
	executesCode: boolean;
}

export class BaseProcessor implements IProcessor {
	constructor(protected manifest: ManifestPackage) { }
	assets: IAsset[] = [];
	tags: string[] = [];
	vsix: VSIX = Object.create(null);
	async onFile(file: IFile): Promise<IFile> {
		return file;
	}
	async onEnd() {
		// noop
	}
}

// https://github.com/npm/cli/blob/latest/lib/utils/hosted-git-info-from-manifest.js
function getGitHost(manifest: ManifestPackage): GitHost | undefined {
	const url = getRepositoryUrl(manifest);
	return url ? GitHost.fromUrl(url, { noGitPlus: true }) : undefined;
}

// https://github.com/npm/cli/blob/latest/lib/repo.js
function getRepositoryUrl(manifest: ManifestPackage, gitHost?: GitHost | null): string | undefined {
	if (gitHost) {
		return gitHost.https();
	}

	let url: string | undefined = undefined;

	if (manifest.repository) {
		if (typeof manifest.repository === 'string') {
			url = manifest.repository;
		} else if (
			typeof manifest.repository === 'object' &&
			manifest.repository.url &&
			typeof manifest.repository.url === 'string'
		) {
			url = manifest.repository.url;
		}
	}

	return url;
}

// https://github.com/npm/cli/blob/latest/lib/bugs.js
function getBugsUrl(manifest: ManifestPackage, gitHost: GitHost | undefined): string | undefined {
	if (manifest.bugs) {
		if (typeof manifest.bugs === 'string') {
			return manifest.bugs;
		}
		if (typeof manifest.bugs === 'object' && manifest.bugs.url) {
			return manifest.bugs.url;
		}
		if (typeof manifest.bugs === 'object' && manifest.bugs.email) {
			return `mailto:${manifest.bugs.email}`;
		}
	}

	if (gitHost) {
		return gitHost.bugs();
	}

	return undefined;
}

// https://github.com/npm/cli/blob/latest/lib/docs.js
function getHomepageUrl(manifest: ManifestPackage, gitHost: GitHost | undefined): string | undefined {
	if (manifest.homepage) {
		return manifest.homepage;
	}

	if (gitHost) {
		return gitHost.docs();
	}

	return undefined;
}

// Contributed by Mozilla developer authors
// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_Expressions
function escapeRegExp(value: string) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // $& means the whole matched string
}

function sanitizeTag(tag: string): string {
	return tag.replace(/[^\w.-]/g, '');
}

function toExtensionTags(extensions: string[]): string[] {
	return extensions
		.map(sanitizeTag)
		.map(s => s.replace('.', ''))
		.filter(s => !!s)
		.map(s => `__ext_${s}`);
}

function toLanguagePackTags(translations: { id: string }[], languageId: string): string[] {
	return (translations ?? [])
		.map(({ id }) => [`__lp_${id}`, `__lp-${languageId}_${id}`])
		.reduce((r, t) => [...r, ...t], []);
}

/* This list is also maintained by the Marketplace team.
 * Remember to reach out to them when adding new domains.
 */
const TrustedSVGSources = [
	'api.travis-ci.com',
	'app.fossa.io',
	'badge.buildkite.com',
	'badge.fury.io',
	'badgen.net',
	'badges.frapsoft.com',
	'badges.gitter.im',
	'cdn.travis-ci.com',
	'ci.appveyor.com',
	'circleci.com',
	'cla.opensource.microsoft.com',
	'codacy.com',
	'codeclimate.com',
	'codecov.io',
	'coveralls.io',
	'david-dm.org',
	'deepscan.io',
	'dev.azure.com',
	'docs.rs',
	'flat.badgen.net',
	'gitlab.com',
	'godoc.org',
	'goreportcard.com',
	'img.shields.io',
	'isitmaintained.com',
	'marketplace.visualstudio.com',
	'nodesecurity.io',
	'opencollective.com',
	'snyk.io',
	'travis-ci.com',
	'visualstudio.com',
	'vsmarketplacebadges.dev',
];

function isGitHubRepository(repository: string | undefined): boolean {
	return /^https:\/\/github\.com\/|^git@github\.com:/.test(repository ?? '');
}

function isGitLabRepository(repository: string | undefined): boolean {
	return /^https:\/\/gitlab\.com\/|^git@gitlab\.com:/.test(repository ?? '');
}

function isGitHubBadge(href: string): boolean {
	return /^https:\/\/github\.com\/[^/]+\/[^/]+\/(actions\/)?workflows\/.*badge\.svg/.test(href || '');
}

function isHostTrusted(url: url.URL): boolean {
	return (url.host && TrustedSVGSources.indexOf(url.host.toLowerCase()) > -1) || isGitHubBadge(url.href);
}

export interface IVersionBumpOptions {
	readonly cwd?: string;
	readonly version?: string;
	readonly commitMessage?: string;
	readonly gitTagVersion?: boolean;
	readonly updatePackageJson?: boolean;
}

export async function versionBump(options: IVersionBumpOptions): Promise<void> {
	if (!options.version) {
		return;
	}

	if (!(options.updatePackageJson ?? true)) {
		return;
	}

	const cwd = options.cwd ?? process.cwd();
	const manifest = await readManifest(cwd);

	if (manifest.version === options.version) {
		return;
	}

	switch (options.version) {
		case 'major':
		case 'minor':
		case 'patch':
			break;
		case 'premajor':
		case 'preminor':
		case 'prepatch':
		case 'prerelease':
		case 'from-git':
			return Promise.reject(`Not supported: ${options.version}`);
		default:
			if (!semver.valid(options.version)) {
				return Promise.reject(`Invalid version ${options.version}`);
			}
	}


	// call `npm version` to do our dirty work
	const args = ['version', options.version];

	const isWindows = process.platform === 'win32';

	const commitMessage = isWindows ? sanitizeCommitMessage(options.commitMessage) : options.commitMessage;
	if (commitMessage) {
		args.push('-m', commitMessage);
	}

	if (!(options.gitTagVersion ?? true)) {
		args.push('--no-git-tag-version');
	}

	const { stdout, stderr } = await promisify(cp.execFile)(isWindows ? 'npm.cmd' : 'npm', args, { cwd, shell: isWindows /* https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2 */ });
	if (!process.env['VSCE_TESTS']) {
		process.stdout.write(stdout);
		process.stderr.write(stderr);
	}
}

function sanitizeCommitMessage(message?: string): string | undefined {
	if (!message) {
		return undefined;
	}

	// Remove any unsafe characters found by the unsafeRegex
	// Check for characters that might escape quotes or introduce shell commands.
	// Don't allow: ', ", `, $, \ (except for \n which is allowed)
	const sanitizedMessage = message.replace(/(?<!\\)\\(?!n)|['"`$]/g, '');

	if (sanitizedMessage.length === 0) {
		return undefined;
	}

	// Add quotes as commit message is passed as a single argument to the shell
	return `"${sanitizedMessage}"`;
}

export const Targets = new Set([
	'win32-x64',
	'win32-arm64',
	'linux-x64',
	'linux-arm64',
	'linux-armhf',
	'darwin-x64',
	'darwin-arm64',
	'alpine-x64',
	'alpine-arm64',
	'web',
]);

export class ManifestProcessor extends BaseProcessor {
	constructor(manifest: ManifestPackage, private readonly options: IPackageOptions = {}) {
		super(manifest);

		const flags = ['Public'];

		if (manifest.preview) {
			flags.push('Preview');
		}

		const gitHost = getGitHost(manifest);
		const repository = getRepositoryUrl(manifest, gitHost);
		const isGitHub = isGitHubRepository(repository);

		let enableMarketplaceQnA: boolean | undefined;
		let customerQnALink: string | undefined;

		if (manifest.qna === 'marketplace') {
			enableMarketplaceQnA = true;
		} else if (typeof manifest.qna === 'string') {
			customerQnALink = manifest.qna;
		} else if (manifest.qna === false) {
			enableMarketplaceQnA = false;
		}

		const extensionKind = getExtensionKind(manifest);
		const target = options.target;
		const preRelease = options.preRelease;

		if (target || preRelease) {
			let engineSemver: ReturnType<typeof parsePackageSpec>;

			try {
				engineSemver = parsePackageSpec(`vscode@${manifest.engines.vscode}`);
			} catch (err) {
				throw new Error('Failed to parse semver of engines.vscode');
			}

			const minEngineVersion = semver.minVersion(engineSemver.range);
			if (!minEngineVersion) {
				throw new Error('Failed to get minVersion of engines.vscode')
			}

			if (target) {
				if (engineSemver.version !== 'latest' && !semver.satisfies(minEngineVersion, '>=1.61', { includePrerelease: true })) {
					throw new Error(
						`Platform specific extension is supported by VS Code >=1.61. Current 'engines.vscode' is '${manifest.engines.vscode}'.`
					);
				}
				if (!Targets.has(target)) {
					throw new Error(`'${target}' is not a valid VS Code target. Valid targets: ${[...Targets].join(', ')}`);
				}
			}

			if (preRelease) {
				if (engineSemver.version !== 'latest' && !semver.satisfies(minEngineVersion, '>=1.63', { includePrerelease: true })) {
					throw new Error(
						`Pre-release versions are supported by VS Code >=1.63. Current 'engines.vscode' is '${manifest.engines.vscode}'.`
					);
				}
			}
		}

		this.vsix = {
			...this.vsix,
			id: manifest.name,
			displayName: manifest.displayName ?? manifest.name,
			version: options.version && !(options.updatePackageJson ?? true) ? options.version : manifest.version,
			publisher: manifest.publisher,
			target,
			engine: manifest.engines.vscode,
			description: manifest.description ?? '',
			pricing: manifest.pricing ?? 'Free',
			categories: (manifest.categories ?? []).join(','),
			flags: flags.join(' '),
			links: {
				repository,
				bugs: getBugsUrl(manifest, gitHost),
				homepage: getHomepageUrl(manifest, gitHost),
			},
			galleryBanner: manifest.galleryBanner ?? {},
			badges: manifest.badges,
			githubMarkdown: manifest.markdown !== 'standard',
			enableMarketplaceQnA,
			customerQnALink,
			extensionDependencies: [...new Set(manifest.extensionDependencies ?? [])].join(','),
			extensionPack: [...new Set(manifest.extensionPack ?? [])].join(','),
			extensionKind: extensionKind.join(','),
			localizedLanguages:
				manifest.contributes && manifest.contributes.localizations
					? manifest.contributes.localizations
						.map(loc => loc.localizedLanguageName ?? loc.languageName ?? loc.languageId)
						.join(',')
					: '',
			enabledApiProposals: manifest.enabledApiProposals ? manifest.enabledApiProposals.join(',') : '',
			preRelease: !!this.options.preRelease,
			executesCode: !!(manifest.main ?? manifest.browser),
			sponsorLink: manifest.sponsor?.url || '',
		};

		if (isGitHub) {
			this.vsix.links.github = repository;
		}
	}

	async onFile(file: IFile): Promise<IFile> {
		const path = util.normalize(file.path);

		if (!/^extension\/package.json$/i.test(path)) {
			return Promise.resolve(file);
		}

		if (this.options.version && !(this.options.updatePackageJson ?? true)) {
			const contents = await read(file);
			const packageJson = JSON.parse(contents);
			packageJson.version = this.options.version;
			file = { ...file, contents: JSON.stringify(packageJson, undefined, 2) };
		}

		// Ensure that package.json is writable as VS Code needs to
		// store metadata in the extracted file.
		return { ...file, mode: 0o100644 };
	}

	async onEnd(): Promise<void> {
		if (typeof this.manifest.extensionKind === 'string') {
			util.log.warn(`The 'extensionKind' property should be of type 'string[]'. Learn more at: https://aka.ms/vscode/api/incorrect-execution-location`);
		}

		if (this.manifest.publisher === 'vscode-samples') {
			throw new Error("It's not allowed to use the 'vscode-samples' publisher. Learn more at: https://code.visualstudio.com/api/working-with-extensions/publishing-extension.");
		}

		if (!this.options.allowMissingRepository && !this.manifest.repository) {
			util.log.warn(`A 'repository' field is missing from the 'package.json' manifest file.\nUse --allow-missing-repository to bypass.`);

			if (!/^y$/i.test(await util.read('Do you want to continue? [y/N] '))) {
				throw new Error('Aborted');
			}
		}

		if (!this.options.allowStarActivation && this.manifest.activationEvents?.some(e => e === '*')) {
			let message = '';
			message += `Using '*' activation is usually a bad idea as it impacts performance.\n`;
			message += `More info: https://code.visualstudio.com/api/references/activation-events#Start-up\n`;
			message += `Use --allow-star-activation to bypass.`;
			util.log.warn(message);

			if (!/^y$/i.test(await util.read('Do you want to continue? [y/N] '))) {
				throw new Error('Aborted');
			}
		}
	}
}

export class TagsProcessor extends BaseProcessor {
	private static Keywords: Record<string, string[]> = {
		git: ['git'],
		npm: ['node'],
		spell: ['markdown'],
		bootstrap: ['bootstrap'],
		lint: ['linters'],
		linting: ['linters'],
		react: ['javascript'],
		js: ['javascript'],
		node: ['javascript', 'node'],
		'c++': ['c++'],
		Cplusplus: ['c++'],
		xml: ['xml'],
		angular: ['javascript'],
		jquery: ['javascript'],
		php: ['php'],
		python: ['python'],
		latex: ['latex'],
		ruby: ['ruby'],
		java: ['java'],
		erlang: ['erlang'],
		sql: ['sql'],
		nodejs: ['node'],
		'c#': ['c#'],
		css: ['css'],
		javascript: ['javascript'],
		ftp: ['ftp'],
		haskell: ['haskell'],
		unity: ['unity'],
		terminal: ['terminal'],
		powershell: ['powershell'],
		laravel: ['laravel'],
		meteor: ['meteor'],
		emmet: ['emmet'],
		eslint: ['linters'],
		tfs: ['tfs'],
		rust: ['rust'],
	};

	async onEnd(): Promise<void> {
		const keywords = this.manifest.keywords ?? [];
		const contributes = this.manifest.contributes;
		const activationEvents = this.manifest.activationEvents ?? [];
		const doesContribute = (...properties: string[]) => {
			let obj = contributes;
			for (const property of properties) {
				if (!obj) {
					return false;
				}
				obj = obj[property];
			}
			return obj && obj.length > 0;
		};

		const colorThemes = doesContribute('themes') ? ['theme', 'color-theme'] : [];
		const iconThemes = doesContribute('iconThemes') ? ['theme', 'icon-theme'] : [];
		const productIconThemes = doesContribute('productIconThemes') ? ['theme', 'product-icon-theme'] : [];
		const snippets = doesContribute('snippets') ? ['snippet'] : [];
		const keybindings = doesContribute('keybindings') ? ['keybindings'] : [];
		const debuggers = doesContribute('debuggers') ? ['debuggers'] : [];
		const json = doesContribute('jsonValidation') ? ['json'] : [];
		const remoteMenu = doesContribute('menus', 'statusBar/remoteIndicator') ? ['remote-menu'] : [];
		const chatParticipants = doesContribute('chatParticipants') ? ['chat-participant'] : [];
		const languageModelTools = doesContribute('languageModelTools') ? ['tools', 'language-model-tools'] : [];
		const languageModels = doesContribute('languageModelChatProviders') ? ['language-models'] : [];
		const mcp = doesContribute('mcpServerDefinitionProviders') ? ['mcp', 'language-model-tools'] : [];

		const localizationContributions = ((contributes && contributes['localizations']) ?? []).reduce<string[]>(
			(r, l) => [...r, `lp-${l.languageId}`, ...toLanguagePackTags(l.translations, l.languageId)],
			[]
		);

		const languageContributions = ((contributes && contributes['languages']) ?? []).reduce<string[]>(
			(r, l) => [...r, l.id, ...(l.aliases ?? []).map(sanitizeTag), ...toExtensionTags(l.extensions ?? [])],
			[]
		);

		const languageActivations = activationEvents
			.map(e => /^onLanguage:(.*)$/.exec(e))
			.filter(util.nonnull)
			.map(r => r[1]);

		const grammars = ((contributes && contributes['grammars']) ?? []).map(g => g.language);

		const description = this.manifest.description || '';
		const descriptionKeywords = Object.keys(TagsProcessor.Keywords).reduce<string[]>(
			(r, k) =>
				r.concat(
					new RegExp('\\b(?:' + escapeRegExp(k) + ')(?!\\w)', 'gi').test(description) ? TagsProcessor.Keywords[k] : []
				),
			[]
		);

		const webExtensionTags = isWebKind(this.manifest) ? ['__web_extension'] : [];
		const sponsorTags = this.manifest.sponsor?.url ? ['__sponsor_extension'] : [];

		const tags = new Set([
			...keywords,
			...colorThemes,
			...iconThemes,
			...productIconThemes,
			...snippets,
			...keybindings,
			...debuggers,
			...json,
			...remoteMenu,
			...chatParticipants,
			...languageModelTools,
			...languageModels,
			...mcp,
			...localizationContributions,
			...languageContributions,
			...languageActivations,
			...grammars,
			...descriptionKeywords,
			...webExtensionTags,
			...sponsorTags,
		]);

		this.tags = [...tags].filter(tag => !!tag);
	}
}

export abstract class MarkdownProcessor extends BaseProcessor {

	private regexp: RegExp;
	private baseContentUrl: string | undefined;
	private baseImagesUrl: string | undefined;
	private contentDirectory: string | undefined;
	private imagesDirectory: string | undefined;
	private rewriteRelativeLinks: boolean;
	private isGitHub: boolean;
	private isGitLab: boolean;
	private repositoryUrl: string | undefined;
	private gitHubIssueLinking: boolean;
	private gitLabIssueLinking: boolean;

	protected filesProcessed: number = 0;

	constructor(
		manifest: ManifestPackage,
		private name: string,
		filePath: string,
		private assetType: string,
		protected options: IPackageOptions = {}
	) {
		super(manifest);

		this.regexp = new RegExp(`^${util.filePathToVsixPath(filePath)}$`, 'i');

		const guess = this.guessBaseUrls(options.githubBranch || options.gitlabBranch);
		const directory = guess && this.getRepositoryDirectory();
		this.baseContentUrl = options.baseContentUrl || (guess && guess.content);
		this.baseImagesUrl = options.baseImagesUrl || options.baseContentUrl || (guess && guess.images);
		// repository.directory only applies to the base URLs guessed from the repository
		this.contentDirectory = options.baseContentUrl ? undefined : directory;
		this.imagesDirectory = options.baseImagesUrl || options.baseContentUrl ? undefined : directory;
		this.rewriteRelativeLinks = options.rewriteRelativeLinks ?? true;
		this.repositoryUrl = guess && guess.repository;
		this.isGitHub = isGitHubRepository(this.repositoryUrl);
		this.isGitLab = isGitLabRepository(this.repositoryUrl);
		this.gitHubIssueLinking = typeof options.gitHubIssueLinking === 'boolean' ? options.gitHubIssueLinking : true;
		this.gitLabIssueLinking = typeof options.gitLabIssueLinking === 'boolean' ? options.gitLabIssueLinking : true;
	}

	async onFile(file: IFile): Promise<IFile> {
		const filePath = util.normalize(file.path);

		if (!this.regexp.test(filePath)) {
			return Promise.resolve(file);
		}

		return await this.processFile(file, filePath);
	}

	protected async processFile(file: IFile, filePath: string): Promise<IFile> {
		this.filesProcessed++;

		this.assets.push({ type: this.assetType, path: filePath });

		let contents = await read(file);

		if (/This is the README for your extension /.test(contents)) {
			throw new Error(`It seems the README.md still contains template text. Make sure to edit the README.md file before you package or publish your extension.`);
		}

		if (this.rewriteRelativeLinks) {
			const markdownPathRegex = /(!?)\[([^\]\[]*|!\[[^\]\[]*]\([^\)]+\))\]\(([^\)]+)\)/g;
			const urlReplace = (_: string, isImage: string, title: string, link: string) => {
				if (/^mailto:/i.test(link)) {
					return `${isImage}[${title}](${link})`;
				}

				const isLinkRelative = !/^\w+:\/\//.test(link) && link[0] !== '#' && !/^data:/i.test(link);

				if (!this.baseContentUrl && !this.baseImagesUrl) {
					const asset = isImage ? 'image' : 'link';

					if (isLinkRelative) {
						throw new Error(
							`Couldn't detect the repository where this extension is published. The ${asset} '${link}' will be broken in ${this.name}. GitHub/GitLab repositories will be automatically detected. Otherwise, please provide the repository URL in package.json or use the --baseContentUrl and --baseImagesUrl options.`
						);
					}
				}

				title = title.replace(markdownPathRegex, urlReplace);
				const prefix = isImage ? this.baseImagesUrl : this.baseContentUrl;

				if (!prefix || !isLinkRelative) {
					return `${isImage}[${title}](${link})`;
				}

				const directory = isImage ? this.imagesDirectory : this.contentDirectory;
				return `${isImage}[${title}](${urljoin(prefix, this.toRepositoryPath(link, directory))})`;
			};

			// Replace Markdown links with urls
			contents = contents.replace(markdownPathRegex, urlReplace);

			// Replace <img> links with urls
			contents = contents.replace(/<(?:img|video)[^>]+src=["']([/.\w\s#-]+)['"][^>]*>/gm, (all, link) => {
				const isLinkRelative = !/^\w+:\/\//.test(link) && link[0] !== '#' && !link.startsWith('data:');

				if (!this.baseImagesUrl && isLinkRelative) {
					throw new Error(
						`Couldn't detect the repository where this extension is published. The image will be broken in ${this.name}. GitHub/GitLab repositories will be automatically detected. Otherwise, please provide the repository URL in package.json or use the --baseContentUrl and --baseImagesUrl options.`
					);
				}
				const prefix = this.baseImagesUrl;

				if (!prefix || !isLinkRelative) {
					return all;
				}

				return all.replace(link, urljoin(prefix, this.toRepositoryPath(link, this.imagesDirectory)));
			});

			if ((this.gitHubIssueLinking && this.isGitHub) || (this.gitLabIssueLinking && this.isGitLab)) {
				const markdownIssueRegex = /(\s|\n)([\w\d_-]+\/[\w\d_-]+)?#(\d+)\b/g;
				const issueReplace = (
					all: string,
					prefix: string,
					ownerAndRepositoryName: string,
					issueNumber: string
				): string => {
					let result = all;
					let owner: string | undefined;
					let repositoryName: string | undefined;

					if (ownerAndRepositoryName) {
						[owner, repositoryName] = ownerAndRepositoryName.split('/', 2);
					}

					if (owner && repositoryName && issueNumber) {
						// Issue in external repository
						const issueUrl = this.isGitHub
							? urljoin('https://github.com', owner, repositoryName, 'issues', issueNumber)
							: urljoin('https://gitlab.com', owner, repositoryName, '-', 'issues', issueNumber);
						result = prefix + `[${owner}/${repositoryName}#${issueNumber}](${issueUrl})`;
					} else if (!owner && !repositoryName && issueNumber && this.repositoryUrl) {
						// Issue in own repository
						result =
							prefix +
							`[#${issueNumber}](${this.isGitHub
								? urljoin(this.repositoryUrl, 'issues', issueNumber)
								: urljoin(this.repositoryUrl, '-', 'issues', issueNumber)
							})`;
					}

					return result;
				};
				// Replace Markdown issue references with urls
				contents = contents.replace(markdownIssueRegex, issueReplace);
			}
		}

		const html = marked.parse(contents, { async: false });
		const document = parse(html);
		const images: DefaultTreeAdapterTypes.Element[] = [];
		let hasSvg = false;
		const nodes: DefaultTreeAdapterTypes.Node[] = [document];

		while (nodes.length > 0) {
			const node = nodes.pop()!;

			if ('tagName' in node) {
				if (node.tagName === 'img') {
					images.push(node);
				} else if (node.tagName === 'svg') {
					hasSvg = true;
				}
			}

			const children = 'content' in node
				? node.content.childNodes
				: 'childNodes' in node
					? node.childNodes
					: [];

			for (let index = children.length - 1; index >= 0; index--) {
				nodes.push(children[index]);
			}
		}

		if (this.rewriteRelativeLinks) {
			for (const image of images) {
				const rawSrc = image.attrs.find(attribute => attribute.name === 'src')?.value;

				if (!rawSrc) {
					throw new Error(`Images in ${this.name} must have a source.`);
				}

				const src = decodeURI(rawSrc);
				let srcUrl: url.URL

				try {
					srcUrl = new url.URL(src);
				} catch (err) {
					throw new Error(`Invalid image source in ${this.name}: ${src}`);
				}

				if (/^data:$/i.test(srcUrl.protocol) && /^image\//i.test(srcUrl.pathname)) {
					if (/^image\/svg/i.test(srcUrl.pathname)) {
						throw new Error(`SVG data URLs are not allowed in ${this.name}: ${src}`);
					}

					continue;
				}

				if (!/^https:$/i.test(srcUrl.protocol)) {
					throw new Error(`Images in ${this.name} must come from an HTTPS source: ${src}`);
				}

				if (/\.svg$/i.test(srcUrl.pathname) && !isHostTrusted(srcUrl)) {
					throw new Error(
						`SVGs are restricted in ${this.name}; please use other file image formats, such as PNG: ${src}`
					);
				}
			}
		}

		if (hasSvg) {
			throw new Error(`SVG tags are not allowed in ${this.name}.`);
		}

		return {
			path: file.path,
			contents: Buffer.from(contents, 'utf8'),
			originalPath: file.originalPath
		};
	}

	// GitHub heuristics
	private guessBaseUrls(
		githostBranch: string | undefined
	): { content: string; images: string; repository: string } | undefined {
		let repository = null;

		if (typeof this.manifest.repository === 'string') {
			repository = this.manifest.repository;
		} else if (this.manifest.repository && typeof this.manifest.repository['url'] === 'string') {
			repository = this.manifest.repository['url'];
		}

		if (!repository) {
			return undefined;
		}

		const gitHubRegex = /(?<domain>github(\.com\/|:))(?<project>(?:[^/]+)\/(?:[^/]+))(\/|$)/;
		const gitLabRegex = /(?<domain>gitlab(\.com\/|:))(?<project>(?:[^/]+)(\/(?:[^/]+))+)(\/|$)/;
		const match = ((gitHubRegex.exec(repository) || gitLabRegex.exec(repository)) as unknown) as {
			groups: Record<string, string>;
		};

		if (!match) {
			return undefined;
		}

		const project = match.groups.project.replace(/\.git$/i, '');
		const branchName = githostBranch ? githostBranch : 'HEAD';

		if (/^github/.test(match.groups.domain)) {
			return {
				content: `https://github.com/${project}/blob/${branchName}`,
				images: `https://github.com/${project}/raw/${branchName}`,
				repository: `https://github.com/${project}`,
			};
		} else if (/^gitlab/.test(match.groups.domain)) {
			return {
				content: `https://gitlab.com/${project}/-/blob/${branchName}`,
				images: `https://gitlab.com/${project}/-/raw/${branchName}`,
				repository: `https://gitlab.com/${project}`,
			};
		}

		return undefined;
	}

	// Like on GitHub and GitLab, relative links resolve against the extension's directory and links starting with '/' against the repository root
	private toRepositoryPath(link: string, directory: string | undefined): string {
		return path.posix.normalize(directory && !link.startsWith('/') ? `${directory}/${link}` : link);
	}

	// npm's repository.directory: the extension's folder inside a monorepo, as an encoded URL path
	private getRepositoryDirectory(): string | undefined {
		const repository = this.manifest.repository;

		if (!repository || typeof repository !== 'object' || typeof repository.directory !== 'string' || !repository.directory.isWellFormed()) {
			return undefined;
		}

		const directory = path.posix.normalize(repository.directory.replace(/\\/g, '/').replace(/^\/+/, '')).replace(/\/+$/, '');

		if (directory === '.' || directory === '..' || directory.startsWith('../')) {
			return undefined;
		}

		// Encode every character that could end the URL or the Markdown around it, such as '#', '?' or ')'
		return directory
			.split('/')
			.map(segment => encodeURIComponent(segment).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
			.join('/');
	}
}

export class ReadmeProcessor extends MarkdownProcessor {
	constructor(manifest: ManifestPackage, options: IPackageOptions = {}) {
		super(
			manifest,
			'README.md',
			options.readmePath ?? 'readme.md',
			'Microsoft.VisualStudio.Services.Content.Details',
			options
		);
	}

	override async processFile(file: IFile): Promise<IFile> {
		file = { ...file, originalPath: !isInMemoryFile(file) ? file.localPath : undefined, path: 'extension/readme.md' };
		return await super.processFile(file, file.path);
	}

	override async onEnd(): Promise<void> {
		if (this.options.readmePath && this.filesProcessed === 0) {
			throw new Error(`The provided readme file (${this.options.readmePath}) could not be found.`);
		}
	}
}

export class ChangelogProcessor extends MarkdownProcessor {
	constructor(manifest: ManifestPackage, options: IPackageOptions = {}) {
		super(
			manifest,
			'CHANGELOG.md',
			options.changelogPath ?? 'changelog.md',
			'Microsoft.VisualStudio.Services.Content.Changelog',
			options
		);
	}

	override async processFile(file: IFile): Promise<IFile> {
		file = { ...file, originalPath: !isInMemoryFile(file) ? file.localPath : undefined, path: 'extension/changelog.md' };
		return await super.processFile(file, file.path);
	}

	override async onEnd(): Promise<void> {
		if (this.options.changelogPath && this.filesProcessed === 0) {
			throw new Error(`The provided changelog file (${this.options.changelogPath}) could not be found.`);
		}
	}
}

export class LicenseProcessor extends BaseProcessor {
	private didFindLicense = false;
	private expectedLicenseName: string;
	filter: (name: string) => boolean;

	constructor(manifest: ManifestPackage, private readonly options: IPackageOptions = {}) {
		super(manifest);

		const match = /^SEE LICENSE IN (.*)$/.exec(manifest.license || '');

		if (!match || !match[1]) {
			this.expectedLicenseName = 'LICENSE, LICENSE.md, or LICENSE.txt';
			this.filter = name => name.startsWith('extension/') && isDefaultLicenseFile(util.vsixPathToFilePath(name));
		} else {
			this.expectedLicenseName = match[1];
			const regexp = new RegExp(`^${util.filePathToVsixPath(match[1])}$`);
			this.filter = regexp.test.bind(regexp);
		}

		delete this.vsix.license;
	}

	onFile(file: IFile): Promise<IFile> {
		if (!this.didFindLicense) {
			let normalizedPath = util.normalize(file.path);

			if (this.filter(normalizedPath)) {
				if (!path.extname(normalizedPath)) {
					file.path += '.txt';
					normalizedPath += '.txt';
				}

				this.assets.push({ type: 'Microsoft.VisualStudio.Services.Content.License', path: normalizedPath });
				this.vsix.license = normalizedPath;
				this.didFindLicense = true;
			}
		}

		return Promise.resolve(file);
	}

	async onEnd(): Promise<void> {
		if (!this.didFindLicense && !this.options.skipLicense) {
			util.log.warn(`${this.expectedLicenseName} not found`);

			if (!/^y$/i.test(await util.read('Do you want to continue? [y/N] '))) {
				throw new Error('Aborted');
			}
		}
	}
}

class LaunchEntryPointProcessor extends BaseProcessor {
	private seenFiles: Set<string> = new Set<string>();

	constructor(manifest: ManifestPackage) {
		super(manifest);
	}

	onFile(file: IFile): Promise<IFile> {
		this.seenFiles.add(util.normalize(file.path));
		return Promise.resolve(file);
	}

	private hasSeenEntrypointFile(filePath: string): boolean {
		return this.seenFiles.has(filePath) || this.seenFiles.has(filePath + '.js');
	}

	async onEnd(): Promise<void> {
		const missingEntryPoints: string[] = [];

		if (this.manifest.main) {
			const mainPath = util.normalize(path.join('extension', this.manifest.main));
			if (!this.hasSeenEntrypointFile(mainPath)) {
				missingEntryPoints.push(mainPath);
			}
		}

		if (this.manifest.browser) {
			const browserPath = util.normalize(path.join('extension', this.manifest.browser));
			if (!this.hasSeenEntrypointFile(browserPath)) {
				missingEntryPoints.push(browserPath);
			}
		}

		if (missingEntryPoints.length > 0) {
			const files: string = missingEntryPoints.join(',\n  ');
			const hint = this.manifest.files && this.manifest.files.length > 0
				? `Make sure these files exist and are included by your "files" field in 'package.json'`
				: `Make sure these files exist and aren't ignored by '.vscodeignore'`;
			throw new Error(`Extension entrypoint(s) missing. ${hint}:\n  ${files}`);
		}
	}
}

class IconProcessor extends BaseProcessor {
	private icon: string | undefined;
	private didFindIcon = false;

	constructor(manifest: ManifestPackage) {
		super(manifest);

		this.icon = manifest.icon && path.posix.normalize(util.filePathToVsixPath(manifest.icon));
		delete this.vsix.icon;
	}

	onFile(file: IFile): Promise<IFile> {
		const normalizedPath = util.normalize(file.path);
		if (normalizedPath === this.icon) {
			this.didFindIcon = true;
			this.assets.push({ type: 'Microsoft.VisualStudio.Services.Icons.Default', path: normalizedPath });
			this.vsix.icon = this.icon;
		}
		return Promise.resolve(file);
	}

	async onEnd(): Promise<void> {
		if (this.icon && !this.didFindIcon) {
			return Promise.reject(new Error(`The specified icon '${this.icon}' wasn't found in the extension.`));
		}
	}
}

const ValidExtensionKinds = new Set(['ui', 'workspace']);

export function isWebKind(manifest: ManifestPackage): boolean {
	const extensionKind = getExtensionKind(manifest);
	return extensionKind.some(kind => kind === 'web');
}

const extensionPointExtensionKindsMap = new Map<string, ExtensionKind[]>();
extensionPointExtensionKindsMap.set('jsonValidation', ['workspace', 'web']);
extensionPointExtensionKindsMap.set('localizations', ['ui', 'workspace']);
extensionPointExtensionKindsMap.set('debuggers', ['workspace']);
extensionPointExtensionKindsMap.set('terminal', ['workspace']);
extensionPointExtensionKindsMap.set('typescriptServerPlugins', ['workspace']);
extensionPointExtensionKindsMap.set('markdown.previewStyles', ['workspace', 'web']);
extensionPointExtensionKindsMap.set('markdown.previewScripts', ['workspace', 'web']);
extensionPointExtensionKindsMap.set('markdown.markdownItPlugins', ['workspace', 'web']);
extensionPointExtensionKindsMap.set('html.customData', ['workspace', 'web']);
extensionPointExtensionKindsMap.set('css.customData', ['workspace', 'web']);

function getExtensionKind(manifest: ManifestPackage): ExtensionKind[] {
	const deduced = deduceExtensionKinds(manifest);

	// check the manifest
	if (manifest.extensionKind) {
		const result: ExtensionKind[] = Array.isArray(manifest.extensionKind)
			? manifest.extensionKind
			: manifest.extensionKind === 'ui'
				? ['ui', 'workspace']
				: [manifest.extensionKind];

		// Add web kind if the extension can run as web extension
		if (deduced.includes('web') && !result.includes('web')) {
			result.push('web');
		}

		return result;
	}

	return deduced;
}

function deduceExtensionKinds(manifest: ManifestPackage): ExtensionKind[] {
	// Not an UI extension if it has main
	if (manifest.main) {
		if (manifest.browser) {
			return ['workspace', 'web'];
		}
		return ['workspace'];
	}

	if (manifest.browser) {
		return ['web'];
	}

	let result: ExtensionKind[] = ['ui', 'workspace', 'web'];

	const isNonEmptyArray = (obj: any) => Array.isArray(obj) && obj.length > 0;
	// Extension pack defaults to workspace,web extensionKind
	if (isNonEmptyArray(manifest.extensionPack) || isNonEmptyArray(manifest.extensionDependencies)) {
		result = ['workspace', 'web'];
	}

	if (manifest.contributes) {
		for (const contribution of Object.keys(manifest.contributes)) {
			const supportedExtensionKinds = extensionPointExtensionKindsMap.get(contribution);
			if (supportedExtensionKinds) {
				result = result.filter(extensionKind => supportedExtensionKinds.indexOf(extensionKind) !== -1);
			}
		}
	}

	return result;
}

export class NLSProcessor extends BaseProcessor {
	private translations: { [path: string]: string } = Object.create(null);

	constructor(manifest: ManifestPackage) {
		super(manifest);

		if (
			!manifest.contributes ||
			!manifest.contributes.localizations ||
			manifest.contributes.localizations.length === 0
		) {
			return;
		}

		const localizations = manifest.contributes.localizations;
		const translations: { [languageId: string]: string } = Object.create(null);

		// take last reference in the manifest for any given language
		for (const localization of localizations) {
			for (const translation of localization.translations) {
				if (translation.id === 'vscode' && !!translation.path) {
					const translationPath = util.normalize(translation.path.replace(/^\.[\/\\]/, ''));
					translations[localization.languageId.toUpperCase()] = util.filePathToVsixPath(translationPath);
				}
			}
		}

		// invert the map for later easier retrieval
		for (const languageId of Object.keys(translations)) {
			this.translations[translations[languageId]] = languageId;
		}
	}

	onFile(file: IFile): Promise<IFile> {
		const normalizedPath = util.normalize(file.path);
		const language = this.translations[normalizedPath];

		if (language) {
			this.assets.push({ type: `Microsoft.VisualStudio.Code.Translation.${language}`, path: normalizedPath });
		}

		return Promise.resolve(file);
	}
}

export class ValidationProcessor extends BaseProcessor {
	private files = new Map<string, string[]>();
	private duplicates = new Set<string>();

	async onFile(file: IFile): Promise<IFile> {
		const lower = file.path.toLowerCase();
		const existing = this.files.get(lower);

		if (existing) {
			this.duplicates.add(lower);
			existing.push(file.path);
		} else {
			this.files.set(lower, [file.path]);
		}

		return file;
	}

	async onEnd() {
		if (this.duplicates.size === 0) {
			return;
		}

		const messages = [
			`The following files have the same case insensitive path, which isn't supported by the VSIX format:`,
		];

		for (const lower of this.duplicates) {
			for (const filePath of this.files.get(lower)!) {
				messages.push(`  - ${filePath}`);
			}
		}

		throw new Error(messages.join('\n'));
	}
}

export function validateManifestForPackaging(manifest: UnverifiedManifest): ManifestPackage {

	if (!manifest.engines) {
		throw new Error('Manifest missing field: engines');
	}
	const engines = { ...manifest.engines, vscode: validateEngineCompatibility(manifest.engines.vscode) };
	const name = validateExtensionName(manifest.name);
	const version = validateVersion(manifest.version);
	// allow users to package an extension without a publisher for testing reasons
	const publisher = manifest.publisher ? validatePublisher(manifest.publisher) : undefined;


	if (manifest.pricing && !['Free', 'Trial'].includes(manifest.pricing)) {
		throw new Error('Pricing can only be "Free" or "Trial"');
	}

	const hasActivationEvents = !!manifest.activationEvents;
	const hasImplicitLanguageActivationEvents = manifest.contributes?.languages;
	const hasOtherImplicitActivationEvents =
		manifest.contributes?.commands ||
		manifest.contributes?.authentication ||
		manifest.contributes?.customEditors ||
		manifest.contributes?.views;
	const hasImplicitActivationEvents = hasImplicitLanguageActivationEvents || hasOtherImplicitActivationEvents;

	const hasMain = !!manifest.main;
	const hasBrowser = !!manifest.browser;

	let parsedEngineVersion: string;
	try {
		const engineSemver = parsePackageSpec(`vscode@${engines.vscode}`);
		parsedEngineVersion = engineSemver.version;
	} catch (err) {
		throw new Error('Failed to parse semver of engines.vscode');
	}

	if (
		hasActivationEvents ||
		((engines.vscode === '*' || semver.satisfies(parsedEngineVersion, '>=1.74', { includePrerelease: true })) &&
			hasImplicitActivationEvents)
	) {
		if (!hasMain && !hasBrowser && (hasActivationEvents || !hasImplicitLanguageActivationEvents)) {
			throw new Error(
				"Manifest needs either a 'main' or 'browser' property, given it has a 'activationEvents' property."
			);
		}
	} else if (hasMain) {
		throw new Error("Manifest needs the 'activationEvents' property, given it has a 'main' property.");
	} else if (hasBrowser) {
		throw new Error("Manifest needs the 'activationEvents' property, given it has a 'browser' property.");
	}

	if (manifest.devDependencies && manifest.devDependencies['@types/vscode']) {
		validateVSCodeTypesCompatibility(engines.vscode, manifest.devDependencies['@types/vscode']);
	}

	if (/\.svg$/i.test(manifest.icon || '')) {
		throw new Error(`SVGs can't be used as icons: ${manifest.icon}`);
	}

	(manifest.badges ?? []).forEach(badge => {
		const decodedUrl = decodeURI(badge.url);
		let srcUrl: url.URL;

		try {
			srcUrl = new url.URL(decodedUrl);
		} catch (err) {
			throw new Error(`Badge URL is invalid: ${badge.url}`);
		}

		if (!/^https:$/i.test(srcUrl.protocol)) {
			throw new Error(`Badge URLs must come from an HTTPS source: ${badge.url}`);
		}

		if (/\.svg$/i.test(srcUrl.pathname) && !isHostTrusted(srcUrl)) {
			throw new Error(`Badge SVGs are restricted. Please use other file image formats, such as PNG: ${badge.url}`);
		}
	});

	Object.keys(manifest.dependencies || {}).forEach(dep => {
		if (dep === 'vscode') {
			throw new Error(
				`You should not depend on 'vscode' in your 'dependencies'. Did you mean to add it to 'devDependencies'?`
			);
		}
	});

	if (manifest.extensionKind) {
		const extensionKinds = Array.isArray(manifest.extensionKind) ? manifest.extensionKind : [manifest.extensionKind];

		for (const kind of extensionKinds) {
			if (!ValidExtensionKinds.has(kind)) {
				throw new Error(
					`Manifest contains invalid value '${kind}' in the 'extensionKind' property. Allowed values are ${[
						...ValidExtensionKinds,
					]
						.map(k => `'${k}'`)
						.join(', ')}.`
				);
			}
		}
	}

	if (manifest.sponsor) {
		let isValidSponsorUrl = true;
		try {
			const sponsorUrl = new url.URL(manifest.sponsor.url);
			isValidSponsorUrl = /^(https|http):$/i.test(sponsorUrl.protocol);
		} catch (error) {
			isValidSponsorUrl = false;
		}
		if (!isValidSponsorUrl) {
			throw new Error(
				`Manifest contains invalid value '${manifest.sponsor.url}' in the 'sponsor' property. It must be a valid URL with a HTTP or HTTPS protocol.`
			);
		}
	}

	validateExtensionDependencies(manifest.extensionDependencies, 'extensionDependencies');
	validateExtensionDependencies(manifest.extensionPack, 'extensionPack');

	return {
		...manifest,
		name,
		version,
		engines,
		publisher,
	};
}

export function readManifest(cwd = process.cwd(), nls = true): Promise<ManifestPackage> {
	const manifestPath = path.join(cwd, 'package.json');
	const manifestNLSPath = path.join(cwd, 'package.nls.json');

	const manifest = fs.promises
		.readFile(manifestPath, 'utf8')
		.catch(() => Promise.reject(`Extension manifest not found: ${manifestPath}`))
		.then<UnverifiedManifest>(manifestStr => {
			try {
				return Promise.resolve(JSON.parse(manifestStr));
			} catch (e) {
				console.error(`Error parsing 'package.json' manifest file: not a valid JSON file.`);
				throw e;
			}
		})
		.then(validateManifestForPackaging);

	if (!nls) {
		return manifest;
	}

	const manifestNLS = fs.promises
		.readFile(manifestNLSPath, 'utf8')
		.catch<string | undefined>(err => (err.code !== 'ENOENT' ? Promise.reject(err) : Promise.resolve(undefined)))
		.then<ITranslations | undefined>(raw => {
			if (!raw) {
				return Promise.resolve(undefined);
			}

			try {
				return Promise.resolve(jsonc.parse(raw));
			} catch (e) {
				console.error(`Error parsing JSON manifest translations file: ${manifestNLSPath}`);
				throw e;
			}
		});

	return Promise.all([manifest, manifestNLS]).then(([manifest, translations]) => {
		if (!translations) {
			return manifest;
		}
		return patchNLS(manifest, translations);
	});
}

const escapeChars = new Map([
	["'", '&apos;'],
	['"', '&quot;'],
	['<', '&lt;'],
	['>', '&gt;'],
	['&', '&amp;'],
]);

function escape(value: any): string {
	return String(value).replace(/(['"<>&])/g, (_, char) => escapeChars.get(char)!);
}

export async function toVsixManifest(vsix: VSIX): Promise<string> {
	return `<?xml version="1.0" encoding="utf-8"?>
	<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
		<Metadata>
			<Identity Language="en-US" Id="${escape(vsix.id)}" Version="${escape(vsix.version)}" Publisher="${escape(
		vsix.publisher
	)}" ${vsix.target ? `TargetPlatform="${escape(vsix.target)}"` : ''}/>
			<DisplayName>${escape(vsix.displayName)}</DisplayName>
			<Description xml:space="preserve">${escape(vsix.description)}</Description>
			<Tags>${escape(vsix.tags)}</Tags>
			<Categories>${escape(vsix.categories)}</Categories>
			<GalleryFlags>${escape(vsix.flags)}</GalleryFlags>
			${!vsix.badges
			? ''
			: `<Badges>${vsix.badges
				.map(
					badge =>
						`<Badge Link="${escape(badge.href)}" ImgUri="${escape(badge.url)}" Description="${escape(
							badge.description
						)}" />`
				)
				.join('\n')}</Badges>`
		}
			<Properties>
				<Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escape(vsix.engine)}" />
				<Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="${escape(vsix.extensionDependencies)}" />
				<Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="${escape(vsix.extensionPack)}" />
				<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${escape(vsix.extensionKind)}" />
				<Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="${escape(vsix.localizedLanguages)}" />
				<Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="${escape(vsix.enabledApiProposals)}" />
				${vsix.preRelease ? `<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="${escape(vsix.preRelease)}" />` : ''}
				${vsix.executesCode ? `<Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="${escape(vsix.executesCode)}" />` : ''}
				${vsix.sponsorLink
			? `<Property Id="Microsoft.VisualStudio.Code.SponsorLink" Value="${escape(vsix.sponsorLink)}" />`
			: ''
		}
				${!vsix.links.repository
			? ''
			: `<Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${escape(vsix.links.repository)}" />
				<Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="${escape(vsix.links.repository)}" />
				${vsix.links.github
				? `<Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${escape(vsix.links.github)}" />`
				: `<Property Id="Microsoft.VisualStudio.Services.Links.Repository" Value="${escape(
					vsix.links.repository
				)}" />`
			}`
		}
				${vsix.links.bugs
			? `<Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${escape(vsix.links.bugs)}" />`
			: ''
		}
				${vsix.links.homepage
			? `<Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="${escape(vsix.links.homepage)}" />`
			: ''
		}
				${vsix.galleryBanner.color
			? `<Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="${escape(
				vsix.galleryBanner.color
			)}" />`
			: ''
		}
				${vsix.galleryBanner.theme
			? `<Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="${escape(
				vsix.galleryBanner.theme
			)}" />`
			: ''
		}
				<Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="${escape(vsix.githubMarkdown)}" />
				<Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="${escape(vsix.pricing)}"/>

				${vsix.enableMarketplaceQnA !== undefined
			? `<Property Id="Microsoft.VisualStudio.Services.EnableMarketplaceQnA" Value="${escape(
				vsix.enableMarketplaceQnA
			)}" />`
			: ''
		}
				${vsix.customerQnALink !== undefined
			? `<Property Id="Microsoft.VisualStudio.Services.CustomerQnALink" Value="${escape(
				vsix.customerQnALink
			)}" />`
			: ''
		}
			</Properties>
			${vsix.license ? `<License>${escape(vsix.license)}</License>` : ''}
			${vsix.icon ? `<Icon>${escape(vsix.icon)}</Icon>` : ''}
		</Metadata>
		<Installation>
			<InstallationTarget Id="Microsoft.VisualStudio.Code"/>
		</Installation>
		<Dependencies/>
		<Assets>
			<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="${util.filePathToVsixPath('package.json')}" Addressable="true" />
			${vsix.assets
			.map(asset => `<Asset Type="${escape(asset.type)}" Path="${escape(asset.path)}" Addressable="true" />`)
			.join('\n')}
		</Assets>
	</PackageManifest>`;
}

const defaultMimetypes = new Map<string, string>([
	['.json', 'application/json'],
	['.vsixmanifest', 'text/xml'],
]);

export async function toContentTypes(files: IFile[]): Promise<string> {
	const mimetypes = new Map<string, string>(defaultMimetypes);

	for (const file of files) {
		const ext = path.extname(file.path).toLowerCase();

		if (ext) {
			mimetypes.set(ext, mime.lookup(ext));
		}
	}

	const contentTypes: string[] = [];
	for (const [extension, contentType] of mimetypes) {
		contentTypes.push(`<Default Extension="${extension}" ContentType="${contentType}"/>`);
	}

	// The files array passed into this function has non-deterministic order
	// depending on filesystem directory traversal. This leads to the order of
	// the "Default" elements changing from build to build, which prevents
	// reproducible vsix files. To fix this, this sorts the contentTypes array
	// to ensure they are listed in the same order regardless of the order of
	// the files array.
	const sortedContentTypes = contentTypes.sort();

	return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${sortedContentTypes.join('')}</Types>
`;
}

const defaultIgnore = [
	'.vscodeignore',
	'package-lock.json',
	'pnpm-lock.yaml',
	'pnpm-workspace.yaml',
	'npm-debug.log',
	'yarn.lock',
	'yarn-error.log',
	'npm-shrinkwrap.json',
	'.editorconfig',
	'.npmrc',
	'.yarnrc',
	'.gitattributes',
	'*.todo',
	'tslint.yaml',
	'.eslintrc*',
	'.babelrc*',
	'.prettierrc*',
	'.cz-config.js',
	'.commitlintrc*',
	'webpack.config.js',
	'ISSUE_TEMPLATE.md',
	'CONTRIBUTING.md',
	'PULL_REQUEST_TEMPLATE.md',
	'CODE_OF_CONDUCT.md',
	'.github',
	'.travis.yml',
	'appveyor.yml',
	'**/.git',
	'**/.git/**',
	'**/*.vsix',
	'**/.DS_Store',
	'**/*.vsixmanifest',
	'**/.vscode-test/**',
	'**/.vscode-test-web/**',
];

/**
 * The file system the crawler reads directories through.
 *
 * `tinyglobby` skips symbolic links altogether when `followSymbolicLinks` is disabled, while
 * vsce treats them as regular files instead (see the `--follow-symlinks` option). Presenting
 * symbolic links to the crawler as regular files keeps them in the result without recursing
 * into symlinked directories.
 *
 * Directories that `excludesDirectory` returns true for, given their path in the package, are
 * hidden from the crawler so it doesn't read them at all.
 */
function createCrawlerFileSystem(cwd: string, dep: DependencyPath, excludesDirectory: (relativePath: string) => boolean): FileSystemAdapter {
	const isIncluded = (entry: fs.Dirent, dir: string) => {
		if (!entry.isDirectory()) {
			return true;
		}

		const relativePath = pathInPackage(cwd, dep, path.relative(dep.localPath, path.join(dir, entry.name)));

		// Files below `cwd` or its parents (`''`, `..`, `../..`) aren't listed under that path, as `..`
		// resolves away, so they can't be excluded by it. A dependency root can be a parent of `cwd`.
		return /^(\.\.(\/\.\.)*)?$/.test(relativePath) || !excludesDirectory(relativePath);
	};
	const toEntries = (dir: string, entries: fs.Dirent[]) =>
		entries.map(asFile).filter(entry => isIncluded(entry, dir));

	return {
		readdir: (
			dir: string,
			options: { withFileTypes: true },
			callback: (err: NodeJS.ErrnoException | null, entries: fs.Dirent[]) => void
		) => fs.readdir(dir, options, (err, entries) => callback(err, err ? entries : toEntries(dir, entries))),
		readdirSync: (dir: string, options: { withFileTypes: true }) => toEntries(dir, fs.readdirSync(dir, options)),
	} as unknown as FileSystemAdapter;
}

function asFile(entry: fs.Dirent): fs.Dirent {
	if (!entry.isSymbolicLink()) {
		return entry;
	}

	return Object.create(entry, {
		isFile: { value: () => true },
		isDirectory: { value: () => false },
		isSymbolicLink: { value: () => false },
	}) as fs.Dirent;
}

/**
 * `glob` matched patterns case-insensitively on Windows and macOS and case-sensitively
 * everywhere else, based on `process.platform` rather than on the actual filesystem.
 * `tinyglobby` always matches case-sensitively, so this keeps the previous behaviour, which
 * matters for the `node_modules` folder being ignored regardless of how it is cased on disk.
 * Keep this keyed off the platform: probing the filesystem instead would change what is
 * packaged on case-sensitive macOS volumes and case-insensitive Linux mounts.
 */
const caseSensitiveMatch = process.platform !== 'win32' && process.platform !== 'darwin';

function pathInPackage(cwd: string, dep: DependencyPath, file: string): string {
	// npm can list a parent of cwd. Resolve the file before making it relative, so ../ext/src is src.
	return util.normalize(path.relative(cwd, path.join(cwd, dep.path, file)));
}

/**
 * A file included in the extension's package.
 * @public
 */
export interface IListFile {
	/**
	 * The path of the file in the package, relative to the extension root and with `/` separators.
	 * Dependencies are always under `node_modules/`, in the folder Node.js resolves them from.
	 */
	readonly path: string;

	/**
	 * The path of the file on disk. With pnpm this can be outside the extension folder, for example
	 * in the workspace root's `node_modules` folder or in another workspace package.
	 */
	readonly localPath: string;
}

async function collectAllFiles(
	cwd: string,
	dependencies: import('./npm').PackageManager | undefined,
	dependencyEntryPoints?: string[],
	followSymlinks: boolean = true,
	excludesDirectory: (relativePath: string) => boolean = () => false
): Promise<IListFile[]> {
	let packageManager = dependencies;
	if (packageManager === undefined) {
		packageManager = await detectYarn(cwd) ? 'yarn' : await detectPnpm(cwd) ? 'pnpm' : 'npm';
	}
	const deps: DependencyPath[] = packageManager === 'pnpm'
		? await getPnpmDependencies(cwd, dependencyEntryPoints)
		: (await getDependencies(cwd, packageManager, dependencyEntryPoints)).map(localPath => ({
			localPath,
			path: path.relative(cwd, localPath).replace(/\\/g, '/'),
		}));
	// Excluded directories are only skipped when symlinks aren't followed: the crawler reads a
	// followed symlinked directory through its real path, not the path its files are listed under.
	const promises = deps.map(dep =>
		glob('**', {
			cwd: dep.localPath,
			onlyFiles: true,
			followSymbolicLinks: followSymlinks,
			fs: followSymlinks ? undefined : createCrawlerFileSystem(cwd, dep, excludesDirectory),
			caseSensitiveMatch,
			dot: true,
			ignore: ['node_modules/**'],
		}).then(files =>
			files.map(file => ({
				path: pathInPackage(cwd, dep, file),
				localPath: path.join(dep.localPath, file),
			}))
		)
	);

	return Promise.all(promises).then(util.flatten);
}

function getDependenciesOption(options: IPackageOptions): import('./npm').PackageManager | undefined {
	if (options.dependencies === false) {
		return 'none';
	}
	if (options.useYarn && options.usePnpm) {
		throw new Error('Cannot use both yarn and pnpm.');
	}
	if (options.usePnpm) {
		return 'pnpm';
	}

	switch (options.useYarn) {
		case true:
			return 'yarn';
		case false:
			return 'npm';
		default:
			return undefined;
	}
}

interface IIgnoreRules {
	/** Whether a file, given its path relative to the extension folder, is packaged. */
	includes(file: string): boolean;
	/**
	 * Whether no file inside a directory, given its path relative to the extension folder, can be
	 * packaged. False whenever that can't be told from the directory path alone.
	 */
	excludesDirectory(directory: string): boolean;
}

/**
 * A file is packaged unless an `ignore` pattern matches it, or when a `negate` (`!`) pattern does.
 */
function createIgnoreRules(ignore: string[], negate: string[]): IIgnoreRules {
	const negatePatterns = negate.map(i => i.substr(1));
	const matchers = new Map<string, Minimatch>();
	const getMatcher = (pattern: string) => {
		let matcher = matchers.get(pattern);
		if (!matcher) {
			matcher = new Minimatch(pattern, minimatchOptions);
			matchers.set(pattern, matcher);
		}
		return matcher;
	};
	const matches = (filePath: string, pattern: string, partial = false) => getMatcher(pattern).match(filePath, partial);
	const compiles = (pattern: string) => {
		try {
			return !!getMatcher(pattern);
		} catch {
			return false;
		}
	};

	// A pattern ending in `/**` matches every file inside a directory when it matches `directory/`
	const directoryPatterns = ignore.filter(i => i === '**' || i.endsWith('/**'));
	const canExcludeDirectories =
		directoryPatterns.length > 0 &&
		// minimatch reads a negation like `!!foo` as "anything but `foo`", which could match anywhere
		!negatePatterns.some(n => n.startsWith('!')) &&
		// When minimatch rejects a pattern, read every directory so that filtering the files fails as before
		[...ignore, ...negatePatterns].every(compiles);

	return {
		includes: file => !ignore.some(i => matches(file, i)) || negatePatterns.some(n => matches(file, n)),
		excludesDirectory: directory =>
			canExcludeDirectories &&
			directoryPatterns.some(i => matches(`${directory}/`, i)) &&
			// A partial match means the negation could match a file inside the directory
			!negatePatterns.some(n => matches(directory, n, true)),
	};
}

async function collectFiles(
	cwd: string,
	dependencies: import('./npm').PackageManager | undefined,
	dependencyEntryPoints?: string[],
	ignoreFile?: string,
	manifestFileIncludes?: string[],
	readmePath?: string,
	followSymlinks: boolean = false
): Promise<IListFile[]> {
	readmePath = readmePath ?? 'README.md';
	const notIgnored = ['!package.json', `!${readmePath}`];

	const { rawIgnore, filesExcludes, usesFilesProperty } = await readIgnoreRules(cwd, ignoreFile, manifestFileIncludes);

	// Parse raw ignore by splitting output into lines and filtering out empty lines and comments
	const parsedIgnore = rawIgnore
		.split(/[\n\r]/)
		.map(s => s.trim())
		.filter(s => !!s)
		.filter(i => !/^\s*#/.test(i));

	// Add '/**' to possible folder names
	const expandedIgnore = [...parsedIgnore, ...parsedIgnore.flatMap(i => getFolderContentsPattern(i) ?? [])];

	// Combine with default ignore list and split into ignore and negate list
	const [ignore, negate] = [...defaultIgnore, ...expandedIgnore, ...notIgnored].reduce<[string[], string[]]>(
		(r, e) => (!/^\s*!/.test(e) ? [[...r[0], e], r[1]] : [r[0], [...r[1], e]]),
		[[], []]
	);

	const rules = createIgnoreRules(ignore, negate);
	const allFiles = (
		await collectAllFiles(cwd, dependencies, dependencyEntryPoints, followSymlinks, directory =>
			rules.excludesDirectory(directory)
		)
	).filter(f => !/\r$/m.test(f.path));
	const included = allFiles.filter(f => rules.includes(f.path));

	// Like npm, package the license file even when the "files" property doesn't list it
	const files = usesFilesProperty ? await includeDefaultLicenseFile(allFiles, included) : included;

	// Remove files matching the exclude patterns of the "files" property, except for mandatory files
	if (filesExcludes.length === 0) {
		return files;
	}

	const excludes = [...filesExcludes, ...filesExcludes.flatMap(e => getFolderContentsPattern(e) ?? [])];
	return files.filter(
		f =>
			!excludes.some(e => minimatch(f.path, e, minimatchOptions)) ||
			notIgnored.some(n => minimatch(f.path, n.slice(1), minimatchOptions))
	);
}

/**
 * Adds a root license file to the files that a package.json "files" allowlist selected, unless the
 * allowlist already selected one. Only one regular file is added, picked by name so the result is
 * reproducible. This keeps the license the extension uses, and LicenseProcessor renaming LICENSE to
 * LICENSE.txt can't clash with another added license file.
 */
async function includeDefaultLicenseFile(allFiles: IListFile[], included: IListFile[]): Promise<IListFile[]> {
	if (included.some(file => isDefaultLicenseFile(file.path))) {
		return included;
	}

	const licenses = allFiles.filter(file => isDefaultLicenseFile(file.path));
	for (const file of licenses.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
		const stat = await fs.promises.stat(file.localPath).catch(() => undefined);

		if (stat?.isFile()) {
			return [...included, file];
		}
	}

	return included;
}

/**
 * Reads the ignore rules from the .vscodeignore file (or `ignoreFile`). When there is none, derives
 * them from the "files" property of package.json: everything is ignored except the include patterns.
 * `filesExcludes` holds the exclude patterns of the "files" property, which must be applied last.
 * `usesFilesProperty` tells whether the rules come from the "files" property.
 */
async function readIgnoreRules(
	cwd: string,
	ignoreFile: string | undefined,
	manifestFiles: string[] | undefined
): Promise<{ rawIgnore: string; filesExcludes: string[]; usesFilesProperty: boolean }> {
	try {
		return { rawIgnore: await fs.promises.readFile(ignoreFile || path.join(cwd, '.vscodeignore'), 'utf8'), filesExcludes: [], usesFilesProperty: false };
	} catch (err: any) {
		if (err.code !== 'ENOENT' || ignoreFile) {
			throw err;
		}
	}

	// No .vscodeignore file exists and "files" property not used in package.json
	if (!manifestFiles) {
		return { rawIgnore: '', filesExcludes: [], usesFilesProperty: false };
	}

	const { includes, excludes } = splitFilesPatterns(manifestFiles);
	return { rawIgnore: includes.map(file => `!${file}`).concat(['**']).join('\n\r'), filesExcludes: excludes, usesFilesProperty: true };
}

/**
 * Splits the "files" property of package.json into include patterns and exclude patterns.
 * Exclude patterns start with "!" and remove files matched by the include patterns, regardless
 * of where they appear in the list. All leading "!" are stripped so that an exclude pattern is
 * never treated as a minimatch negation.
 */
function splitFilesPatterns(patterns: string[]): { includes: string[]; excludes: string[] } {
	const includes: string[] = [];
	const excludes: string[] = [];

	for (const pattern of patterns) {
		const trimmed = pattern.trim();
		if (trimmed.startsWith('!')) {
			excludes.push(trimmed.replace(/^!+/, ''));
		} else {
			includes.push(pattern);
		}
	}

	return { includes, excludes };
}

/**
 * Returns a pattern matching the contents of `pattern` when it could name a folder, or
 * `undefined` when its last segment contains a wildcard.
 */
function getFolderContentsPattern(pattern: string): string | undefined {
	if (/(^|\/)[^/]*\*[^/]*$/.test(pattern)) {
		return undefined;
	}

	return /\/$/.test(pattern) ? `${pattern}**` : `${pattern}/**`;
}

export function processFiles(processors: IProcessor[], files: IFile[]): Promise<IFile[]> {
	const processedFiles = files.map(file => util.chain(file, processors, (file, processor) => processor.onFile(file)));

	return Promise.all(processedFiles).then(files => {
		return util.sequence(processors.map(p => () => p.onEnd())).then(() => {
			const assets = processors.reduce<IAsset[]>((r, p) => [...r, ...p.assets], []);
			const tags = [
				...processors.reduce<Set<string>>((r, p) => {
					for (const tag of p.tags) {
						if (tag) {
							r.add(tag);
						}
					}
					return r;
				}, new Set()),
			].join(',');
			const vsix = processors.reduce<VSIX>((r, p) => ({ ...r, ...p.vsix }), { assets, tags } as VSIX);

			return Promise.all([toVsixManifest(vsix), toContentTypes(files)]).then(result => {
				return [
					{ path: 'extension.vsixmanifest', contents: Buffer.from(result[0], 'utf8') },
					{ path: '[Content_Types].xml', contents: Buffer.from(result[1], 'utf8') },
					...files,
				];
			});
		});
	});
}

export function createDefaultProcessors(manifest: ManifestPackage, options: IPackageOptions = {}): IProcessor[] {
	return [
		new ManifestProcessor(manifest, options),
		new TagsProcessor(manifest),
		new ReadmeProcessor(manifest, options),
		new ChangelogProcessor(manifest, options),
		new LaunchEntryPointProcessor(manifest),
		new LicenseProcessor(manifest, options),
		new IconProcessor(manifest),
		new NLSProcessor(manifest),
		new ValidationProcessor(manifest),
	];
}

export function collect(manifest: ManifestPackage, options: IPackageOptions = {}): Promise<IFile[]> {
	const cwd = options.cwd || process.cwd();
	const packagedDependencies = options.dependencyEntryPoints || undefined;
	const ignoreFile = options.ignoreFile || undefined;
	const processors = createDefaultProcessors(manifest, options);

	return collectFiles(cwd, getDependenciesOption(options), packagedDependencies, ignoreFile, manifest.files, options.readmePath, options.followSymlinks).then(fileNames => {
		const files = fileNames.map(file => ({ path: util.filePathToVsixPath(file.path), localPath: file.localPath }));

		return processFiles(processors, files);
	});
}

function writeVsix(files: IFile[], packagePath: string): Promise<void> {
	return fs.promises
		.unlink(packagePath)
		.catch(err => (err.code !== 'ENOENT' ? Promise.reject(err) : Promise.resolve(null)))
		.then(
			() =>
				new Promise((c, e) => {
					const zip = new yazl.ZipFile();
					const zipOptions: Partial<yazl.Options> = {};

					// reproducible zip files
					const sde = process.env.SOURCE_DATE_EPOCH;
					if (sde) {
						const epoch = parseInt(sde);
						zipOptions.mtime = new Date(epoch * 1000);
						files = files.sort((a, b) => a.path.localeCompare(b.path))
					}

					files.forEach(f =>
						isInMemoryFile(f)
							? zip.addBuffer(typeof f.contents === 'string' ? Buffer.from(f.contents, 'utf8') : f.contents, f.path, { ...zipOptions, mode: f.mode })
							: zip.addFile(f.localPath, f.path, { ...zipOptions, mode: f.mode })
					);
					zip.end();

					const zipStream = fs.createWriteStream(packagePath);
					zip.outputStream.pipe(zipStream);

					zip.outputStream.once('error', e);
					zipStream.once('error', e);
					zipStream.once('finish', () => c());
				})
		);
}

function getDefaultPackageName(manifest: ManifestPackage, options: IPackageOptions): string {
	let version = manifest.version;

	if (options.version && !(options.updatePackageJson ?? true)) {
		version = options.version;
	}

	if (options.target) {
		return `${manifest.name}-${options.target}-${version}.vsix`;
	}

	return `${manifest.name}-${version}.vsix`;
}

export async function prepublish(cwd: string, manifest: ManifestPackage, useYarn?: boolean, usePnpm?: boolean): Promise<void> {
	if (!manifest.scripts || !manifest.scripts['vscode:prepublish']) {
		return;
	}
	if (useYarn && usePnpm) {
		throw new Error('Cannot use both yarn and pnpm.');
	}

	if (useYarn === undefined && usePnpm === undefined) {
		useYarn = await detectYarn(cwd);
		usePnpm = !useYarn && await detectPnpm(cwd);
	}

	const tool = useYarn ? 'yarn' : usePnpm ? 'pnpm' : 'npm';
	const prepublish = `${tool} run vscode:prepublish`;

	console.log(`Executing prepublish script '${prepublish}'...`);

	await new Promise<void>((c, e) => {
		// Use string command to avoid Node.js DEP0190 warning (args + shell: true is deprecated).
		const child = cp.spawn(prepublish, { cwd, shell: true, stdio: 'inherit' });
		child.on('exit', code => (code === 0 ? c() : e(`${tool} failed with exit code ${code}`)));
		child.on('error', e);
	});
}

async function getPackagePath(cwd: string, manifest: ManifestPackage, options: IPackageOptions = {}): Promise<string> {
	if (!options.packagePath) {
		return path.join(cwd, getDefaultPackageName(manifest, options));
	}

	try {
		const _stat = await fs.promises.stat(options.packagePath);

		if (_stat.isDirectory()) {
			return path.join(options.packagePath, getDefaultPackageName(manifest, options));
		} else {
			return options.packagePath;
		}
	} catch {
		return options.packagePath;
	}
}

function validateInstalledVSCodeTypes(cwd: string, manifest: ManifestPackage): void {
	if (!manifest.devDependencies?.['@types/vscode']) {
		return;
	}

	const installedVersion = getInstalledPackageVersion(cwd, '@types/vscode');
	if (installedVersion) {
		validateInstalledVSCodeTypesCompatibility(manifest.engines.vscode, installedVersion);
	}
}

export async function pack(options: IPackageOptions = {}): Promise<IPackageResult> {
	const cwd = options.cwd || process.cwd();
	const manifest = await readManifest(cwd);
	validateInstalledVSCodeTypes(cwd, manifest);
	const files = await collect(manifest, options);

	await printAndValidatePackagedFiles(files, cwd, manifest, options);

	if (options.version && !(options.updatePackageJson ?? true)) {
		manifest.version = options.version;
	}

	const packagePath = await getPackagePath(cwd, manifest, options);
	await writeVsix(files, path.resolve(packagePath));

	return { manifest, packagePath, files };
}

// The parts of @vscode/vsce-sign that vsce uses. It is an optional dependency, so vsce must build without its types.
interface IVsceSignResult {
	readonly code: string;
	readonly didExecute: boolean;
	readonly output?: string;
}

interface IVsceSign {
	generateManifest(vsixFilePath: string, manifestFilePath?: string): Promise<string>;
	verify(vsixFilePath: string, signatureArchiveFilePath: string, verbose?: boolean): Promise<IVsceSignResult>;
	zip(manifestFilePath: string, signatureFilePath: string, signatureArchiveFilePath?: string): Promise<string>;
	readonly ExtensionSignatureVerificationCode: { readonly Success: string };
	readonly ExtensionSignatureVerificationResult: new (...args: any[]) => IVsceSignResult;
}

// Load @vscode/vsce-sign only when signing, so everything else works without it.
export function loadVsceSign(): IVsceSign {
	try {
		require.resolve('@vscode/vsce-sign');
	} catch (err: any) {
		if (err?.code !== 'MODULE_NOT_FOUND') {
			throw err;
		}
		throw new Error(
			`Signing requires the optional dependency '@vscode/vsce-sign', which is not installed. Install it where @vscode/vsce is installed, for example with 'npm install @vscode/vsce-sign' (add '-g' for a global install), and try again.`,
			{ cause: err }
		);
	}
	// Resolved above, so any error from here on comes from @vscode/vsce-sign itself.
	return require('@vscode/vsce-sign');
}

export async function signPackage(packageFile: string, signTool: string): Promise<string> {
	if (!fs.existsSync(packageFile)) {
		throw new Error(`Package file not found: ${packageFile}`);
	}
	if (!fs.existsSync(signTool)) {
		throw new Error(`Sign tool not found: ${signTool}`);
	}

	const packageFolder = path.dirname(packageFile);
	const packageName = path.basename(packageFile, '.vsix');
	const manifestFile = path.join(packageFolder, `${packageName}.signature.manifest`);
	const signatureFile = path.join(packageFolder, `${packageName}.signature.p7s`); // CodeQL [SM03609] the parameters to execSync are checked above.
	const signatureZip = path.join(packageFolder, `${packageName}.signature.zip`);

	await generateManifest(packageFile, manifestFile);

	// Sign the manifest file to generate the signature file
	cp.execSync(`"${signTool}" "${manifestFile}" "${signatureFile}"`, { stdio: 'inherit' });

	return createSignatureArchive(manifestFile, signatureFile, signatureZip);
}

// vsce-sign's install script puts its binary in place, and package managers can block that script.
// A missing binary surfaces as an ENOENT result that was never executed, either rejected or returned.
function isVsceSignBinaryMissing(vsceSign: IVsceSign, result: unknown): boolean {
	return result instanceof vsceSign.ExtensionSignatureVerificationResult && !result.didExecute && result.code === 'ENOENT';
}

const vsceSignBinaryMissingMessage = `The @vscode/vsce-sign binary is missing, most likely because your package manager blocked its install script. Signing needs it.
Allow the install script for @vscode/vsce-sign:
  npm project:       npm approve-scripts @vscode/vsce-sign && npm rebuild @vscode/vsce-sign
  npm global or npx: add --allow-scripts=@vscode/vsce-sign to your "npm install -g" or "npx" command
  pnpm:              pnpm approve-builds, then select @vscode/vsce-sign
See https://github.com/microsoft/vscode-vsce#signing`;

async function runVsceSign<T>(task: (vsceSign: IVsceSign) => Promise<T>): Promise<T> {
	const vsceSign = loadVsceSign();
	let result: T;
	try {
		result = await task(vsceSign);
	} catch (err) {
		throw isVsceSignBinaryMissing(vsceSign, err) ? new Error(vsceSignBinaryMissingMessage) : err;
	}
	if (isVsceSignBinaryMissing(vsceSign, result)) {
		throw new Error(vsceSignBinaryMissingMessage);
	}
	return result;
}

// Generate the signature manifest file
export async function generateManifest(packageFile: string, outputFile?: string): Promise<string> {
	if (!outputFile) {
		const packageFolder = path.dirname(packageFile);
		const packageName = path.basename(packageFile, '.vsix');
		outputFile = path.join(packageFolder, `${packageName}.manifest`);
	}
	return runVsceSign(vsceSign => vsceSign.generateManifest(packageFile, outputFile));
}

export async function verifySignature(packageFile: string, manifestFile: string, signatureFile: string): Promise<void> {
	const vsceSign = loadVsceSign();
	const sigzipPath = await createSignatureArchive(manifestFile, signatureFile);
	try {
		const result = await runVsceSign(vsceSign => vsceSign.verify(packageFile, sigzipPath, true));
		console.log(`Signature verification result: ${result.code}`);
		if (result.output) {
			console.log(result.output)
		}
		if (result.code !== vsceSign.ExtensionSignatureVerificationCode.Success) {
			process.exitCode = 1;
		}
	} finally {
		await fs.promises.unlink(sigzipPath);
	}
}

// Create a signature zip file containing the manifest and signature file
export async function createSignatureArchive(manifestFile: string, signatureFile: string, outputFile?: string): Promise<string> {
	return runVsceSign(vsceSign => vsceSign.zip(manifestFile, signatureFile, outputFile));
}

export async function packageCommand(options: IPackageOptions = {}): Promise<any> {
	const cwd = options.cwd || process.cwd();
	const manifest = await readManifest(cwd);
	util.patchOptionsWithManifest(options, manifest);

	if (options.signTool) {
		// Fail before running scripts or bumping the version if signing can't work.
		loadVsceSign();
	}

	await prepublish(cwd, manifest, options.useYarn, options.usePnpm);
	await versionBump(options);

	const { packagePath, files } = await pack(options);

	if (options.signTool) {
		await signPackage(packagePath, options.signTool);
	}

	const stats = await fs.promises.stat(packagePath);
	const packageSize = util.bytesToString(stats.size);
	util.log.done(`Packaged: ${packagePath} ` + styleText('bold', `(${files.length} files, ${packageSize})`));
}

export interface IListFilesOptions {
	readonly cwd?: string;
	readonly manifest?: ManifestPackage;
	readonly useYarn?: boolean;
	readonly usePnpm?: boolean;
	readonly packagedDependencies?: string[];
	readonly ignoreFile?: string;
	readonly dependencies?: boolean;
	readonly prepublish?: boolean;
	readonly readmePath?: string;
	readonly followSymlinks?: boolean;
}

/**
 * Lists the files included in the extension's package.
 */
export async function listFiles(options: IListFilesOptions = {}): Promise<string[]> {
	return (await listFileEntries(options)).map(file => file.path);
}

/**
 * Lists the files included in the extension's package together with their
 * physical source paths.
 */
export async function listFileEntries(options: IListFilesOptions = {}): Promise<IListFile[]> {
	const cwd = options.cwd ?? process.cwd();
	const manifest = options.manifest ?? await readManifest(cwd);

	if (options.prepublish) {
		await prepublish(cwd, manifest, options.useYarn, options.usePnpm);
	}

	return await collectFiles(cwd, getDependenciesOption(options), options.packagedDependencies, options.ignoreFile, manifest.files, options.readmePath, options.followSymlinks);
}

// Same option names as `vsce package`, so the `vsce` options in package.json apply to both
interface ILSOptions extends Pick<IPackageOptions, 'useYarn' | 'usePnpm' | 'dependencyEntryPoints' | 'ignoreFile' | 'dependencies' | 'readmePath' | 'followSymlinks'> {
	readonly tree?: boolean;
}

/**
 * Lists the files included in the extension's package.
 */
export async function ls(options: ILSOptions = {}): Promise<void> {
	const cwd = process.cwd();
	const manifest = await readManifest(cwd);
	util.patchOptionsWithManifest(options, manifest);

	const files = await listFileEntries({
		cwd,
		manifest,
		useYarn: options.useYarn,
		usePnpm: options.usePnpm,
		packagedDependencies: options.dependencyEntryPoints,
		ignoreFile: options.ignoreFile,
		dependencies: options.dependencies,
		readmePath: options.readmePath,
		followSymlinks: options.followSymlinks,
	});

	if (options.tree) {
		const printableFileStructure = await util.generateFileStructureTree(
			getDefaultPackageName(manifest, options),
			files.map(f => ({ origin: f.localPath, tree: f.path }))
		);
		console.log(printableFileStructure.join('\n'));
	} else {
		console.log(files.map(file => file.path).join('\n'));
	}
}

/**
 * Prints the packaged files of an extension. And ensures .vscodeignore and files property in package.json are used correctly.
 */
export async function printAndValidatePackagedFiles(files: IFile[], cwd: string, manifest: ManifestPackage, options: IPackageOptions): Promise<void> {
	// Warn if the extension contains a lot of files
	const jsFiles = files.filter(f => /\.js$/i.test(f.path));
	if (files.length > 5000 || jsFiles.length > 100) {
		let message = '';
		message += `This extension consists of ${styleText('bold', String(files.length))} files, out of which ${styleText('bold', String(jsFiles.length))} are JavaScript files. `;
		message += `For performance reasons, if your extension is not bundled yet, consider bundling it: ${styleText('underline', 'https://aka.ms/vscode-bundle-extension')}. `;
		message += `You should also exclude files your extension does not need at runtime by adding them to your .vscodeignore: ${styleText('underline', 'https://aka.ms/vscode-vscodeignore')}.\n`;
		util.log.warn(message);
	}

	// Warn if the extension does not have a .vscodeignore file or a files property in package.json
	const hasIgnoreFile = fs.existsSync(options.ignoreFile ?? path.join(cwd, '.vscodeignore'));
	if (!hasIgnoreFile && !manifest.files) {
		let message = '';
		message += `Neither a ${styleText('bold', '.vscodeignore')} file nor a ${styleText('bold', '"files"')} property in package.json was found. `;
		message += `To ensure only necessary files are included in your extension, `;
		message += `add a .vscodeignore file or specify the "files" property in package.json. More info: ${styleText('underline', 'https://aka.ms/vscode-vscodeignore')}\n`;
		util.log.warn(message);
	}
	// Throw an error if the extension uses both a .vscodeignore file and the files property in package.json
	else if (hasIgnoreFile && manifest.files !== undefined && manifest.files.length > 0) {
		let message = '';
		message += `Both a ${styleText('bold', '.vscodeignore')} file and a ${styleText('bold', '"files"')} property in package.json were found. `;
		message += `VSCE does not support combining both strategies. `;
		message += `Either remove the ${styleText('bold', '.vscodeignore')} file or the ${styleText('bold', '"files"')} property in package.json.`;
		throw new Error(message);
	}
	// Throw an error if the extension uses the files property in package.json and
	// the package does not include at least one file for each include pattern
	else if (manifest.files !== undefined && manifest.files.length > 0 && !options.allowUnusedFilesPattern) {
		const localPaths = files.map(f => {
			if (f.path.startsWith('extension/node_modules/')) {
				return util.normalize(path.join(cwd, util.vsixPathToFilePath(f.path)));
			}
			return util.normalize(f.originalPath ?? (!isInMemoryFile(f) ? f.localPath : path.join(cwd, f.path)));
		});
		const filesIncludePatterns = splitFilesPatterns(manifest.files).includes.map(includePattern => ({ absolute: util.normalize(path.join(cwd, includePattern)), relative: includePattern }));

		const unusedIncludePatterns = filesIncludePatterns.filter(includePattern => {
			const absoluteIncludePattern = includePattern.absolute;
			// Check if the pattern provided by the user matches any file in the package
			if (localPaths.some(localFilePath => minimatch(localFilePath, absoluteIncludePattern, minimatchOptions))) {
				return false;
			}
			// Check if the pattern provided by the user matches any folder in the package
			const folderContentsPattern = getFolderContentsPattern(absoluteIncludePattern);
			if (folderContentsPattern) {
				return !localPaths.some(localFilePath => minimatch(localFilePath, folderContentsPattern, minimatchOptions));
			}
			// Pattern does not match any file or folder
			return true;
		});

		if (unusedIncludePatterns.length > 0) {
			let message = '';
			message += `The following include patterns in the ${styleText('bold', '"files"')} property in package.json do not match any files packaged in the extension:\n`;
			message += unusedIncludePatterns.map(p => `  - ${p.relative}`).join('\n');
			message += '\nRemove any include pattern which is not needed.\n';
			message += `\n=> Run ${styleText('bold', 'vsce ls --tree')} to see all included files.\n`;
			message += `=> Use ${styleText('bold', '--allow-unused-files-pattern')} to skip this check`;
			throw new Error(message);
		}
	}

	// Print the files included in the package
	const printableFileStructure = await util.generateFileStructureTree(
		path.basename(await getPackagePath(cwd, manifest, options)),
		files.map(f => ({
			// File path relative to the extension root
			origin: !isInMemoryFile(f) ? f.localPath : util.vsixPathToFilePath(f.path),
			// File path in the VSIX
			tree: f.path
		})),
		35 // Print up to 35 files/folders
	);

	let message = '';
	message += styleText(['bold', 'blue'], `Files included in the VSIX:\n`);
	message += printableFileStructure.join('\n');

	// If not all files have been printed, mention how all files can be printed
	if (files.length + 1 > printableFileStructure.length) {
		message += `\n\n=> Run ${styleText('bold', 'vsce ls --tree')} to see all included files.`;
	}

	message += '\n';
	util.log.info(message);

	const fileExclusion = hasIgnoreFile ? FileExclusionType.VSCodeIgnore : manifest.files ? FileExclusionType.PackageFiles : FileExclusionType.None;
	await scanFilesForSecrets(files, fileExclusion, options);
}

enum FileExclusionType {
	None = 'none',
	VSCodeIgnore = 'vscodeIgnore',
	PackageFiles = 'package.files'
}

export async function scanFilesForSecrets(files: IFile[], fileExclusion: FileExclusionType, options: IPackageOptions): Promise<void> {
	const scanForSecrets = !options.allowPackageAllSecrets;
	const scanDotEnv = !options.allowPackageEnvFile;
	if (!scanForSecrets && !scanDotEnv) {
		return; // No need to scan
	}

	const onDiskFiles: ILocalFile[] = files.filter(file => !isInMemoryFile(file)) as ILocalFile[];
	const onDiskFilteredFiles = onDiskFiles
		.filter(file => !file.localPath.includes('node_modules'))
		.filter(file => !/\.(jpg|jpeg|png|gif|svg)$/i.test(file.localPath));
	const inMemoryFiles: IInMemoryFile[] = files.filter(file => isInMemoryFile(file)) as IInMemoryFile[];

	const onDiskResult = await lintFiles(onDiskFilteredFiles.map(file => file.localPath), scanForSecrets, scanDotEnv);
	const inMemoryResults = await Promise.all(
		inMemoryFiles.map(file => lintText(typeof file.contents === 'string' ? file.contents : file.contents.toString('utf8'), file.path, scanForSecrets, scanDotEnv))
	);

	const secretsFound = [...inMemoryResults, onDiskResult].filter(result => !result.ok).flatMap(result => result.results);

	// secrets found
	const noneDotEnvSecretsFound = secretsFound.filter(result =>
		result.ruleId &&
		result.ruleId !== '@secretlint/secretlint-rule-no-dotenv' &&
		!options.allowPackageAllSecrets &&
		!options.allowPackageSecrets?.includes(getRuleNameFromRuleId(result.ruleId))
	);
	if (noneDotEnvSecretsFound.length > 0) {
		const uniqueSecretIds = new Set<string>(noneDotEnvSecretsFound.map(result => result.ruleId!));
		const secretsFoundRuleNames = Array.from(uniqueSecretIds).map(getRuleNameFromRuleId);

		let errorMessage = `${styleText('bold', 'Potential security issue detected:')}`;
		errorMessage += ` Your extension package contains sensitive information that should not be published.`;
		errorMessage += ` Please remove these secrets before packaging.`;
		errorMessage += `\n` + noneDotEnvSecretsFound.map(prettyPrintLintResult).join('\n');

		let hintMessage = `\nIn case of false positives, you can allow specific types of secrets with `;
		hintMessage += secretsFoundRuleNames.map(name => `--allow-package-secrets ${name}`).join(' ');
		hintMessage += ` or use --allow-package-all-secrets to skip this check entirely (not recommended).`;

		throw new Error(errorMessage + styleText('italic', hintMessage));
	}

	// .env file found
	const allRuleIds = new Set(secretsFound.map(result => result.ruleId).filter(Boolean));
	if (!options.allowPackageEnvFile && allRuleIds.has('@secretlint/secretlint-rule-no-dotenv')) {
		let errorMessage = `${styleText(['bold', 'red'], '.env')} files should not be packaged.`;

		switch (fileExclusion) {
			case FileExclusionType.None:
				errorMessage += ` Ignore the file in your ${styleText('bold', '.vscodeignore')} or exclude it from the package.json ${styleText('bold', 'files')} property.`; break;
			case FileExclusionType.VSCodeIgnore:
				errorMessage += ` Ignore the file in your ${styleText('bold', '.vscodeignore')}.`; break;
			case FileExclusionType.PackageFiles:
				errorMessage += ` Do not include the file in your package.json ${styleText('bold', 'files')} property.`; break;
		}

		const hintMessage = `\nTo ignore this check, you can use --allow-package-env-file (not recommended).`;

		throw new Error(errorMessage + styleText('italic', hintMessage));
	}

}
