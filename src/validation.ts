import * as semver from 'semver';
import { UnverifiedManifest } from './manifest';
import { log } from './util';
import { parsePackageSpec } from './packageSpec';

const nameRegex = /^[a-z0-9][a-z0-9\-]*$/i;

export function validatePublisher(publisher: string | undefined): string {
	if (!publisher) {
		throw new Error(
			`Missing extension "publisher": "<ID>" in package.json. Learn more: https://code.visualstudio.com/api/working-with-extensions/publishing-extension#create-a-publisher`
		);
	}

	if (!nameRegex.test(publisher)) {
		throw new Error(
			`Invalid extension "publisher": "${publisher}" in package.json. Expected the identifier of a publisher, not its human-friendly name. Learn more: https://code.visualstudio.com/api/working-with-extensions/publishing-extension#create-a-publisher`
		);
	}

	return publisher;
}

export function validateExtensionName(name: string | undefined): string {
	if (!name) {
		throw new Error(`Missing extension "name": "<name>" in package.json. Learn more: https://code.visualstudio.com/api/references/extension-manifest`);
	}

	if (!nameRegex.test(name)) {
		throw new Error(`Invalid extension "name": "${name}" in package.json. Learn more: https://code.visualstudio.com/api/references/extension-manifest`);
	}

	return name;
}

export function validateVersion(version: string | undefined): string {
	if (!version) {
		throw new Error(`Missing extension "version": "<version>" in package.json. Learn more: https://code.visualstudio.com/api/references/extension-manifest`);
	}

	if (!semver.valid(version)) {
		throw new Error(`Invalid extension "version": "${version}" in package.json. Learn more:	https://code.visualstudio.com/api/references/extension-manifest`);
	}

	return version;
}

export function validateEngineCompatibility(version: string | undefined): string {
	if (!version) {
		throw new Error(`Missing vscode engine compatibility version. ("engines": { "vscode": "<version>" } in package.json) Learn more: https://code.visualstudio.com/api/working-with-extensions/publishing-extension#visual-studio-code-compatibility`);
	}

	if (!/^\*$|^(\^|>=)?((\d+)|x)\.((\d+)|x)\.((\d+)|x)(\-.*)?$/.test(version)) {
		throw new Error(`Invalid vscode engine compatibility version '${version}'. ("engines": { "vscode": "${version}" } in package.json) Learn more: https://code.visualstudio.com/api/working-with-extensions/publishing-extension#visual-studio-code-compatibility`);
	}

	return version;
}

// These contributions are read by the tag and localization processors when packaging.
export function validateContributions(contributes: UnverifiedManifest['contributes']): void {
	if (contributes === undefined) {
		return;
	}
	if (!contributes || typeof contributes !== 'object' || Array.isArray(contributes)) {
		throw new Error('Expected "contributes" to be an object.');
	}
	for (const key of ['languages', 'grammars', 'localizations'] as const) {
		const entries = contributes[key];
		if (entries !== undefined && (!Array.isArray(entries) || entries.some(item => !item || typeof item !== 'object' || Array.isArray(item)))) {
			throw new Error(`Expected "contributes.${key}" to be an array of objects.`);
		}
	}
	for (const [index, language] of (contributes.languages ?? []).entries()) {
		if (typeof language?.id !== 'string' || !language.id) {
			throw new Error(`Missing or invalid "contributes.languages[${index}].id".`);
		}
		for (const key of ['aliases', 'extensions'] as const) {
			const values = language[key];
			if (values !== undefined && (!Array.isArray(values) || values.some(value => typeof value !== 'string'))) {
				throw new Error(`Expected "contributes.languages[${index}].${key}" to be an array of strings.`);
			}
		}
	}
	for (const [index, localization] of (contributes.localizations ?? []).entries()) {
		if (typeof localization?.languageId !== 'string' || !localization.languageId) {
			throw new Error(`Missing or invalid "contributes.localizations[${index}].languageId".`);
		}
		if (!Array.isArray(localization.translations) ||
			localization.translations.some(t => typeof t?.id !== 'string' || typeof t.path !== 'string')) {
			throw new Error(`Expected "contributes.localizations[${index}].translations" to be an array of objects with "id" and "path" strings.`);
		}
	}
}

/**
 * User shouldn't use a newer version of @types/vscode than the one specified in engines.vscode
 *
 * NOTE: This is enforced at the major and minor level. Since we don't have control over the patch
 * version (it's auto-incremented by DefinitelyTyped), we don't look at the patch version at all.
 */
export function validateVSCodeTypesCompatibility(engineVersion: string, typeVersion: string): void {
	if (engineVersion === '*') {
		return;
	}

	if (!typeVersion) {
		throw new Error(`Missing @types/vscode version`);
	}

	if (isVSCodeTypesVersionNewerThanEngine(engineVersion, typeVersion)) {
		throw new Error(
			`@types/vscode ${typeVersion} greater than engines.vscode ${engineVersion}. Either upgrade engines.vscode or use an older @types/vscode version`
		);
	}
}

/**
 * Warns when the installed @types/vscode is newer than engines.vscode, even if the declared
 * range passes `validateVSCodeTypesCompatibility` (e.g. `^1.84.0` resolving to 1.94.0).
 */
export function validateInstalledVSCodeTypesCompatibility(engineVersion: string, installedTypeVersion: string): void {
	if (engineVersion === '*' || !semver.valid(installedTypeVersion)) {
		return;
	}

	if (!isVSCodeTypesVersionNewerThanEngine(engineVersion, installedTypeVersion)) {
		return;
	}

	const engineMinVersion = semver.minVersion(engineVersion);
	if (engineMinVersion) {
		log.warn(
			`Installed @types/vscode ${installedTypeVersion} is newer than engines.vscode ${engineVersion}, so your extension may use APIs that are not available in VS Code ${engineMinVersion}. Pin @types/vscode to "~${engineMinVersion.major}.${engineMinVersion.minor}.0" or upgrade engines.vscode.`
		);
	}
}

function getPlainVersion(name: string, version: string, fieldName: string): string {
	try {
		return parsePackageSpec(`${name}@${version}`).version;
	} catch (err) {
		throw new Error(`Failed to parse semver of ${fieldName}`);
	}
}

function isVSCodeTypesVersionNewerThanEngine(engineVersion: string, typeVersion: string): boolean {
	// For all `x`, use smallest version for comparison
	const plainEngineVersion = getPlainVersion('vscode', engineVersion, 'engines.vscode').replace(/x/g, '0');
	const plainTypeVersion = getPlainVersion('@types/vscode', typeVersion, '@types/vscode');

	const [typeMajor, typeMinor] = plainTypeVersion.split('.').map(x => parseInt(x));
	const [engineMajor, engineMinor] = plainEngineVersion.split('.').map(x => parseInt(x));

	return typeMajor > engineMajor || (typeMajor === engineMajor && typeMinor > engineMinor);
}

export function validateExtensionDependencies(dependencies: string[] | undefined, fieldName: string): void {
	if (!dependencies || dependencies.length === 0) {
		return;
	}

	for (const dep of dependencies) {
		if (dep.toLowerCase() === 'github.copilot') {
			log.warn(`The "${dep}" extension is being deprecated in favor of the "${dep}-chat" extension. Please use "${dep}-chat" in ${fieldName} instead and remove any references to "${dep}".`);
		}
	}
}
