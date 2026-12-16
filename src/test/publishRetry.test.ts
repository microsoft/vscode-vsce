import * as assert from 'assert';
import { isTransientError, retryTransientErrors, retryUpload } from '../publishRetry';
import { log } from '../util';

const noDelays = [0, 0, 0];
const socketTimeout = () => new Error('Request timeout: /_apis/gallery/publishers/pub/extensions/ext');
const httpError = (statusCode: number) => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
const codeError = (code: string) => Object.assign(new Error(`${code} error`), { code });

function captureLogs(): { messages: string[]; restore(): void } {
	const original = { ...log };
	const messages: string[] = [];
	for (const type of ['done', 'info', 'warn', 'error'] as const) {
		log[type] = (msg: any) => messages.push(`${type}: ${msg}`);
	}
	return { messages, restore: () => Object.assign(log, original) };
}

describe('isTransientError', () => {
	const transient: [string, any][] = [
		['a socket timeout', socketTimeout()],
		['ECONNRESET', codeError('ECONNRESET')],
		['ETIMEDOUT', codeError('ETIMEDOUT')],
		['EPIPE', codeError('EPIPE')],
		['EAI_AGAIN', codeError('EAI_AGAIN')],
		['HTTP 408', httpError(408)],
		['HTTP 429', httpError(429)],
		['HTTP 502', httpError(502)],
		['HTTP 503', httpError(503)],
		['HTTP 504', httpError(504)],
	];

	const permanent: [string, any][] = [
		['HTTP 400', httpError(400)],
		['HTTP 401', httpError(401)],
		['HTTP 403', httpError(403)],
		['HTTP 404', httpError(404)],
		['HTTP 409', httpError(409)],
		['HTTP 500', httpError(500)],
		['an HTTP error whose message mentions a timeout', Object.assign(socketTimeout(), { statusCode: 400 })],
		['ENOTFOUND', codeError('ENOTFOUND')],
		['ECONNREFUSED', codeError('ECONNREFUSED')],
		['an expired token', new Error('Access Denied: The Personal Access Token used has expired.')],
		['a message that only contains "timeout"', new Error('Invalid timeout value')],
		['undefined', undefined],
		['null', null],
		['a string', 'Request timeout: /x'],
	];

	for (const [name, err] of transient) {
		it(`retries ${name}`, () => assert.strictEqual(isTransientError(err), true));
	}

	for (const [name, err] of permanent) {
		it(`does not retry ${name}`, () => assert.strictEqual(isTransientError(err), false));
	}
});

describe('retryTransientErrors', () => {
	let logs: ReturnType<typeof captureLogs>;
	beforeEach(() => (logs = captureLogs()));
	afterEach(() => logs.restore());

	it('returns the result without retrying when the first attempt succeeds', async () => {
		const attempts: number[] = [];
		const result = await retryTransientErrors('Test', async attempt => (attempts.push(attempt), 'value'), noDelays);
		assert.strictEqual(result, 'value');
		assert.deepStrictEqual(attempts, [0]);
		assert.deepStrictEqual(logs.messages, []);
	});

	it('retries transient errors until an attempt succeeds', async () => {
		const attempts: number[] = [];
		const result = await retryTransientErrors(
			'Test',
			async attempt => {
				attempts.push(attempt);
				if (attempt < 2) {
					throw httpError(503);
				}
				return 'value';
			},
			noDelays
		);
		assert.strictEqual(result, 'value');
		assert.deepStrictEqual(attempts, [0, 1, 2]);
	});

	it('makes one attempt more than there are delays, then throws the last error', async () => {
		let attempts = 0;
		await assert.rejects(
			retryTransientErrors(
				'Test',
				async () => {
					throw Object.assign(httpError(503), { message: `HTTP 503 #${++attempts}` });
				},
				noDelays
			),
			/HTTP 503 #4/
		);
		assert.strictEqual(attempts, 4);
	});

	it('does not retry a permanent error', async () => {
		let attempts = 0;
		await assert.rejects(
			retryTransientErrors(
				'Test',
				async () => {
					attempts++;
					throw httpError(401);
				},
				noDelays
			),
			/HTTP 401/
		);
		assert.strictEqual(attempts, 1);
	});

	it('stops retrying once a permanent error follows a transient one', async () => {
		let attempts = 0;
		await assert.rejects(
			retryTransientErrors(
				'Test',
				async () => {
					throw ++attempts === 1 ? socketTimeout() : httpError(400);
				},
				noDelays
			),
			/HTTP 400/
		);
		assert.strictEqual(attempts, 2);
	});

	it('does not retry when there are no delays', async () => {
		let attempts = 0;
		await assert.rejects(
			retryTransientErrors(
				'Test',
				async () => {
					attempts++;
					throw httpError(503);
				},
				[]
			)
		);
		assert.strictEqual(attempts, 1);
	});

	it('waits for each delay before retrying', async () => {
		const times: number[] = [];
		await assert.rejects(
			retryTransientErrors(
				'Test',
				async () => {
					times.push(Date.now());
					throw httpError(503);
				},
				[40, 80]
			)
		);
		assert.strictEqual(times.length, 3);
		assert.ok(times[1] - times[0] >= 35, `first wait was ${times[1] - times[0]}ms`);
		assert.ok(times[2] - times[1] >= 75, `second wait was ${times[2] - times[1]}ms`);
	});

	it('describes errors without a message by their code or status', async () => {
		for (const err of [{ code: 'ECONNRESET' }, { statusCode: 503 }]) {
			await assert.rejects(
				retryTransientErrors(
					'Test',
					async () => {
						throw err;
					},
					[0]
				)
			);
		}
		assert.deepStrictEqual(logs.messages, [
			'warn: Test failed: ECONNRESET. Retrying in 0s (attempt 2 of 2)...',
			'warn: Test failed: HTTP 503. Retrying in 0s (attempt 2 of 2)...',
		]);
	});

	it('logs each retry with the reason, delay and attempt', async () => {
		await assert.rejects(
			retryTransientErrors(
				`Publishing 'pub.ext v1.0.0'`,
				async () => {
					throw socketTimeout();
				},
				[0, 0]
			)
		);
		assert.deepStrictEqual(logs.messages, [
			`warn: Publishing 'pub.ext v1.0.0' failed: Request timeout: /_apis/gallery/publishers/pub/extensions/ext. Retrying in 0s (attempt 2 of 3)...`,
			`warn: Publishing 'pub.ext v1.0.0' failed: Request timeout: /_apis/gallery/publishers/pub/extensions/ext. Retrying in 0s (attempt 3 of 3)...`,
		]);
	});
});

describe('retryUpload', () => {
	let logs: ReturnType<typeof captureLogs>;
	beforeEach(() => (logs = captureLogs()));
	afterEach(() => logs.restore());

	const accepted = `info: An earlier attempt to publish 'pub.ext v1.0.0' was accepted by the Marketplace.`;

	/** Answers each check with the next value; the last one repeats. */
	function checks(...answers: (boolean | Error)[]) {
		const check = async () => {
			check.calls++;
			const answer = answers[Math.min(check.calls, answers.length) - 1];
			if (answer instanceof Error) {
				throw answer;
			}
			return answer;
		};
		check.calls = 0;
		return check;
	}

	function uploads(...outcomes: (Error | undefined)[]) {
		const upload = async () => {
			const outcome = outcomes[Math.min(upload.calls++, outcomes.length - 1)];
			if (outcome) {
				throw outcome;
			}
		};
		upload.calls = 0;
		return upload;
	}

	it('uploads once and does not check the Marketplace when the upload succeeds', async () => {
		const upload = uploads(undefined);
		const isPublished = checks(false);

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', upload, isPublished, noDelays), {});

		assert.deepStrictEqual([upload.calls, isPublished.calls], [1, 0]);
		assert.deepStrictEqual(logs.messages, []);
	});

	it('does not upload again when the timed out attempt was accepted', async () => {
		const upload = uploads(socketTimeout());

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', upload, checks(true), noDelays), {});

		assert.strictEqual(upload.calls, 1);
		assert.ok(logs.messages.includes(accepted));
	});

	it('uploads again when the timed out attempt was not accepted', async () => {
		const upload = uploads(socketTimeout(), undefined);

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', upload, checks(false), noDelays), {});

		assert.strictEqual(upload.calls, 2);
		assert.ok(!logs.messages.includes(accepted));
	});

	it('reports a conflict on the first attempt without checking the Marketplace', async () => {
		const conflict = httpError(409);
		const isPublished = checks(true);

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', uploads(conflict), isPublished, noDelays), { conflict });

		assert.strictEqual(isPublished.calls, 0);
	});

	it('treats a conflict on a retry as success when the Marketplace then has the version', async () => {
		const upload = uploads(socketTimeout(), httpError(409));
		const isPublished = checks(false, true);

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', upload, isPublished, noDelays), {});

		assert.deepStrictEqual([upload.calls, isPublished.calls], [2, 2]);
		assert.ok(logs.messages.includes(accepted));
	});

	it('fails with a conflict on a retry that the Marketplace does not confirm', async () => {
		const upload = uploads(socketTimeout(), httpError(409));

		await assert.rejects(retryUpload('pub.ext v1.0.0', upload, checks(false), noDelays), /HTTP 409/);

		assert.strictEqual(upload.calls, 2);
		assert.ok(!logs.messages.includes(accepted));
	});

	it('does not upload again after a conflict when the check after it fails transiently', async () => {
		const upload = uploads(socketTimeout(), httpError(409), undefined);

		await assert.rejects(retryUpload('pub.ext v1.0.0', upload, checks(false, httpError(503), false), noDelays), /HTTP 409/);

		assert.strictEqual(upload.calls, 2);
	});

	it('reports the conflict rather than a failed check when the last retry conflicts', async () => {
		const upload = uploads(socketTimeout(), httpError(409));

		await assert.rejects(retryUpload('pub.ext v1.0.0', upload, checks(false, httpError(503), false), [0]), /HTTP 409/);

		assert.strictEqual(upload.calls, 2);
	});

	it('treats a conflict on a retry as success when a later check confirms it', async () => {
		const upload = uploads(socketTimeout(), httpError(409), undefined);

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', upload, checks(false, httpError(503), true), noDelays), {});

		assert.strictEqual(upload.calls, 2);
		assert.ok(logs.messages.includes(accepted));
	});

	it('fails on a permanent error on a retry', async () => {
		const upload = uploads(socketTimeout(), httpError(400));

		await assert.rejects(retryUpload('pub.ext v1.0.0', upload, checks(false), noDelays), /HTTP 400/);

		assert.strictEqual(upload.calls, 2);
	});

	it('retries again when checking the Marketplace fails transiently', async () => {
		const upload = uploads(socketTimeout());
		const isPublished = checks(httpError(503), true);

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', upload, isPublished, noDelays), {});

		assert.deepStrictEqual([upload.calls, isPublished.calls], [1, 2]);
	});

	it('fails with the error of a check that fails permanently', async () => {
		const upload = uploads(socketTimeout());

		await assert.rejects(retryUpload('pub.ext v1.0.0', upload, checks(httpError(401)), noDelays), /HTTP 401/);

		assert.strictEqual(upload.calls, 1);
	});

	it('does not report a check that fails with 409 as an upload conflict', async () => {
		const upload = uploads(socketTimeout());

		await assert.rejects(retryUpload('pub.ext v1.0.0', upload, checks(httpError(409)), noDelays), /HTTP 409/);
	});

	it('gives up after the last delay when every upload times out and none was accepted', async () => {
		const upload = uploads(socketTimeout());
		const isPublished = checks(false);

		await assert.rejects(retryUpload('pub.ext v1.0.0', upload, isPublished, noDelays), /Request timeout/);

		assert.strictEqual(upload.calls, 4);
		assert.strictEqual(isPublished.calls, 4, 'before each retry and once after the last attempt');
	});

	it('reports success when the last timed out upload was accepted', async () => {
		const upload = uploads(socketTimeout());

		assert.deepStrictEqual(await retryUpload('pub.ext v1.0.0', upload, checks(false, false, false, true), noDelays), {});

		assert.strictEqual(upload.calls, 4);
		assert.ok(logs.messages.includes(accepted));
	});

	it('keeps the upload error when the final check fails', async () => {
		const upload = uploads(socketTimeout());

		await assert.rejects(
			retryUpload('pub.ext v1.0.0', upload, checks(false, false, false, httpError(503)), noDelays),
			/Request timeout/
		);
	});

	it('does not check the Marketplace after a permanent upload error', async () => {
		const isPublished = checks(true);

		await assert.rejects(retryUpload('pub.ext v1.0.0', uploads(httpError(400)), isPublished, noDelays), /HTTP 400/);

		assert.strictEqual(isPublished.calls, 0);
	});
});
