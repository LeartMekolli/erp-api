import { z } from 'zod';
import { materialResponseSchema } from './material-response';
import { optionGroupResponseSchema, optionRuleResponseSchema, optionValueResponseSchema } from './option-response';
import { categoryResponseSchema, productResponseSchema } from './product-response';
import { unitResponseSchema } from './units';
import { catalogRefSchema, materialUsageSchema, optionGroupUsageSchema, optionValueUsageSchema, unitUsageSchema } from './usage-response';

/**
 * The Catalog's 409s that carry members beside `code`, for `@ApiDoc` `errors`. Their bodies are built in
 * `names.ts` (`name_taken`), `retire.ts` (`in_use`, `<kind>_retired`), `option-rules.ts` (`rule_exists`, `rule_conflict`,
 * `rule_targets_retired`, a rule's `option_value_retired`), `products.service.ts` (`measure_missing`) and `units.ts` (`unit_in_use`). `key_taken` and `unit_seeded` carry only their code: the plain problem.
 */
const problem = { type: z.string(), title: z.string(), status: z.literal(409), detail: z.string() };

// A name another item of the kind already has in the scope, in any case: the member named after the kind is that item.
const nameTaken = { ...problem, code: z.literal('name_taken') };
export const categoryNameTakenResponseSchema = z.strictObject({ ...nameTaken, category: categoryResponseSchema });
export const productNameTakenResponseSchema = z.strictObject({ ...nameTaken, product: productResponseSchema });
export const optionGroupNameTakenResponseSchema = z.strictObject({ ...nameTaken, option_group: optionGroupResponseSchema });
export const optionValueNameTakenResponseSchema = z.strictObject({ ...nameTaken, option_value: optionValueResponseSchema });
export const materialNameTakenResponseSchema = z.strictObject({ ...nameTaken, material: materialResponseSchema });
export const unitNameTakenResponseSchema = z.strictObject({ ...nameTaken, unit: unitResponseSchema });

/** Retiring is refused while active items use it: `used_by` lists only those active users (counts stay counts). */
const inUse = <S extends z.ZodType>(usedBy: S) => z.strictObject({ ...problem, code: z.literal('in_use'), used_by: usedBy });

export const categoryInUseResponseSchema = inUse(z.strictObject({ products: z.number().int() }));
export const productInUseResponseSchema = inUse(z.strictObject({ assemblies: z.array(catalogRefSchema) }));
// A group or value also can't go while it holds the last live target of a `requires` rule: `rules` are those
// rules (empty when only `used_by` blocks).
export const optionGroupInUseResponseSchema = inUse(optionGroupUsageSchema).extend({ rules: z.array(optionRuleResponseSchema) });
export const optionValueInUseResponseSchema = inUse(optionValueUsageSchema).extend({ rules: z.array(optionRuleResponseSchema) });
export const materialInUseResponseSchema = inUse(materialUsageSchema);
export const unitInUseRetireResponseSchema = inUse(unitUsageSchema);

/** A retired item can't be picked, nor an item restored onto one: `path` is the request field that names it. */
export const retiredResponseSchema = z.strictObject({
  ...problem,
  code: z.enum(['category_retired', 'material_retired', 'option_group_retired', 'option_value_retired', 'product_retired', 'unit_retired']),
  path: z.string(),
});

/** A rule like one that exists (`rule_exists`), or contradicting one on the same value (`rule_conflict`): `rule` is that one. */
export const ruleTakenResponseSchema = z.strictObject({
  ...problem,
  code: z.enum(['rule_exists', 'rule_conflict']),
  rule: optionRuleResponseSchema,
});

/** Restoring would bring back a value whose `requires` rules have no live target: `rules` are those rules. */
export const ruleTargetsRetiredResponseSchema = z.strictObject({
  ...problem,
  code: z.literal('rule_targets_retired'),
  rules: z.array(optionRuleResponseSchema),
});

/** A newly required measure that active ready-made products' pinned design files lack: `products` are those. */
export const measureMissingResponseSchema = z.strictObject({
  ...problem,
  code: z.literal('measure_missing'),
  products: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
});

/** A unit's factor can't change while anything uses it: `used_by` says what, retired users included. */
export const unitInUseResponseSchema = z.strictObject({ ...problem, code: z.literal('unit_in_use'), used_by: unitUsageSchema });
