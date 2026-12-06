import assert from 'node:assert/strict';
import { glob, mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, relative } from 'node:path';

import { isNsid, type Nsid } from '@atcute/lexicons/syntax';
import * as v from 'valibot';

import { mapConcurrent } from './concurrency.ts';
import { type ScrapedEntry, scrapedEntrySchema } from './types.ts';

const LEXICONS_DIR = 'lexicons';
const DISK_CONCURRENCY = 64;

const nsidToPath = (nsid: string): string => {
	return `${LEXICONS_DIR}/${nsid.replaceAll('.', '/')}.json`;
};

/**
 * loads and validates all persisted lexicon entries under `lexicons/`.
 *
 * @returns map from NSID to its parsed entry
 * @throws when a file path is not a valid NSID or its JSON fails schema validation
 */
export const loadExistingEntries = async (): Promise<Map<Nsid, ScrapedEntry>> => {
	let relpaths: string[];
	try {
		relpaths = await Array.fromAsync(glob('**/*.json', { cwd: LEXICONS_DIR }));
	} catch (err) {
		if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
			return new Map();
		}

		throw err;
	}

	const sortedPaths = relpaths.toSorted();

	const loaded = await mapConcurrent(
		sortedPaths,
		DISK_CONCURRENCY,
		async (relname): Promise<[Nsid, ScrapedEntry]> => {
			const rawNsid = relname.replace(/\.json$/, '').replaceAll('/', '.');
			assert(isNsid(rawNsid), `invalid NSID path: ${relname}`);

			const raw = await readFile(`${LEXICONS_DIR}/${relname}`, 'utf-8');
			const entry = v.parse(scrapedEntrySchema, JSON.parse(raw));
			return [rawNsid, entry];
		},
	);

	return new Map(loaded);
};

/**
 * writes a lexicon entry JSON file under `lexicons/`.
 *
 * @param nsid lexicon NSID
 * @param entry entry data to serialize
 */
export const writeEntry = async (nsid: Nsid, entry: ScrapedEntry): Promise<void> => {
	const filename = nsidToPath(nsid);
	await mkdir(dirname(filename), { recursive: true });
	await writeFile(filename, JSON.stringify(entry, null, '\t'));
};

/**
 * deletes a lexicon entry JSON file and prunes any now-empty parent directories up to `lexicons/`.
 *
 * @param nsid lexicon NSID to remove
 */
export const removeEntry = async (nsid: Nsid): Promise<void> => {
	const filename = nsidToPath(nsid);
	await rm(filename, { force: true });

	let current = dirname(filename);
	while (relative(LEXICONS_DIR, current) !== '' && !relative(LEXICONS_DIR, current).startsWith('..')) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- walk parent directories sequentially upward
			const contents = await readdir(current);
			if (contents.length > 0) {
				break;
			}

			// oxlint-disable-next-line no-await-in-loop -- remove empty parent before checking its parent
			await rmdir(current);
			current = dirname(current);
		} catch {
			break;
		}
	}
};
