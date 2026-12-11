import { z } from 'zod';
import { MEASURE_TYPES } from '../files/measurers';
import { chosenSizeSchema, scaleSchema, sizingSchema } from './scaling';
import { categoryUsageSchema } from './usage-response';

// What clients receive for categories and products; checked against real
// responses in the e2e tests.

export const categoryResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** Measures a ready-made product's design file must have. */
  required_measures: z.array(z.enum(MEASURE_TYPES)),
  /** False once the category is retired. */
  active: z.boolean(),
  /** The workflow its products' work follows, if the category has one. */
  workflow: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  /** How many products are in the category, retired ones included. */
  used_by: categoryUsageSchema,
});
export type CategoryResponse = z.infer<typeof categoryResponseSchema>;

export const productOptionsSchema = z.strictObject({
  group_id: z.uuid(),
  required: z.boolean(),
  default_value_id: z.uuid().nullable(),
  value_ids: z.array(z.uuid()),
});

export const PRODUCT_KINDS = ['custom', 'ready_made', 'assembly'] as const;

/** The size a part is made at: a scale, a named size, or null for the part as it is. */
export const partSizeSchema = z.union([z.strictObject({ scale: scaleSchema }), z.strictObject({ named: z.string().min(1).max(32) })]);

export const productResponseSchema = z.strictObject({
  id: z.uuid(),
  category_id: z.uuid(),
  /** The category, named. */
  category: z.strictObject({ id: z.uuid(), name: z.string() }),
  key: z.string(),
  name: z.string(),
  /** An assembly is made of ready-made parts, and has no design file or sizing of its own. */
  kind: z.enum(PRODUCT_KINDS),
  /** False once the product is retired. */
  active: z.boolean(),
  /** A material the product fixes; otherwise the chosen options select one. */
  material_id: z.uuid().nullable(),
  /** That material, named; null when the product fixes none. */
  material: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  sizing: sizingSchema,
  /** The pinned, measured design file of a ready-made product. */
  design_file: z.strictObject({ file_id: z.uuid(), version_id: z.uuid() }).nullable(),
  /** The option groups offered, in order. */
  options: z.array(productOptionsSchema),
  /** Whether customers see it (shared products) or its customer sees it (private ones). */
  published: z.boolean(),
  /** The customer a private product belongs to; null for the shared catalog. */
  customer_id: z.uuid().nullable(),
  /** That customer, named; null for the shared catalog. Readable with the catalog alone, without `customer.read`. */
  customer: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  /** Whether the product has a workflow of its own, in place of its category's. */
  own_workflow: z.boolean(),
  /** An assembly's parts, in order, each with how many go into one assembly; empty for every other kind. */
  parts: z.array(
    z.strictObject({
      product: z.strictObject({ id: z.uuid(), name: z.string() }),
      quantity: z.number().int(),
      /** As set on the assembly; a named size also has its name, read from the part's sizing. */
      size: chosenSizeSchema.nullable(),
    }),
  ),
});
export type ProductResponse = z.infer<typeof productResponseSchema>;
