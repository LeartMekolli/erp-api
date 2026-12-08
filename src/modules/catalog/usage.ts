import type { Prisma } from '../../generated/prisma/client';
import { unitsInBlocks } from '../pricing/blocks';
import type { Block } from '../pricing/blocks';
import type {
  CatalogRef,
  CategoryUsage,
  MaterialUsage,
  OptionGroupUsage,
  OptionValueUsage,
  UnitUsage,
} from './usage-response';

// Who uses a catalog item (Catalog gaps spec, "Used by"). Each function runs a fixed number of queries,
// one per relation, for every id it is given, and answers an entry for every id. Retired users count.

export const emptyMaterialUsage = (): MaterialUsage => ({ products: [], option_values: [], step_types: [], partners: [] });
export const emptyOptionGroupUsage = (): OptionGroupUsage => ({ products: [] });
export const emptyOptionValueUsage = (): OptionValueUsage => ({ products: [], rules: 0, partners: [], workflows: [] });
export const emptyCategoryUsage = (): CategoryUsage => ({ products: 0, own_workflow_products: [] });
export const emptyUnitUsage = (): UnitUsage => ({ materials: [], step_types: [], min_size_surcharges: 0 });

/** A partner is active unless it is suspended: the schema's statuses are setting_up, approved and suspended. */
const partnerActive = (status: string): boolean => status !== 'suspended';

/** Adds `ref` to the list under `key` unless that id is already there (a step type with several prices shows once). */
function addRef(lists: Map<string, CatalogRef[]>, key: string, ref: CatalogRef): void {
  const list = lists.get(key);
  if (!list) {
    lists.set(key, [ref]);
  } else if (!list.some((entry) => entry.id === ref.id)) {
    list.push(ref);
  }
}

/** By name, then id, so the order is the same on every call. */
function sorted(lists: Map<string, CatalogRef[]>, key: string): CatalogRef[] {
  return [...(lists.get(key) ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

type Active = { id: string; name: string; active: boolean };
const refOf = (row: Active): CatalogRef => ({ id: row.id, name: row.name, active: row.active });

/** Products that fix a material, option values that select it, step types and partners with a price for it. */
export async function materialUsage(tx: Prisma.TransactionClient, ids: string[]): Promise<Map<string, MaterialUsage>> {
  const usage = new Map<string, MaterialUsage>(ids.map((id) => [id, emptyMaterialUsage()]));
  if (ids.length === 0) {
    return usage;
  }
  const products = new Map<string, CatalogRef[]>();
  const values = new Map<string, CatalogRef[]>();
  const stepTypes = new Map<string, CatalogRef[]>();
  const partners = new Map<string, CatalogRef[]>();

  for (const row of await tx.product.findMany({
    where: { materialId: { in: ids } },
    select: { id: true, name: true, active: true, materialId: true },
  })) {
    if (row.materialId) addRef(products, row.materialId, refOf(row));
  }
  for (const row of await tx.optionValue.findMany({
    where: { materialId: { in: ids } },
    select: { id: true, name: true, active: true, materialId: true },
  })) {
    if (row.materialId) addRef(values, row.materialId, refOf(row));
  }
  for (const row of await tx.stepPrice.findMany({
    where: { materialId: { in: ids } },
    select: { materialId: true, stepType: { select: { id: true, name: true, active: true } } },
  })) {
    if (row.materialId) addRef(stepTypes, row.materialId, refOf(row.stepType));
  }
  for (const row of await tx.partnerStepPrice.findMany({
    where: { materialId: { in: ids } },
    select: { materialId: true, partner: { select: { id: true, name: true, status: true } } },
  })) {
    if (row.materialId) {
      addRef(partners, row.materialId, { id: row.partner.id, name: row.partner.name, active: partnerActive(row.partner.status) });
    }
  }

  for (const id of ids) {
    usage.set(id, {
      products: sorted(products, id),
      option_values: sorted(values, id),
      step_types: sorted(stepTypes, id),
      partners: sorted(partners, id),
    });
  }
  return usage;
}

/** Products that use each option group. */
export async function optionGroupUsage(tx: Prisma.TransactionClient, ids: string[]): Promise<Map<string, OptionGroupUsage>> {
  const usage = new Map<string, OptionGroupUsage>(ids.map((id) => [id, emptyOptionGroupUsage()]));
  if (ids.length === 0) {
    return usage;
  }
  const products = new Map<string, CatalogRef[]>();
  for (const row of await tx.productOptionGroup.findMany({
    where: { groupId: { in: ids } },
    select: { groupId: true, product: { select: { id: true, name: true, active: true } } },
  })) {
    addRef(products, row.groupId, refOf(row.product));
  }
  for (const id of ids) {
    usage.set(id, { products: sorted(products, id) });
  }
  return usage;
}

/**
 * Products offering each option value, the rules naming it (as the rule's value or as a target, each rule
 * once), partners offering it, and workflows whose current version (the highest number) has a step that runs on it.
 */
export async function optionValueUsage(tx: Prisma.TransactionClient, ids: string[]): Promise<Map<string, OptionValueUsage>> {
  const usage = new Map<string, OptionValueUsage>(ids.map((id) => [id, emptyOptionValueUsage()]));
  if (ids.length === 0) {
    return usage;
  }
  const products = new Map<string, CatalogRef[]>();
  const partners = new Map<string, CatalogRef[]>();
  const workflows = new Map<string, CatalogRef[]>();
  const rules = new Map<string, Set<string>>();

  for (const row of await tx.productOptionValue.findMany({
    where: { valueId: { in: ids } },
    select: { valueId: true, product: { select: { id: true, name: true, active: true } } },
  })) {
    addRef(products, row.valueId, refOf(row.product));
  }
  for (const row of await tx.partnerOffering.findMany({
    where: { optionValueId: { in: ids } },
    select: { optionValueId: true, partner: { select: { id: true, name: true, status: true } } },
  })) {
    addRef(partners, row.optionValueId, { id: row.partner.id, name: row.partner.name, active: partnerActive(row.partner.status) });
  }
  const countRule = (valueId: string, ruleId: string): void => {
    const set = rules.get(valueId);
    if (set) set.add(ruleId);
    else rules.set(valueId, new Set([ruleId]));
  };
  for (const row of await tx.optionRule.findMany({ where: { valueId: { in: ids } }, select: { id: true, valueId: true } })) {
    countRule(row.valueId, row.id);
  }
  for (const row of await tx.optionRuleTarget.findMany({ where: { valueId: { in: ids } }, select: { ruleId: true, valueId: true } })) {
    countRule(row.valueId, row.ruleId);
  }

  // Each workflow's current version is its highest number; only steps of those versions count.
  const current = await tx.workflow.findMany({
    select: { id: true, name: true, versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true } } },
  });
  const workflowOfVersion = new Map<string, { id: string; name: string }>();
  for (const workflow of current) {
    const version = workflow.versions[0];
    if (version) workflowOfVersion.set(version.id, { id: workflow.id, name: workflow.name });
  }
  if (workflowOfVersion.size > 0) {
    for (const row of await tx.workflowStepOption.findMany({
      where: { optionValueId: { in: ids }, step: { versionId: { in: [...workflowOfVersion.keys()] } } },
      select: { optionValueId: true, step: { select: { versionId: true } } },
    })) {
      const workflow = workflowOfVersion.get(row.step.versionId);
      // A workflow has no active flag, so it is always listed as active.
      if (workflow) addRef(workflows, row.optionValueId, { id: workflow.id, name: workflow.name, active: true });
    }
  }

  for (const id of ids) {
    usage.set(id, {
      products: sorted(products, id),
      rules: rules.get(id)?.size ?? 0,
      partners: sorted(partners, id),
      workflows: sorted(workflows, id),
    });
  }
  return usage;
}

/**
 * How many products each category has, retired ones included, and which of them have a workflow of their
 * own (so changing the category's workflow can say whom it doesn't reach).
 */
export async function categoryUsage(tx: Prisma.TransactionClient, ids: string[]): Promise<Map<string, CategoryUsage>> {
  const usage = new Map<string, CategoryUsage>(ids.map((id) => [id, emptyCategoryUsage()]));
  if (ids.length === 0) {
    return usage;
  }
  const counts = await tx.product.groupBy({ by: ['categoryId'], where: { categoryId: { in: ids } }, _count: { _all: true } });
  const own = await tx.product.findMany({
    where: { categoryId: { in: ids }, workflowId: { not: null } },
    select: { id: true, name: true, active: true, categoryId: true },
  });
  const ownLists = new Map<string, CatalogRef[]>();
  for (const product of own) addRef(ownLists, product.categoryId, refOf(product));
  const countOf = new Map(counts.map((row) => [row.categoryId, row._count._all]));
  for (const id of ids) {
    usage.set(id, { products: countOf.get(id) ?? 0, own_workflow_products: sorted(ownLists, id) });
  }
  return usage;
}

/**
 * Materials priced in each unit (by key), step types with a step price or a partner step price whose
 * blocks use it, and how many minimum-size surcharges name it. The blocks are read once for the workspace and walked with `unitsInBlocks`.
 */
export async function unitUsage(tx: Prisma.TransactionClient, keys: string[]): Promise<Map<string, UnitUsage>> {
  const usage = new Map<string, UnitUsage>(keys.map((key) => [key, emptyUnitUsage()]));
  if (keys.length === 0) {
    return usage;
  }
  const wanted = new Set(keys);
  const materials = new Map<string, CatalogRef[]>();
  const stepTypes = new Map<string, CatalogRef[]>();

  for (const row of await tx.material.findMany({
    where: { pricedUnit: { in: keys } },
    select: { id: true, name: true, active: true, pricedUnit: true },
  })) {
    addRef(materials, row.pricedUnit, refOf(row));
  }
  const prices = [
    ...(await tx.stepPrice.findMany({ select: { blocks: true, stepType: { select: { id: true, name: true, active: true } } } })),
    ...(await tx.partnerStepPrice.findMany({ select: { blocks: true, stepType: { select: { id: true, name: true, active: true } } } })),
  ];
  for (const price of prices) {
    for (const unit of unitsInBlocks(price.blocks as unknown as Block[])) {
      if (wanted.has(unit)) addRef(stepTypes, unit, refOf(price.stepType));
    }
  }

  const surcharges = new Map<string, number>(
    (await tx.minSizeSurcharge.groupBy({ by: ['unit'], where: { unit: { in: keys } }, _count: { _all: true } })).map((row) => [row.unit, row._count._all]),
  );

  for (const key of keys) {
    usage.set(key, { materials: sorted(materials, key), step_types: sorted(stepTypes, key), min_size_surcharges: surcharges.get(key) ?? 0 });
  }
  return usage;
}
