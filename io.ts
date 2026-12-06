import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Nsid } from '@atcute/lexicons/syntax';

import type { ScrapedEntry } from './types.ts';

/**
 * converts an NSID to its JSON file path under `lexicons/`.
 *
 * @param nsid lexicon NSID
 * @returns relative file path for the NSID
 */
export const nsidToPath = (nsid: string): string => {
	return `lexicons/${nsid.replaceAll('.', '/')}.json`;
};

/**
 * writes an empty stub entry for an NSID if no file exists yet.
 *
 * @param nsid lexicon NSID to create a stub for
 * @returns `true` if a new file was created, `false` if it already existed
 * @throws when directory creation or writing fails for reasons other than `EEXIST`
 */
export const writeStubEntry = async (nsid: Nsid): Promise<boolean> => {
	const filename = nsidToPath(nsid);
	const entry: ScrapedEntry = {
		authority: null,
		schema: null,
		meta: {},
	};

	await mkdir(dirname(filename), { recursive: true });

	try {
		await writeFile(filename, JSON.stringify(entry, null, '\t'), { flag: 'wx' });
		return true;
	} catch (err) {
		if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
			return false;
		}

		throw err;
	}
};
