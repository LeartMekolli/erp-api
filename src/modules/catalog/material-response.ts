import { z } from 'zod';
import type { ResolvedPrice } from './material-price';
import { materialUsageSchema } from './usage-response';

// What clients receive for a material: the docs show it and the e2e tests check
// real responses against it. Decimals are strings, never floats.

export const currentPriceSchema = z.strictObject({
  unit_price: z.string(),
  currency: z.string(),
  per_unit: z.string(),
  source: z.enum(['override', 'manual', 'feed', 'fallback']),
  as_of: z.string().nullable(),
  stale: z.boolean(),
});

export const materialResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  priced_unit: z.string(),
  density_g_cm3: z.string().nullable(),
  price_source: z.enum(['feed', 'manual']),
  feed_metal: z.string().nullable(),
  addon_percent: z.string(),
  addon_amount: z.string(),
  manual_price: z.string().nullable(),
  fallback_price: z.string().nullable(),
  currency: z.string(),
  override: z
    .strictObject({
      price: z.string(),
      reason: z.string().nullable(),
      at: z.string(),
      by_user_id: z.string().nullable(),
      /** Who set it; null when that user no longer exists. */
      by: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
    })
    .nullable(),
  /** Null when the material has no usable price; `price_missing` says why. */
  current_price: currentPriceSchema.nullable(),
  price_missing: z.string().nullable(),
  /** False once the material is retired. */
  active: z.boolean(),
  /** Who uses the material, retired users included. */
  used_by: materialUsageSchema,
  created_at: z.string(),
  updated_at: z.string(),
});
export type MaterialResponse = z.infer<typeof materialResponseSchema>;

/** A resolved price as clients see it, in material and check responses alike. */
export function toCurrentPrice(price: ResolvedPrice): z.infer<typeof currentPriceSchema> {
  return {
    unit_price: price.unitPrice.toFixed(),
    currency: price.currency,
    per_unit: price.perUnit,
    source: price.source,
    as_of: price.asOf?.toISOString() ?? null,
    stale: price.stale,
  };
}
