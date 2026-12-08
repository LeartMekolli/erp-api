import { z } from 'zod';

// Who uses a catalog item: shown on materials, option groups and values, categories and units, so
// staff see what a retirement or an edit touches. The e2e tests check real responses against these.

/**
 * A user of a catalog item. `active` is the user's own notion of active: a product's, option value's,
 * material's or step type's `active`; a partner is active unless suspended. A workflow has no such flag, so
 * its refs are always `true`.
 */
export const catalogRefSchema = z.strictObject({ id: z.uuid(), name: z.string(), active: z.boolean() });
export type CatalogRef = z.infer<typeof catalogRefSchema>;

export const materialUsageSchema = z.strictObject({
  /** Products that fix this material. */
  products: z.array(catalogRefSchema),
  /** Option values that select it. */
  option_values: z.array(catalogRefSchema),
  /** Step types with a step price for it. */
  step_types: z.array(catalogRefSchema),
  /** Partners with a partner step price for it. */
  partners: z.array(catalogRefSchema),
});
export type MaterialUsage = z.infer<typeof materialUsageSchema>;

export const optionGroupUsageSchema = z.strictObject({
  /** Products that use the group. */
  products: z.array(catalogRefSchema),
});
export type OptionGroupUsage = z.infer<typeof optionGroupUsageSchema>;

export const optionValueUsageSchema = z.strictObject({
  /** Products that offer the value. */
  products: z.array(catalogRefSchema),
  /** Rules that name the value, as the rule's value or as one of its targets. */
  rules: z.number().int(),
  /** Partners offering it. */
  partners: z.array(catalogRefSchema),
  /** Workflows whose current version has a step that runs on it. */
  workflows: z.array(catalogRefSchema),
});
export type OptionValueUsage = z.infer<typeof optionValueUsageSchema>;

export const categoryUsageSchema = z.strictObject({
  /** How many products are in the category, retired ones included. */
  products: z.number().int(),
  /** Products in the category with a workflow of their own: changing the category's workflow doesn't reach them. */
  own_workflow_products: z.array(catalogRefSchema),
});
export type CategoryUsage = z.infer<typeof categoryUsageSchema>;

export const unitUsageSchema = z.strictObject({
  /** Materials priced in the unit. */
  materials: z.array(catalogRefSchema),
  /** Step types with a step price or a partner step price whose blocks use the unit. */
  step_types: z.array(catalogRefSchema),
  /** How many minimum-size surcharges name the unit. */
  min_size_surcharges: z.number().int(),
});
export type UnitUsage = z.infer<typeof unitUsageSchema>;
