import { type Did, isDid, isNsid, type Nsid } from '@atcute/lexicons/syntax';
import * as v from 'valibot';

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

export interface BareDocument {
	lexicon: number;
	id: Nsid;
}

export const bareDocSchema: v.GenericSchema<unknown, BareDocument> = v.looseObject({
	lexicon: int,
	id: nsidString,
});

export const scrapedEntrySchema = v.object({
	authority: v.nullable(didString),
	schema: v.nullable(bareDocSchema),
	meta: v.object({
		indexedAt: v.optional(dateInt),
		errorAt: v.optional(dateInt),
	}),
	references: v.optional(v.record(v.string(), v.array(nsidString))),
});

export type ScrapedEntry = v.InferOutput<typeof scrapedEntrySchema>;
