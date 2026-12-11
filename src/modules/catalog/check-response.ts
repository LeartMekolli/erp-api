import { z } from 'zod';
import { VERSION_STATUSES } from '../files/file-response';
import { MEASURE_TYPES } from '../files/measurers';
import { PRICE_MISSING_REASONS } from './material-price';
import { currentPriceSchema } from './material-response';

// What clients receive from the configuration check; checked against real
// responses in the e2e tests. A refusal is a normal answer, not an error (B2, B8).

export const REFUSAL_CODES = [
  'unknown_group',
  'unknown_value',
  'value_not_offered',
  'required_missing',
  'rule_excludes',
  'rule_requires',
  'size_out_of_range',
  'unknown_size',
  'not_sizeable',
  'file_required',
  'file_not_measured',
  'measure_missing',
  'no_material',
  'conflicting_materials',
  'price_missing',
] as const;

/**
 * What a refusal names besides its code, so a client can word it without reading keys out of `message`.
 * Shared with the quote's refusals (`pricing/quote-response.ts`), which add their own.
 */
export const refusalDetails = {
  /** The option rule that refused, for `rule_excludes` and `rule_requires`. */
  rule_id: z.uuid().optional(),
  /** The required option group left without a value, for `required_missing`. */
  group_id: z.uuid().optional(),
  /** The measure types the design file lacks, for `measure_missing`. */
  measures: z.array(z.enum(MEASURE_TYPES)).optional(),
  /** The design file version's status, for `file_not_measured`. */
  file_status: z.enum(VERSION_STATUSES).exclude(['measured']).optional(),
  /** The material without a usable price or density, for `price_missing`, `density_missing` and `unit_mismatch`. */
  material_id: z.uuid().optional(),
  /** Why the material has no usable price, for `price_missing`. */
  price_reason: z.enum(PRICE_MISSING_REASONS).optional(),
};

export const checkRefusalSchema = z.strictObject({ code: z.enum(REFUSAL_CODES), message: z.string(), ...refusalDetails });
export type CheckRefusal = z.infer<typeof checkRefusalSchema>;

export const checkResponseSchema = z.discriminatedUnion('accepted', [
  z.strictObject({
    accepted: z.literal(true),
    /** Every answered group's value key by group key, defaults included. */
    options: z.record(z.string(), z.string()),
    scale: z.string(),
    /** The design's measures at `scale`, in catalog units. */
    measures: z.array(z.strictObject({ type: z.enum(MEASURE_TYPES), value: z.string(), unit: z.string() })),
    material: z.strictObject({ id: z.uuid(), key: z.string(), name: z.string(), price: currentPriceSchema }),
  }),
  z.strictObject({
    accepted: z.literal(false),
    reasons: z.array(checkRefusalSchema),
  }),
]);
export type CheckResponse = z.infer<typeof checkResponseSchema>;
