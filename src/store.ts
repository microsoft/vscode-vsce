import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { read, getGalleryAPI, getSecurityRolesAPI, log, getMarketplaceUrl } from './util';
import { validatePublisher } from './validation';
import { readManifest } from './package';
import { getPAT } from './publish';
import { LegacyCredentialMigration } from './keytarMigration';

export interface IPublisher {
	readonly name: string;
	readonly pat: string;
}

export interface IStore extends Iterable<IPublisher> {
	readonly size: number;
	get(name: string): IPublisher | undefined;
	add(publisher: IPublisher): Promise<void>;
	delete(name: string): Promise<void>;
	tryMigratePublisher?(name: string): Promise<IPublisher | undefined>;
}

export interface IKeytar {
	findCredentials(service: string): Promise<Array<{ account: string; password: string }>>;
	setPassword(service: string, account: string, password: string): Promise<void>;
	deletePassword(service: string, account: string): Promise<boolean>;
};

export class FileStore implements IStore {
	private static readonly DefaultPath = path.join(homedir(), '.vsce');

	static async open(path: string = FileStore.DefaultPath): Promise<FileStore> {
		try {
			const rawStore = await fs.promises.readFile(path, 'utf8');
			return new FileStore(path, JSON.parse(rawStore).publishers);
		} catch (err: any) {
			if (err.code === 'ENOENT') {
				return new FileStore(path, []);
			} else if (/SyntaxError/.test(err)) {
				throw new Error(`Error parsing file store: ${path}`);
			}

			throw err;
		}
	}

	get size(): number {
		return this.publishers.length;
	}

	private constructor(readonly path: string, private publishers: IPublisher[]) { }

	private async save(): Promise<void> {
		await fs.promises.writeFile(this.path, JSON.stringify({ publishers: this.publishers }), { mode: '0600' });
	}

	async deleteStore(): Promise<void> {
		try {
			await fs.promises.unlink(this.path);
		} catch {
			// noop
		}
	}

	get(name: string): IPublisher | undefined {
		return this.publishers.filter(p => p.name === name)[0];
	}

	async add(publisher: IPublisher): Promise<void> {
		this.publishers = [...this.publishers.filter(p => p.name !== publisher.name), publisher];
		await this.save();
	}

	async delete(name: string): Promise<void> {
		this.publishers = this.publishers.filter(p => p.name !== name);
		await this.save();
	}

	[Symbol.iterator]() {
		return this.publishers[Symbol.iterator]();
	}
}

export class KeytarStore implements IStore {
	static async open(
		serviceName = 'vscode-vsce',
		keytar: IKeytar = require('@napi-rs/keyring/keytar.js') as IKeytar
	): Promise<KeytarStore> {
		const creds = await keytar.findCredentials(serviceName);

		return new KeytarStore(
			keytar,
			serviceName,
			creds.map(({ account, password }) => ({ name: account, pat: password }))
		);
	}

	get size(): number {
		return this.publishers.length;
	}

	private constructor(
		private readonly keytar: IKeytar,
		private readonly serviceName: string,
		private publishers: IPublisher[]
	) { }

	get(name: string): IPublisher | undefined {
		return this.publishers.filter(p => p.name === name)[0];
	}

	async add(publisher: IPublisher): Promise<void> {
		await this.keytar.setPassword(this.serviceName, publisher.name, publisher.pat);
		this.publishers = [...this.publishers.filter(p => p.name !== publisher.name), publisher];
	}

	async delete(name: string): Promise<void> {
		if (!await this.keytar.deletePassword(this.serviceName, name)) {
			throw new Error(`Could not remove the saved PAT for publisher '${name}'.`);
		}
		this.publishers = this.publishers.filter(p => p.name !== name);
	}

	[Symbol.iterator](): Iterator<IPublisher, any, undefined> {
		return this.publishers[Symbol.iterator]();
	}
}

export interface IVerifyPatOptions {
	readonly publisherName?: string;
	readonly pat?: string;
	readonly azureCredential?: boolean;
}

export async function verifyPat(options: IVerifyPatOptions): Promise<void> {
	const publisherName = options.publisherName ?? validatePublisher((await readManifest()).publisher);
	const pat = await getPAT(publisherName, options);

	try {
		// If the caller of the `getRoleAssignments` API has any of the roles
		// (Creator, Owner, Contributor, Reader) on the publisher, we get a 200,
		// otherwise we get a 403.
		const api = await getSecurityRolesAPI(pat);
		await api.getRoleAssignments('gallery.publisher', publisherName);
	} catch (error: unknown) {
		if (error instanceof Error) {
			throw new Error('The Personal Access Token verification has failed. Additional information:\n\n' + error.message);
		}
		throw new Error('The Personal Access Token verification has failed.' + error);
	}

	console.log(`The Personal Access Token verification succeeded for the publisher '${publisherName}'.`);
}

async function requestPAT(publisherName: string): Promise<string> {
	console.log(`${getMarketplaceUrl()}/manage/publishers/`);

	const pat = await read(`Personal Access Token for publisher '${publisherName}':`, { silent: true, replace: '*' });

	if (!pat) {
		throw new Error(
			`Missing Personal Access Token for publisher '${publisherName}'. Run 'vsce login ${publisherName}' in an interactive terminal to save one, or pass it with --pat where the command supports it (publish and verify-pat also read the VSCE_PAT environment variable).\nMore info: https://aka.ms/vscodepat`
		);
	}

	await verifyPat({ publisherName, pat });
	return pat;
}

async function openDefaultStore(): Promise<IStore> {
	if (/^file$/i.test(process.env['VSCE_STORE'] ?? '')) {
		return await FileStore.open();
	}

	let keytarStore: IStore;

	try {
		keytarStore = await KeytarStore.open();
	} catch (err) {
		const store = await FileStore.open();
		log.warn(`Failed to open credential store. Falling back to storing secrets clear-text in: ${store.path}`);
		return store;
	}

	keytarStore = LegacyCredentialMigration.wrap(keytarStore, () => KeytarStore.open());
	const fileStore = await FileStore.open();

	// migrate from file store
	if (fileStore.size) {
		for (const publisher of fileStore) {
			await keytarStore.add(publisher);
		}

		await fileStore.deleteStore();
		log.info(`Migrated ${fileStore.size} publishers to system credential manager. Deleted local store '${fileStore.path}'.`);
	}

	return keytarStore;
}

export async function getPublisher(publisherName: string): Promise<IPublisher> {
	validatePublisher(publisherName);

	const store = await openDefaultStore();
	let publisher = store.get(publisherName) ?? await store.tryMigratePublisher?.(publisherName);

	if (publisher) {
		return publisher;
	}

	const pat = await requestPAT(publisherName);
	publisher = { name: publisherName, pat };
	await store.add(publisher);

	return publisher;
}

export async function loginPublisher(publisherName: string): Promise<IPublisher> {
	validatePublisher(publisherName);

	const store = await openDefaultStore();
	let publisher = store.get(publisherName);

	if (publisher) {
		console.log(`Publisher '${publisherName}' is already known`);
		const answer = await read('Do you want to overwrite its PAT? [y/N] ');

		if (!/^y$/i.test(answer)) {
			throw new Error('Aborted');
		}
	} else {
		publisher = await store.tryMigratePublisher?.(publisherName);
		if (publisher) {
			return publisher;
		}
	}

	const pat = await requestPAT(publisherName);
	publisher = { name: publisherName, pat };
	await store.add(publisher);

	return publisher;
}

export async function logoutPublisher(publisherName: string): Promise<void> {
	validatePublisher(publisherName);

	const store = await openDefaultStore();
	const publisher = store.get(publisherName);

	if (!publisher) {
		throw new Error(`Unknown publisher '${publisherName}'`);
	}

	await store.delete(publisherName);
}

export async function deletePublisher(publisherName: string): Promise<void> {
	const publisher = await getPublisher(publisherName);
	const answer = await read(`This will FOREVER delete '${publisherName}'! Are you sure? [y/N] `);

	if (!/^y$/i.test(answer)) {
		throw new Error('Aborted');
	}

	const api = await getGalleryAPI(publisher.pat);
	await api.deletePublisher(publisherName);

	const store = await openDefaultStore();
	await store.delete(publisherName);
	log.done(`Deleted publisher '${publisherName}'.`);
}

export async function listPublishers(): Promise<void> {
	const store = await openDefaultStore();

	for (const publisher of store) {
		console.log(publisher.name);
	}
}
