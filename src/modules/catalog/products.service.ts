import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { paginationQuerySchema } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { Category } from '../../generated/prisma/client';
import { MEASURE_TYPES } from '../files/measurers';
import type { MeasureType } from '../files/measurers';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { lockWorkflows, requirePricingWrite, runnableSteps } from '../workflow/pricing-guard';
import { resolveScale } from './config-check';
import type { Refusal } from './config-check';
import { listCursor, listOrderBy, listPage, listPageWhere, nameContains, searchAndSortQuerySchema } from './list-query';
import { assertNameFree, catalogKeyFor, keyTaken } from './names';
import { PRODUCT_KINDS, partSizeSchema } from './product-response';
import type { CategoryResponse, ProductResponse } from './product-response';
import { assertCanRetire, assertNotRetired, includeRetiredQuerySchema, wantsRetired } from './retire';
import type { PickedItem } from './retire';
import { namedSize, sizingSchema } from './scaling';
import type { ScalableMeasure, Sizing } from './scaling';
import { categoryUsage, emptyCategoryUsage } from './usage';
import type { CategoryUsage } from './usage-response';
import { visibleTo } from './visibility';

const keySchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'lowercase letters, digits and _, starting with a letter');
const nameSchema = z.string().trim().min(1).max(200);
const uniqueIds = (max: number) =>
  z
    .array(z.uuid())
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, 'ids must not repeat');

const requiredMeasuresSchema = z
  .array(z.enum(MEASURE_TYPES))
  .refine((types) => new Set(types).size === types.length, 'measures must not repeat');

export const createCategorySchema = z.object({
  /** Left out: made from the name, numbered when taken (`rings`, `rings_2`). */
  key: keySchema.optional(),
  name: nameSchema,
  required_measures: requiredMeasuresSchema.default([]),
});

/** Key and workflow stay as they are; `required_measures` replaces the whole list. `active: false` retires the category, `true` brings it back. */
export const updateCategorySchema = z
  .object({ name: nameSchema.optional(), required_measures: requiredMeasuresSchema.optional(), active: z.boolean().optional() })
  .strict();

export const productListQuerySchema = paginationQuerySchema.extend({
  customer_id: z.uuid().optional(),
  category_id: z.uuid().optional(),
  kind: z.enum(PRODUCT_KINDS).optional(),
  published: z.enum(['true', 'false']).optional(),
  /** `shared`: the shared catalog; `private`: products that belong to a customer. */
  scope: z.enum(['shared', 'private']).optional(),
  ...searchAndSortQuerySchema.shape,
  ...includeRetiredQuerySchema.shape,
});

export const createProductSchema = z.object({
  category_id: z.uuid(),
  /** Left out: made from the name, numbered when taken. */
  key: keySchema.optional(),
  name: nameSchema,
  kind: z.enum(PRODUCT_KINDS),
  sizing: sizingSchema.default({ mode: 'none' }),
  material_id: z.uuid().optional(),
  /** Customers see a product only once it is published. */
  published: z.boolean().default(false),
  /** Makes the product private to one customer of the workspace. */
  customer_id: z.uuid().optional(),
});
export const updateProductSchema = z.object({
  category_id: z.uuid().optional(),
  name: nameSchema.optional(),
  sizing: sizingSchema.optional(),
  material_id: z.uuid().nullable().optional(),
  published: z.boolean().optional(),
  /** Null returns the product to the shared catalog. */
  customer_id: z.uuid().nullable().optional(),
  /** `false` retires the product, `true` brings it back. */
  active: z.boolean().optional(),
});

export const productOptionsInputSchema = z.object({
  groups: z
    .array(
      z
        .object({
          group_id: z.uuid(),
          required: z.boolean(),
          default_value_id: z.uuid().nullable().optional(),
          value_ids: uniqueIds(200).min(1),
        })
        .refine((group) => !group.default_value_id || group.value_ids.includes(group.default_value_id), {
          path: ['default_value_id'],
          message: 'must be one of value_ids',
        }),
    )
    .max(50)
    .refine((groups) => new Set(groups.map((group) => group.group_id)).size === groups.length, 'a group must not repeat'),
});

export const designFileSchema = z.object({ file_version_id: z.uuid() });

export const assemblyPartsSchema = z.object({
  parts: z
    .array(
      z.strictObject({
        product_id: z.uuid(),
        /** How many go into one assembly. */
        quantity: z.number().int().min(1).max(100),
        /** The size the part is made at; omitted: the part as it is. */
        size: partSizeSchema.optional(),
      }),
    )
    .min(1)
    .max(20)
    .refine((parts) => new Set(parts.map((part) => part.product_id)).size === parts.length, 'a part must not repeat'),
});

/** What the configuration check needs to know about a product (Catalog plan, Task 7). */
export interface ProductForCheck {
  id: string;
  key: string;
  kind: (typeof PRODUCT_KINDS)[number];
  sizing: Sizing;
  materialId: string | null;
  requiredMeasures: MeasureType[];
  groups: {
    id: string;
    key: string;
    required: boolean;
    defaultValueId: string | null;
    /** The values the product allows in this group. */
    values: { id: string; key: string; materialId: string | null }[];
  }[];
  /** A ready-made product's pinned version and its measures; `null` for a custom product. */
  design: { fileVersionId: string; status: string; measures: ScalableMeasure[] } | null;
}

const productInclude = {
  fileVersion: { select: { id: true, fileId: true } },
  category: { select: { id: true, name: true } },
  material: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true } },
  optionGroups: { orderBy: { position: 'asc' } },
  optionValues: { include: { value: { select: { groupId: true } } } },
  parts: { orderBy: { position: 'asc' }, include: { part: { select: { id: true, name: true, sizing: true } } } },
} satisfies Prisma.ProductInclude;
type ProductRow = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

function toCategory(row: Category, workflow: CategoryResponse['workflow'], usage: CategoryUsage): CategoryResponse {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    required_measures: row.requiredMeasures as MeasureType[],
    active: row.active,
    workflow,
    used_by: usage,
  };
}

/** Categories as clients see them: their workflows and usage read once for all the rows. */
async function categoryResponses(tx: Prisma.TransactionClient, rows: Category[]): Promise<CategoryResponse[]> {
  const workflowIds = [...new Set(rows.flatMap((row) => (row.workflowId ? [row.workflowId] : [])))];
  const workflows = new Map(
    (await tx.workflow.findMany({ where: { id: { in: workflowIds } }, select: { id: true, name: true } })).map((workflow) => [workflow.id, workflow]),
  );
  const usage = await categoryUsage(
    tx,
    rows.map((row) => row.id),
  );
  return rows.map((row) => {
    const workflow = row.workflowId ? workflows.get(row.workflowId) : undefined;
    return toCategory(row, workflow ? { id: workflow.id, name: workflow.name } : null, usage.get(row.id) ?? emptyCategoryUsage());
  });
}

function toProduct(row: ProductRow): ProductResponse {
  return {
    id: row.id,
    category_id: row.categoryId,
    category: { id: row.category.id, name: row.category.name },
    key: row.key,
    name: row.name,
    kind: row.kind as ProductResponse['kind'],
    active: row.active,
    material_id: row.materialId,
    material: row.material ? { id: row.material.id, name: row.material.name } : null,
    sizing: row.sizing as Sizing,
    design_file: row.fileVersion ? { file_id: row.fileVersion.fileId, version_id: row.fileVersion.id } : null,
    options: row.optionGroups.map((group) => ({
      group_id: group.groupId,
      required: group.required,
      default_value_id: group.defaultValueId,
      value_ids: row.optionValues.filter((offer) => offer.value.groupId === group.groupId).map((offer) => offer.valueId),
    })),
    published: row.published,
    customer_id: row.customerId,
    customer: row.customer ? { id: row.customer.id, name: row.customer.name } : null,
    own_workflow: row.workflowId !== null,
    parts: row.parts.map((part) => ({
      product: { id: part.part.id, name: part.part.name },
      quantity: part.quantity,
      size: part.size ? namedSize(part.part.sizing as Sizing, part.size as { scale: string } | { named: string }) : null,
    })),
  };
}

/**
 * What a product points at, as the fields of its response name them: its category, fixed material, option
 * groups, offered and default values, and (for an assembly) parts. A product can't be restored while any is retired.
 */
function restorePicks(row: ProductRow, categoryId: string, materialId: string | null): PickedItem[] {
  const picks: PickedItem[] = [{ kind: 'category', id: categoryId, path: 'category_id' }];
  if (materialId) picks.push({ kind: 'material', id: materialId, path: 'material_id' });
  for (const [index, option] of toProduct(row).options.entries()) {
    picks.push({ kind: 'option_group', id: option.group_id, path: `options.${index}.group_id` });
    for (const [at, valueId] of option.value_ids.entries()) {
      picks.push({ kind: 'option_value', id: valueId, path: `options.${index}.value_ids.${at}` });
    }
    if (option.default_value_id) {
      picks.push({ kind: 'option_value', id: option.default_value_id, path: `options.${index}.default_value_id` });
    }
  }
  for (const [index, part] of row.parts.entries()) {
    picks.push({ kind: 'product', id: part.part.id, path: `parts.${index}.product_id` });
  }
  return picks;
}

/** An assembly has no sizing of its own and is never a customer's private product (Orders spec, B6). */
function refuseAssemblyShape(kind: string, sizing: Sizing | undefined, customerId: string | null | undefined): void {
  if (kind !== 'assembly') return;
  if (sizing && sizing.mode !== 'none') {
    throw new BadRequestException('sizing: an assembly has no sizing of its own; its parts are made at theirs');
  }
  if (customerId) {
    throw new BadRequestException('customer_id: an assembly is part of the shared catalog');
  }
}

/** A unique violation is the key (names are checked before), so it is a 409 `key_taken`. */
function conflict(error: unknown, kind: 'category' | 'product', key: string | undefined): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && key !== undefined) {
    throw keyTaken(kind, key);
  }
  throw error;
}

/** Categories and products, custom or ready-made (Catalog spec C2, C3, C4, B1). */
@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  async createCategory(tenantId: string, input: z.infer<typeof createCategorySchema>): Promise<CategoryResponse> {
    try {
      return await this.prisma.inTenant(tenantId, async (tx) => {
        await assertNameFree(tx, tenantId, 'category', input.name, {}, async (id) => (await categoryResponses(tx, [await this.findCategory(tx, id)]))[0]);
        const key = input.key ?? (await catalogKeyFor(tx, tenantId, 'category', input.name, {}));
        const row = await tx.category.create({ data: { key, name: input.name, requiredMeasures: input.required_measures } });
        return (await categoryResponses(tx, [row]))[0];
      });
    } catch (error) {
      conflict(error, 'category', input.key);
    }
  }

  /** Retired categories are left out unless `includeRetired`. */
  async listCategories(tenantId: string, includeRetired: boolean): Promise<CategoryResponse[]> {
    return this.prisma.inTenant(tenantId, async (tx) =>
      categoryResponses(tx, await tx.category.findMany({ where: includeRetired ? {} : { active: true }, orderBy: { id: 'asc' } })),
    );
  }

  /**
   * Renames a category or replaces its required measures. A measure the category didn't ask for before is
   * a 409 `measure_missing` listing the active ready-made products whose pinned design file lacks it;
   * removing measures always works.
   */
  async updateCategory(auth: TenantAuth, id: string, patch: z.infer<typeof updateCategorySchema>): Promise<CategoryResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const current = await this.findCategory(tx, id);
      if (patch.name !== undefined) {
        await assertNameFree(tx, auth.tenantId, 'category', patch.name, {}, async (otherId) => (await categoryResponses(tx, [await this.findCategory(tx, otherId)]))[0], id);
      }
      const before = current.requiredMeasures as MeasureType[];
      if (patch.required_measures !== undefined) {
        const added = patch.required_measures.filter((type) => !before.includes(type));
        if (added.length > 0) {
          await this.refuseMissingMeasures(tx, id, added);
        }
      }
      // A category with active products can't be retired; a category has nothing to check on restore.
      if (patch.active === false && current.active) {
        await assertCanRetire(tx, 'category', id);
      }
      const row = await tx.category.update({
        where: { id },
        data: { name: patch.name, requiredMeasures: patch.required_measures, active: patch.active },
      });
      const after = row.requiredMeasures as MeasureType[];
      if (row.name !== current.name || after.join() !== before.join() || row.active !== current.active) {
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'category.changed',
          subject: { type: 'category', id },
          before: { name: current.name, required_measures: before, active: current.active },
          after: { name: row.name, required_measures: after, active: row.active },
        });
      }
      return (await categoryResponses(tx, [row]))[0];
    });
  }

  async create(tenantId: string, input: z.infer<typeof createProductSchema>): Promise<ProductResponse> {
    refuseAssemblyShape(input.kind, input.sizing, input.customer_id);
    try {
      return await this.prisma.inTenant(tenantId, async (tx) => {
        await this.findCategory(tx, input.category_id);
        await this.checkMaterial(tx, input.material_id);
        await this.checkCustomer(tx, input.customer_id);
        await assertNotRetired(tx, [
          { kind: 'category', id: input.category_id, path: 'category_id' },
          ...(input.material_id ? [{ kind: 'material' as const, id: input.material_id, path: 'material_id' }] : []),
        ]);
        const scope = { customerId: input.customer_id ?? null };
        await this.assertProductNameFree(tx, tenantId, input.name, scope);
        const key = input.key ?? (await catalogKeyFor(tx, tenantId, 'product', input.name, scope));
        const row = await tx.product.create({
          data: {
            categoryId: input.category_id,
            key,
            name: input.name,
            kind: input.kind,
            sizing: input.sizing,
            materialId: input.material_id ?? null,
            published: input.published,
            customerId: input.customer_id ?? null,
          },
          include: productInclude,
        });
        return toProduct(row);
      });
    } catch (error) {
      conflict(error, 'product', input.key);
    }
  }

  /**
   * With `customer_id`, only the products that customer can see and quote (never a retired one, so
   * `include_retired` is ignored). Without it, retired products are left out unless `include_retired` is `true`.
   */
  async list(tenantId: string, query: z.infer<typeof productListQuerySchema>): Promise<Page<ProductResponse>> {
    const secret = this.config.get('APP_SECRET');
    const after = listCursor(query.sort, query.cursor, secret);
    // `visibleTo` has an OR of its own, so every condition is an AND of its own too.
    const filters: Prisma.ProductWhereInput[] = [
      query.customer_id ? visibleTo(query.customer_id) : wantsRetired(query) ? {} : { active: true },
      query.category_id ? { categoryId: query.category_id } : {},
      query.kind ? { kind: query.kind } : {},
      query.published ? { published: query.published === 'true' } : {},
      query.scope ? { customerId: query.scope === 'shared' ? null : { not: null } } : {},
      nameContains(query.q),
      listPageWhere(query.sort, after),
    ];
    const rows = await this.prisma.inTenant(tenantId, async (tx) => {
      await this.checkCustomer(tx, query.customer_id);
      return tx.product.findMany({
        where: { AND: filters },
        orderBy: listOrderBy(query.sort),
        take: query.limit + 1,
        include: productInclude,
      });
    });
    const page = listPage(rows, query.limit, query.sort, secret);
    return { data: page.data.map(toProduct), next_cursor: page.next_cursor };
  }

  async get(tenantId: string, id: string): Promise<ProductResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => toProduct(await this.find(tx, id)));
  }

  async update(auth: TenantAuth, id: string, patch: z.infer<typeof updateProductSchema>): Promise<ProductResponse> {
    const tenantId = auth.tenantId;
    return this.prisma.inTenant(tenantId, async (tx) => {
      const current = await this.find(tx, id);
      refuseAssemblyShape(current.kind, patch.sizing, patch.customer_id);
      if (patch.category_id && patch.category_id !== current.categoryId) {
        const category = await this.findCategory(tx, patch.category_id);
        // A pinned design file must still have every measure the new category asks for (B1).
        if (current.fileVersionId) {
          await this.checkVersion(tx, current.fileVersionId, category);
        }
        await this.requirePricingForMove(tx, auth, id, current.categoryId, patch.category_id);
      }
      if (patch.sizing && current.kind === 'ready_made') {
        await this.refuseStrandedParts(tx, id, patch.sizing);
      }
      await this.checkMaterial(tx, patch.material_id ?? undefined);
      await this.checkCustomer(tx, patch.customer_id ?? undefined);
      // A retired category or material can't be newly picked; a product can't come back while anything it points at is retired.
      const categoryId = patch.category_id ?? current.categoryId;
      const materialId = patch.material_id !== undefined ? patch.material_id : current.materialId;
      if (patch.active === true && !current.active) {
        await assertNotRetired(tx, restorePicks(current, categoryId, materialId));
      } else {
        const picks: PickedItem[] = [];
        if (categoryId !== current.categoryId) picks.push({ kind: 'category', id: categoryId, path: 'category_id' });
        if (materialId && materialId !== current.materialId) picks.push({ kind: 'material', id: materialId, path: 'material_id' });
        await assertNotRetired(tx, picks);
      }
      if (patch.active === false && current.active) {
        await assertCanRetire(tx, 'product', id);
      }
      if (patch.customer_id !== undefined && patch.customer_id !== current.customerId && current.fileVersionId) {
        const message = "The product carries a customer's own design file; pin another file before changing its customer";
        await this.refuseOthersFile(tx, current.fileVersionId, patch.customer_id, message);
      }
      // The name is checked in the scope the product ends up in: a rename, a move between scopes, or both.
      const customerId = patch.customer_id !== undefined ? patch.customer_id : current.customerId;
      if ((patch.name !== undefined && patch.name !== current.name) || customerId !== current.customerId) {
        await this.assertProductNameFree(tx, tenantId, patch.name ?? current.name, { customerId }, id);
      }
      const row = await tx.product.update({
        where: { id },
        data: {
          categoryId: patch.category_id,
          name: patch.name,
          sizing: patch.sizing,
          materialId: patch.material_id,
          published: patch.published,
          customerId: patch.customer_id,
          active: patch.active,
        },
        include: productInclude,
      });
      if (row.active !== current.active) {
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'product.changed',
          subject: { type: 'product', id },
          before: { name: current.name, active: current.active },
          after: { name: row.name, active: row.active },
        });
      }
      return toProduct(row);
    });
  }

  /** Replaces every option group the product offers. */
  async setOptions(tenantId: string, id: string, input: z.infer<typeof productOptionsInputSchema>): Promise<ProductResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      await this.find(tx, id);
      // Two replacements at once would both delete, then collide on insert; the second waits here instead.
      await tx.$queryRaw`SELECT id FROM product WHERE id = ${id}::uuid FOR UPDATE`;
      const groupIds = input.groups.map((group) => group.group_id);
      // Row-level security hides other tenants' groups and values, so a foreign id is simply not found.
      if ((await tx.optionGroup.count({ where: { id: { in: groupIds } } })) !== groupIds.length) {
        throw new NotFoundException('Option group not found');
      }
      const valueIds = input.groups.flatMap((group) => group.value_ids);
      const values = await tx.optionValue.findMany({ where: { id: { in: valueIds } }, select: { id: true, groupId: true } });
      if (values.length !== new Set(valueIds).size) {
        throw new NotFoundException('Option value not found');
      }
      const groupOf = new Map(values.map((value) => [value.id, value.groupId]));
      for (const group of input.groups) {
        if (group.value_ids.some((valueId) => groupOf.get(valueId) !== group.group_id)) {
          throw new BadRequestException(`Every value of group ${group.group_id} must belong to that group`);
        }
      }

      // A retired group or value can't be newly offered.
      const picks: PickedItem[] = [];
      for (const [index, group] of input.groups.entries()) {
        picks.push({ kind: 'option_group', id: group.group_id, path: `groups.${index}.group_id` });
        for (const [at, valueId] of group.value_ids.entries()) {
          picks.push({ kind: 'option_value', id: valueId, path: `groups.${index}.value_ids.${at}` });
        }
      }
      await assertNotRetired(tx, picks);

      await tx.productOptionValue.deleteMany({ where: { productId: id } });
      await tx.productOptionGroup.deleteMany({ where: { productId: id } });
      await tx.productOptionGroup.createMany({
        data: input.groups.map((group, position) => ({
          productId: id,
          groupId: group.group_id,
          required: group.required,
          defaultValueId: group.default_value_id ?? null,
          position,
        })),
      });
      await tx.productOptionValue.createMany({ data: valueIds.map((valueId) => ({ productId: id, valueId })) });
      return toProduct(await this.find(tx, id));
    });
  }

  /**
   * Replaces an assembly's parts (Orders spec, goal 6; B6): each a shared ready-made product, so
   * never an assembly itself (one level), with a size its sizing offers.
   */
  async setParts(tenantId: string, id: string, input: z.infer<typeof assemblyPartsSchema>): Promise<ProductResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const assembly = await this.find(tx, id);
      if (assembly.kind !== 'assembly') {
        throw new BadRequestException('Only an assembly has parts');
      }
      // Two replacements at once would both delete, then collide on insert; the second waits here instead.
      await tx.$queryRaw`SELECT id FROM product WHERE id = ${id}::uuid FOR UPDATE`;
      const ids = input.parts.map((part) => part.product_id);
      // Each part's sizing is checked below: held so a sizing change can't slip between (`refuseStrandedParts`).
      for (const partId of [...new Set(ids)].sort()) {
        await tx.$queryRaw`SELECT id FROM product WHERE id = ${partId}::uuid FOR SHARE`;
      }
      // Row-level security hides other tenants' products, so a foreign id is simply not found.
      const found = new Map((await tx.product.findMany({ where: { id: { in: ids } } })).map((row) => [row.id, row]));
      for (const [index, part] of input.parts.entries()) {
        const product = found.get(part.product_id);
        if (!product) {
          throw new NotFoundException({ message: 'Product not found', errors: [{ path: `parts.${index}.product_id`, message: 'not found' }] });
        }
        const why =
          product.kind !== 'ready_made'
            ? 'must be a ready-made product'
            : product.customerId !== null
              ? "must be a shared product, not a customer's own"
              : null;
        if (why) {
          throw new BadRequestException({ message: 'Every part is a shared ready-made product', errors: [{ path: `parts.${index}.product_id`, message: why }] });
        }
        const reasons: Refusal[] = [];
        const size = part.size && ('scale' in part.size ? { scale: new Prisma.Decimal(part.size.scale) } : part.size);
        resolveScale(product.sizing as Sizing, size, reasons);
        if (reasons.length > 0) {
          throw new BadRequestException({ message: 'A part is made at a size it offers', errors: [{ path: `parts.${index}.size`, message: reasons[0].message }] });
        }
      }

      // A retired product can't be newly made a part.
      await assertNotRetired(
        tx,
        input.parts.map((part, index) => ({ kind: 'product' as const, id: part.product_id, path: `parts.${index}.product_id` })),
      );

      await tx.assemblyPart.deleteMany({ where: { assemblyId: id } });
      await tx.assemblyPart.createMany({
        data: input.parts.map((part, position) => ({
          assemblyId: id,
          partId: part.product_id,
          position,
          quantity: part.quantity,
          size: part.size ?? Prisma.DbNull,
        })),
      });
      return toProduct(await this.find(tx, id));
    });
  }

  /** Pins a measured design file version on a ready-made product (B1). */
  async setDesignFile(tenantId: string, id: string, input: z.infer<typeof designFileSchema>): Promise<ProductResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const product = await this.find(tx, id);
      if (product.kind !== 'ready_made') {
        throw new ConflictException({ code: 'product_not_ready_made', message: 'Only a ready-made product carries its own design file' });
      }
      const category = await this.findCategory(tx, product.categoryId);
      await this.checkVersion(tx, input.file_version_id, category);
      await this.refuseOthersFile(tx, input.file_version_id, product.customerId, "A customer's design file can only be pinned on that customer's own product");
      const row = await tx.product.update({
        where: { id },
        data: { fileVersionId: input.file_version_id },
        include: productInclude,
      });
      return toProduct(row);
    });
  }

  /**
   * Saves a customer's quote as its own product (Customers spec, goals 7 and 12): a ready-made
   * product in the source's category with its sizing, option groups, offered values and defaults,
   * the quote's design pinned, private to the customer and published to it. The source's own workflow
   * and margin come along, so the product prices as the source did; it keeps no price of its
   * own, so every new quote uses current prices. Returns the new product's id.
   */
  async createPrivateFromQuote(
    tx: Prisma.TransactionClient,
    input: { customerId: string; quoteId: string; name: string },
  ): Promise<string> {
    const quote = await tx.quote.findFirst({ where: { id: input.quoteId, customerId: input.customerId } });
    if (!quote) {
      throw new NotFoundException('Quote not found');
    }
    const source = await tx.product.findUniqueOrThrow({
      where: { id: quote.productId },
      include: { category: true, optionGroups: true, optionValues: true, margin: true },
    });
    const versionId = (quote.inputs as { file_version_id: string | null }).file_version_id;
    if (source.kind !== 'custom' || source.customerId !== null || !versionId) {
      throw new BadRequestException('Only a quote for a shared custom product, made with a design file, can be saved as a product');
    }
    await this.checkVersion(tx, versionId, source.category);

    const product = await tx.product.create({
      data: {
        categoryId: source.categoryId,
        key: await this.freeKey(tx, source.key),
        name: input.name,
        kind: 'ready_made',
        sizing: source.sizing as Prisma.InputJsonValue,
        materialId: source.materialId,
        fileVersionId: versionId,
        published: true,
        customerId: input.customerId,
        // Made the same way as its source, so it goes through the same workflow.
        workflowId: source.workflowId,
      },
    });
    await tx.productOptionGroup.createMany({
      data: source.optionGroups.map((group) => ({
        productId: product.id,
        groupId: group.groupId,
        required: group.required,
        defaultValueId: group.defaultValueId,
        position: group.position,
      })),
    });
    await tx.productOptionValue.createMany({
      data: source.optionValues.map((offer) => ({ productId: product.id, valueId: offer.valueId })),
    });
    if (source.margin) {
      await tx.marginOverride.create({ data: { productId: product.id, marginPercent: source.margin.marginPercent } });
    }
    return product.id;
  }

  /** The source's key and six random characters, as a key no product of the tenant has yet. */
  private async freeKey(tx: Prisma.TransactionClient, sourceKey: string): Promise<string> {
    for (;;) {
      const key = `${sourceKey.slice(0, 57)}_${randomInt(36 ** 6).toString(36).padStart(6, '0')}`;
      if (!(await tx.product.findFirst({ where: { key }, select: { id: true } }))) {
        return key;
      }
    }
  }

  async loadForCheck(tx: Prisma.TransactionClient, id: string): Promise<ProductForCheck> {
    const row = await tx.product.findUnique({
      where: { id },
      include: {
        category: true,
        fileVersion: { include: { measures: true } },
        optionGroups: { orderBy: { position: 'asc' }, include: { group: true } },
        optionValues: { include: { value: true } },
      },
    });
    if (!row) {
      throw new NotFoundException('Product not found');
    }
    return {
      id: row.id,
      key: row.key,
      kind: row.kind as ProductForCheck['kind'],
      sizing: row.sizing as Sizing,
      materialId: row.materialId,
      requiredMeasures: row.category.requiredMeasures as MeasureType[],
      groups: row.optionGroups.map((group) => ({
        id: group.groupId,
        key: group.group.key,
        required: group.required,
        defaultValueId: group.defaultValueId,
        values: row.optionValues
          .filter((offer) => offer.value.groupId === group.groupId)
          .map((offer) => ({ id: offer.value.id, key: offer.value.key, materialId: offer.value.materialId })),
      })),
      design: row.fileVersion
        ? {
            fileVersionId: row.fileVersion.id,
            status: row.fileVersion.status,
            measures: row.fileVersion.measures.map((measure) => ({
              type: measure.type as MeasureType,
              value: measure.value,
              unit: measure.unit,
            })),
          }
        : null,
    };
  }

  private async assertProductNameFree(
    tx: Prisma.TransactionClient,
    tenantId: string,
    name: string,
    scope: { customerId: string | null },
    exceptId?: string,
  ): Promise<void> {
    await assertNameFree(tx, tenantId, 'product', name, scope, async (id) => toProduct(await this.find(tx, id)), exceptId);
  }

  private async find(tx: Prisma.TransactionClient, id: string): Promise<ProductRow> {
    const row = await tx.product.findUnique({ where: { id }, include: productInclude });
    if (!row) {
      throw new NotFoundException('Product not found');
    }
    return row;
  }

  /**
   * A product on its category's workflow follows the new category's, so a move can change its priced
   * steps and what customers are charged: a 403 `pricing_permission_required` without `pricing.write`,
   * as for a workflow assignment. Locks like one (`workflows.service.ts` `lockProduct`): the product,
   * then both categories in id order, then the workflows compared.
   */
  private async requirePricingForMove(tx: Prisma.TransactionClient, auth: TenantAuth, id: string, fromId: string, toId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM product WHERE id = ${id}::uuid FOR UPDATE`;
    for (const categoryId of [fromId, toId].sort()) {
      await tx.$queryRaw`SELECT id FROM category WHERE id = ${categoryId}::uuid FOR SHARE`;
    }
    const product = await tx.product.findUniqueOrThrow({ where: { id }, select: { workflowId: true } });
    if (product.workflowId !== null) {
      return;
    }
    const categories = await tx.category.findMany({ where: { id: { in: [fromId, toId] } }, select: { id: true, workflowId: true } });
    const workflowOf = (categoryId: string) => categories.find((category) => category.id === categoryId)?.workflowId ?? null;
    await lockWorkflows(tx, [workflowOf(fromId), workflowOf(toId)]);
    requirePricingWrite(auth, await runnableSteps(tx, workflowOf(fromId)), await runnableSteps(tx, workflowOf(toId)));
  }

  /**
   * New sizing must still offer the size each active assembly makes this product at (`setParts`), else
   * the assembly reads one size and its checks refuse it: a 409 `in_use` naming those assemblies.
   */
  private async refuseStrandedParts(tx: Prisma.TransactionClient, id: string, sizing: Sizing): Promise<void> {
    // Held so an assembly can't take this product at a size it is losing meanwhile: `setParts` shares the lock.
    await tx.$queryRaw`SELECT id FROM product WHERE id = ${id}::uuid FOR UPDATE`;
    const parts = await tx.assemblyPart.findMany({
      where: { partId: id, assembly: { active: true } },
      select: { size: true, assembly: { select: { id: true, name: true, active: true } } },
      orderBy: { assemblyId: 'asc' },
    });
    const stranded = new Map<string, { id: string; name: string; active: boolean }>();
    for (const part of parts) {
      const stored = part.size as { scale: string } | { named: string } | null;
      const size = stored && ('scale' in stored ? { scale: new Prisma.Decimal(stored.scale) } : stored);
      const reasons: Refusal[] = [];
      resolveScale(sizing, size ?? undefined, reasons);
      if (reasons.length > 0) {
        stranded.set(part.assembly.id, part.assembly);
      }
    }
    if (stranded.size > 0) {
      throw new ConflictException({
        code: 'in_use',
        message: "Active assemblies use this product at a size the new sizing doesn't offer",
        used_by: { assemblies: [...stranded.values()] },
      });
    }
  }

  /** The category's active ready-made products whose pinned design file lacks any of `measures`: a 409 `measure_missing`. */
  private async refuseMissingMeasures(tx: Prisma.TransactionClient, categoryId: string, measures: MeasureType[]): Promise<void> {
    const pinned = await tx.product.findMany({
      where: { categoryId, kind: 'ready_made', active: true, fileVersionId: { not: null } },
      select: { id: true, name: true, fileVersion: { select: { measures: { select: { type: true } } } } },
      orderBy: { id: 'asc' },
    });
    const lacking = pinned.filter((product) => {
      const present = new Set((product.fileVersion?.measures ?? []).map((measure) => measure.type));
      return measures.some((type) => !present.has(type));
    });
    if (lacking.length > 0) {
      throw new ConflictException({
        code: 'measure_missing',
        message: `Some ready-made products' design files lack a measure: ${measures.join(', ')}`,
        products: lacking.map((product) => ({ id: product.id, name: product.name })),
      });
    }
  }

  private async findCategory(tx: Prisma.TransactionClient, id: string): Promise<Category> {
    const category = await tx.category.findUnique({ where: { id } });
    if (!category) {
      throw new NotFoundException('Category not found');
    }
    return category;
  }

  private async checkMaterial(tx: Prisma.TransactionClient, materialId: string | undefined): Promise<void> {
    if (materialId && !(await tx.material.findUnique({ where: { id: materialId } }))) {
      throw new NotFoundException('Material not found');
    }
  }

  /** Row-level security hides other workspaces' customers, so a foreign id is not found. */
  private async checkCustomer(tx: Prisma.TransactionClient, customerId: string | undefined): Promise<void> {
    if (customerId && !(await tx.customer.findUnique({ where: { id: customerId }, select: { id: true } }))) {
      throw new NotFoundException('Customer not found');
    }
  }

  /**
   * A customer's file stays on that customer's own products: a pinned design reaches every order line
   * of the product (`line-picks.ts`), so on anyone else's product it would reach another customer.
   */
  private async refuseOthersFile(tx: Prisma.TransactionClient, versionId: string, productCustomerId: string | null, message: string): Promise<void> {
    const version = await tx.fileVersion.findUnique({ where: { id: versionId }, select: { file: { select: { ownerType: true, ownerId: true } } } });
    if (version?.file.ownerType === 'customer' && version.file.ownerId !== productCustomerId) {
      throw new ConflictException({ code: 'file_other_customer', message });
    }
  }

  /**
   * A design version is usable when it is measured and has every measure `category` requires (B1): else a 409
   * `file_not_design`, `file_not_measured` with its `file_status`, or `file_measure_missing` with the missing `measures`.
   */
  private async checkVersion(tx: Prisma.TransactionClient, versionId: string, category: Category): Promise<void> {
    const version = await tx.fileVersion.findUnique({
      where: { id: versionId },
      include: { file: { select: { kind: true } }, measures: { select: { type: true } } },
    });
    if (!version) {
      throw new NotFoundException('File version not found');
    }
    if (version.file.kind !== 'design') {
      throw new ConflictException({ code: 'file_not_design', message: 'The file is not a design file' });
    }
    if (version.status !== 'measured') {
      throw new ConflictException({
        code: 'file_not_measured',
        message: `The file version is ${version.status}, not measured yet`,
        // `status` is the problem's own HTTP status, so the version's goes beside it.
        file_status: version.status,
      });
    }
    const present = new Set(version.measures.map((measure) => measure.type));
    const missing = (category.requiredMeasures as MeasureType[]).filter((type) => !present.has(type));
    if (missing.length > 0) {
      throw new ConflictException({
        code: 'file_measure_missing',
        message: `The file version lacks the measures the category requires: ${missing.join(', ')}`,
        measures: missing,
        category: { id: category.id, name: category.name },
      });
    }
  }
}
