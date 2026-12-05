import * as path from 'path';
import { listZipEntries, readZip } from './zip';
import { parseContentTypes, parseXmlManifest } from './xml';
import { validateManifestForPackaging } from './package';
import { UnverifiedManifest } from './manifest';
import { log } from './util';

const CONTENT_TYPES = '[Content_Types].xml';
const VSIX_MANIFEST = 'extension.vsixmanifest';
const PACKAGE_JSON = 'extension/package.json';

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function hasEntrypoint(entries: Set<string>, entrypoint: string): boolean {
	const normalized = path.posix.join('extension', path.posix.normalize(entrypoint.replace(/\\/g, '/')));
	return entries.has(normalized) || entries.has(normalized + '.js') || entries.has(normalized + '.mjs');
}

/**
 * Checks the structure of a VSIX file and returns a list of problems.
 * An empty list means that no problem was found.
 */
export async function verifyPackageFile(packagePath: string): Promise<string[]> {
	const problems: string[] = [];

	let names: string[];
	try {
		names = await listZipEntries(packagePath);
	} catch (error) {
		return [`'${packagePath}' is not a valid VSIX (zip) archive: ${describe(error)}`];
	}

	const entries = new Set(names.filter(name => !name.endsWith('/')));

	for (const required of [CONTENT_TYPES, VSIX_MANIFEST, PACKAGE_JSON]) {
		if (!entries.has(required)) {
			problems.push(`Required file '${required}' is missing.`);
		}
	}

	const contents = await readZip(packagePath, name =>
		[CONTENT_TYPES, VSIX_MANIFEST, PACKAGE_JSON].some(required => required.toLowerCase() === name)
	);

	// [Content_Types].xml
	const rawContentTypes = contents.get(CONTENT_TYPES.toLowerCase());
	if (rawContentTypes) {
		try {
			const parsed = await parseContentTypes(rawContentTypes.toString('utf8'));
			const defaults = new Set<string>(
				(parsed.Types?.Default ?? []).map(d => (d.$?.Extension ?? '').toLowerCase())
			);
			const missing = new Set<string>();
			for (const entry of entries) {
				if (entry === CONTENT_TYPES) {
					continue;
				}
				const ext = path.posix.extname(entry).toLowerCase();
				if (ext && !defaults.has(ext)) {
					missing.add(ext);
				}
			}
			for (const ext of [...missing].sort()) {
				problems.push(`'${CONTENT_TYPES}' has no content type for the '${ext}' extension.`);
			}
		} catch (error) {
			problems.push(`'${CONTENT_TYPES}' is not valid XML: ${describe(error)}`);
		}
	}

	// extension.vsixmanifest
	let identity: { Id?: string; Version?: string; Publisher?: string } | undefined;
	const rawVsixManifest = contents.get(VSIX_MANIFEST.toLowerCase());
	if (rawVsixManifest) {
		try {
			const parsed = await parseXmlManifest(rawVsixManifest.toString('utf8'));
			const metadata = parsed.PackageManifest?.Metadata?.[0];
			identity = metadata?.Identity?.[0]?.$;

			if (!identity) {
				problems.push(`'${VSIX_MANIFEST}' has no Identity element.`);
			} else {
				for (const field of ['Id', 'Version', 'Publisher'] as const) {
					if (!identity[field]) {
						problems.push(`'${VSIX_MANIFEST}' Identity is missing the '${field}' attribute.`);
					}
				}
			}

			const assets = parsed.PackageManifest?.Assets?.[0];
			const assetList = assets && typeof assets === 'object' ? assets.Asset ?? [] : [];
			for (const asset of assetList) {
				const assetPath = asset.$?.Path;
				if (assetPath && !entries.has(assetPath)) {
					problems.push(`Asset '${assetPath}' (${asset.$.Type}) is declared in '${VSIX_MANIFEST}' but is not in the package.`);
				}
			}
		} catch (error) {
			problems.push(`'${VSIX_MANIFEST}' is not valid XML: ${describe(error)}`);
		}
	}

	// extension/package.json
	const rawPackageJson = contents.get(PACKAGE_JSON.toLowerCase());
	if (rawPackageJson) {
		let manifest: UnverifiedManifest | undefined;
		try {
			manifest = JSON.parse(rawPackageJson.toString('utf8')) as UnverifiedManifest;
		} catch (error) {
			problems.push(`'${PACKAGE_JSON}' is not valid JSON: ${describe(error)}`);
		}

		if (manifest) {
			try {
				validateManifestForPackaging(manifest);
			} catch (error) {
				problems.push(`'${PACKAGE_JSON}' is invalid: ${describe(error)}`);
			}

			if (identity) {
				const expected: [string, string | undefined, string | undefined][] = [
					['name', manifest.name, identity.Id],
					['version', manifest.version, identity.Version],
					['publisher', manifest.publisher, identity.Publisher],
				];
				for (const [field, fromManifest, fromVsix] of expected) {
					if (fromManifest && fromVsix && fromManifest !== fromVsix) {
						problems.push(
							`The ${field} in '${PACKAGE_JSON}' ('${fromManifest}') does not match '${VSIX_MANIFEST}' ('${fromVsix}').`
						);
					}
				}
			}

			for (const field of ['main', 'browser'] as const) {
				const entrypoint = manifest[field];
				if (typeof entrypoint === 'string' && entrypoint && !hasEntrypoint(entries, entrypoint)) {
					problems.push(`The '${field}' entrypoint '${entrypoint}' is not in the package.`);
				}
			}
		}
	}

	return problems;
}

export async function verifyPackage(packagePath: string): Promise<void> {
	const problems = await verifyPackageFile(packagePath);

	if (problems.length > 0) {
		throw new Error(
			`Found ${problems.length} problem${problems.length === 1 ? '' : 's'} in ${packagePath}:\n${problems
				.map(p => `  - ${p}`)
				.join('\n')}`
		);
	}

	log.done(`Verified ${packagePath}: no problems found.`);
}
