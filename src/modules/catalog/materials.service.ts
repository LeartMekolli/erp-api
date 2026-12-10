import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { Page } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { Material } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { assertFeedMetalKnown, feedMetalKnown, feedMetalUnknown } from './feed-metals';
import { listCursor, listOrderBy, listPage, listPageWhere, nameContains } from './list-query';
import type { ListSort } from './list-query';
import { assertNameFree, catalogKeyFor, keyTaken } from './names';
import { resolveMaterialPrice } from './material-price';
import type { MissingPrice, ResolvedPrice } from './material-price';
import { toCurrentPrice } from './material-response';
import { assertCanRetire, assertNotRetired, wantsRetired } from './retire';
import { emptyMaterialUsage, materialUsage } from './usage';
import type { MaterialUsage } from './usage-response';
import type { MaterialResponse } from './material-response';
import { SnapshotsService } from './price-feed/snapshots.service';
import { UnitsService } from './units';
import type { UnitDef } from './units';

/**
 * A decimal string matching `pattern`, optionally with a bound. Zod runs refinements after a failed
 * regex too, so the bound only parses what the regex accepted.
 */
const decimal = (
  pattern: RegExp,
  message: string,
  bound?: { test: (value: Prisma.Decimal) => boolean; message: string },
) =>
  z
    .string()
    .regex(pattern, message)
    .refine((value) => !bound || !pattern.test(value) || bound.test(new Prisma.Decimal(value)), bound?.message);
const priceSchema = decimal(/^\d{1,12}(\.\d{1,6})?$/, 'must be a decimal with at most 6 places, such as 0.85', {
  test: (value) => value.greaterThan(0),
  message: 'must be greater than 0',
});

const fieldsSchema = z.object({
  name: z.string().trim().min(1).max(200),
  priced_unit: z.string().min(1).max(32),
  density_g_cm3: priceSchema.nullable().optional(),
  price_source: z.enum(['feed', 'manual']),
  feed_metal: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/, 'a lowercase metal key, such as silver')
    .nullable()
    .optional(),
  addon_percent: decimal(/^-?\d{1,4}(\.\d{1,4})?$/, 'a percentage with at most 4 places, such as 8', {
    test: (value) => value.greaterThan(-100),
    message: 'must be above -100',
  }).optional(),
  addon_amount: decimal(/^\d{1,12}(\.\d{1,6})?$/, 'must be a decimal with at most 6 places').optional(),
  manual_price: priceSchema.nullable().optional(),
  fallback_price: priceSchema.nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'an ISO 4217 code, such as EUR').optional(),
});

/** A feed needs its metal and a fallback (B6); a manual material needs its price. */
function requireSourceFields(input: z.infer<typeof fieldsSchema>, ctx: z.RefinementCtx): void {
  const missing = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (input.price_source === 'feed') {
    if (!input.feed_metal) missing('feed_metal', 'Required when the price comes from the feed');
    if (!input.fallback_price) missing('fallback_price', 'Required when the price comes from the feed');
  } else if (!input.manual_price) {
    missing('manual_price', 'Required for a manual price');
  }
}

export const createMaterialSchema = fieldsSchema
  .extend({
    /** Left out: made from the name, numbered when taken (`silver`, `silver_2`). */
    key: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/, 'lowercase letters, digits and _, starting with a letter')
      .optional(),
  })
  .superRefine(requireSourceFields);
/** `active: false` retires the material, `true` brings it back. */
export const updateMaterialSchema = fieldsSchema.partial().extend({ active: z.boolean().optional() });
const completeMaterialSchema = fieldsSchema.superRefine(requireSourceFields);

export const priceOverrideSchema = z.object({
  price: priceSchema,
  reason: z.string().trim().min(1).max(500).optional(),
});

const PRICED_DIMENSIONS = new Set(['mass', 'volume', 'count']);

@Injectable()
export class MaterialsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly units: UnitsService,
    private readonly snapshots: SnapshotsService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  async create(tenantId: string, input: z.infer<typeof createMaterialSchema>): Promise<MaterialResponse> {
    // Snapshots are platform data: read before the tenant transaction opens, not while it holds a connection.
    if (input.feed_metal) await assertFeedMetalKnown(this.snapshots, input.feed_metal);
    try {
      return await this.prisma.inTenant(tenantId, async (tx) => {
        const currency = input.currency ?? (await this.tenantCurrency(tx, tenantId));
        await this.checkPricedUnit(tx, input.priced_unit, input.price_source);
        await assertNotRetired(tx, [{ kind: 'unit', id: input.priced_unit, path: 'priced_unit' }]);
        await this.assertNameFree(tx, tenantId, input.name);
        const key = input.key ?? (await catalogKeyFor(tx, tenantId, 'material', input.name, {}));
        const row = await tx.material.create({ data: { key, ...toColumns(input), currency } });
        return this.toResponse(tx, tenantId, row);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && input.key !== undefined) {
        throw keyTaken('material', input.key);
      }
      throw error;
    }
  }

  async update(auth: TenantAuth, id: string, patch: z.infer<typeof updateMaterialSchema>): Promise<MaterialResponse> {
    const tenantId = auth.tenantId;
    // Snapshots are platform data: read before the tenant transaction opens, not while it holds a connection.
    const metalKnown = patch.feed_metal ? await feedMetalKnown(this.snapshots, patch.feed_metal) : true;
    return this.prisma.inTenant(tenantId, async (tx) => {
      const current = await this.find(tx, id);
      if (patch.name !== undefined) {
        await this.assertNameFree(tx, tenantId, patch.name, id);
      }
      // Only a metal being newly picked is refused: a material on a metal that has since gone quiet stays editable.
      if (patch.feed_metal && patch.feed_metal !== current.feedMetal && !metalKnown) {
        throw feedMetalUnknown(patch.feed_metal);
      }
      // The result must be a complete material, whatever the patch left out.
      const merged = completeMaterialSchema.parse({ ...toInput(current), ...patch });
      await this.checkPricedUnit(tx, merged.priced_unit, merged.price_source);
      // A retired unit can't be newly picked, and a material can't come back while it is priced in one.
      if (merged.priced_unit !== current.pricedUnit || (patch.active === true && !current.active)) {
        await assertNotRetired(tx, [{ kind: 'unit', id: merged.priced_unit, path: 'priced_unit' }]);
      }
      if (patch.active === false && current.active) {
        await assertCanRetire(tx, 'material', id);
      }
      const row = await tx.material.update({
        where: { id },
        data: { ...toColumns(merged), currency: merged.currency, active: patch.active },
      });
      if (row.active !== current.active) {
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'material.changed',
          subject: { type: 'material', id },
          before: { name: current.name, active: current.active },
          after: { name: row.name, active: row.active },
        });
      }
      return this.toResponse(tx, tenantId, row);
    });
  }

  async get(tenantId: string, id: string): Promise<MaterialResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => this.toResponse(tx, tenantId, await this.find(tx, id)));
  }

  /** Retired materials are left out unless `include_retired` is `true`. */
  async list(
    tenantId: string,
    query: { limit: number; cursor?: string; q?: string; sort: ListSort; include_retired?: 'true' | 'false' },
  ): Promise<Page<MaterialResponse>> {
    const secret = this.config.get('APP_SECRET');
    const after = listCursor(query.sort, query.cursor, secret);
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.material.findMany({
        where: { AND: [listPageWhere(query.sort, after), nameContains(query.q), wantsRetired(query) ? {} : { active: true }] },
        orderBy: listOrderBy(query.sort),
        take: query.limit + 1,
      });
      const page = listPage(rows, query.limit, query.sort, secret);
      const usage = await materialUsage(
        tx,
        page.data.map((row) => row.id),
      );
      const names = await overrideAuthors(tx, page.data);
      const data: MaterialResponse[] = [];
      for (const row of page.data) {
        data.push(await this.toResponse(tx, tenantId, row, usage.get(row.id), names));
      }
      return { data, next_cursor: page.next_cursor };
    });
  }

  /** Spec C5: the override wins until removed; both directions are audited (F8). */
  async setOverride(auth: TenantAuth, id: string, input: z.infer<typeof priceOverrideSchema>): Promise<MaterialResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const current = await this.find(tx, id);
      const row = await tx.material.update({
        where: { id },
        data: {
          overridePrice: input.price,
          overrideReason: input.reason ?? null,
          overrideAt: new Date(),
          overrideByUserId: auth.userId,
        },
      });
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'material.price_overridden',
        subject: { type: 'material', id },
        before: { override_price: current.overridePrice?.toFixed() ?? null },
        after: { override_price: input.price, reason: input.reason ?? null },
      });
      return this.toResponse(tx, auth.tenantId, row);
    });
  }

  /** Idempotent: removing an absent override changes and records nothing. */
  async removeOverride(auth: TenantAuth, id: string): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const current = await this.find(tx, id);
      if (!current.overridePrice) return;
      await tx.material.update({
        where: { id },
        data: { overridePrice: null, overrideReason: null, overrideAt: null, overrideByUserId: null },
      });
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'material.price_override_removed',
        subject: { type: 'material', id },
        before: { override_price: current.overridePrice.toFixed() },
        after: { override_price: null },
      });
    });
  }

  /** The material's current price in the workspace's currency, or why it has none. */
  async priceOf(
    tx: Prisma.TransactionClient,
    tenantId: string,
    material: Material,
  ): Promise<ResolvedPrice | MissingPrice> {
    const tenantCurrency = await this.tenantCurrency(tx, tenantId);
    const snapshot =
      material.priceSource === 'feed' && material.feedMetal
        ? await this.snapshots.latest(material.feedMetal, tenantCurrency)
        : null;
    return resolveMaterialPrice({
      material: {
        priceSource: material.priceSource as 'feed' | 'manual',
        currency: material.currency,
        manualPrice: material.manualPrice,
        fallbackPrice: material.fallbackPrice,
        overridePrice: material.overridePrice,
        overrideAt: material.overrideAt,
        addonPercent: material.addonPercent,
        addonAmount: material.addonAmount,
      },
      pricedUnit: await this.units.byKey(tx, material.pricedUnit),
      tenantCurrency,
      snapshot,
      now: new Date(),
      staleHours: this.config.get('METAL_PRICE_STALE_HOURS'),
    });
  }

  async find(tx: Prisma.TransactionClient, id: string): Promise<Material> {
    const row = await tx.material.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException('Material not found');
    }
    return row;
  }

  /** The 409 `name_taken` carries the existing material as `toResponse` shows it, price included. */
  private async assertNameFree(tx: Prisma.TransactionClient, tenantId: string, name: string, exceptId?: string): Promise<void> {
    await assertNameFree(
      tx,
      tenantId,
      'material',
      name,
      {},
      async (id) => this.toResponse(tx, tenantId, await this.find(tx, id)),
      exceptId,
    );
  }

  private async tenantCurrency(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
    return (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { defaultCurrency: true } }))
      .defaultCurrency;
  }

  /** A price is per mass, volume or piece; the feed is per gram, so a feed material is priced by mass. */
  private async checkPricedUnit(tx: Prisma.TransactionClient, key: string, source: 'feed' | 'manual'): Promise<UnitDef> {
    let unit: UnitDef;
    try {
      unit = await this.units.byKey(tx, key);
    } catch (error) {
      if (error instanceof NotFoundException) throw new BadRequestException(`Unknown priced unit ${key}`);
      throw error;
    }
    if (!PRICED_DIMENSIONS.has(unit.dimension)) {
      throw new BadRequestException(`A material is priced by mass, volume or count, not ${unit.dimension}`);
    }
    if (source === 'feed' && unit.dimension !== 'mass') {
      throw new BadRequestException('A feed price is per gram, so the priced unit must be a mass');
    }
    return unit;
  }

  /** `usage` is what a list already read for all its rows at once; read here for a single material. */
  private async toResponse(
    tx: Prisma.TransactionClient,
    tenantId: string,
    row: Material,
    usage?: MaterialUsage,
    userNames?: Map<string, string>,
  ): Promise<MaterialResponse> {
    const price = await this.priceOf(tx, tenantId, row);
    const usedBy = usage ?? (await materialUsage(tx, [row.id])).get(row.id) ?? emptyMaterialUsage();
    const names = userNames ?? (await overrideAuthors(tx, [row]));
    const authorName = row.overrideByUserId ? names.get(row.overrideByUserId) : undefined;
    return {
      id: row.id,
      key: row.key,
      name: row.name,
      priced_unit: row.pricedUnit,
      density_g_cm3: row.densityGCm3?.toFixed() ?? null,
      price_source: row.priceSource as 'feed' | 'manual',
      feed_metal: row.feedMetal,
      addon_percent: row.addonPercent.toFixed(),
      addon_amount: row.addonAmount.toFixed(),
      manual_price: row.manualPrice?.toFixed() ?? null,
      fallback_price: row.fallbackPrice?.toFixed() ?? null,
      currency: row.currency,
      override:
        row.overridePrice && row.overrideAt
          ? {
              price: row.overridePrice.toFixed(),
              reason: row.overrideReason,
              at: row.overrideAt.toISOString(),
              by_user_id: row.overrideByUserId,
              by: row.overrideByUserId && authorName !== undefined ? { id: row.overrideByUserId, name: authorName } : null,
            }
          : null,
      current_price: 'missing' in price ? null : toCurrentPrice(price),
      price_missing: 'missing' in price ? price.missing : null,
      active: row.active,
      used_by: usedBy,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  }
}

/** The names of the users who set these materials' overrides, in one query. */
async function overrideAuthors(tx: Prisma.TransactionClient, rows: Material[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => (row.overrideByUserId ? [row.overrideByUserId] : [])))];
  if (ids.length === 0) return new Map();
  const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  return new Map(users.map((user) => [user.id, user.name]));
}

function toColumns(input: z.infer<typeof fieldsSchema>) {
  return {
    name: input.name,
    pricedUnit: input.priced_unit,
    densityGCm3: input.density_g_cm3 ?? null,
    priceSource: input.price_source,
    feedMetal: input.feed_metal ?? null,
    addonPercent: input.addon_percent ?? '0',
    addonAmount: input.addon_amount ?? '0',
    manualPrice: input.manual_price ?? null,
    fallbackPrice: input.fallback_price ?? null,
  };
}

function toInput(row: Material): z.input<typeof fieldsSchema> {
  return {
    name: row.name,
    priced_unit: row.pricedUnit,
    density_g_cm3: row.densityGCm3?.toFixed() ?? null,
    price_source: row.priceSource as 'feed' | 'manual',
    feed_metal: row.feedMetal,
    addon_percent: row.addonPercent.toFixed(),
    addon_amount: row.addonAmount.toFixed(),
    manual_price: row.manualPrice?.toFixed() ?? null,
    fallback_price: row.fallbackPrice?.toFixed() ?? null,
    currency: row.currency,
  };
}
