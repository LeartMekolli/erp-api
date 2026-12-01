import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { decodeCursor } from '../../common/pagination/cursor';
import { paginationQuerySchema, toPage } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { Category } from '../../generated/prisma/client';
import { MEASURE_TYPES } from '../files/measurers';
import type { MeasureType } from '../files/measurers';
import { inactiveStepTypes } from '../workflow/step-type-usage';
import { resolveScale } from './config-check';
import type { Refusal } from './config-check';
import { PRODUCT_KINDS, partSizeSchema } from './product-response';
import type { CategoryResponse, ProductResponse } from './product-response';
import { sizingSchema } from './scaling';
import type { ScalableMeasure, Sizing } from './scaling';
import { visibleTo } from './visibility';

const keySchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'lowercase letters, digits and _, starting with a letter');
const nameSchema = z.string().trim().min(1).max(200);
const uniqueIds = (max: number) =>
  z
    .array(z.uuid())
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, 'ids must not repeat');

export const createCategorySchema = z.object({
  key: keySchema,
  name: nameSchema,
  required_measures: z
    .array(z.enum(MEASURE_TYPES))
    .refine((types) => new Set(types).size === types.length, 'measures must not repeat')
    .default([]),
});

export const productListQuerySchema = paginationQuerySchema.extend({ customer_id: z.uuid().optional() });

export const createProductSchema = z.object({
  category_id: z.uuid(),
  key: keySchema,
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
  optionGroups: { orderBy: { position: 'asc' } },
  optionValues: { include: { value: { select: { groupId: true } } } },
  parts: { orderBy: { position: 'asc' }, include: { part: { select: { id: true, name: true } } } },
} satisfies Prisma.ProductInclude;
type ProductRow = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

function toCategory(row: Category): CategoryResponse {
  return { id: row.id, key: row.key, name: row.name, required_measures: row.requiredMeasures as MeasureType[] };
}

function toProduct(row: ProductRow): ProductResponse {
  return {
    id: row.id,
    category_id: row.categoryId,
    key: row.key,
    name: row.name,
    kind: row.kind as ProductResponse['kind'],
    status: row.status,
    material_id: row.materialId,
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
    parts: row.parts.map((part) => ({
      product: { id: part.part.id, name: part.part.name },
      quantity: part.quantity,
      size: (part.size as ProductResponse['parts'][number]['size']) ?? null,
    })),
  };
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

function conflict(error: unknown, message: string): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    throw new ConflictException(message);
  }
  throw error;
}

/** Categories and products, custom or ready-made (Catalog spec C2, C3, C4, B1). */
@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async createCategory(tenantId: string, input: z.infer<typeof createCategorySchema>): Promise<CategoryResponse> {
    try {
      return toCategory(
        await this.prisma.inTenant(tenantId, (tx) =>
          tx.category.create({ data: { key: input.key, name: input.name, requiredMeasures: input.required_measures } }),
        ),
      );
    } catch (error) {
      conflict(error, `A category with key ${input.key} already exists`);
    }
  }

  async listCategories(tenantId: string): Promise<CategoryResponse[]> {
    const rows = await this.prisma.inTenant(tenantId, (tx) => tx.category.findMany({ orderBy: { id: 'asc' } }));
    return rows.map(toCategory);
  }

  async create(tenantId: string, input: z.infer<typeof createProductSchema>): Promise<ProductResponse> {
    refuseAssemblyShape(input.kind, input.sizing, input.customer_id);
    try {
      return await this.prisma.inTenant(tenantId, async (tx) => {
        await this.findCategory(tx, input.category_id);
        await this.checkMaterial(tx, input.material_id);
        await this.checkCustomer(tx, input.customer_id);
        const row = await tx.product.create({
          data: {
            categoryId: input.category_id,
            key: input.key,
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
      conflict(error, `A product with key ${input.key} already exists`);
    }
  }

  /** With `customer_id`, only the products that customer can see and quote. */
  async list(tenantId: string, query: { limit: number; cursor?: string; customer_id?: string }): Promise<Page<ProductResponse>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    const rows = await this.prisma.inTenant(tenantId, async (tx) => {
      await this.checkCustomer(tx, query.customer_id);
      return tx.product.findMany({
        where: {
          ...(query.customer_id ? visibleTo(query.customer_id) : {}),
          ...(after ? { id: { lt: after.id } } : {}),
        },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        include: productInclude,
      });
    });
    const page = toPage(rows, query.limit, secret);
    return { data: page.data.map(toProduct), next_cursor: page.next_cursor };
  }

  async get(tenantId: string, id: string): Promise<ProductResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => toProduct(await this.find(tx, id)));
  }

  async update(tenantId: string, id: string, patch: z.infer<typeof updateProductSchema>): Promise<ProductResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const current = await this.find(tx, id);
      refuseAssemblyShape(current.kind, patch.sizing, patch.customer_id);
      if (patch.category_id && patch.category_id !== current.categoryId) {
        const category = await this.findCategory(tx, patch.category_id);
        // A pinned design file must still have every measure the new category asks for (B1).
        if (current.fileVersionId) {
          await this.checkVersion(tx, current.fileVersionId, category.requiredMeasures);
        }
      }
      await this.checkMaterial(tx, patch.material_id ?? undefined);
      await this.checkCustomer(tx, patch.customer_id ?? undefined);
      if (patch.customer_id !== undefined && patch.customer_id !== current.customerId && current.fileVersionId) {
        const message = "The product carries a customer's own design file; pin another file before changing its customer";
        await this.refuseOthersFile(tx, current.fileVersionId, patch.customer_id, message);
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
        },
        include: productInclude,
      });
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
        throw new ConflictException('Only a ready-made product carries its own design file');
      }
      const category = await this.findCategory(tx, product.categoryId);
      await this.checkVersion(tx, input.file_version_id, category.requiredMeasures);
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
   * the quote's design pinned, private to the customer and published to it. The source's own step
   * chain and margin come along, so the product prices as the source did; it keeps no price of its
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
      include: { category: true, optionGroups: true, optionValues: true, chain: true, steps: true, margin: true },
    });
    const versionId = (quote.inputs as { file_version_id: string | null }).file_version_id;
    if (source.kind !== 'custom' || source.customerId !== null || !versionId) {
      throw new BadRequestException('Only a quote for a shared custom product, made with a design file, can be saved as a product');
    }
    await this.checkVersion(tx, versionId, source.category.requiredMeasures);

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
    if (source.chain) {
      await tx.productChain.create({ data: { productId: product.id } });
      // Share-lock the step types so none is turned off while the copy takes them (a chain's steps are never off).
      await inactiveStepTypes(tx, source.steps.map((step) => step.stepTypeId));
      await tx.productStep.createMany({ data: source.steps.map((step) => ({ productId: product.id, stepTypeId: step.stepTypeId })) });
    }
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

  private async find(tx: Prisma.TransactionClient, id: string): Promise<ProductRow> {
    const row = await tx.product.findUnique({ where: { id }, include: productInclude });
    if (!row) {
      throw new NotFoundException('Product not found');
    }
    return row;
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
      throw new ConflictException(message);
    }
  }

  /** A design version is usable when it is measured and has every required measure (B1). */
  private async checkVersion(tx: Prisma.TransactionClient, versionId: string, required: string[]): Promise<void> {
    const version = await tx.fileVersion.findUnique({
      where: { id: versionId },
      include: { file: { select: { kind: true } }, measures: { select: { type: true } } },
    });
    if (!version) {
      throw new NotFoundException('File version not found');
    }
    if (version.file.kind !== 'design') {
      throw new ConflictException('The file is not a design file');
    }
    if (version.status !== 'measured') {
      throw new ConflictException(`The file version is ${version.status}, not measured yet`);
    }
    const present = new Set(version.measures.map((measure) => measure.type));
    const missing = required.filter((type) => !present.has(type));
    if (missing.length > 0) {
      throw new ConflictException(`The file version lacks the measures the category requires: ${missing.join(', ')}`);
    }
  }
}
