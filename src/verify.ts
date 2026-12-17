import { DOMParser, Element } from '@xmldom/xmldom';
import { ManifestPackage, UnverifiedManifest } from './manifest';
import { getIconPath, getMissingEntryPoints, validateFilePaths, validateManifestForPackaging, validateTargetAndPreRelease } from './package';
import { filePathToVsixPath } from './util';
import { validatePublisher } from './validation';
import { contentTypesNamespace, engineProperty, installationTarget, manifestAsset, preReleaseProperty, vsixNamespace } from './xml';
import { verifyZip } from './zip';

const packageJson = filePathToVsixPath('package.json');
const vsixManifest = 'extension.vsixmanifest';
const contentTypes = '[Content_Types].xml';

export async function verify(packagePath: string): Promise<void> {
	const required = new Set([packageJson, vsixManifest, contentTypes.toLowerCase()]);
	const { paths, entries } = await verifyZip(packagePath, required).catch(err => {
		throw new Error(`Cannot read VSIX '${packagePath}' as a ZIP archive: ${err.message}`, { cause: err });
	});
	validateFilePaths(paths);
	const files = new Set(paths);
	const errors: string[] = [];
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

	// Check independent files even if one is missing or cannot be parsed.
	function checkFile<T>(name: string, check: (raw: string) => T): T | undefined {
		const data = entries.get(name.toLowerCase());
		if (!data) {
			errors.push(`Missing required file: ${name}`);
			return;
		}
		try {
			return check(decoder.decode(data));
		} catch (err) {
			errors.push(`${name}: ${err instanceof Error ? err.message : err}`);
			return undefined;
		}
	}

	const manifest = checkFile(packageJson, checkPackageJson);
	if (manifest) {
		for (const entry of getMissingEntryPoints(manifest, files)) {
			errors.push(`${packageJson}: Extension entry point '${entry}' not found in the VSIX.`);
		}
		const icon = getIconPath(manifest);
		if (icon && !files.has(icon)) {
			errors.push(`${packageJson}: Icon '${icon}' not found in the VSIX.`);
		}
	}
	checkFile(vsixManifest, raw => checkVsixManifest(raw, files, manifest));
	checkFile(contentTypes, checkContentTypes);

	if (errors.length) {
		throw new Error(`Invalid VSIX '${packagePath}':\n  - ${errors.join('\n  - ')}`);
	}
}

function checkPackageJson(raw: string): ManifestPackage {
	const manifest: UnverifiedManifest = JSON.parse(raw);
	if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
		throw new Error('Expected a JSON object.');
	}
	for (const key of ['name', 'publisher', 'version', 'main', 'browser', 'icon'] as const) {
		const value = manifest[key];
		if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
			throw new Error(`Expected "${key}" to be a non-empty string.`);
		}
	}
	if (manifest.engines?.vscode !== undefined && typeof manifest.engines.vscode !== 'string') {
		throw new Error('Expected "engines.vscode" to be a string.');
	}
	for (const key of ['activationEvents', 'extensionDependencies', 'extensionPack', 'enabledApiProposals', 'categories', 'keywords'] as const) {
		const value = manifest[key];
		if (value !== undefined && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) {
			throw new Error(`Expected "${key}" to be an array of strings.`);
		}
	}
	if (manifest.badges !== undefined && (!Array.isArray(manifest.badges) || manifest.badges.some(badge => typeof badge?.url !== 'string'))) {
		throw new Error('Expected "badges" to be an array of objects with a "url" string.');
	}
	const validated = validateManifestForPackaging(manifest);
	validatePublisher(validated.publisher);
	return validated;
}

// Unlike xml2js's callback, the DOM parser checks the entire document and rejects duplicate attributes.
function parseRoot(raw: string, name: string, namespace: string): Element {
	let error: string | undefined;
	const parser = new DOMParser({ onError: (_, message) => error ??= message });
	const root = parser.parseFromString(raw.replace(/^\uFEFF/, ''), 'application/xml').documentElement;
	if (error) {
		throw new Error(error);
	}
	if (!root || root.tagName !== name || root.namespaceURI !== namespace) {
		throw new Error(`Expected a ${name} element with xmlns="${namespace}".`);
	}
	return root;
}

function children(parent: Element, name: string): Element[] {
	return Array.from(parent.children).filter(child => child.tagName === name && child.namespaceURI === parent.namespaceURI);
}

function requiredChild(parent: Element, name: string): Element {
	const matches = children(parent, name);
	if (matches.length !== 1) {
		throw new Error(`Expected exactly one ${parent.tagName}/${name} element.`);
	}
	return matches[0];
}

function requiredAttribute(element: Element, name: string): string {
	const value = element.getAttribute(name);
	if (!value?.trim()) {
		throw new Error(`Missing or empty ${name} attribute on ${element.tagName}.`);
	}
	return value;
}

function checkMetadata(metadata: Element, manifest: ManifestPackage | undefined, files: ReadonlySet<string>): void {
	const identity = requiredChild(metadata, 'Identity');
	for (const [key, field] of [['Id', 'name'], ['Version', 'version'], ['Publisher', 'publisher']] as const) {
		const value = requiredAttribute(identity, key);
		if (manifest && value !== manifest[field]) {
			throw new Error(`Identity ${key} '${value}' does not match '${manifest[field]}' in ${packageJson}.`);
		}
	}
	requiredChild(metadata, 'DisplayName');
	requiredChild(metadata, 'Description');
	for (const key of ['Icon', 'License']) {
		const references = children(metadata, key);
		if (references.length > 1) {
			throw new Error(`Expected at most one Metadata/${key} element.`);
		}
		for (const reference of references) {
			if (!reference.textContent || !files.has(reference.textContent)) {
				throw new Error(`Metadata/${key} references missing file '${reference.textContent}'.`);
			}
		}
	}

	const properties = new Map<string, string>();
	for (const property of children(requiredChild(metadata, 'Properties'), 'Property')) {
		const id = requiredAttribute(property, 'Id');
		const value = property.getAttribute('Value');
		if (value === null || properties.has(id)) {
			throw new Error(`Expected one Property with Id="${id}" and a Value attribute.`);
		}
		properties.set(id, value);
	}
	const engine = properties.get(engineProperty);
	if (!engine) {
		throw new Error(`Missing '${engineProperty}' property or value.`);
	}
	if (manifest && engine !== manifest.engines.vscode) {
		throw new Error(`'${engineProperty}' value '${engine}' does not match engines.vscode '${manifest.engines.vscode}' in ${packageJson}.`);
	}
	const target = identity.hasAttribute('TargetPlatform') ? requiredAttribute(identity, 'TargetPlatform') : undefined;
	validateTargetAndPreRelease(engine, target, properties.get(preReleaseProperty) === 'true');
}

function checkVsixManifest(raw: string, files: ReadonlySet<string>, manifest: ManifestPackage | undefined): void {
	const root = parseRoot(raw, 'PackageManifest', vsixNamespace);
	if (root.getAttribute('Version') !== '2.0.0') {
		throw new Error('Expected a PackageManifest with Version="2.0.0".');
	}
	checkMetadata(requiredChild(root, 'Metadata'), manifest, files);
	const targets = children(requiredChild(root, 'Installation'), 'InstallationTarget');
	if (!targets.some(target => target.getAttribute('Id') === installationTarget)) {
		throw new Error(`Missing InstallationTarget with Id="${installationTarget}".`);
	}

	const assets = children(requiredChild(root, 'Assets'), 'Asset');
	const manifests = assets.filter(asset => asset.getAttribute('Type') === manifestAsset);
	if (manifests.length !== 1 || manifests[0].getAttribute('Path') !== packageJson) {
		throw new Error(`Expected one '${manifestAsset}' asset pointing to '${packageJson}'.`);
	}
	for (const asset of assets) {
		const type = requiredAttribute(asset, 'Type');
		const file = requiredAttribute(asset, 'Path');
		if (!files.has(file)) {
			throw new Error(`Asset '${type}' references missing file '${file}'.`);
		}
	}
}

function checkContentTypes(raw: string): void {
	const types = parseRoot(raw, 'Types', contentTypesNamespace);
	const defaults = new Set<string>();
	for (const entry of children(types, 'Default')) {
		requiredAttribute(entry, 'ContentType');
		defaults.add(requiredAttribute(entry, 'Extension').toLowerCase().replace(/^\./, ''));
	}
	const overrides = new Set<string>();
	for (const entry of children(types, 'Override')) {
		requiredAttribute(entry, 'ContentType');
		overrides.add(requiredAttribute(entry, 'PartName'));
	}
	for (const file of [packageJson, vsixManifest]) {
		if (!defaults.has(file.slice(file.lastIndexOf('.') + 1)) && !overrides.has(`/${file}`)) {
			throw new Error(`Missing content type for '${file}'.`);
		}
	}
}
