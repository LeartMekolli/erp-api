import { z } from 'zod';
import { MEASURE_TYPES } from '../files/measurers';
import { blocksSchema } from './blocks';

// What clients receive for pricing configuration; checked against real
// responses in the e2e tests. Decimals are strings, never floats.

export const SUMMARY_GROUPS = ['material', 'making', 'finishing'] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export const stepTypeResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** Orders the steps of a chain, lowest first. */
  position: z.number().int(),
  /** Where the step's cost shows in the customer summary; null for a step nobody prices, such as final QC. */
  summary_group: z.enum(SUMMARY_GROUPS).nullable(),
  /** False for a not-priced step: it can't be in a chain or have a price, and runs in every workflow it is part of. */
  priced: z.boolean(),
  /**
   * A step type that is turned off can't be in workflow steps. A step can only be turned off once no current
   * workflow version, chain or option effect has it; partner capabilities may keep it.
   */
  active: z.boolean(),
});
export type StepTypeResponse = z.infer<typeof stepTypeResponseSchema>;

/** A step type on the list, with what its prices cover. */
export const stepTypeListItemSchema = z.strictObject({
  ...stepTypeResponseSchema.shape,
  /**
   * Whether the step has a default price. A priced step without one refuses, with `step_price_missing`,
   * every quote through it for a material that has no price of its own. Always false for a not-priced step.
   */
  has_default_price: z.boolean(),
  /** How many materials have their own price on the step. */
  material_price_count: z.number().int(),
});
export type StepTypeListItem = z.infer<typeof stepTypeListItemSchema>;

export const pricingProfileResponseSchema = z.strictObject({
  /** Profit on cost, unless a category or product sets its own. */
  margin_percent: z.string(),
  overhead_per_piece: z.string(),
  /** How long a quote holds its price, in hours. */
  quote_valid_hours: z.number().int(),
});
export type PricingProfileResponse = z.infer<typeof pricingProfileResponseSchema>;

export const categoryChainResponseSchema = z.strictObject({
  category_id: z.uuid(),
  /** In chain order. */
  steps: z.array(stepTypeResponseSchema),
});
export type CategoryChainResponse = z.infer<typeof categoryChainResponseSchema>;

export const productChainResponseSchema = z.strictObject({
  product_id: z.uuid(),
  /** True when the product replaces its category's chain; `steps` is then the product's own. */
  own_chain: z.boolean(),
  steps: z.array(stepTypeResponseSchema),
});
export type ProductChainResponse = z.infer<typeof productChainResponseSchema>;

export const stepEffectsResponseSchema = z.strictObject({
  value_id: z.uuid(),
  /** Steps choosing the value adds. */
  add: z.array(stepTypeResponseSchema),
  /** Steps choosing the value removes. */
  remove: z.array(stepTypeResponseSchema),
});
export type StepEffectsResponse = z.infer<typeof stepEffectsResponseSchema>;

export const stepPriceResponseSchema = z.strictObject({
  id: z.uuid(),
  step_type_id: z.uuid(),
  /** The material this price is for; null for the step's default, used for any other material. */
  material_id: z.uuid().nullable(),
  /** A % on the step's whole cost per piece. */
  failure_percent: z.string(),
  blocks: blocksSchema,
});
export type StepPriceResponse = z.infer<typeof stepPriceResponseSchema>;

/** What can be wrong with one field of a step price's blocks, beyond its schema. */
export const STEP_PRICE_PROBLEMS = [
  'unit_unknown',
  'unit_wrong_dimension',
  'measure_not_priced',
  'unit_mismatch',
  'density_missing',
  'material_not_found',
] as const;
export type StepPriceProblem = (typeof STEP_PRICE_PROBLEMS)[number];

/**
 * A step price refused on save: `step_not_priced` for a step nobody prices, or `step_price_invalid` with
 * one entry in `errors` per problem, its `path` at the block's field (`blocks.2.unit`). Messages name no keys.
 */
export const stepPriceRefusedResponseSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.literal(400),
  detail: z.string(),
  code: z.enum(['step_not_priced', 'step_price_invalid']),
  errors: z.array(z.strictObject({ path: z.string(), message: z.string(), code: z.enum(STEP_PRICE_PROBLEMS) })).optional(),
});
export type StepPriceRefusedResponse = z.infer<typeof stepPriceRefusedResponseSchema>;

export const marginOverrideResponseSchema = z.strictObject({
  /** Set when the override is a category's; then `product_id` is null, and the other way round. */
  category_id: z.uuid().nullable(),
  product_id: z.uuid().nullable(),
  margin_percent: z.string(),
});
export type MarginOverrideResponse = z.infer<typeof marginOverrideResponseSchema>;

export const discountTierResponseSchema = z.strictObject({
  /** From this many pieces on; the highest tier reached applies. */
  min_quantity: z.number().int(),
  percent: z.string(),
});
export const discountTiersResponseSchema = z.strictObject({
  /** By quantity, lowest first. */
  data: z.array(discountTierResponseSchema),
});
export type DiscountTiersResponse = z.infer<typeof discountTiersResponseSchema>;

export const customerGroupResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** A markup when positive, a discount when negative. */
  percent: z.string(),
});
export type CustomerGroupResponse = z.infer<typeof customerGroupResponseSchema>;

export const deliverySpeedResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  surcharge_percent: z.string(),
  /** Working days from placing an order to its promised date. */
  working_days: z.number().int(),
  /** The speed a quote gets when it names none; at most one is the default. */
  is_default: z.boolean(),
});
export type DeliverySpeedResponse = z.infer<typeof deliverySpeedResponseSchema>;

/** A delivery speed as someone who quotes or orders sees it: no surcharge, prices come with a quote. */
export const speedChoiceSchema = z.strictObject({
  key: z.string(),
  name: z.string(),
  /** Working days from placing an order to its promised date. */
  working_days: z.number().int(),
  /** The speed a quote gets when it names none. */
  is_default: z.boolean(),
});
export type SpeedChoice = z.infer<typeof speedChoiceSchema>;

export const speedChoicesResponseSchema = z.strictObject({ data: z.array(speedChoiceSchema) });
export type SpeedChoicesResponse = z.infer<typeof speedChoicesResponseSchema>;

export const minSizeSurchargeResponseSchema = z.strictObject({
  id: z.uuid(),
  /** Null when it applies to every category. */
  category_id: z.uuid().nullable(),
  measure: z.enum(MEASURE_TYPES),
  /** Applies when the scaled design's measure is below this, in `unit`. */
  below: z.string(),
  unit: z.string(),
  /** Added once per piece. */
  amount: z.string(),
});
export type MinSizeSurchargeResponse = z.infer<typeof minSizeSurchargeResponseSchema>;
