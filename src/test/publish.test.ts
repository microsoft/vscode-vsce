import * as assert from 'assert';
import { ensurePublished } from '../publish';

describe('ensurePublished', () => {
	it('returns the published extension', () => {
		const extension = { extensionName: 'foo' };
		assert.strictEqual(ensurePublished(extension, 'pub.foo v1.0.0'), extension);
	});

	it('throws when the gallery API resolves a rejected upload to null', () => {
		assert.throws(() => ensurePublished(null, 'pub.foo v1.0.0'), /Failed to publish pub\.foo v1\.0\.0/);
	});

	it('throws when the gallery API resolves to undefined', () => {
		assert.throws(() => ensurePublished(undefined, 'pub.foo v1.0.0'), /Failed to publish pub\.foo v1\.0\.0/);
	});
});
