import { ConflictException } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { firstFreeKey, freeKeyFromName, keyFromName, lockKeys } from '../pricing/key-from-name';
import { SEEDED_UNITS } from './units';

export type CatalogKind = 'category' | 'product' | 'option_group' | 'option_value' | 'material' | 'unit';

/**
 * Where a name has to be unique: `{}` for the workspace-wide kinds (category, option group, material, unit),
 * `{ groupId }` for an option value, `{ customerId }` for a product (null: the shared catalog).
 */
export type NameScope = { groupId: string } | { customerId: string | null } | Record<string, never>;

/** Keys of units are cut to this (`createUnitSchema`). */
const UNIT_KEY_LENGTH = 32;
/** Room kept for `_2` to `_99` after a generated unit key's base. */
const UNIT_SUFFIX_ROOM = 3;

const FALLBACKS: Record<CatalogKind, string> = {
  category: 'category',
  product: 'product',
  option_group: 'group',
  option_value: 'value',
  material: 'material',
  unit: 'unit',
};

/** What the name check and the key lock take turns on: one lock per workspace and table (a value's table is its group). */
function lockTable(kind: CatalogKind, scope: NameScope): string {
  return kind === 'option_value' ? `option_value:${(scope as { groupId: string }).groupId}` : kind;
}

/** The id (a unit's key) of the item that already has `name` in `scope`, in any case and retired or not. */
async function findByName(
  tx: Prisma.TransactionClient,
  kind: CatalogKind,
  name: string,
  scope: NameScope,
  exceptId: string | undefined,
): Promise<string | null> {
  const sameName = { name: { equals: name, mode: 'insensitive' as const } };
  const notSelf = exceptId ? { id: { not: exceptId } } : {};
  const first = { orderBy: { id: 'asc' as const }, select: { id: true } };
  switch (kind) {
    case 'category':
      return (await tx.category.findFirst({ where: { ...sameName, ...notSelf }, ...first }))?.id ?? null;
    case 'option_group':
      return (await tx.optionGroup.findFirst({ where: { ...sameName, ...notSelf }, ...first }))?.id ?? null;
    case 'material':
      return (await tx.material.findFirst({ where: { ...sameName, ...notSelf }, ...first }))?.id ?? null;
    case 'option_value':
      return (
        (await tx.optionValue.findFirst({ where: { ...sameName, ...notSelf, groupId: (scope as { groupId: string }).groupId }, ...first }))
          ?.id ?? null
      );
    case 'product':
      return (
        (await tx.product.findFirst({ where: { ...sameName, ...notSelf, customerId: (scope as { customerId: string | null }).customerId }, ...first }))
          ?.id ?? null
      );
    case 'unit': {
      const lower = name.toLowerCase();
      const seeded = SEEDED_UNITS.find((unit) => unit.name.toLowerCase() === lower);
      if (seeded) return seeded.key;
      // A unit is addressed by its key, so a rename passes its own key as `exceptId`.
      return (await tx.unit.findFirst({ where: { ...sameName, ...(exceptId ? { key: { not: exceptId } } : {}) }, orderBy: { key: 'asc' }, select: { key: true } }))?.key ?? null;
    }
  }
}

/**
 * The one name check for every way a catalog item gets a name (create and rename): a name another item of
 * the same kind and scope has, in any case and retired or not, is a 409 `name_taken` carrying that item in
 * its normal response shape, under `kind` (`category`, `option_value`…). `exceptId` is the item being
 * renamed (a unit's key), which may change its own case.
 *
 * `respond` turns the id (a unit's key) of the existing item into its response. The service passes it
 * because only it has the mapper and the includes that response needs (a material's current price, a
 * group's values), and so `names.ts` stays free of every service.
 *
 * It takes the lock the key generation takes (`lockKeys`) before reading, so two creates with the same
 * name take turns and the second one sees the first.
 */
export async function assertNameFree(
  tx: Prisma.TransactionClient,
  tenantId: string,
  kind: CatalogKind,
  name: string,
  scope: NameScope,
  respond: (idOrKey: string) => Promise<unknown>,
  exceptId?: string,
): Promise<void> {
  await lockKeys(tx, { tenantId, table: lockTable(kind, scope) });
  const existing = await findByName(tx, kind, name, scope, exceptId);
  if (existing !== null) {
    throw new ConflictException({
      code: 'name_taken',
      message: `A ${kind.replace('_', ' ')} with this name already exists`,
      [kind]: await respond(existing),
    });
  }
}

/**
 * A free key made from `name` (`silver`, then `silver_2`), for the kind's own key scope: per workspace,
 * and per group for option values. Units keep to 32 characters and never take a built-in unit's key.
 */
export async function catalogKeyFor(
  tx: Prisma.TransactionClient,
  tenantId: string,
  kind: CatalogKind,
  name: string,
  scope: NameScope,
): Promise<string> {
  const table = lockTable(kind, scope);
  const fallback = FALLBACKS[kind];
  if (kind === 'unit') {
    await lockKeys(tx, { tenantId, table });
    const base = keyFromName(name, fallback).slice(0, UNIT_KEY_LENGTH - UNIT_SUFFIX_ROOM).replace(/_+$/, '');
    const own = await tx.unit.findMany({ where: { key: { startsWith: base } }, select: { key: true } });
    return firstFreeKey(base, new Set([...own.map((row) => row.key), ...SEEDED_UNITS.map((unit) => unit.key)]));
  }
  return freeKeyFromName(tx, { tenantId, table }, name, fallback, async (base) => {
    switch (kind) {
      case 'category':
        return (await tx.category.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key);
      case 'product':
        return (await tx.product.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key);
      case 'option_group':
        return (await tx.optionGroup.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key);
      case 'option_value':
        return (
          await tx.optionValue.findMany({
            where: { groupId: (scope as { groupId: string }).groupId, key: { startsWith: base } },
            select: { key: true },
          })
        ).map((row) => row.key);
      default:
        return (await tx.material.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key);
    }
  });
}

/** An explicit `key` another item of the kind already has. */
export function keyTaken(kind: CatalogKind, key: string): ConflictException {
  return new ConflictException({
    code: 'key_taken',
    message: `A ${kind.replace('_', ' ')} with key ${key} already exists`,
  });
}
