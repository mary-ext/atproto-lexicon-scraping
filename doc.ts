import type { DidDocument } from '@atcute/identity';
import {
	CompositeDidDocumentResolver,
	type DidDocumentResolver,
	DocumentNotFoundError,
	ImproperDidError,
	PlcDidDocumentResolver,
	type ResolveDidDocumentOptions,
	UnsupportedDidMethodError,
	WebDidDocumentResolver,
} from '@atcute/identity-resolver';
import type { Did } from '@atcute/lexicons/syntax';

/** classification of a DID document resolution error. */
export type DidErrorKind = 'definitive' | 'transient';

/**
 * classifies whether a DID resolution error indicates a definitively invalid/missing DID or a transient
 * infrastructure failure.
 *
 * @param err error thrown by a DID document resolver
 * @returns `'definitive'` if the DID does not exist or is invalid, `'transient'` otherwise
 */
export const classifyDidError = (err: unknown): DidErrorKind => {
	if (
		err instanceof DocumentNotFoundError ||
		err instanceof UnsupportedDidMethodError ||
		err instanceof ImproperDidError
	) {
		return 'definitive';
	}

	return 'transient';
};

const PRIMARY_CIRCUIT_BREAKER_THRESHOLD = 5;

/**
 * PLC resolver that tries a primary mirror and falls back to a secondary directory when the primary
 * encounters a transient failure.
 */
class FallbackPlcDidDocumentResolver implements DidDocumentResolver<'plc'> {
	#primary: PlcDidDocumentResolver;
	#fallback: PlcDidDocumentResolver;
	#consecutivePrimaryFailures = 0;

	constructor(primary: PlcDidDocumentResolver, fallback: PlcDidDocumentResolver) {
		this.#primary = primary;
		this.#fallback = fallback;
	}

	async resolve(did: Did<'plc'>, options?: ResolveDidDocumentOptions): Promise<DidDocument> {
		if (this.#consecutivePrimaryFailures < PRIMARY_CIRCUIT_BREAKER_THRESHOLD) {
			try {
				const doc = await this.#primary.resolve(did, options);
				this.#consecutivePrimaryFailures = 0;
				return doc;
			} catch (err) {
				if (classifyDidError(err) === 'definitive') {
					this.#consecutivePrimaryFailures = 0;
					throw err;
				}

				this.#consecutivePrimaryFailures++;
			}
		}

		return await this.#fallback.resolve(did, options);
	}
}

/**
 * DID document resolver wrapper that caches resolved documents and definitive failures for the duration of a
 * single scrape run. transient failures aren't cached, so that they can be retried later in the run.
 */
class CachedDidDocumentResolver<TMethod extends string = string> implements DidDocumentResolver<TMethod> {
	#cache = new Map<Did, Promise<DidDocument>>();
	#resolver: DidDocumentResolver<TMethod>;

	/**
	 * creates a cached DID document resolver.
	 *
	 * @param resolver underlying DID document resolver
	 */
	constructor(resolver: DidDocumentResolver<TMethod>) {
		this.#resolver = resolver;
	}

	/**
	 * resolves a DID document, returning the cached result or definitive error if already attempted.
	 *
	 * @param did DID to resolve
	 * @param options resolution options
	 * @returns resolved DID document
	 * @throws when the underlying resolver fails to resolve the DID
	 */
	resolve(did: Did<TMethod>, options?: ResolveDidDocumentOptions): Promise<DidDocument> {
		let promise = this.#cache.get(did);
		if (promise === undefined) {
			promise = this.#resolver.resolve(did, options);
			this.#cache.set(did, promise);
			// also prevents an unhandled rejection if a cached failure is not awaited immediately
			promise.catch((err) => {
				if (classifyDidError(err) === 'transient') {
					this.#cache.delete(did);
				}
			});
		}

		return promise;
	}
}

/**
 * creates the default cached DID document resolver (`did:web` + `did:plc` with mirror fallback).
 *
 * @param customFetch fetch implementation with rate limiting and retries
 * @returns cached composite DID document resolver
 */
export const createDidDocumentResolver = (
	customFetch: typeof globalThis.fetch,
): DidDocumentResolver<'web' | 'plc'> => {
	const primaryPlc = new PlcDidDocumentResolver({
		apiUrl: 'https://plc.microcosm.network',
		fetch: customFetch,
	});

	const fallbackPlc = new PlcDidDocumentResolver({
		apiUrl: 'https://plc.directory',
		fetch: customFetch,
	});

	return new CachedDidDocumentResolver(
		new CompositeDidDocumentResolver({
			methods: {
				web: new WebDidDocumentResolver({ fetch: customFetch }),
				plc: new FallbackPlcDidDocumentResolver(primaryPlc, fallbackPlc),
			},
		}),
	);
};
