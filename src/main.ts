import { Command, Option } from 'commander';
import { packageCommand, ls, Targets, generateManifest, verifySignature } from './package';
import { publish, unpublish } from './publish';
import { verify } from './verify';
import { show } from './show';
import { search } from './search';
import { listPublishers, deletePublisher, loginPublisher, logoutPublisher, verifyPat } from './store';
import { getLatestVersion } from './npm';
import { CancellationToken, findSimilar, log } from './util';
import * as semver from 'semver';
import { isatty } from 'tty';

const pkg = require('../package.json');

function fatal(message: any, ...args: any[]): void {
	if (message instanceof Error) {
		if (process.env['VSCE_DEBUG']) {
			console.error(message);
		}

		message = message.message;

		if (/^cancell?ed$/i.test(message)) {
			return;
		}
	}

	log.error(message, ...args);

	if (/Unauthorized\(401\)/.test(message)) {
		log.error(`Be sure to use a Personal Access Token which has access to **all accessible accounts**.
See https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publishing-extensions for more information.`);
	}

	process.exit(1);
}

function main(task: Promise<any>, { checkForUpdates = true } = {}): void {
	let latestVersion: string | null = null;

	const token = new CancellationToken();

	if (checkForUpdates && isatty(1)) {
		getLatestVersion(pkg.name, token)
			.then(version => (latestVersion = version))
			.catch(_ => {
				/* noop */
			});
	}

	task.catch(fatal).then(() => {
		if (latestVersion && semver.gt(latestVersion, pkg.version)) {
			log.warn(`The latest version of ${pkg.name} is ${latestVersion} and you have ${pkg.version}.\nUpdate it now: npm install -g ${pkg.name}`);
		} else {
			token.cancel();
		}
	});
}

const ValidTargets = [...Targets].join(', ');

function withPackageManager(command: Command): Command {
	return command
		.option('--yarn', 'Use Yarn (auto-detected from yarn.lock or .yarnrc)')
		.option('--no-yarn', 'Use npm instead of Yarn')
		.option('--pnpm', 'Use pnpm (auto-detected from pnpm-lock.yaml or a pnpm workspace)')
		.option('--no-pnpm', 'Disable pnpm detection')
		.option('--bun', 'Use Bun (auto-detected from bun.lock or bun.lockb)')
		.option('--no-bun', 'Disable Bun detection')
		// Keep the default undefined so package.json can supply it.
		.option('--dependencies', 'Enable dependency detection via npm, Yarn, pnpm or Bun', undefined)
		.option('--no-dependencies', 'Disable dependency detection via npm, Yarn, pnpm or Bun', undefined);
}

module.exports = function (argv: string[]): void {
	const program = new Command();

	program.version(pkg.version).usage('<command>');

	withPackageManager(program.command('ls'))
		.description('Lists all the files that will be published/packaged')
		.option('--tree', 'Prints the files in a tree format', false)
		.option<string[]>(
			'--packagedDependencies <path>',
			'Select packages that should be published only (includes dependencies)',
			(val, all) => (all ? all.concat(val) : [val]),
			undefined
		)
		.option('--ignoreFile <path>', 'Indicate alternative .vscodeignore')
		.option('--readme-path <path>', 'Path to README file (defaults to README.md)')
		.option('--follow-symlinks', 'Recurse into symlinked directories instead of treating them as files')
		.action(({ tree, yarn, pnpm, bun, packagedDependencies, ignoreFile, dependencies, readmePath, followSymlinks }) =>
			main(ls({ tree, useYarn: yarn, usePnpm: pnpm, useBun: bun, dependencyEntryPoints: packagedDependencies, ignoreFile, dependencies, readmePath, followSymlinks }))
		);

	withPackageManager(program.command('package [version]'))
		.alias('pack')
		.description('Packages an extension')
		.option('-o, --out <path>', 'Output .vsix extension file to <path> location (defaults to <name>-<version>.vsix)')
		.option('-t, --target <target>', `Target architecture. Valid targets: ${ValidTargets}`)
		.option('--ignore-other-target-folders', `Ignore other target folders. Valid only when --target <target> is provided.`)
		.option('--readme-path <path>', 'Path to README file (defaults to README.md)')
		.option('--changelog-path <path>', 'Path to CHANGELOG file (defaults to CHANGELOG.md)')
		.option('-m, --message <commit message>', 'Commit message used when bumping the version.')
		.option(
			'--no-git-tag-version',
			'Do not create a version commit and tag when bumping the version. Valid only when [version] is provided.'
		)
		.option('--no-update-package-json', 'Do not update `package.json`. Valid only when [version] is provided.')
		.option(
			'--githubBranch <branch>',
			'The GitHub branch used to infer relative links in README.md. Can be overridden by --baseContentUrl and --baseImagesUrl.'
		)
		.option(
			'--gitlabBranch <branch>',
			'The GitLab branch used to infer relative links in README.md. Can be overridden by --baseContentUrl and --baseImagesUrl.'
		)
		.option('--no-rewrite-relative-links', 'Skip rewriting relative links.')
		.option('--baseContentUrl <url>', 'Prepend all relative links in README.md with the specified URL.')
		.option('--baseImagesUrl <url>', 'Prepend all relative image links in README.md with the specified URL.')
		.option('--ignoreFile <path>', 'Indicate alternative .vscodeignore')
		.option('--no-gitHubIssueLinking', 'Disable automatic expansion of GitHub-style issue syntax into links')
		.option('--no-gitLabIssueLinking', 'Disable automatic expansion of GitLab-style issue syntax into links')
		.option('--prepublish', 'Run the vscode:prepublish script before packaging', undefined)
		.option('--no-prepublish', 'Do not run the vscode:prepublish script before packaging', undefined)
		.option('--pre-release', 'Mark this package as a pre-release')
		.option('--allow-star-activation', 'Allow using * in activation events')
		.option('--allow-missing-repository', 'Allow missing a repository URL in package.json')
		.option('--allow-unused-files-pattern', 'Allow include patterns for the files field in package.json that does not match any file')
		.option('--allow-package-secrets <secrets...>', 'Allow packaging specific secrets. The names of the secrets can be found in the error message ([SECRET_NAME]).')
		.option('--allow-package-all-secrets', 'Allow to package all kinds of secrets')
		.option('--allow-package-env-file', 'Allow packaging .env files')
		.option('--skip-license', 'Allow packaging without license file')
		.option('--sign-tool <path>', 'Path to the VSIX signing tool. Will be invoked with two arguments: `SIGNTOOL <path/to/extension.signature.manifest> <path/to/extension.signature.p7s>`.')
		.option('--follow-symlinks', 'Recurse into symlinked directories instead of treating them as files')
		.action(
			(
				version,
				{
					out,
					target,
					ignoreOtherTargetFolders,
					readmePath,
					changelogPath,
					message,
					gitTagVersion,
					updatePackageJson,
					githubBranch,
					gitlabBranch,
					rewriteRelativeLinks,
					baseContentUrl,
					baseImagesUrl,
					yarn,
					pnpm,
					bun,
					ignoreFile,
					gitHubIssueLinking,
					gitLabIssueLinking,
					prepublish,
					dependencies,
					preRelease,
					allowStarActivation,
					allowMissingRepository,
					allowUnusedFilesPattern,
					allowPackageSecrets,
					allowPackageAllSecrets,
					allowPackageEnvFile,
					skipLicense,
					signTool,
					followSymlinks,
				}
			) =>
				main(
					packageCommand({
						packagePath: out,
						version,
						target,
						ignoreOtherTargetFolders,
						readmePath,
						changelogPath,
						commitMessage: message,
						gitTagVersion,
						updatePackageJson,
						githubBranch,
						gitlabBranch,
						rewriteRelativeLinks,
						baseContentUrl,
						baseImagesUrl,
						useYarn: yarn,
						usePnpm: pnpm,
						useBun: bun,
						ignoreFile,
						gitHubIssueLinking,
						gitLabIssueLinking,
						prepublish,
						dependencies,
						preRelease,
						allowStarActivation,
						allowMissingRepository,
						allowUnusedFilesPattern,
						allowPackageSecrets,
						allowPackageAllSecrets,
						allowPackageEnvFile,
						skipLicense,
						signTool,
						followSymlinks,
					})
				)
		);

	withPackageManager(program.command('publish [version]'))
		.description('Publishes an extension')
		.option(
			'-p, --pat <token>',
			'Personal Access Token (defaults to VSCE_PAT environment variable)',
			process.env['VSCE_PAT']
		)
		.option('--azure-credential', 'Use Microsoft Entra ID for authentication')
		.addOption(
			new Option('--oidc', 'Use OpenID Connect trusted publishing for authentication')
				.conflicts(['pat', 'azureCredential'])
		)
		.option('-t, --target <targets...>', `Target architectures. Valid targets: ${ValidTargets}`)
		.option('--ignore-other-target-folders', `Ignore other target folders. Valid only when --target <target> is provided.`)
		.option('--readme-path <path>', 'Path to README file (defaults to README.md)')
		.option('--changelog-path <path>', 'Path to CHANGELOG file (defaults to CHANGELOG.md)')
		.option('-m, --message <commit message>', 'Commit message used when bumping the version.')
		.option(
			'--no-git-tag-version',
			'Do not create a version commit and tag when bumping the version. Valid only when [version] is provided.'
		)
		.option('--no-update-package-json', 'Do not update `package.json`. Valid only when [version] is provided.')
		.option('-i, --packagePath <paths...>', 'Publish the provided VSIX packages.')
		.option('--manifestPath <paths...>', 'Manifest files to publish alongside the VSIX packages.')
		.option('--signaturePath <paths...>', 'Signature files to publish alongside the VSIX packages.')
		.option('--sigzipPath <paths...>', 'Signature archives to publish alongside the VSIX packages.')
		.option('--sign-tool <path>', 'Path to the VSIX signing tool. Will be invoked with two arguments: `SIGNTOOL <path/to/extension.signature.manifest> <path/to/extension.signature.p7s>`. This will be ignored if --sigzipPath is provided.')
		.option(
			'--githubBranch <branch>',
			'The GitHub branch used to infer relative links in README.md. Can be overridden by --baseContentUrl and --baseImagesUrl.'
		)
		.option(
			'--gitlabBranch <branch>',
			'The GitLab branch used to infer relative links in README.md. Can be overridden by --baseContentUrl and --baseImagesUrl.'
		)
		.option('--baseContentUrl <url>', 'Prepend all relative links in README.md with the specified URL.')
		.option('--baseImagesUrl <url>', 'Prepend all relative image links in README.md with the specified URL.')
		.option('--no-verify', 'Allow all proposed APIs (deprecated: use --allow-all-proposed-apis instead)')
		.addOption(new Option('--noVerify', 'Allow all proposed APIs (deprecated: use --allow-all-proposed-apis instead)').hideHelp(true))
		.option('--allow-proposed-apis <apis...>', 'Allow specific proposed APIs')
		.option('--allow-all-proposed-apis', 'Allow all proposed APIs')
		.option('--allow-package-secrets <secret_type>', 'Allow packaging a specific type of secret. The type of the secrets can be found in the error message ([SECRET_TYPE]).')
		.option('--allow-package-all-secrets', 'Allow to package all kinds of secrets')
		.option('--allow-package-env-file', 'Allow packaging .env files')
		.option('--ignoreFile <path>', 'Indicate alternative .vscodeignore')
		.option('--prepublish', 'Run the vscode:prepublish script before packaging', undefined)
		.option('--no-prepublish', 'Do not run the vscode:prepublish script before packaging', undefined)
		.option('--pre-release', 'Mark this package as a pre-release')
		.option('--allow-star-activation', 'Allow using * in activation events')
		.option('--allow-missing-repository', 'Allow missing a repository URL in package.json')
		.option('--allow-unused-files-pattern', 'Allow include patterns for the files field in package.json that does not match any file')
		.option('--skip-duplicate', 'Fail silently if version already exists on the marketplace')
		.option('--skip-license', 'Allow publishing without license file')
		.option('--follow-symlinks', 'Recurse into symlinked directories instead of treating them as files')
		.action(
			(
				version,
				{
					pat,
					azureCredential,
					oidc,
					target,
					ignoreOtherTargetFolders,
					readmePath,
					changelogPath,
					message,
					gitTagVersion,
					updatePackageJson,
					packagePath,
					manifestPath,
					signaturePath,
					sigzipPath,
					githubBranch,
					gitlabBranch,
					baseContentUrl,
					baseImagesUrl,
					yarn,
					pnpm,
					bun,
					verify,
					noVerify,
					allowProposedApis,
					allowAllProposedApis,
					allowPackageSecrets,
					allowPackageAllSecrets,
					allowPackageEnvFile,
					ignoreFile,
					prepublish,
					dependencies,
					preRelease,
					allowStarActivation,
					allowMissingRepository,
					allowUnusedFilesPattern,
					skipDuplicate,
					skipLicense,
					signTool,
					followSymlinks,
				}
			) =>
				main(
					publish({
						pat: oidc ? undefined : pat,
						azureCredential,
						oidc,
						version,
						targets: target,
						ignoreOtherTargetFolders,
						readmePath,
						changelogPath,
						commitMessage: message,
						gitTagVersion,
						updatePackageJson,
						packagePath,
						manifestPath,
						signaturePath,
						sigzipPath,
						githubBranch,
						gitlabBranch,
						baseContentUrl,
						baseImagesUrl,
						useYarn: yarn,
						usePnpm: pnpm,
						useBun: bun,
						noVerify: noVerify || !verify,
						allowProposedApis,
						allowAllProposedApis,
						allowPackageSecrets,
						allowPackageAllSecrets,
						allowPackageEnvFile,
						ignoreFile,
						prepublish,
						dependencies,
						preRelease,
						allowStarActivation,
						allowMissingRepository,
						allowUnusedFilesPattern,
						skipDuplicate,
						skipLicense,
						signTool,
						followSymlinks
					})
				)
		);

	program
		.command('unpublish [extensionid]')
		.description('Removes an extension from the marketplace. Example extension id: ms-vscode.live-server.')
		.option('-p, --pat <token>', 'Personal Access Token')
		.option('--azure-credential', 'Use Microsoft Entra ID for authentication')
		.option('-f, --force', 'Skip confirmation prompt when unpublishing an extension')
		.action((id, { pat, azureCredential, force }) => main(unpublish({ id, pat, azureCredential, force })));

	program
		.command('generate-manifest')
		.description('Generates the extension manifest from the provided VSIX package.')
		.requiredOption('-i, --packagePath <path>', 'Path to the VSIX package')
		.option('-o, --out <path>', 'Output the extension manifest to <path> location (defaults to <packagename>.manifest)')
		.action(({ packagePath, out }) => main(generateManifest(packagePath, out)));

	program
		.command('verify [vsix]')
		.description('Checks the file structure and manifests of a VSIX package without publishing it.')
		.option<string[]>('-i, --packagePath <path>', 'Path to the VSIX package (instead of the positional argument)',
			(value, paths = []) => [...paths, value])
		.allowExcessArguments(false)
		.action((vsix: string | undefined, { packagePath = [] }: { packagePath?: string[] }, command: Command) => {
			const paths = vsix === undefined ? packagePath : [vsix, ...packagePath];
			if (paths.length > 1) {
				command.error('Specify exactly one VSIX package, either as an argument or with --packagePath.');
			}
			if (!paths[0]) {
				command.error('Missing VSIX package path. Usage: vsce verify <vsix>');
			}
			main(verify(paths[0]).then(() => log.done(`Verified ${paths[0]}`)), { checkForUpdates: false });
		});

	program
		.command('verify-signature')
		.description('Verifies the provided signature file against the provided VSIX package and manifest.')
		.requiredOption('-i, --packagePath <path>', 'Path to the VSIX package')
		.requiredOption('-m, --manifestPath <path>', 'Path to the Manifest file')
		.requiredOption('-s, --signaturePath <path>', 'Path to the Signature file')
		.action(({ packagePath, manifestPath, signaturePath }) => main(verifySignature(packagePath, manifestPath, signaturePath)));

	program
		.command('ls-publishers')
		.description('Lists all known publishers')
		.action(() => main(listPublishers()));

	program
		.command('delete-publisher <publisher>')
		.description('Deletes a publisher from marketplace')
		.action(publisher => main(deletePublisher(publisher)));

	program
		.command('login <publisher>')
		.description('Adds a publisher to the list of known publishers')
		.action(name => main(loginPublisher(name)));

	program
		.command('logout <publisher>')
		.description('Removes a publisher from the list of known publishers')
		.action(name => main(logoutPublisher(name)));

	program
		.command('verify-pat [publisher]')
		.description('Verifies if the Personal Access Token or Azure identity has publish rights for the publisher')
		.option(
			'-p, --pat <token>',
			'Personal Access Token (defaults to VSCE_PAT environment variable)',
			process.env['VSCE_PAT']
		)
		.option('--azure-credential', 'Use Microsoft Entra ID for authentication')
		.action((publisherName, { pat, azureCredential }) => main(verifyPat({ publisherName, pat, azureCredential })));

	program
		.command('show <extensionid>')
		.description(`Shows an extension's metadata`)
		.option('--json', 'Outputs data in json format', false)
		.action((extensionid, { json }) => main(show(extensionid, json)));

	program
		.command('search <text>')
		.description('Searches extension gallery')
		.option('--json', 'Output results in json format', false)
		.option('--stats', 'Shows extensions rating and download count', false)
		.option('-p, --pagesize [value]', 'Number of results to return', '100')
		.action((text, { json, pagesize, stats }) => main(search(text, json, parseInt(pagesize), stats)));

	program.on('command:*', ([cmd]: string) => {
		if (cmd === 'create-publisher') {
			log.error(
				`The 'create-publisher' command is no longer available. You can create a publisher directly in the Marketplace: https://aka.ms/vscode-create-publisher`
			);

			process.exit(1);
		}

		program.outputHelp(help => {
			const availableCommands = program.commands.map(c => c.name());
			const suggestion = findSimilar(cmd, availableCommands);

			help = `${help}\n Unknown command '${cmd}'`;

			return suggestion ? `${help}, did you mean '${suggestion}'?\n` : `${help}.\n`;
		});
		process.exit(1);
	});

	program.description(`${pkg.description}
To learn more about the VS Code extension API: https://aka.ms/vscode-extension-api
To connect with the VS Code extension developer community: https://aka.ms/vscode-discussions`);

	program.parse(argv);
};
