import { glob, readFile } from 'node:fs/promises';

import { findExternalReferences, lexiconDoc, parseLexiconRef } from '@atcute/lexicon-doc';
import type { Nsid } from '@atcute/lexicons';
import * as v from 'valibot';

import { writeStubEntry } from '../io.ts';
import { scrapedEntrySchema } from '../types.ts';

const entries = await Array.fromAsync(glob('**/*.json', { cwd: 'lexicons/' }));
const sortedEntries = entries.toSorted();

const foundNsids = new Set<Nsid>();

console.log(`processing ${sortedEntries.length} entries`);

for (const relname of sortedEntries) {
	const absname = `lexicons/${relname}`;
	console.log(`processing ${relname}`);

	// oxlint-disable-next-line no-await-in-loop -- process files sequentially for ordered logging
	const raw = await readFile(absname, 'utf-8');
	const doc = v.parse(scrapedEntrySchema, JSON.parse(raw));

	// Skip if schema is null
	if (doc.schema === null) {
		console.log(`  skipping (schema is null)`);
		continue;
	}

	const schema = v.parse(lexiconDoc, doc.schema);
	const refs = findExternalReferences(schema);

	for (const ref of refs) {
		const { nsid } = parseLexiconRef(ref);

		if (foundNsids.has(nsid)) {
			continue;
		}

		foundNsids.add(nsid);

		// oxlint-disable-next-line no-await-in-loop -- write discovered entries sequentially
		const created = await writeStubEntry(nsid);
		console.log(created ? `  found ${nsid} [new]` : `  found ${nsid}`);
	}
}
