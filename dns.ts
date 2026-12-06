import { Resolver } from 'node:dns/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { isAtprotoDid } from '@atcute/identity';
import type { AtprotoDid } from '@atcute/lexicons/syntax';

import { Semaphore } from './concurrency.ts';

const SUBDOMAIN = '_lexicon';
const PREFIX = 'did=';

const DEFAULT_DNS_SERVERS = ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4'];

/** outcome of resolving a lexicon authority domain via DNS TXT. */
export type AuthorityResolutionResult =
	| { status: 'found'; did: AtprotoDid }
	| { status: 'not_found' }
	| { status: 'invalid'; reason: string }
	| { status: 'transient_error'; error: unknown };

/** configuration for {@link DomainAuthorityResolver}. */
export interface DomainAuthorityResolverOptions {
	/** maximum concurrent DNS TXT queries */
	concurrency: number;
	/** per-query timeout in milliseconds */
	timeoutMs: number;
	/** maximum retry attempts on transient DNS failures */
	maxRetries: number;
}

const getErrorCode = (err: unknown): string | undefined => {
	if (err instanceof Error && 'code' in err && typeof err.code === 'string') {
		return err.code;
	}

	return undefined;
};

const isDefinitiveNotFoundCode = (code: string | undefined): boolean => {
	return code === 'ENOTFOUND' || code === 'ENODATA';
};

/** resolves and caches `_lexicon.<domain>` DNS TXT authority records using `node:dns/promises`. */
export class DomainAuthorityResolver {
	#resolver: Resolver;
	#semaphore: Semaphore;
	#maxRetries: number;
	#cache = new Map<string, Promise<AuthorityResolutionResult>>();

	/**
	 * creates a new domain-grouped DNS authority resolver.
	 *
	 * @param options DNS resolver concurrency, timeout, and retry settings
	 */
	constructor(options: DomainAuthorityResolverOptions) {
		this.#resolver = new Resolver({ timeout: options.timeoutMs, tries: 1 });
		this.#resolver.setServers([...DEFAULT_DNS_SERVERS]);
		this.#semaphore = new Semaphore(options.concurrency);
		this.#maxRetries = options.maxRetries;
	}

	/**
	 * resolves the authority DID for a lexicon lookup domain (e.g. `feed.bsky.app`). results are cached for the
	 * lifetime of this resolver instance.
	 *
	 * @param lookupDomain reversed NSID authority domain without the `_lexicon.` prefix
	 * @returns classified DNS resolution result
	 */
	resolveDomain(lookupDomain: string): Promise<AuthorityResolutionResult> {
		let promise = this.#cache.get(lookupDomain);
		if (promise === undefined) {
			promise = this.#lookupWithRetry(lookupDomain);
			this.#cache.set(lookupDomain, promise);
		}

		return promise;
	}

	async #lookupWithRetry(lookupDomain: string): Promise<AuthorityResolutionResult> {
		const hostname = `${SUBDOMAIN}.${lookupDomain}`;

		let attempt = 0;
		while (true) {
			try {
				// oxlint-disable-next-line no-await-in-loop -- retry loop is sequential per domain
				const records = await this.#semaphore.run(() => this.#resolver.resolveTxt(hostname));
				return this.#parseTxtRecords(records);
			} catch (err) {
				const code = getErrorCode(err);
				if (isDefinitiveNotFoundCode(code)) {
					return { status: 'not_found' };
				}

				if (attempt >= this.#maxRetries) {
					return { status: 'transient_error', error: err };
				}

				const delayMs = 200 * 2 ** attempt + Math.random() * 150;
				// oxlint-disable-next-line no-await-in-loop -- backoff wait before next attempt
				await sleep(delayMs);
				attempt++;
			}
		}
	}

	#parseTxtRecords(records: string[][]): AuthorityResolutionResult {
		let foundDid: string | undefined;

		for (const chunks of records) {
			const data = chunks.join('');
			if (!data.startsWith(PREFIX)) {
				continue;
			}

			if (foundDid !== undefined) {
				return { status: 'invalid', reason: 'ambiguous authority TXT records' };
			}

			foundDid = data.slice(PREFIX.length);
		}

		if (foundDid === undefined) {
			return { status: 'not_found' };
		}

		if (!isAtprotoDid(foundDid)) {
			return { status: 'invalid', reason: `invalid authority DID: ${foundDid}` };
		}

		return { status: 'found', did: foundDid };
	}
}
