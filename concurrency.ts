import { setTimeout as sleep } from 'node:timers/promises';

// #region Concurrency primitives

/** counting semaphore for limiting concurrent async work. */
export class Semaphore {
	#limit: number;
	#active = 0;
	#queue: (() => void)[] = [];

	/**
	 * creates a semaphore with the given concurrency limit.
	 *
	 * @param limit maximum number of simultaneous holders
	 */
	constructor(limit: number) {
		this.#limit = limit;
	}

	/**
	 * runs `fn` while holding a permit from this semaphore.
	 *
	 * @param fn async task to execute
	 * @returns resolved value of `fn`
	 */
	async run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.#active < this.#limit) {
			this.#active++;
		} else {
			await new Promise<void>((resolve) => {
				this.#queue.push(resolve);
			});
		}

		try {
			return await fn();
		} finally {
			const next = this.#queue.shift();
			if (next !== undefined) {
				next();
			} else {
				this.#active--;
			}
		}
	}
}

/**
 * maps `items` through `fn` with a bounded worker pool, preserving output order.
 *
 * @param items input items to process
 * @param concurrency maximum number of concurrent executions
 * @param fn async worker function for each item
 * @returns array of results aligned with `items`
 */
export const mapConcurrent = async <T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> => {
	const results = Array.from<R>({ length: items.length });
	let cursor = 0;

	const worker = async (): Promise<void> => {
		while (true) {
			const index = cursor;
			cursor++;

			if (index >= items.length) {
				return;
			}

			// oxlint-disable-next-line no-await-in-loop -- sequential within each pool worker
			results[index] = await fn(items[index]);
		}
	};

	const workerCount = Math.min(concurrency, items.length);
	const workers = Array.from({ length: workerCount }, () => worker());
	await Promise.all(workers);

	return results;
};

// #endregion

// #region Host limiter

/** longest server-requested delay worth waiting out within a run */
const MAX_RETRY_AFTER_MS = 30_000;

/** configuration for {@link HostLimiter}. */
export interface HostLimiterOptions {
	/** default concurrent request cap per hostname */
	defaultConcurrency: number;
	/** per-hostname concurrency overrides */
	hostConcurrency: ReadonlyMap<string, number>;
}

/** tracks per-host concurrency and rate limit cooldowns, shareable between fetch functions. */
export class HostLimiter {
	#defaultConcurrency: number;
	#hostConcurrency: ReadonlyMap<string, number>;
	#semaphores = new Map<string, Semaphore>();
	#cooldownUntil = new Map<string, number>();

	/**
	 * creates a limiter with no active cooldowns.
	 *
	 * @param options concurrency caps
	 */
	constructor(options: HostLimiterOptions) {
		this.#defaultConcurrency = options.defaultConcurrency;
		this.#hostConcurrency = options.hostConcurrency;
	}

	/**
	 * runs `fn` while holding one of the host's request slots, after any cooldown has passed.
	 *
	 * @param host hostname to acquire a slot for
	 * @param signal aborts waiting for the cooldown
	 * @param fn async task to execute
	 * @returns resolved value of `fn`
	 * @throws when the cooldown is too long to wait out, or `signal` aborts during it
	 */
	run<T>(host: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
		let semaphore = this.#semaphores.get(host);
		if (semaphore === undefined) {
			semaphore = new Semaphore(this.#hostConcurrency.get(host) ?? this.#defaultConcurrency);
			this.#semaphores.set(host, semaphore);
		}

		return semaphore.run(async () => {
			const remaining = (this.#cooldownUntil.get(host) ?? 0) - Date.now();
			if (remaining > MAX_RETRY_AFTER_MS) {
				throw new Error(`${host} is rate limited for another ${Math.ceil(remaining / 1_000)}s`);
			}

			if (remaining > 0) {
				await sleep(remaining, undefined, { signal });
			}

			return await fn();
		});
	}

	/**
	 * holds back requests to a host, unless it already has a longer cooldown.
	 *
	 * @param host hostname to hold back
	 * @param delayMs cooldown duration in milliseconds
	 */
	setCooldown(host: string, delayMs: number): void {
		const until = Date.now() + delayMs;
		if (until > (this.#cooldownUntil.get(host) ?? 0)) {
			this.#cooldownUntil.set(host, until);
		}
	}
}

// #endregion

// #region Rate-limited fetch

/** configuration for {@link createRateLimitedFetch}. */
export interface RateLimitedFetchOptions {
	/** `user-agent` header sent on requests that don't specify one */
	userAgent: string;
	/** per-host concurrency and cooldown state */
	limiter: HostLimiter;
	/** per-attempt timeout in milliseconds, applied after acquiring a host slot */
	timeoutMs: number;
	/** maximum retry attempts for 429, 5xx, and transient network errors */
	maxRetries: number;
	/** base delay in milliseconds for exponential retry backoff */
	baseRetryDelayMs: number;
}

const parseRetryAfterMs = (header: string | null): number | undefined => {
	if (header === null) {
		return undefined;
	}

	const seconds = Number(header);
	if (!Number.isNaN(seconds) && seconds >= 0) {
		return seconds * 1_000;
	}

	const dateMs = Date.parse(header);
	if (!Number.isNaN(dateMs)) {
		return Math.max(0, dateMs - Date.now());
	}

	return undefined;
};

const isRetryableStatus = (status: number): boolean => {
	return status === 429 || status === 408 || (status >= 500 && status <= 599);
};

const NON_RETRYABLE_ERROR_CODES = new Set([
	'ENOTFOUND',
	'ECONNREFUSED',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'CERT_HAS_EXPIRED',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'ERR_TLS_CERT_ALTNAME_INVALID',
	'UND_ERR_CONNECT_TIMEOUT',
]);

const isRetryableNetworkError = (err: unknown): boolean => {
	if (err instanceof DOMException && err.name === 'TimeoutError') {
		return false;
	}

	if (err instanceof Error) {
		const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
		if (code !== undefined && NON_RETRYABLE_ERROR_CODES.has(code)) {
			return false;
		}

		if (err.cause instanceof Error) {
			const causeCode =
				'code' in err.cause && typeof err.cause.code === 'string' ? err.cause.code : undefined;
			if (causeCode !== undefined && NON_RETRYABLE_ERROR_CODES.has(causeCode)) {
				return false;
			}
		}
	}

	return true;
};

const extractHostname = (input: string | URL | Request): string => {
	if (typeof input === 'string') {
		return new URL(input).hostname;
	}

	if (input instanceof URL) {
		return input.hostname;
	}

	return new URL(input.url).hostname;
};

/**
 * creates a `fetch`-compatible function with per-host concurrency caps, `Retry-After` backoff gates,
 * per-attempt timeouts, and transient retries. a response asking for a longer `Retry-After` than is worth
 * waiting out is returned as-is; if it was a 429, later requests to that host reject until the window has
 * nearly passed.
 *
 * @param options rate limiting and retry configuration
 * @returns wrapped `fetch` function
 */
export const createRateLimitedFetch = (options: RateLimitedFetchOptions): typeof globalThis.fetch => {
	const { userAgent, limiter, timeoutMs, maxRetries, baseRetryDelayMs } = options;

	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const host = extractHostname(input);
		const callerSignal = init?.signal ?? undefined;

		const headers = new Headers(init?.headers);
		if (!headers.has('user-agent')) {
			headers.set('user-agent', userAgent);
		}

		let attempt = 0;
		while (true) {
			// oxlint-disable-next-line no-await-in-loop -- retry loop is inherently sequential
			const outcome = await limiter.run(
				host,
				callerSignal,
				async (): Promise<
					{ ok: true; response: Response } | { ok: false; error: unknown; retryable: boolean }
				> => {
					const timeoutSignal = AbortSignal.timeout(timeoutMs);
					const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

					try {
						const response = await fetch(input, { ...init, headers, signal });
						return { ok: true, response };
					} catch (error) {
						const abortedByCaller = callerSignal?.aborted === true;
						return { ok: false, error, retryable: !abortedByCaller && isRetryableNetworkError(error) };
					}
				},
			);

			if (outcome.ok) {
				const { response } = outcome;
				if (!isRetryableStatus(response.status)) {
					return response;
				}

				const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
				const jitter = Math.random() * 250;
				const delayMs = retryAfterMs ?? baseRetryDelayMs * 2 ** attempt + jitter;

				if (response.status === 429) {
					limiter.setCooldown(host, delayMs);
				}

				// retrying sooner than asked would only fail again
				if (attempt >= maxRetries || delayMs > MAX_RETRY_AFTER_MS) {
					return response;
				}

				// oxlint-disable-next-line no-await-in-loop -- drain body before retry so socket can be reused
				await response.body?.cancel();

				// oxlint-disable-next-line no-await-in-loop -- backoff wait before next attempt
				await sleep(delayMs, undefined, { signal: callerSignal });
				attempt++;
				continue;
			}

			if (!outcome.retryable || attempt >= maxRetries) {
				throw outcome.error;
			}

			const jitter = Math.random() * 250;
			const delayMs = baseRetryDelayMs * 2 ** attempt + jitter;

			// oxlint-disable-next-line no-await-in-loop -- backoff wait before next attempt
			await sleep(delayMs, undefined, { signal: callerSignal });
			attempt++;
		}
	};
};

// #endregion
