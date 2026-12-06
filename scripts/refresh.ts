import { glob, readFile, rm, writeFile } from 'node:fs/promises';

import { refineLexiconDoc } from '@atcute/lexicon-doc';
import {
	DohJsonLexiconAuthorityResolver,
	LexiconSchemaResolver,
	type ResolvedSchema,
} from '@atcute/lexicon-resolver';
import { type AtprotoDid, isNsid, type Nsid } from '@atcute/lexicons/syntax';
import { differenceInDays } from 'date-fns/differenceInDays';
import { dequal } from 'dequal';
import * as v from 'valibot';

import { didDocumentResolver } from '../doc.ts';
import { type ScrapedEntry, scrapedEntrySchema } from '../types.ts';

const authorityResolver = new DohJsonLexiconAuthorityResolver({
	dohUrl: 'https://mozilla.cloudflare-dns.com/dns-query',
});

const schemaResolver = new LexiconSchemaResolver({
	didDocumentResolver: didDocumentResolver,
});

const assert: {
	(condition: boolean, message?: string): asserts condition;
} = (condition, message) => {
	if (!condition) {
		throw new Error(message ? `Assertion failed: ${message}` : `Assertion failed`);
	}
};

/** If now and `errorAt` has passed this amount of days, it should stop tracking. */
const MAX_FAILURE_DAYS = 14;

const entries = await Array.fromAsync(glob('**/*.json', { cwd: 'lexicons/' }));
const sortedEntries = entries.toSorted();
const startedAt = Date.now();

console.log(`starting refresh at ${startedAt}`);

for (const relname of sortedEntries) {
	const absname = `lexicons/${relname}`;

	let originalDoc: ScrapedEntry;
	let doc: ScrapedEntry;
	let nsid: Nsid;
	let status: 'ok' | 'fail' | undefined;

	{
		const raw = relname.replace(/\.json$/, '').replaceAll('/', '.');
		assert(isNsid(raw));

		nsid = raw;
	}

	console.log(`processing ${nsid}`);

	{
		// oxlint-disable-next-line no-await-in-loop -- process entries sequentially to avoid rate limits
		const raw = await readFile(absname, 'utf-8');
		const json = JSON.parse(raw);

		originalDoc = v.parse(scrapedEntrySchema, json);
		doc = structuredClone(originalDoc);
	}

	main: {
		let authority: AtprotoDid;
		try {
			// oxlint-disable-next-line no-await-in-loop -- process entries sequentially to avoid rate limits
			authority = await authorityResolver.resolve(nsid, {
				signal: AbortSignal.timeout(5_000),
			});
		} catch (err) {
			console.log(`  failed to resolve authority`);
			console.error(err);

			break main;
		}

		console.log(`  authority is ${authority}`);
		doc.authority = authority;

		let resolved: ResolvedSchema;
		try {
			// oxlint-disable-next-line no-await-in-loop -- process entries sequentially to avoid rate limits
			resolved = await schemaResolver.resolve(authority, nsid, {
				signal: AbortSignal.timeout(5_000),
			});
		} catch (err) {
			console.log(`  failed to resolve schema`);
			console.error(err);

			break main;
		}

		const issues = refineLexiconDoc(resolved.schema, true);
		if (issues.length > 0) {
			console.log(`  found linting errors`);

			for (const issue of issues) {
				console.log(`    - .${issue.path.join('.')}: ${issue.message}`);
			}

			break main;
		}

		if (!dequal(resolved.schema, doc.schema)) {
			doc.schema = resolved.schema;
			doc.meta.indexedAt = startedAt;
		}

		delete doc.meta.errorAt;
		status = 'ok';
	}

	if (status === undefined) {
		if (doc.authority === null || doc.schema === null) {
			status = 'fail';
		} else {
			const errorAt = doc.meta.errorAt;

			if (errorAt === undefined) {
				doc.meta.errorAt = startedAt;
			} else if (differenceInDays(startedAt, errorAt) > MAX_FAILURE_DAYS) {
				status = 'fail';
			}
		}
	}

	if (status === 'fail') {
		// oxlint-disable-next-line no-await-in-loop -- process entries sequentially to avoid rate limits
		await rm(absname, { force: true });
	} else if (!dequal(originalDoc, doc)) {
		const json = JSON.stringify(doc, null, '\t');

		// oxlint-disable-next-line no-await-in-loop -- process entries sequentially to avoid rate limits
		await writeFile(absname, json);
	}
}
