import { on } from 'events';
import { Readable } from 'stream';
import { buffer } from 'stream/consumers';
import { promisify } from 'util';
import { Entry, open, ZipFile } from 'yauzl';
import { crc32 } from 'zlib';
import { ManifestPackage, UnverifiedManifest } from './manifest';
import { parseXmlManifest, XMLManifest } from './xml';
import { filePathToVsixPath } from './util';
import { validateManifestForPackaging } from './package';

async function visitZip(packagePath: string, visit: (entry: Entry, openStream: () => Promise<Readable>) => Promise<void>): Promise<void> {
	const zipfile = await new Promise<ZipFile>((c, e) =>
		open(packagePath, { lazyEntries: true, autoClose: false }, (err, zipfile) => (err ? e(err) : c(zipfile)))
	);

	try {
		const openStream = promisify(zipfile.openReadStream.bind(zipfile));
		const entries: AsyncIterable<Entry[]> = on(zipfile, 'entry', { close: ['end'] });
		zipfile.readEntry();
		for await (const [entry] of entries) {
			try {
				await visit(entry, () => openStream(entry));
			} catch (err) {
				throw new Error(`Cannot read '${entry.fileName}': ${err instanceof Error ? err.message : err}`, { cause: err });
			}
			zipfile.readEntry();
		}
	} finally {
		zipfile.close();
	}
}

export async function readZip(packagePath: string, filter: (name: string) => boolean): Promise<Map<string, Buffer>> {
	const result = new Map<string, Buffer>();
	await visitZip(packagePath, async (entry, openStream) => {
		const name = entry.fileName.toLowerCase();
		if (filter(name)) {
			result.set(name, await buffer(await openStream()));
		}
	});
	return result;
}

// yauzl checks sizes but not checksums. Stream every file, retaining only requested metadata.
export async function verifyZip(packagePath: string, retain: ReadonlySet<string>) {
	const paths: string[] = [];
	const entries = new Map<string, Buffer>();
	await visitZip(packagePath, async (entry, openStream) => {
		if (entry.fileName.endsWith('/')) {
			return;
		}
		paths.push(entry.fileName);
		const name = entry.fileName.toLowerCase();
		const chunks: Buffer[] | undefined = retain.has(name) ? [] : undefined;
		let checksum = 0;
		for await (const chunk of await openStream()) {
			checksum = crc32(chunk, checksum);
			chunks?.push(chunk);
		}
		if (checksum !== entry.crc32) {
			throw new Error('ZIP checksum mismatch (CRC-32).');
		}
		if (chunks) {
			entries.set(name, Buffer.concat(chunks));
		}
	});
	return { paths, entries };
}

export async function readVSIXPackage(packagePath: string): Promise<{ manifest: ManifestPackage; xmlManifest: XMLManifest }> {
	const map = await readZip(packagePath, name => /^extension\/package\.json$|^extension\.vsixmanifest$/i.test(name));
	const rawManifest = map.get(filePathToVsixPath('package.json'));

	if (!rawManifest) {
		throw new Error('Manifest not found');
	}

	const rawXmlManifest = map.get('extension.vsixmanifest');

	if (!rawXmlManifest) {
		throw new Error('VSIX manifest not found');
	}

	const manifest = JSON.parse(rawManifest.toString('utf8')) as UnverifiedManifest;
	let manifestValidated;
	try {
		manifestValidated = validateManifestForPackaging(manifest);
	} catch (error) {
		throw new Error(`Invalid extension VSIX manifest: ${error}`);
	}

	return {
		manifest: manifestValidated,
		xmlManifest: await parseXmlManifest(rawXmlManifest.toString('utf8')),
	};
}
