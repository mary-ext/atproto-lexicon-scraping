import { type Cid, type Did, isCid, isDid, isNsid, type Nsid } from '@atcute/lexicons/syntax';
import * as v from 'valibot';

const cidString = v.custom<Cid>(isCid, 'must be a cid');
const didString = v.custom<Did>(isDid, 'must be a did');
const nsidString = v.custom<Nsid>(isNsid, 'must be an nsid');

const int = v.pipe(
	v.number(),
	v.check((input) => input >= 0 && Number.isSafeInteger(input), 'must be a nonnegative integer'),
);

const dateInt = v.pipe(
	v.number(),
	v.transform((value) => new Date(value).getTime()),
	v.check((ts) => !Number.isNaN(ts), 'invalid date'),
);

interface BareDocument {
	lexicon: number;
	id: Nsid;
}

const bareDocSchema: v.GenericSchema<unknown, BareDocument> = v.looseObject({
	lexicon: int,
	id: nsidString,
});

/** valibot schema for a persisted lexicon entry under `lexicons/`. */
export const scrapedEntrySchema = v.object({
	authority: didString,
	schema: bareDocSchema,
	meta: v.object({
		cid: v.optional(cidString),
		indexedAt: v.optional(dateInt),
		/** when the lexicon started failing definitively */
		errorAt: v.optional(dateInt),
		/** when the lexicon's infrastructure stopped responding */
		unreachableSince: v.optional(dateInt),
	}),
	references: v.optional(v.record(v.string(), v.array(nsidString))),
});

/** parsed representation of a persisted lexicon entry. */
export type ScrapedEntry = v.InferOutput<typeof scrapedEntrySchema>;
