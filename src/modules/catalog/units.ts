import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { MeasureUnit } from '../files/measurers';
import type { TenantAuth } from '../identity/auth-context';
import { assertNameFree, catalogKeyFor, keyTaken } from './names';
import { assertCanRetire } from './retire';
import { emptyUnitUsage, unitUsage } from './usage';
import { unitUsageSchema } from './usage-response';

/**
 * The only fixed list in the catalog besides measure types: every unit belongs
 * to one of these, and conversion never crosses them (volume to mass goes
 * through a material's density instead).
 */
export const DIMENSIONS = ['mass', 'volume', 'area', 'length', 'count'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export interface UnitDef {
  key: string;
  name: string;
  dimension: Dimension;
  /** How many base units of the dimension one of this unit is, as an exact decimal string. */
  factor: string;
}

/** Base units: g, mm3, mm2, mm, piece. Tenants add their own on top (spec C7). */
export const SEEDED_UNITS: readonly UnitDef[] = [
  { key: 'mm', name: 'Millimetre', dimension: 'length', factor: '1' },
  { key: 'cm', name: 'Centimetre', dimension: 'length', factor: '10' },
  { key: 'm', name: 'Metre', dimension: 'length', factor: '1000' },
  { key: 'mm2', name: 'Square millimetre', dimension: 'area', factor: '1' },
  { key: 'cm2', name: 'Square centimetre', dimension: 'area', factor: '100' },
  { key: 'mm3', name: 'Cubic millimetre', dimension: 'volume', factor: '1' },
  { key: 'cm3', name: 'Cubic centimetre', dimension: 'volume', factor: '1000' },
  { key: 'ml', name: 'Millilitre', dimension: 'volume', factor: '1000' },
  { key: 'g', name: 'Gram', dimension: 'mass', factor: '1' },
  { key: 'kg', name: 'Kilogram', dimension: 'mass', factor: '1000' },
  { key: 'toz', name: 'Troy ounce', dimension: 'mass', factor: '31.1034768' },
  { key: 'piece', name: 'Piece', dimension: 'count', factor: '1' },
];

/** Files' fixed measure units, as catalog units (spec B3); pixels and dpi have none. */
export const FILES_UNIT_TO_CATALOG: Record<MeasureUnit, string | null> = {
  mm: 'mm',
  mm2: 'mm2',
  mm3: 'mm3',
  count: 'piece',
  px: null,
  dpi: null,
};

export class DimensionMismatchError extends Error {
  constructor(from: UnitDef, to: UnitDef) {
    super(`Cannot convert ${from.key} (${from.dimension}) to ${to.key} (${to.dimension})`);
  }
}

export function convert(value: Prisma.Decimal, from: UnitDef, to: UnitDef): Prisma.Decimal {
  if (from.dimension !== to.dimension) {
    throw new DimensionMismatchError(from, to);
  }
  return value.times(from.factor).dividedBy(to.factor);
}

const PLAIN_DECIMAL = /^\d{1,9}(\.\d{1,9})?$/;

/** A positive decimal written plainly: no exponent, no sign, at most 9 decimals. */
export const positiveDecimalSchema = z
  .string()
  .regex(PLAIN_DECIMAL, 'must be a decimal such as 1.5')
  // Zod runs refinements after a failed regex too, so only parse what the regex accepted.
  .refine((value) => !PLAIN_DECIMAL.test(value) || new Prisma.Decimal(value).greaterThan(0), 'must be greater than 0');

export const createUnitSchema = z.object({
  /** Left out: made from the name, numbered when taken, within 32 characters. */
  key: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/, 'lowercase letters, digits and _, starting with a letter')
    .optional(),
  name: z.string().trim().min(1).max(100),
  dimension: z.enum(DIMENSIONS),
  factor: positiveDecimalSchema,
});

/** The key and dimension never change; a built-in unit can't be edited at all. `active: false` retires the unit, `true` brings it back. */
export const updateUnitSchema = z
  .object({ name: createUnitSchema.shape.name.optional(), factor: positiveDecimalSchema.optional(), active: z.boolean().optional() })
  .strict();

export const unitResponseSchema = z.strictObject({
  key: z.string(),
  name: z.string(),
  dimension: z.enum(DIMENSIONS),
  factor: z.string(),
  seeded: z.boolean(),
  /** Always true for a built-in unit. */
  active: z.boolean(),
  /** Who uses the unit, retired users included; null for a built-in unit. */
  used_by: unitUsageSchema.nullable(),
});
export type UnitResponse = z.infer<typeof unitResponseSchema>;
/** A unit as pricing reads it: the response without its usage. */
export type UnitRow = Omit<UnitResponse, 'used_by'>;

const seededKeys: ReadonlySet<string> = new Set(SEEDED_UNITS.map((unit) => unit.key));

@Injectable()
export class UnitsService {
  constructor(private readonly audit: AuditService) {}

  /**
   * Every unit as the response shows it, with the usage of the workspace's own ones. Retired units are left
   * out unless `includeRetired`; the built-in units are always there.
   */
  async list(tx: Prisma.TransactionClient, opts: { includeRetired?: boolean } = {}): Promise<UnitResponse[]> {
    const units = await this.all(tx, { includeRetired: opts.includeRetired ?? false });
    return this.withUsage(tx, units);
  }

  /**
   * Every unit without its usage: what pricing needs, without the queries `list` makes for the usage.
   * Retired units are included unless `includeRetired` is false: quoting and pricing still read them by key.
   */
  async all(tx: Prisma.TransactionClient, opts: { includeRetired?: boolean } = {}): Promise<UnitRow[]> {
    const own = await tx.unit.findMany({ where: opts.includeRetired === false ? { active: true } : {}, orderBy: { key: 'asc' } });
    return [
      ...SEEDED_UNITS.map((unit) => ({ ...unit, seeded: true, active: true })),
      ...own.map((row) => ({
        key: row.key,
        name: row.name,
        dimension: row.dimension as Dimension,
        factor: row.factor.toFixed(),
        seeded: false,
        active: row.active,
      })),
    ];
  }

  /** A seeded unit or one of the tenant's; 404 otherwise. */
  async byKey(tx: Prisma.TransactionClient, key: string): Promise<UnitDef> {
    const seeded = SEEDED_UNITS.find((unit) => unit.key === key);
    if (seeded) return seeded;
    // Row-level security already limits this to the transaction's tenant.
    const row = await tx.unit.findFirst({ where: { key } });
    if (!row) {
      throw new NotFoundException(`Unknown unit ${key}`);
    }
    return { key: row.key, name: row.name, dimension: row.dimension as Dimension, factor: row.factor.toFixed() };
  }

  /** One unit as `all` lists it, by key; a built-in unit or one of the workspace's. */
  async responseOf(tx: Prisma.TransactionClient, key: string): Promise<UnitResponse> {
    const unit = (await this.all(tx)).find((entry) => entry.key === key);
    if (!unit) {
      throw new NotFoundException(`Unknown unit ${key}`);
    }
    return (await this.withUsage(tx, [unit]))[0];
  }

  /** The workspace's own units get their usage, read once for all of them; built-in units get `null`. */
  private async withUsage(tx: Prisma.TransactionClient, units: UnitRow[]): Promise<UnitResponse[]> {
    const usage = await unitUsage(
      tx,
      units.filter((unit) => !unit.seeded).map((unit) => unit.key),
    );
    return units.map((unit) => ({ ...unit, used_by: unit.seeded ? null : (usage.get(unit.key) ?? emptyUnitUsage()) }));
  }

  async create(tx: Prisma.TransactionClient, tenantId: string, input: z.infer<typeof createUnitSchema>): Promise<UnitResponse> {
    // A name a built-in unit has is a 409 `name_taken` with that unit.
    await assertNameFree(tx, tenantId, 'unit', input.name, {}, (key) => this.responseOf(tx, key));
    if (input.key !== undefined && seededKeys.has(input.key)) {
      throw keyTaken('unit', input.key);
    }
    const key = input.key ?? (await catalogKeyFor(tx, tenantId, 'unit', input.name, {}));
    // A failed insert aborts the transaction, so a taken key is looked up first instead of caught.
    if (input.key !== undefined && (await tx.unit.findFirst({ where: { key }, select: { id: true } }))) {
      throw keyTaken('unit', key);
    }
    const row = await tx.unit.create({
      data: { key, name: input.name, dimension: input.dimension, factor: input.factor },
    });
    return {
      key: row.key,
      name: row.name,
      dimension: input.dimension,
      factor: row.factor.toFixed(),
      seeded: false,
      active: row.active,
      used_by: emptyUnitUsage(),
    };
  }

  /**
   * Renames a workspace unit, changes its factor, retires it or brings it back (`active`). A built-in unit is a
   * 409 `unit_seeded`. Retiring is a 409 `in_use` while an active material is priced in it, a step price or
   * partner step price uses it, or a minimum-size surcharge names it. Changing the
   * factor while the unit is in use (retired users and minimum-size surcharges included) is a 409
   * `unit_in_use` with its `used_by`, since every price in it would change.
   */
  async update(tx: Prisma.TransactionClient, auth: TenantAuth, key: string, patch: z.infer<typeof updateUnitSchema>): Promise<UnitResponse> {
    if (seededKeys.has(key)) {
      throw new ConflictException({ code: 'unit_seeded', message: `${key} is a built-in unit and can't be changed` });
    }
    const current = await tx.unit.findFirst({ where: { key } });
    if (!current) {
      throw new NotFoundException(`Unknown unit ${key}`);
    }
    if (patch.name !== undefined) {
      await assertNameFree(tx, auth.tenantId, 'unit', patch.name, {}, (otherKey) => this.responseOf(tx, otherKey), key);
    }
    if (patch.factor !== undefined && !current.factor.equals(new Prisma.Decimal(patch.factor))) {
      const used = (await unitUsage(tx, [key])).get(key) ?? emptyUnitUsage();
      if (used.materials.length > 0 || used.step_types.length > 0 || used.min_size_surcharges > 0) {
        throw new ConflictException({
          code: 'unit_in_use',
          message: `The unit ${key} is in use, so its factor can't change`,
          used_by: used,
        });
      }
    }
    if (patch.active === false && current.active) {
      await assertCanRetire(tx, 'unit', key);
    }
    const row = await tx.unit.update({ where: { id: current.id }, data: { name: patch.name, factor: patch.factor, active: patch.active } });
    if (row.name !== current.name || !row.factor.equals(current.factor) || row.active !== current.active) {
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'unit.changed',
        subject: { type: 'unit', id: current.id },
        before: { key, name: current.name, factor: current.factor.toFixed(), active: current.active },
        after: { key, name: row.name, factor: row.factor.toFixed(), active: row.active },
      });
    }
    return this.responseOf(tx, key);
  }
}

