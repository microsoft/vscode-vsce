import * as assert from 'assert';
import { PublicGalleryAPI } from '../publicgalleryapi';
import { search } from '../search';

describe('search', () => {
	const originalQuery = PublicGalleryAPI.prototype.extensionQuery;
	const originalLog = console.log;

	afterEach(() => {
		PublicGalleryAPI.prototype.extensionQuery = originalQuery;
		console.log = originalLog;
	});

	async function run(results: object[], stats: boolean): Promise<string> {
		const output: string[] = [];
		PublicGalleryAPI.prototype.extensionQuery = async () => results as any;
		console.log = (message: string) => output.push(message);
		await search('test', true, 10, stats);
		console.log = originalLog;
		return output.join('\n');
	}

	const result = {
		publisher: { publisherName: 'pub', displayName: 'Publisher' },
		extensionName: 'ext',
		statistics: [{ statisticName: 'install', value: 3 }],
	};

	it('prints JSON when --json is combined with --stats', async () => {
		assert.deepStrictEqual(JSON.parse(await run([result], true)), [result]);
	});

	it('prints an empty JSON array when nothing matches', async () => {
		assert.deepStrictEqual(JSON.parse(await run([], false)), []);
	});
});
