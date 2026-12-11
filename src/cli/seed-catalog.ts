import type { PrismaService } from '../database/prisma.service';
import type { Prisma } from '../generated/prisma/client';

// A demo catalog for made-to-order 3D objects: printed parts and cast metal parts.
// Names and prices are made up; prices are in the workspace's currency.

const REQUIRED_MEASURES = ['volume', 'bounding_box_x', 'bounding_box_y', 'bounding_box_z'];

const CATEGORIES = [
  { key: 'printed_parts', name: 'Printed parts', requiredMeasures: REQUIRED_MEASURES },
  { key: 'cast_metal', name: 'Cast metal parts', requiredMeasures: REQUIRED_MEASURES },
  // An assembly has no design file of its own: its parts are measured, not it.
  { key: 'assemblies', name: 'Assemblies', requiredMeasures: [] },
];

interface MaterialSeed {
  key: string;
  name: string;
  pricedUnit?: string;
  density?: string;
  manual?: string;
  feed?: { metal: string; percent: string; fallback: string };
  /** Retired: kept for what used it, no longer pickable. */
  retired?: boolean;
}

const MATERIALS: MaterialSeed[] = [
  { key: 'resin_standard', name: 'Standard resin', density: '1.12', manual: '0.15' },
  { key: 'nylon_pa12', name: 'Nylon PA12', density: '1.01', manual: '0.09' },
  { key: 'pla', name: 'PLA', density: '1.24', manual: '0.03' },
  { key: 'silver_925', name: 'Silver 925', density: '10.36', feed: { metal: 'silver', percent: '8', fallback: '0.85' } },
  { key: 'gold_18k', name: 'Gold 18k', density: '15.6', feed: { metal: 'gold', percent: '12', fallback: '48' } },
  { key: 'brass', name: 'Brass', density: '8.5', manual: '0.012' },
];

/** Bought in, never chosen by a customer: priced by hand, per piece, in an assembly's own step. */
const BOUGHT_IN: MaterialSeed[] = [{ key: 'chain', name: 'Chain', pricedUnit: 'piece', manual: '3.00' }];

/** Fixed by no active product and offered by no option: shows a retired material in the Catalog screens. */
const RETIRED_MATERIALS: MaterialSeed[] = [
  { key: 'brass_old_supplier', name: 'Brass (old supplier)', density: '8.5', manual: '0.014', retired: true },
];

/** A material that carries a named price override (set by a staff user), so the screens show one. */
const OVERRIDDEN_MATERIAL = { key: 'pla', price: '0.025', reason: 'Bulk spool discount until the next supplier review' };

interface GroupSeed {
  key: string;
  name: string;
  values: { key: string; name: string; retired?: boolean }[];
}

const GROUPS: GroupSeed[] = [
  { key: 'material', name: 'Material', values: MATERIALS.map((material) => ({ key: material.key, name: material.name })) },
  {
    key: 'finish',
    name: 'Finish',
    values: [
      { key: 'raw', name: 'Raw' },
      { key: 'polished', name: 'Polished' },
      { key: 'gold_plated', name: 'Gold plated' },
      // Offered by no product, retired.
      { key: 'satin', name: 'Satin', retired: true },
    ],
  },
];

const RULES = [
  { kind: 'requires', value: 'gold_plated', targets: ['silver_925'] },
  { kind: 'excludes', value: 'nylon_pa12', targets: ['polished'] },
];

const SIZES = {
  mode: 'named',
  sizes: [
    { key: 'S', name: 'Small', scale: '0.9' },
    { key: 'M', name: 'Medium', scale: '1' },
    { key: 'L', name: 'Large', scale: '1.1' },
  ],
};

interface ProductSeed {
  key: string;
  name: string;
  category: string;
  kind: 'custom' | 'ready_made' | 'assembly';
  sizing: object;
  /** Option values a customer chooses from; none for a product that fixes its material. */
  materials: string[];
  finishes: string[];
  /** The material a product fixes instead of an option. */
  material?: string;
  /** Whose design file it is made from: the ring's own, or a placeholder for the parts of the set. */
  design?: 'ring' | 'part';
  /** An assembly's parts, in order, each at a named size or as it is. */
  parts?: { key: string; quantity: number; size?: { named: string } }[];
  /** Retired: no longer sold, kept for the orders made from it. */
  retired?: boolean;
}

// Parts come before the assembly made of them.
const PRODUCTS: ProductSeed[] = [
  {
    key: 'custom_resin_print',
    name: 'Custom resin print',
    category: 'printed_parts',
    kind: 'custom',
    sizing: { mode: 'range', min: '0.25', max: '4' },
    materials: ['resin_standard', 'nylon_pa12', 'pla'],
    finishes: ['raw', 'polished'],
  },
  {
    key: 'custom_cast_part',
    name: 'Custom cast part',
    category: 'cast_metal',
    kind: 'custom',
    sizing: { mode: 'range', min: '0.5', max: '2' },
    materials: ['silver_925', 'gold_18k', 'brass'],
    finishes: ['raw', 'polished', 'gold_plated'],
  },
  {
    key: 'ring_model_12',
    name: 'Ring model 12',
    category: 'cast_metal',
    kind: 'ready_made',
    sizing: SIZES,
    materials: ['silver_925', 'gold_18k'],
    finishes: ['raw', 'polished', 'gold_plated'],
    design: 'ring',
  },
  {
    key: 'pendant_part',
    name: 'Pendant',
    category: 'cast_metal',
    kind: 'ready_made',
    sizing: SIZES,
    materials: ['silver_925', 'gold_18k', 'brass'],
    finishes: ['raw', 'polished', 'gold_plated'],
    design: 'part',
  },
  // Printed in pattern resin, whatever else is chosen: it fixes its material and has no size to pick.
  {
    key: 'bail_part',
    name: 'Bail',
    category: 'printed_parts',
    kind: 'ready_made',
    sizing: { mode: 'none' },
    materials: [],
    finishes: [],
    material: 'resin_standard',
    design: 'part',
  },
  {
    key: 'pendant_set',
    name: 'Pendant set',
    category: 'assemblies',
    kind: 'assembly',
    sizing: { mode: 'none' },
    materials: ['silver_925', 'gold_18k', 'brass'],
    finishes: ['raw', 'polished', 'gold_plated'],
    parts: [
      { key: 'pendant_part', quantity: 1, size: { named: 'M' } },
      { key: 'bail_part', quantity: 1 },
    ],
  },
  // Retired and shared: no longer sold, so not published.
  {
    key: 'signet_ring_discontinued',
    name: 'Signet ring (discontinued)',
    category: 'cast_metal',
    kind: 'ready_made',
    sizing: SIZES,
    materials: ['silver_925'],
    finishes: ['raw', 'polished'],
    retired: true,
  },
];

/** The measures a placeholder design carries: a 10 mm cube. */
const PLACEHOLDER_MEASURES: [string, string, string][] = [
  ['volume', '1000', 'mm3'],
  ['surface_area', '600', 'mm2'],
  ['bounding_box_x', '10', 'mm'],
  ['bounding_box_y', '10', 'mm'],
  ['bounding_box_z', '10', 'mm'],
];

/**
 * A placeholder design for the demo's ready-made parts, already measured: a file of `userId`'s with one
 * version, a 10 mm cube. Idempotent: the version of one that exists is returned. A real design replaces it.
 */
export async function seedPlaceholderDesign(prisma: PrismaService, tenantId: string, userId: string): Promise<string> {
  const name = 'Placeholder part.stl';
  return prisma.inTenant(tenantId, async (tx) => {
    const existing = await tx.fileVersion.findFirst({ where: { file: { name, ownerType: null } }, orderBy: { number: 'asc' } });
    if (existing) return existing.id;
    const file = await tx.file.create({ data: { kind: 'design', name, declaredUnit: 'mm', createdByUserId: userId } });
    const version = await tx.fileVersion.create({
      data: {
        fileId: file.id,
        number: 1,
        storageKey: `seed/${tenantId}/placeholder-part.stl`,
        originalName: name,
        contentType: 'model/stl',
        size: 684,
        status: 'measured',
        uploadedByUserId: userId,
        completedAt: new Date(),
      },
    });
    await tx.measure.createMany({ data: PLACEHOLDER_MEASURES.map(([type, value, unit]) => ({ fileVersionId: version.id, type, value, unit })) });
    return version.id;
  });
}

export interface CatalogSeedCounts {
  categories: number;
  materials: number;
  optionGroups: number;
  optionValues: number;
  optionRules: number;
  products: number;
}

/**
 * Seeds the demo catalog into one workspace. Idempotent: anything whose key already exists is
 * left as it is. `ringVersionId`, a measured design version, becomes Ring model 12's own file; `partVersionId`
 * (see `seedPlaceholderDesign`) the file of the pendant and the bail, the parts of the pendant set.
 */
export async function seedCatalog(
  prisma: PrismaService,
  tenantId: string,
  options: { ringVersionId?: string; partVersionId?: string; overrideByUserId?: string } = {},
): Promise<CatalogSeedCounts> {
  const created: CatalogSeedCounts = {
    categories: 0,
    materials: 0,
    optionGroups: 0,
    optionValues: 0,
    optionRules: 0,
    products: 0,
  };

  await prisma.inTenant(tenantId, async (tx) => {
    const { defaultCurrency } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });

    const categoryIds = new Map<string, string>();
    for (const category of CATEGORIES) {
      const existing = await tx.category.findFirst({ where: { key: category.key } });
      const row = existing ?? (await tx.category.create({ data: category }));
      if (!existing) created.categories++;
      categoryIds.set(category.key, row.id);
    }

    const materialIds = new Map<string, string>();
    for (const material of [...MATERIALS, ...BOUGHT_IN, ...RETIRED_MATERIALS]) {
      const existing = await tx.material.findFirst({ where: { key: material.key } });
      const row =
        existing ??
        (await tx.material.create({
          data: {
            key: material.key,
            name: material.name,
            pricedUnit: material.pricedUnit ?? 'g',
            densityGCm3: material.density ?? null,
            currency: defaultCurrency,
            ...(material.retired ? { active: false } : {}),
            ...(material.feed
              ? {
                  priceSource: 'feed',
                  feedMetal: material.feed.metal,
                  addonPercent: material.feed.percent,
                  fallbackPrice: material.feed.fallback,
                }
              : { priceSource: 'manual', manualPrice: material.manual }),
          },
        }));
      if (!existing) created.materials++;
      materialIds.set(material.key, row.id);
    }

    // Reaches a workspace seeded before it too: set once, never replaced.
    if (options.overrideByUserId) {
      await tx.material.updateMany({
        where: { key: OVERRIDDEN_MATERIAL.key, overridePrice: null },
        data: {
          overridePrice: OVERRIDDEN_MATERIAL.price,
          overrideReason: OVERRIDDEN_MATERIAL.reason,
          overrideAt: new Date(),
          overrideByUserId: options.overrideByUserId,
        },
      });
    }

    const valueIds = new Map<string, string>();
    const groupIds = new Map<string, string>();
    for (const group of GROUPS) {
      const existing = await tx.optionGroup.findFirst({ where: { key: group.key } });
      const row = existing ?? (await tx.optionGroup.create({ data: { key: group.key, name: group.name } }));
      if (!existing) created.optionGroups++;
      groupIds.set(group.key, row.id);
      for (const value of group.values) {
        const found = await tx.optionValue.findFirst({ where: { groupId: row.id, key: value.key } });
        const valueRow =
          found ??
          (await tx.optionValue.create({
            data: {
              groupId: row.id,
              key: value.key,
              name: value.name,
              materialId: materialIds.get(value.key) ?? null,
              ...(value.retired ? { active: false } : {}),
            },
          }));
        if (!found) created.optionValues++;
        valueIds.set(value.key, valueRow.id);
      }
    }

    const valueId = (key: string) => valueIds.get(key) ?? '';
    for (const rule of RULES) {
      const existing = await tx.optionRule.findFirst({
        where: { kind: rule.kind, valueId: valueId(rule.value), targets: { some: { valueId: valueId(rule.targets[0]) } } },
      });
      if (existing) continue;
      await tx.optionRule.create({
        data: {
          kind: rule.kind,
          valueId: valueId(rule.value),
          targets: { create: rule.targets.map((target) => ({ valueId: valueId(target) })) },
        },
      });
      created.optionRules++;
    }

    for (const product of PRODUCTS) {
      if (await tx.product.findFirst({ where: { key: product.key } })) continue;
      const row = await tx.product.create({
        data: {
          categoryId: categoryIds.get(product.category) ?? '',
          key: product.key,
          name: product.name,
          kind: product.kind,
          sizing: product.sizing as Prisma.InputJsonValue,
          fileVersionId: (product.design === 'ring' ? options.ringVersionId : product.design === 'part' ? options.partVersionId : undefined) ?? null,
          materialId: product.material ? (materialIds.get(product.material) ?? null) : null,
          // The demo customers (`seed-customers.ts`) see and quote them in the portal.
          published: !product.retired,
          ...(product.retired ? { active: false } : {}),
        },
      });
      created.products++;

      if (product.parts) {
        await tx.assemblyPart.createMany({
          data: await Promise.all(
            product.parts.map(async (part, position) => ({
              assemblyId: row.id,
              partId: (await tx.product.findFirstOrThrow({ where: { key: part.key }, select: { id: true } })).id,
              position,
              quantity: part.quantity,
              ...(part.size ? { size: part.size } : {}),
            })),
          ),
        });
      }
      // A product that fixes its material offers no options.
      if (product.materials.length === 0) continue;

      await tx.productOptionGroup.createMany({
        data: [
          { productId: row.id, groupId: groupIds.get('material') ?? '', required: true, position: 0 },
          {
            productId: row.id,
            groupId: groupIds.get('finish') ?? '',
            required: true,
            defaultValueId: valueId('raw'),
            position: 1,
          },
        ],
      });
      await tx.productOptionValue.createMany({
        data: [...product.materials, ...product.finishes].map((key) => ({ productId: row.id, valueId: valueId(key) })),
      });
    }
  });

  return created;
}

/** A demo customer's own product: named after it in the Catalog, and kept on its workflow of its own. */
const PRIVATE_PRODUCT = { key: 'luna_crest_pendant', name: 'Luna crest pendant', customer: 'Luna Jewels', like: 'custom_cast_part' };

/**
 * Seeds one private product for a demo customer, with the options of the product it is modelled on, and
 * gives it that category's workflow as its own, so changing the category's workflow leaves it where it is.
 * Runs after the customers and workflows are seeded. Answers whether it created the product.
 */
export async function seedPrivateProduct(prisma: PrismaService, tenantId: string): Promise<boolean> {
  return prisma.inTenant(tenantId, async (tx) => {
    if (await tx.product.findFirst({ where: { key: PRIVATE_PRODUCT.key } })) return false;
    const customer = await tx.customer.findFirst({ where: { name: PRIVATE_PRODUCT.customer } });
    const model = await tx.product.findFirst({
      where: { key: PRIVATE_PRODUCT.like },
      include: { category: { select: { workflowId: true } }, optionGroups: true, optionValues: true },
    });
    if (!customer || !model) return false;

    const row = await tx.product.create({
      data: {
        categoryId: model.categoryId,
        key: PRIVATE_PRODUCT.key,
        name: PRIVATE_PRODUCT.name,
        kind: model.kind,
        sizing: model.sizing as Prisma.InputJsonValue,
        materialId: model.materialId,
        customerId: customer.id,
        published: true,
        workflowId: model.category.workflowId,
      },
    });
    await tx.productOptionGroup.createMany({
      data: model.optionGroups.map((group) => ({
        productId: row.id,
        groupId: group.groupId,
        required: group.required,
        defaultValueId: group.defaultValueId,
        position: group.position,
      })),
    });
    await tx.productOptionValue.createMany({ data: model.optionValues.map((offer) => ({ productId: row.id, valueId: offer.valueId })) });
    return true;
  });
}
