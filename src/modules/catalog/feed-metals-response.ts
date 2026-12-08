import { z } from 'zod';

// What clients receive for the price feed's metals: the docs show it and the e2e tests check real
// responses against it. Prices are decimal strings, never floats.

export const feedMetalSchema = z.strictObject({
  metal: z.string(),
  name: z.string(),
  price_per_gram: z.string().nullable(),
  currency: z.string().nullable(),
  as_of: z.string().nullable(),
});
export type FeedMetal = z.infer<typeof feedMetalSchema>;

export const feedMetalsResponseSchema = z.strictObject({ data: z.array(feedMetalSchema) });
export type FeedMetalsResponse = z.infer<typeof feedMetalsResponseSchema>;

export const feedMetalHistoryResponseSchema = z.strictObject({
  metal: z.string(),
  currency: z.string(),
  points: z.array(z.strictObject({ day: z.iso.date(), price_per_gram: z.string() })),
});
export type FeedMetalHistoryResponse = z.infer<typeof feedMetalHistoryResponseSchema>;

/** `silver_925` as `Silver 925`: underscores become spaces, the first letter is capitalised. */
export function metalName(metal: string): string {
  const spaced = metal.replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
