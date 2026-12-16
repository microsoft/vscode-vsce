import { IterableBackoff, handleWhen, retry } from 'cockatiel';
import { log } from './util';

/**
 * Waits between Marketplace request attempts: one initial attempt plus one retry per entry.
 */
export const PUBLISH_RETRY_DELAYS: readonly number[] = [5_000, 10_000, 20_000];

const RETRYABLE_STATUS_CODES = new Set([408, 429, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN']);

/**
 * Whether a failed Marketplace request is transient. Authentication, validation and conflict errors are not.
 */
export function isTransientError(err: any): boolean {
	if (typeof err?.statusCode === 'number') {
		return RETRYABLE_STATUS_CODES.has(err.statusCode);
	}

	if (typeof err?.code === 'string' && RETRYABLE_ERROR_CODES.has(err.code)) {
		return true;
	}

	// typed-rest-client reports its socket timeout as a plain Error.
	return typeof err?.message === 'string' && err.message.startsWith('Request timeout:');
}

function describeError(err: any): string {
	return err?.message || err?.code || (err?.statusCode ? `HTTP ${err.statusCode}` : String(err));
}

/**
 * Runs `fn`, retrying transient Marketplace failures after each of `delays` and logging every retry.
 * `fn` receives the zero-based attempt number.
 */
export async function retryTransientErrors<T>(
	operation: string,
	fn: (attempt: number) => Promise<T>,
	delays: readonly number[] = PUBLISH_RETRY_DELAYS
): Promise<T> {
	const policy = retry(handleWhen(isTransientError), { maxAttempts: delays.length, backoff: new IterableBackoff(delays) });
	const listener = policy.onRetry(event => {
		const reason = 'error' in event ? describeError(event.error) : 'unknown error';
		log.warn(`${operation} failed: ${reason}. Retrying in ${event.delay / 1000}s (attempt ${event.attempt + 1} of ${delays.length + 1})...`);
	});

	try {
		return await policy.execute(({ attempt }) => fn(attempt));
	} finally {
		listener.dispose();
	}
}

export interface UploadResult {
	/** The 409 error, when the first upload was rejected as a conflict, which has meant the version already exists. */
	readonly conflict?: unknown;
}

/**
 * Uploads with `upload`, retrying transient failures. A failed upload may still have been accepted, so
 * `isPublished` is checked before each retry and once more when all attempts failed. A conflict on a retry
 * counts as success only once `isPublished` confirms it, and nothing is uploaded after a conflict.
 * `upload` must create a fresh request body on every call.
 */
export async function retryUpload(
	description: string,
	upload: () => Promise<unknown>,
	isPublished: () => Promise<boolean>,
	delays: readonly number[] = PUBLISH_RETRY_DELAYS
): Promise<UploadResult> {
	const acceptedEarlier = async () => {
		if (!(await isPublished())) {
			return false;
		}
		log.info(`An earlier attempt to publish '${description}' was accepted by the Marketplace.`);
		return true;
	};

	let retryConflict: unknown;

	try {
		return await retryTransientErrors(
			`Publishing '${description}'`,
			async (attempt): Promise<UploadResult> => {
				if (attempt > 0 && (await acceptedEarlier())) {
					return {};
				}

				if (retryConflict) {
					throw retryConflict;
				}

				try {
					await upload();
					return {};
				} catch (err: any) {
					if (err?.statusCode !== 409) {
						throw err;
					}
					if (attempt === 0) {
						return { conflict: err };
					}
					retryConflict = err;
					if (await acceptedEarlier()) {
						return {};
					}
					throw err;
				}
			},
			delays
		);
	} catch (err) {
		if (!isTransientError(err)) {
			throw err;
		}
		if (await acceptedEarlier().catch(() => false)) {
			return {};
		}
		throw retryConflict ?? err;
	}
}
