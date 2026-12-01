import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { PricingProfile, StepType } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { amountSchema, conflictOnDuplicate, keySchema, percentSchema } from './decimals';
import { assertStepTypeNameFree } from '../workflow/step-type-names';
import { freeKeyFromName } from './key-from-name';

/** A free step type key made from the name (`casting`, then `casting_2`); see `freeKeyFromName`. */
export async function stepTypeKeyFor(tx: Prisma.TransactionClient, tenantId: string, name: string): Promise<string> {
  return freeKeyFromName(tx, { tenantId, table: 'step_type' }, name, 'step', async (base) =>
    (await tx.stepType.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key),
  );
}
import { SUMMARY_GROUPS } from './pricing-response';
import type { PricingProfileResponse, StepTypeListItem, StepTypeResponse, SummaryGroup } from './pricing-response';

const nameSchema = z.string().trim().min(1).max(200);
const positionSchema = z.number().int().min(0).max(10_000);

/** Null: a step nobody prices, such as final QC or packing (Workflow/QC spec F12). */
const summaryGroupSchema = z.enum(SUMMARY_GROUPS).nullable();

export const createStepTypeSchema = z.object({
  /** Left out: made from the name, numbered when taken (`casting`, `casting_2`). */
  key: keySchema.optional(),
  name: nameSchema,
  position: positionSchema,
  summary_group: summaryGroupSchema,
});
/** Strict: turning a step on or off (`active`) is the workflow route's job, so it is a 400 here. */
export const updateStepTypeSchema = z
  .object({
    name: nameSchema.optional(),
    position: positionSchema.optional(),
    summary_group: summaryGroupSchema.optional(),
  })
  .strict();

export const pricingProfileSchema = z.object({
  margin_percent: percentSchema(0, 1000),
  overhead_per_piece: amountSchema,
  quote_valid_hours: z.number().int().min(1).max(720),
});

/** A workspace's pricing defaults, as the engine reads them. */
export interface PricingDefaults {
  marginPercent: Prisma.Decimal;
  overheadPerPiece: Prisma.Decimal;
  quoteValidHours: number;
}

const DEFAULTS: PricingDefaults = {
  marginPercent: new Prisma.Decimal(0),
  overheadPerPiece: new Prisma.Decimal(0),
  quoteValidHours: 4,
};

export function toStepType(row: StepType): StepTypeResponse {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    position: row.position,
    summary_group: row.summaryGroup as SummaryGroup | null,
    priced: row.summaryGroup !== null,
    active: row.active,
  };
}

function toProfile(defaults: PricingDefaults): PricingProfileResponse {
  return {
    margin_percent: defaults.marginPercent.toFixed(),
    overhead_per_piece: defaults.overheadPerPiece.toFixed(),
    quote_valid_hours: defaults.quoteValidHours,
  };
}

/** Step types: the production operations a workspace prices (Pricing spec). */
@Injectable()
export class StepTypesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async create(auth: TenantAuth, input: z.infer<typeof createStepTypeSchema>): Promise<StepTypeResponse> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        const key = input.key ?? (await stepTypeKeyFor(tx, auth.tenantId, input.name));
        await assertStepTypeNameFree(tx, input.name);
        const row = await tx.stepType.create({
          data: { key, name: input.name, position: input.position, summaryGroup: input.summary_group },
        });
        const created = toStepType(row);
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'pricing.changed',
          subject: { type: 'step_type', id: row.id },
          after: created,
        });
        return created;
      });
    } catch (error) {
      conflictOnDuplicate(
        error,
        input.key ? `A step type with key ${input.key} already exists` : 'A step type with this key or name already exists',
      );
    }
  }

  /** Every step type in chain order, with whether it has a default price and how many materials have their own. */
  async list(tenantId: string, includeInactive = false): Promise<StepTypeListItem[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = (await this.all(tx)).filter((row) => includeInactive || row.active);
      // `_all` counts every price, `materialId` only the materials' own, so the default is the difference.
      const prices = await tx.stepPrice.groupBy({ by: ['stepTypeId'], _count: { _all: true, materialId: true } });
      const counts = new Map(prices.map((price) => [price.stepTypeId, price._count]));
      return rows.map((row) => {
        const count = counts.get(row.id);
        return {
          ...toStepType(row),
          has_default_price: count !== undefined && count._all > count.materialId,
          material_price_count: count?.materialId ?? 0,
        };
      });
    });
  }

  async update(auth: TenantAuth, id: string, patch: z.infer<typeof updateStepTypeSchema>): Promise<StepTypeResponse> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        const current = await tx.stepType.findUnique({ where: { id } });
        if (!current) {
          throw new NotFoundException('Step type not found');
        }
        if (patch.summary_group === null && current.summaryGroup !== null && (await this.inUse(tx, id))) {
          throw new ConflictException(`${current.name} is in a chain, an option effect or a step price, so it stays priced`);
        }
        if (patch.name !== undefined) {
          await assertStepTypeNameFree(tx, patch.name, id);
        }
        const row = await tx.stepType.update({
          where: { id },
          data: { name: patch.name, position: patch.position, summaryGroup: patch.summary_group },
        });
        const updated = toStepType(row);
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'pricing.changed',
          subject: { type: 'step_type', id },
          before: toStepType(current),
          after: updated,
        });
        return updated;
      });
    } catch (error) {
      conflictOnDuplicate(error, 'Another step type took that name meanwhile');
    }
  }

  /** In chain order: position, then key. */
  async all(tx: Prisma.TransactionClient): Promise<StepType[]> {
    return tx.stepType.findMany({ orderBy: [{ position: 'asc' }, { key: 'asc' }] });
  }

  private async inUse(tx: Prisma.TransactionClient, stepTypeId: string): Promise<boolean> {
    const counts = await Promise.all([
      tx.categoryStep.count({ where: { stepTypeId } }),
      tx.productStep.count({ where: { stepTypeId } }),
      tx.optionStepEffect.count({ where: { stepTypeId } }),
      tx.stepPrice.count({ where: { stepTypeId } }),
    ]);
    return counts.some((count) => count > 0);
  }
}

/** The workspace's margin, overhead and quote validity (Pricing spec). */
@Injectable()
export class PricingProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async read(tenantId: string): Promise<PricingProfileResponse> {
    return toProfile(await this.prisma.inTenant(tenantId, (tx) => this.get(tx)));
  }

  async set(auth: TenantAuth, input: z.infer<typeof pricingProfileSchema>): Promise<PricingProfileResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const before = toProfile(await this.get(tx));
      const data = {
        marginPercent: input.margin_percent,
        overheadPerPiece: input.overhead_per_piece,
        quoteValidHours: input.quote_valid_hours,
      };
      const row = await tx.pricingProfile.upsert({ where: { tenantId: auth.tenantId }, create: data, update: data });
      const after = toProfile(fromRow(row));
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'pricing.changed',
        subject: { type: 'pricing_profile', id: row.id },
        before,
        after,
      });
      return after;
    });
  }

  async get(tx: Prisma.TransactionClient): Promise<PricingDefaults> {
    const row = await tx.pricingProfile.findFirst();
    return row ? fromRow(row) : DEFAULTS;
  }
}

function fromRow(row: PricingProfile): PricingDefaults {
  return { marginPercent: row.marginPercent, overheadPerPiece: row.overheadPerPiece, quoteValidHours: row.quoteValidHours };
}
