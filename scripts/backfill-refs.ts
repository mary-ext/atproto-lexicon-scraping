import { glob, mkdir, readFile, writeFile } from 'node:fs/promises';

import { findExternalReferences, lexiconDoc, parseLexiconRef } from '@atcute/lexicon-doc';
import type { Nsid } from '@atcute/lexicons';

import { type ScrapedEntry, scrapedEntrySchema } from '../types.ts';

const entries = await Array.fromAsync(glob('**/*.json', { cwd: 'lexicons/' }));
const sortedEntries = entries.toSorted();

const foundNsids = new Set<Nsid>();

console.log(`processing ${sortedEntries.length} entries`);

for (const relname of sortedEntries) {
	const absname = `lexicons/${relname}`;
	console.log(`processing ${relname}`);

	let originalDoc: ScrapedEntry;
	let doc: ScrapedEntry;

	{
		// oxlint-disable-next-line no-await-in-loop -- process files sequentially for ordered logging
		const raw = await readFile(absname, 'utf-8');
		const json = JSON.parse(raw);

		originalDoc = scrapedEntrySchema.parse(json, { mode: 'passthrough' });
		doc = structuredClone(originalDoc);
	}

	// Skip if schema is null
	if (doc.schema === null) {
		console.log(`  skipping (schema is null)`);
		continue;
	}

	const schema = lexiconDoc.parse(doc.schema, { mode: 'passthrough' });
	const refs = findExternalReferences(schema);

	for (const ref of refs) {
		const { nsid } = parseLexiconRef(ref);

		if (foundNsids.has(nsid)) {
			continue;
		}

		foundNsids.add(nsid);

		const entry: ScrapedEntry = {
			authority: null,
			schema: null,
			meta: {},
		};

		const segments = nsid.split('.');

		const dirname = `lexicons/${segments.slice(0, -1).join('/')}`;
		const filename = `${dirname}/${segments.at(-1)!}.json`;

		const json = JSON.stringify(entry, null, '\t');

		// oxlint-disable-next-line no-await-in-loop -- write discovered entries sequentially
		await mkdir(dirname, { recursive: true });

		try {
			// oxlint-disable-next-line no-await-in-loop -- write discovered entries sequentially
			await writeFile(filename, json, { flag: 'wx' });
			console.log(`  found ${nsid} [new]`);
		} catch (err) {
			if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
				console.log(`  found ${nsid}`);
				continue;
			}

			throw err;
		}
	}
}
