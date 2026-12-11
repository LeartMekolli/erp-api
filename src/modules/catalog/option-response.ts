import { z } from 'zod';
import { catalogRefSchema, optionGroupUsageSchema, optionValueUsageSchema } from './usage-response';

// What clients receive for option groups, values and rules; checked against
// real responses in the e2e tests.

export const optionValueResponseSchema = z.strictObject({
  id: z.uuid(),
  group_id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** The material choosing this value selects, if any. */
  material_id: z.uuid().nullable(),
  /** False once the value is retired. */
  active: z.boolean(),
  /** Who uses the value, retired users included. */
  used_by: optionValueUsageSchema,
});
export type OptionValueResponse = z.infer<typeof optionValueResponseSchema>;

export const optionGroupResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** False once the group is retired. */
  active: z.boolean(),
  /** Who uses the group, retired users included. */
  used_by: optionGroupUsageSchema,
  values: z.array(optionValueResponseSchema),
});
export type OptionGroupResponse = z.infer<typeof optionGroupResponseSchema>;

export const optionRuleResponseSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(['excludes', 'requires']),
  value_id: z.uuid(),
  target_value_ids: z.array(z.uuid()),
  /** The rule's value by name; `active` is false when it or its group is retired. */
  value: catalogRefSchema,
  /** The targets by name, in the order of `target_value_ids`; `active` as on `value`. */
  targets: z.array(catalogRefSchema),
});
export type OptionRuleResponse = z.infer<typeof optionRuleResponseSchema>;
