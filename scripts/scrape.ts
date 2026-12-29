import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';

import { Client, ClientResponseError, ok, simpleFetchHandler } from '@atcute/client';
import { type DidDocument, getPdsEndpoint, isAtprotoDid } from '@atcute/identity';
import { DidDocumentResolutionError } from '@atcute/identity-resolver';
import {
	findExternalReferences,
	type LexiconDoc,
	lexiconDoc,
	parseLexiconRef,
	refineLexiconDoc,
} from '@atcute/lexicon-doc';
import {
	FailedLexiconResolutionError,
	InvalidLexiconProofError,
	InvalidLexiconSchemaError,
	LexiconSchemaResolver,
	nsidToLookupDomain,
	type ResolvedSchema,
} from '@atcute/lexicon-resolver';
import {
	type AtprotoDid,
	type Cid,
	isCid,
	isNsid,
	type Nsid,
	parseCanonicalResourceUri,
} from '@atcute/lexicons/syntax';
import { differenceInDays } from 'date-fns/differenceInDays';
import { dequal } from 'dequal';
import * as v from 'valibot';

import { createRateLimitedFetch, HostLimiter, mapConcurrent } from '../concurrency.ts';
import { type AuthorityResolutionResult, DomainAuthorityResolver } from '../dns.ts';
import { classifyDidError, createDidDocumentResolver } from '../doc.ts';
import { loadExistingEntries, removeEntry, writeEntry } from '../io.ts';
import type { ScrapedEntry } from '../types.ts';

// #region Configuration

const USER_AGENT = 'github:mary-ext/atproto-lexicon-scraping';
const RELAY_SERVICE = 'https://relay1.us-west.bsky.network';
const LEXICON_COLLECTION = 'com.atproto.lexicon.schema';
const CANARY_LOOKUP_DOMAIN = 'lexicon.atproto.com';

/** number of days a previously valid entry may fail definitively before being removed */
const MAX_FAILURE_DAYS = 14;
/** number of days a previously valid entry may be unreachable before being removed */
const MAX_UNREACHABLE_DAYS = 60;

const MIN_EXISTING_FOR_GUARDRAIL = 50;
const MAX_DELETE_RATIO = 0.25;
const MAX_TRANSIENT_RATIO = 0.5;

const DNS_CONCURRENCY = 64;
const REPO_LISTING_CONCURRENCY = 64;
const AUTHORITY_SYNC_CONCURRENCY = 64;
const SCHEMA_VERIFY_CONCURRENCY = 4;
const DISK_CONCURRENCY = 64;

const hostLimiter = new HostLimiter({
	defaultConcurrency: 4,
	hostConcurrency: new Map([
		['plc.microcosm.network', 16],
		['plc.directory', 2],
		['relay1.us-west.bsky.network', 4],
	]),
});

const rateLimitedFetch = createRateLimitedFetch({
	userAgent: USER_AGENT,
	limiter: hostLimiter,
	timeoutMs: 5_000,
	maxRetries: 2,
	baseRetryDelayMs: 500,
});

/** for hosts that are known to be slow, or requests that are few enough to wait on */
const patientFetch = createRateLimitedFetch({
	userAgent: USER_AGENT,
	limiter: hostLimiter,
	timeoutMs: 15_000,
	maxRetries: 1,
	baseRetryDelayMs: 500,
});

const relayClient = new Client({
	handler: simpleFetchHandler({
		service: RELAY_SERVICE,
		fetch: rateLimitedFetch,
	}),
});

const dnsResolver = new DomainAuthorityResolver({
	concurrency: DNS_CONCURRENCY,
	timeoutMs: 3_000,
	maxRetries: 1,
});

const didDocumentResolver = createDidDocumentResolver(rateLimitedFetch);

const schemaResolver = new LexiconSchemaResolver({
	didDocumentResolver: didDocumentResolver,
	fetch: patientFetch,
});

// #endregion

// #region Types and error classification

type RepoListingResult =
	| { status: 'complete'; records: Map<Nsid, Cid> }
	| { status: 'definitive_fail'; reason: string }
	| { status: 'transient_fail'; reason: string };

type NsidOutcome =
	| { status: 'ok'; authority: AtprotoDid; cid: Cid; schema: LexiconDoc }
	| { status: 'definitive_fail'; reason: string }
	| { status: 'transient_fail'; reason: string };

const DEFINITIVE_LIST_RECORDS_ERRORS = new Set([
	'RepoNotFound',
	'RepoDeactivated',
	'RepoTakendown',
	'AccountDeactivated',
	'AccountTakedown',
]);

const formatError = (err: unknown): string => {
	if (!(err instanceof Error)) {
		return String(err);
	}

	// connection failures to hosts with several addresses only carry details in the nested errors
	if (err instanceof AggregateError) {
		return `${err.name}: ${err.errors.map(formatError).join('; ')}`;
	}

	const message = `${err.name}: ${err.message}`;
	return err.cause === undefined ? message : `${message} (${formatError(err.cause)})`;
};

const classifyListRecordsError = (err: unknown): 'definitive_fail' | 'transient_fail' => {
	if (err instanceof ClientResponseError) {
		if (err.status === 404 || DEFINITIVE_LIST_RECORDS_ERRORS.has(err.error)) {
			return 'definitive_fail';
		}

		if (err.status === 400 && err.description?.toLowerCase().includes('could not find repo')) {
			return 'definitive_fail';
		}
	}

	return 'transient_fail';
};

const getCauseHttpStatus = (err: unknown): number | undefined => {
	if (typeof err !== 'object' || err === null) {
		return undefined;
	}

	if ('status' in err && typeof err.status === 'number') {
		return err.status;
	}

	return undefined;
};

const classifySchemaError = (err: unknown): 'definitive_fail' | 'transient_fail' => {
	if (err instanceof InvalidLexiconSchemaError || err instanceof InvalidLexiconProofError) {
		return 'definitive_fail';
	}

	if (err instanceof DidDocumentResolutionError) {
		return classifyDidError(err) === 'definitive' ? 'definitive_fail' : 'transient_fail';
	}

	if (err instanceof FailedLexiconResolutionError) {
		if (err.cause instanceof TypeError && err.cause.message.includes('no pds service')) {
			return 'definitive_fail';
		}

		const status = getCauseHttpStatus(err.cause);
		if (status === 400 || status === 404) {
			return 'definitive_fail';
		}
	}

	return 'transient_fail';
};

// #endregion

// #region Preflight and repo listing

const runPreflight = async (): Promise<void> => {
	const dnsResult = await dnsResolver.resolveDomain(CANARY_LOOKUP_DOMAIN);
	if (dnsResult.status !== 'found') {
		throw new Error(`preflight DNS check failed for ${CANARY_LOOKUP_DOMAIN}: ${dnsResult.status}`);
	}

	await didDocumentResolver.resolve(dnsResult.did);
	console.log(`preflight ok (${CANARY_LOOKUP_DOMAIN} -> ${dnsResult.did})`);
};

const listRelayLexiconRepos = async (): Promise<AtprotoDid[]> => {
	const repos: AtprotoDid[] = [];
	const seen = new Set<string>();

	let cursor: string | undefined;
	do {
		// oxlint-disable-next-line no-await-in-loop -- cursor pagination is sequential
		const page = await ok(
			relayClient.get('com.atproto.sync.listReposByCollection', {
				params: {
					collection: LEXICON_COLLECTION,
					cursor: cursor,
					limit: 2_000,
				},
			}),
		);

		for (const { did } of page.repos) {
			if (!seen.has(did) && isAtprotoDid(did)) {
				seen.add(did);
				repos.push(did);
			}
		}

		if (page.cursor === cursor || page.repos.length === 0) {
			break;
		}

		cursor = page.cursor;
	} while (cursor !== undefined);

	return repos;
};

const fetchRepoLexiconRecords = async (
	did: AtprotoDid,
	pdsFetch: typeof globalThis.fetch,
): Promise<RepoListingResult> => {
	let didDocument: DidDocument;
	try {
		didDocument = await didDocumentResolver.resolve(did);
	} catch (err) {
		const kind = classifyDidError(err);
		return {
			status: kind === 'definitive' ? 'definitive_fail' : 'transient_fail',
			reason: `DID resolution failed: ${formatError(err)}`,
		};
	}

	const pdsUrl = getPdsEndpoint(didDocument);
	if (pdsUrl === undefined) {
		return {
			status: 'definitive_fail',
			reason: 'no PDS service in DID document',
		};
	}

	if (!URL.canParse(pdsUrl)) {
		return {
			status: 'definitive_fail',
			reason: `invalid PDS endpoint URL: ${pdsUrl}`,
		};
	}

	const pdsClient = new Client({
		handler: simpleFetchHandler({
			service: pdsUrl,
			fetch: pdsFetch,
		}),
	});

	const records = new Map<Nsid, Cid>();

	try {
		let cursor: string | undefined;
		do {
			// oxlint-disable-next-line no-await-in-loop -- cursor pagination is sequential
			const page = await ok(
				pdsClient.get('com.atproto.repo.listRecords', {
					params: {
						repo: did,
						collection: LEXICON_COLLECTION,
						cursor: cursor,
						limit: 100,
					},
				}),
			);

			for (const record of page.records) {
				const { rkey } = parseCanonicalResourceUri(record.uri);
				if (isNsid(rkey) && isCid(record.cid)) {
					records.set(rkey, record.cid);
				}
			}

			if (page.cursor === cursor || page.records.length === 0) {
				break;
			}

			cursor = page.cursor;
		} while (cursor !== undefined);
	} catch (err) {
		return {
			status: classifyListRecordsError(err),
			reason: `listRecords failed (${pdsUrl}): ${formatError(err)}`,
		};
	}

	return { status: 'complete', records };
};

// #endregion

// #region Decoration

const computeAllReferences = (
	docsByNsid: ReadonlyMap<Nsid, LexiconDoc>,
): Map<Nsid, Record<string, Nsid[]>> => {
	// precompute direct external references per (nsid, defId) once in memory
	const directRefsByDoc = new Map<Nsid, Map<string, Set<string>>>();

	for (const [nsid, doc] of docsByNsid) {
		const defMap = new Map<string, Set<string>>();
		for (const defId in doc.defs) {
			defMap.set(defId, findExternalReferences(doc, defId));
		}

		directRefsByDoc.set(nsid, defMap);
	}

	const result = new Map<Nsid, Record<string, Nsid[]>>();

	for (const [nsid, doc] of docsByNsid) {
		const references: Record<string, Nsid[]> = {};

		for (const defId in doc.defs) {
			const directRefs = directRefsByDoc.get(nsid)?.get(defId);
			const visited = new Set<string>();
			const allNsids = new Set<Nsid>();
			const stack: string[] = directRefs ? [...directRefs] : [];

			let rawRef: string | undefined;
			while ((rawRef = stack.pop()) !== undefined) {
				const { nsid: refNsid, defId: refDefId } = parseLexiconRef(rawRef);
				const normalized = `${refNsid}#${refDefId}`;

				if (visited.has(normalized)) {
					continue;
				}

				visited.add(normalized);

				if (refNsid !== nsid) {
					allNsids.add(refNsid);
				}

				const transitive = directRefsByDoc.get(refNsid)?.get(refDefId);
				if (transitive !== undefined) {
					for (const nextRef of transitive) {
						stack.push(nextRef);
					}
				}
			}

			references[defId] = Array.from(allNsids).toSorted();
		}

		result.set(nsid, references);
	}

	return result;
};

// #endregion

// #region Main pipeline

const startedAt = Date.now();
console.log(`starting scrape at ${new Date(startedAt).toISOString()}`);

await runPreflight();

// 1. load existing entries from disk
const existingEntries = await loadExistingEntries();
console.log(`loaded ${existingEntries.size} existing entries from disk`);

// 2. discover repos from relay and enumerate their lexicon records
const relayRepos = await listRelayLexiconRepos();
console.log(`discovered ${relayRepos.length} repos with ${LEXICON_COLLECTION} on relay`);

const repoListings = new Map<AtprotoDid, RepoListingResult>();

/** lists repos that haven't been listed in this run yet, giving transient failures a second chance */
const loadRepoListings = async (dids: readonly AtprotoDid[]): Promise<void> => {
	const failed: AtprotoDid[] = [];

	await mapConcurrent(
		dids.filter((did) => !repoListings.has(did)),
		REPO_LISTING_CONCURRENCY,
		async (did) => {
			const listing = await fetchRepoLexiconRecords(did, rateLimitedFetch);
			repoListings.set(did, listing);

			if (listing.status === 'transient_fail') {
				failed.push(did);
			}
		},
	);

	if (failed.length === 0) {
		return;
	}

	let recovered = 0;
	await mapConcurrent(failed, REPO_LISTING_CONCURRENCY, async (did) => {
		const listing = await fetchRepoLexiconRecords(did, patientFetch);
		repoListings.set(did, listing);

		if (listing.status === 'complete') {
			recovered++;
		}
	});

	console.log(`retried ${failed.length} repo listings (${recovered} recovered)`);
};

const getRepoListing = (did: AtprotoDid): RepoListingResult => {
	const listing = repoListings.get(did);
	assert(listing !== undefined, `repo was not listed: ${did}`);

	return listing;
};

const pendingNsids = new Set<Nsid>(existingEntries.keys());
const processedNsids = new Set<Nsid>();

const relayDiscoveryStart = Date.now();
{
	let listedRepos = 0;
	let failedRepos = 0;

	await loadRepoListings(relayRepos);

	for (const did of relayRepos) {
		const listing = getRepoListing(did);
		switch (listing.status) {
			case 'complete': {
				listedRepos++;
				for (const nsid of listing.records.keys()) {
					pendingNsids.add(nsid);
				}
				break;
			}
			case 'definitive_fail':
			case 'transient_fail': {
				failedRepos++;
				break;
			}
		}
	}

	console.log(
		`enumerated ${listedRepos} relay repos (${failedRepos} failed) in ${((Date.now() - relayDiscoveryStart) / 1_000).toFixed(1)}s; ${pendingNsids.size} candidate NSIDs`,
	);
}

// 3. fixpoint resolution loop: DNS by domain -> authority repo sync -> CID diff/verify -> external refs
const outcomes = new Map<Nsid, NsidOutcome>();
const lintErrorLogs: { nsid: Nsid; issues: string[] }[] = [];

const enqueueExternalRefs = (doc: LexiconDoc): void => {
	const refs = findExternalReferences(doc);
	for (const ref of refs) {
		const { nsid } = parseLexiconRef(ref);
		if (!processedNsids.has(nsid)) {
			pendingNsids.add(nsid);
		}
	}
};

let iteration = 0;
let cidCacheHits = 0;
let verifiedFetches = 0;

while (pendingNsids.size > 0) {
	iteration++;
	const batch = Array.from(pendingNsids).toSorted();
	pendingNsids.clear();

	for (const nsid of batch) {
		processedNsids.add(nsid);
	}

	// group batch by authority lookup domain
	const nsidsByDomain = new Map<string, Nsid[]>();
	for (const nsid of batch) {
		const domain = nsidToLookupDomain(nsid);
		let list = nsidsByDomain.get(domain);
		if (list === undefined) {
			list = [];
			nsidsByDomain.set(domain, list);
		}

		list.push(nsid);
	}

	const domainEntries = Array.from(nsidsByDomain.entries());
	console.log(
		`[pass ${iteration}] resolving ${batch.length} NSIDs across ${domainEntries.length} authority domains`,
	);

	// resolve DNS concurrently per unique domain
	// oxlint-disable-next-line no-await-in-loop -- fixpoint passes depend on previous pass results
	const domainResults = await mapConcurrent(
		domainEntries,
		DNS_CONCURRENCY,
		async ([domain, domainNsids]): Promise<[string, Nsid[], AuthorityResolutionResult]> => {
			const result = await dnsResolver.resolveDomain(domain);
			return [domain, domainNsids, result];
		},
	);

	// group verified domains by authority DID
	const nsidsByAuthority = new Map<AtprotoDid, Nsid[]>();

	for (const [domain, domainNsids, result] of domainResults) {
		switch (result.status) {
			case 'found': {
				let list = nsidsByAuthority.get(result.did);
				if (list === undefined) {
					list = [];
					nsidsByAuthority.set(result.did, list);
				}

				for (const nsid of domainNsids) {
					list.push(nsid);
				}
				break;
			}
			case 'not_found': {
				for (const nsid of domainNsids) {
					outcomes.set(nsid, {
						status: 'definitive_fail',
						reason: `DNS authority not found for ${domain}`,
					});
				}
				break;
			}
			case 'invalid': {
				for (const nsid of domainNsids) {
					outcomes.set(nsid, {
						status: 'definitive_fail',
						reason: result.reason,
					});
				}
				break;
			}
			case 'transient_error': {
				for (const nsid of domainNsids) {
					outcomes.set(nsid, {
						status: 'transient_fail',
						reason: `DNS lookup failed for ${domain}: ${formatError(result.error)}`,
					});
				}
				break;
			}
		}
	}

	const authorities = Array.from(nsidsByAuthority.entries());
	console.log(`[pass ${iteration}] syncing ${authorities.length} authority DIDs`);

	// oxlint-disable-next-line no-await-in-loop -- fixpoint passes depend on previous pass results
	await loadRepoListings(authorities.map(([authority]) => authority));

	// sync each authority DID concurrently (per-PDS concurrency is enforced by hostLimiter)
	// oxlint-disable-next-line no-await-in-loop -- fixpoint passes depend on previous pass results
	await mapConcurrent(authorities, AUTHORITY_SYNC_CONCURRENCY, async ([authority, nsids]) => {
		const listing = getRepoListing(authority);

		switch (listing.status) {
			case 'definitive_fail': {
				for (const nsid of nsids) {
					outcomes.set(nsid, {
						status: 'definitive_fail',
						reason: listing.reason,
					});
				}
				return;
			}
			case 'transient_fail': {
				for (const nsid of nsids) {
					outcomes.set(nsid, {
						status: 'transient_fail',
						reason: listing.reason,
					});
				}
				return;
			}
			case 'complete': {
				break;
			}
		}

		// enqueue sibling lexicons hosted on this authority repo (e.g. if its PDS wasn't listed on the relay)
		for (const siblingNsid of listing.records.keys()) {
			if (!processedNsids.has(siblingNsid)) {
				pendingNsids.add(siblingNsid);
			}
		}

		// separate CID cache hits from records needing full cryptographic verification
		const toVerify: Nsid[] = [];

		for (const nsid of nsids) {
			const remoteCid = listing.records.get(nsid);
			if (remoteCid === undefined) {
				outcomes.set(nsid, {
					status: 'definitive_fail',
					reason: `record not found in authority repo ${authority}`,
				});
				continue;
			}

			const existing = existingEntries.get(nsid);
			if (existing !== undefined && existing.authority === authority && existing.meta.cid === remoteCid) {
				const parsed = v.safeParse(lexiconDoc, existing.schema);
				if (parsed.success) {
					const issues = refineLexiconDoc(parsed.output, true);
					if (issues.length === 0) {
						cidCacheHits++;
						outcomes.set(nsid, {
							status: 'ok',
							authority: authority,
							cid: remoteCid,
							schema: parsed.output,
						});
						enqueueExternalRefs(parsed.output);
						continue;
					}

					lintErrorLogs.push({
						nsid,
						issues: issues.map((issue) => `.${issue.path.join('.')}: ${issue.message}`),
					});
					outcomes.set(nsid, {
						status: 'definitive_fail',
						reason: `linting errors (${issues.length})`,
					});
					continue;
				}
			}

			toVerify.push(nsid);
		}

		await mapConcurrent(toVerify, SCHEMA_VERIFY_CONCURRENCY, async (nsid) => {
			let resolved: ResolvedSchema;
			try {
				resolved = await schemaResolver.resolve(authority, nsid);
			} catch (err) {
				const kind = classifySchemaError(err);
				outcomes.set(nsid, {
					status: kind,
					reason: formatError(err),
				});
				return;
			}

			const resolvedCid: unknown = resolved.cid;
			if (!isCid(resolvedCid)) {
				outcomes.set(nsid, {
					status: 'definitive_fail',
					reason: `invalid resolved CID: ${String(resolvedCid)}`,
				});
				return;
			}

			const issues = refineLexiconDoc(resolved.schema, true);
			if (issues.length > 0) {
				lintErrorLogs.push({
					nsid,
					issues: issues.map((issue) => `.${issue.path.join('.')}: ${issue.message}`),
				});
				outcomes.set(nsid, {
					status: 'definitive_fail',
					reason: `linting errors (${issues.length})`,
				});
				return;
			}

			verifiedFetches++;
			outcomes.set(nsid, {
				status: 'ok',
				authority: authority,
				cid: resolvedCid,
				schema: resolved.schema,
			});
			enqueueExternalRefs(resolved.schema);
		});
	});
}

// 4. build next entry state & evaluate retention / guardrails
const nextEntries = new Map<Nsid, ScrapedEntry>();
const docsByNsid = new Map<Nsid, LexiconDoc>();
const deletedNsids = new Set<Nsid>();
const existingFailureLogs: {
	nsid: Nsid;
	action: 'removed' | 'marked_error' | 'transient_kept';
	reason: string;
}[] = [];

let addedCount = 0;
let updatedCount = 0;
let unchangedCount = 0;
let errorMarkedCount = 0;
let transientExistingCount = 0;
let transientKeptCount = 0;
let ignoredNewCount = 0;

const keepEntry = (nsid: Nsid, existing: ScrapedEntry, meta: ScrapedEntry['meta']): void => {
	nextEntries.set(nsid, { ...existing, meta });

	const parsed = v.safeParse(lexiconDoc, existing.schema);
	if (parsed.success) {
		docsByNsid.set(nsid, parsed.output);
	}
};

for (const [nsid, outcome] of outcomes) {
	const existing = existingEntries.get(nsid);

	switch (outcome.status) {
		case 'ok': {
			const schemaChanged = existing === undefined || !dequal(outcome.schema, existing.schema);
			const indexedAt =
				!schemaChanged && existing.meta.indexedAt !== undefined ? existing.meta.indexedAt : startedAt;

			const entry: ScrapedEntry = {
				authority: outcome.authority,
				schema: outcome.schema,
				meta: {
					cid: outcome.cid,
					indexedAt: indexedAt,
				},
			};

			nextEntries.set(nsid, entry);
			docsByNsid.set(nsid, outcome.schema);

			if (existing === undefined) {
				addedCount++;
			} else if (
				schemaChanged ||
				existing.authority !== outcome.authority ||
				existing.meta.cid !== outcome.cid ||
				existing.meta.errorAt !== undefined ||
				existing.meta.unreachableSince !== undefined
			) {
				updatedCount++;
			} else {
				unchangedCount++;
			}
			break;
		}
		case 'transient_fail': {
			if (existing === undefined) {
				ignoredNewCount++;
				break;
			}

			transientExistingCount++;

			const unreachableSince = existing.meta.unreachableSince ?? startedAt;
			if (differenceInDays(startedAt, unreachableSince) > MAX_UNREACHABLE_DAYS) {
				deletedNsids.add(nsid);
				existingFailureLogs.push({ nsid, action: 'removed', reason: outcome.reason });
			} else {
				transientKeptCount++;
				existingFailureLogs.push({ nsid, action: 'transient_kept', reason: outcome.reason });
				keepEntry(nsid, existing, { ...existing.meta, unreachableSince });
			}
			break;
		}
		case 'definitive_fail': {
			if (existing === undefined) {
				ignoredNewCount++;
				break;
			}

			const errorAt = existing.meta.errorAt ?? startedAt;
			if (differenceInDays(startedAt, errorAt) > MAX_FAILURE_DAYS) {
				deletedNsids.add(nsid);
				existingFailureLogs.push({ nsid, action: 'removed', reason: outcome.reason });
			} else {
				errorMarkedCount++;
				existingFailureLogs.push({ nsid, action: 'marked_error', reason: outcome.reason });
				const { unreachableSince: _, ...meta } = existing.meta;
				keepEntry(nsid, existing, { ...meta, errorAt });
			}
			break;
		}
	}
}

// guardrail against mass purge caused by upstream outages
if (existingEntries.size >= MIN_EXISTING_FOR_GUARDRAIL && process.env.ALLOW_MASS_PURGE !== '1') {
	const deleteRatio = deletedNsids.size / existingEntries.size;
	const transientRatio = transientExistingCount / existingEntries.size;

	if (deleteRatio > MAX_DELETE_RATIO) {
		throw new Error(
			`aborting: ${deletedNsids.size}/${existingEntries.size} (${(deleteRatio * 100).toFixed(1)}%) existing entries would be deleted (set ALLOW_MASS_PURGE=1 to override)`,
		);
	}

	if (transientRatio > MAX_TRANSIENT_RATIO) {
		throw new Error(
			`aborting: ${transientExistingCount}/${existingEntries.size} (${(transientRatio * 100).toFixed(1)}%) existing entries hit transient errors`,
		);
	}
}

// 5. decorate transitive references in memory
const decorateStart = Date.now();
const allReferences = computeAllReferences(docsByNsid);

for (const [nsid, refs] of allReferences) {
	const entry = nextEntries.get(nsid);
	if (entry !== undefined) {
		entry.references = refs;
	}
}

console.log(`decorated ${allReferences.size} entries in ${Date.now() - decorateStart}ms`);

// 6. flush only changed/deleted files to disk
const toWrite: [Nsid, ScrapedEntry][] = [];
for (const [nsid, entry] of nextEntries) {
	const existing = existingEntries.get(nsid);
	if (existing === undefined || !dequal(existing, entry)) {
		toWrite.push([nsid, entry]);
	}
}

const toDelete = Array.from(deletedNsids).toSorted();

await mapConcurrent(toWrite, DISK_CONCURRENCY, async ([nsid, entry]) => {
	await writeEntry(nsid, entry);
});

await mapConcurrent(toDelete, DISK_CONCURRENCY, async (nsid) => {
	await removeEntry(nsid);
});

// 7. report summary
if (existingFailureLogs.length > 0) {
	console.log(`\nexisting entry issues (${existingFailureLogs.length}):`);
	for (const { nsid, action, reason } of existingFailureLogs.toSorted((a, b) =>
		a.nsid.localeCompare(b.nsid),
	)) {
		console.log(`  [${action}] ${nsid}: ${reason}`);
	}
}

if (lintErrorLogs.length > 0) {
	console.log(`\nlinting errors (${lintErrorLogs.length}):`);
	for (const { nsid, issues } of lintErrorLogs.toSorted((a, b) => a.nsid.localeCompare(b.nsid))) {
		console.log(`  ${nsid}`);
		for (const issue of issues) {
			console.log(`    - ${issue}`);
		}
	}
}

const elapsedSec = ((Date.now() - startedAt) / 1_000).toFixed(1);
const summaryLines = [
	`finished in ${elapsedSec}s (${iteration} passes)`,
	`  total indexed: ${nextEntries.size} (added: ${addedCount}, updated: ${updatedCount}, unchanged: ${unchangedCount})`,
	`  CID cache hits: ${cidCacheHits}, verified fetches: ${verifiedFetches}`,
	`  removed: ${toDelete.length}, marked error: ${errorMarkedCount}, transient kept: ${transientKeptCount}`,
	`  ignored unresolvable/invalid new: ${ignoredNewCount}, lint failures: ${lintErrorLogs.length}`,
	`  disk writes: ${toWrite.length}, disk deletes: ${toDelete.length}`,
];

console.log(`\n${summaryLines.join('\n')}`);

const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
if (stepSummaryPath !== undefined && stepSummaryPath !== '') {
	const markdown = [
		'### Lexicon Scrape Summary',
		'',
		'| Metric | Count |',
		'| --- | ---: |',
		`| Duration | ${elapsedSec}s (${iteration} passes) |`,
		`| Total indexed | ${nextEntries.size} |`,
		`| Added | ${addedCount} |`,
		`| Updated | ${updatedCount} |`,
		`| Unchanged | ${unchangedCount} |`,
		`| CID cache hits | ${cidCacheHits} |`,
		`| Verified fetches | ${verifiedFetches} |`,
		`| Removed | ${toDelete.length} |`,
		`| Marked error | ${errorMarkedCount} |`,
		`| Transient kept | ${transientKeptCount} |`,
		`| Lint failures | ${lintErrorLogs.length} |`,
		`| Disk writes | ${toWrite.length} |`,
		'',
	].join('\n');

	await appendFile(stepSummaryPath, markdown);
}

// #endregion
