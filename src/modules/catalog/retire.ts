import { ConflictException } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import type { CatalogKind } from './names';
import { rulesLosingLastTarget } from './option-rules';
import { materialUsage, optionGroupUsage, optionValueUsage, unitUsage } from './usage';
import type { CatalogRef } from './usage-response';

// Retiring and restoring catalog items (Catalog gaps spec, "Retire"). The rule everything here keeps:
// nothing active uses a retired item. Retiring is refused while an active item still uses the item; an
// item can't be restored, or newly picked, while it points at a retired one.

/** `?include_retired=true` on the catalog lists. */
export const includeRetiredQuerySchema = z.object({ include_retired: z.enum(['true', 'false']).optional() });

/** Whether a list query asked for retired items too. */
export const wantsRetired = (query: { include_retired?: 'true' | 'false' }): boolean => query.include_retired === 'true';

const LABELS: Record<CatalogKind, string> = {
  category: 'category',
  product: 'product',
  option_group: 'option group',
  option_value: 'option value',
  material: 'material',
  unit: 'unit',
};

const onlyActive = (refs: CatalogRef[]): CatalogRef[] => refs.filter((ref) => ref.active);

/** A 409 `in_use` with `used_by` holding only active users (counts stay counts), and any other members given. */
function inUse(kind: CatalogKind, usedBy: object, extra: object = {}): ConflictException {
  return new ConflictException({
    code: 'in_use',
    message: `This ${LABELS[kind]} is still used by active items, so it can't be retired`,
    used_by: usedBy,
    ...extra,
  });
}

/**
 * Throws 409 `in_use` when an active item still uses the one being retired. `id` is the item's id, a
 * unit's key for a unit. Retired users never block, and `used_by` lists active users only.
 */
export async function assertCanRetire(tx: Prisma.TransactionClient, kind: CatalogKind, id: string): Promise<void> {
  switch (kind) {
    case 'category': {
      const products = await tx.product.count({ where: { categoryId: id, active: true } });
      if (products > 0) throw inUse(kind, { products });
      return;
    }
    case 'product': {
      const rows = await tx.assemblyPart.findMany({
        where: { partId: id, assembly: { active: true } },
        select: { assembly: { select: { id: true, name: true, active: true } } },
      });
      const assemblies = [...new Map(rows.map((row) => [row.assembly.id, row.assembly])).values()];
      if (assemblies.length > 0) throw inUse(kind, { assemblies });
      return;
    }
    case 'option_group': {
      const used = (await optionGroupUsage(tx, [id])).get(id);
      const products = onlyActive(used?.products ?? []);
      // Retiring the group takes all its active values at once; a rule inside the group doesn't block.
      const values = await tx.optionValue.findMany({ where: { groupId: id, active: true }, select: { id: true } });
      const rules = await rulesLosingLastTarget(
        tx,
        values.map((value) => value.id),
      );
      if (products.length > 0 || rules.length > 0) throw inUse(kind, { products }, { rules });
      return;
    }
    case 'option_value': {
      const used = (await optionValueUsage(tx, [id])).get(id);
      // A default is always one of the offered values, but a default alone still blocks.
      const defaults = await tx.productOptionGroup.findMany({
        where: { defaultValueId: id, product: { active: true } },
        select: { product: { select: { id: true, name: true, active: true } } },
      });
      const products = new Map(onlyActive(used?.products ?? []).map((ref) => [ref.id, ref]));
      for (const row of defaults) products.set(row.product.id, row.product);
      // A live value whose `requires` rule has this as its last live target could never be picked again.
      const rules = await rulesLosingLastTarget(tx, [id]);
      if (products.size > 0 || rules.length > 0) {
        throw inUse(
          kind,
          {
            products: [...products.values()],
            rules: used?.rules ?? 0,
            partners: onlyActive(used?.partners ?? []),
            workflows: onlyActive(used?.workflows ?? []),
          },
          { rules },
        );
      }
      return;
    }
    case 'material': {
      const used = (await materialUsage(tx, [id])).get(id);
      const products = onlyActive(used?.products ?? []);
      const optionValues = onlyActive(used?.option_values ?? []);
      if (products.length > 0 || optionValues.length > 0) {
        throw inUse(kind, {
          products,
          option_values: optionValues,
          step_types: onlyActive(used?.step_types ?? []),
          partners: onlyActive(used?.partners ?? []),
        });
      }
      return;
    }
    case 'unit': {
      const used = (await unitUsage(tx, [id])).get(id);
      const materials = onlyActive(used?.materials ?? []);
      // Any step price or partner step price blocks, whether or not its step type is active, so those are listed as they are.
      const stepTypes = used?.step_types ?? [];
      const surcharges = used?.min_size_surcharges ?? 0;
      if (materials.length > 0 || stepTypes.length > 0 || surcharges > 0) {
        throw inUse(kind, { materials, step_types: stepTypes, min_size_surcharges: surcharges });
      }
      return;
    }
  }
}

/** An item a request points at: its kind, its id (a unit's key) and the request field that names it. */
export interface PickedItem {
  kind: CatalogKind;
  id: string;
  path: string;
}

/**
 * Throws 409 `<kind>_retired` with `path` for the first item that is retired, in the order given. An id
 * that doesn't exist, and the built-in units, are not retired: the caller reports a missing item itself.
 */
export async function assertNotRetired(tx: Prisma.TransactionClient, refs: PickedItem[]): Promise<void> {
  if (refs.length === 0) return;
  const idsOf = (kind: CatalogKind): string[] => [...new Set(refs.filter((ref) => ref.kind === kind).map((ref) => ref.id))];
  const retired = new Set<string>();
  const mark = (kind: CatalogKind, ids: string[]): void => {
    for (const id of ids) retired.add(`${kind}:${id}`);
  };
  const ids = (rows: { id: string }[]): string[] => rows.map((row) => row.id);

  const categories = idsOf('category');
  if (categories.length > 0) {
    mark('category', ids(await tx.category.findMany({ where: { id: { in: categories }, active: false }, select: { id: true } })));
  }
  const products = idsOf('product');
  if (products.length > 0) {
    mark('product', ids(await tx.product.findMany({ where: { id: { in: products }, active: false }, select: { id: true } })));
  }
  const groups = idsOf('option_group');
  if (groups.length > 0) {
    mark('option_group', ids(await tx.optionGroup.findMany({ where: { id: { in: groups }, active: false }, select: { id: true } })));
  }
  const values = idsOf('option_value');
  if (values.length > 0) {
    mark('option_value', ids(await tx.optionValue.findMany({ where: { id: { in: values }, active: false }, select: { id: true } })));
  }
  const materials = idsOf('material');
  if (materials.length > 0) {
    mark('material', ids(await tx.material.findMany({ where: { id: { in: materials }, active: false }, select: { id: true } })));
  }
  const units = idsOf('unit');
  if (units.length > 0) {
    mark('unit', (await tx.unit.findMany({ where: { key: { in: units }, active: false }, select: { key: true } })).map((row) => row.key));
  }

  const first = refs.find((ref) => retired.has(`${ref.kind}:${ref.id}`));
  if (first) {
    throw new ConflictException({
      code: `${first.kind}_retired`,
      message: `The ${LABELS[first.kind]} is retired, so it can't be used`,
      path: first.path,
    });
  }
}
