import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { pageSchema } from '../src/common/pagination/page';
import { materialResponseSchema } from '../src/modules/catalog/material-response';
import { optionGroupResponseSchema } from '../src/modules/catalog/option-response';
import { categoryResponseSchema, productResponseSchema } from '../src/modules/catalog/product-response';
import { unitResponseSchema } from '../src/modules/catalog/units';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Ref {
  id: string;
  name: string;
  active: boolean;
}
interface Item {
  id: string;
  name?: string;
}
interface MaterialBody {
  id: string;
  used_by: { products: Ref[]; option_values: Ref[]; step_types: Ref[]; partners: Ref[] };
}
interface GroupBody {
  id: string;
  used_by: { products: Ref[] };
  values: { id: string; used_by: { products: Ref[]; rules: number; partners: Ref[]; workflows: Ref[] } }[];
}
interface CategoryBody {
  id: string;
  workflow: { id: string; name: string } | null;
  used_by: { products: number; own_workflow_products: Ref[] };
}
interface UnitBody {
  key: string;
  used_by: { materials: Ref[]; step_types: Ref[]; min_size_surcharges: number } | null;
}

describe('catalog: used by', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

  const http = () => request(app.getHttpServer());

  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    const get = (path: string) => http().get(path).set('Authorization', `Bearer ${token}`);
    const create = async (path: string, body: object): Promise<Item> =>
      (await http().post(path).set('Authorization', `Bearer ${token}`).send(body).expect(201)).body as Item;
    return { tenantId: tenant.id, get, create };
  }

  const stepBlocks = (unit: string) => [
    { kind: 'per_measure', measure: 'surface_area', unit, rate: '0.5' },
    { kind: 'fixed', amount: '1' },
  ];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = moduleRef.get(PrismaService);
    tokens = moduleRef.get(AccessTokenService);
  });

  afterAll(async () => {
    await deleteTestTenants(prisma, createdTenants);
    await app.close();
  });

  it('lists who uses a material, in its GET and in its list', async () => {
    const { tenantId, get, create } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const material = await create('/catalog/materials', { name: 'Silver', priced_unit: 'g', price_source: 'manual', manual_price: '1' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Band', kind: 'custom', material_id: material.id });
    const group = await create('/catalog/option-groups', { name: 'Metal' });
    const value = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Sterling', material_id: material.id });
    await prisma.inTenant(tenantId, async (tx) => {
      const stepType = await tx.stepType.create({ data: { key: 'casting', name: 'Casting', position: 1 } });
      await tx.stepPrice.create({ data: { stepTypeId: stepType.id, materialId: material.id, failurePercent: '0', blocks: stepBlocks('cm2') } });
      const partner = await tx.partner.create({ data: { name: 'Foundry', displayName: 'Foundry', status: 'approved' } });
      await tx.partnerStepPrice.create({
        data: { partnerId: partner.id, stepTypeId: stepType.id, materialId: material.id, failurePercent: '0', blocks: stepBlocks('cm2') },
      });
    });

    const one = await get(`/catalog/materials/${material.id}`).expect(200);
    expectDocumented(materialResponseSchema, one.body);
    const { used_by } = one.body as MaterialBody;
    expect(used_by.products.map((ref) => ref.id)).toEqual([product.id]);
    expect(used_by.option_values.map((ref) => ref.id)).toEqual([value.id]);
    expect(used_by.step_types.map((ref) => ref.name)).toEqual(['Casting']);
    expect(used_by.partners.map((ref) => ref.name)).toEqual(['Foundry']);
    expect(used_by.step_types[0].active).toBe(true);

    const listed = await get('/catalog/materials').expect(200);
    expectDocumented(pageSchema(materialResponseSchema), listed.body);
    const row = (listed.body as { data: MaterialBody[] }).data.find((entry) => entry.id === material.id);
    expect(row?.used_by).toEqual(used_by);
  });

  it('lists what uses an option value, with its rules counted', async () => {
    const { tenantId, get, create } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Band', kind: 'custom' });
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const polished = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Polished' });
    const matte = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Matte' });
    await prisma.inTenant(tenantId, async (tx) => {
      await tx.productOptionGroup.create({ data: { productId: product.id, groupId: group.id, required: false, position: 0 } });
      await tx.productOptionValue.create({ data: { productId: product.id, valueId: polished.id } });
      const rule = await tx.optionRule.create({ data: { kind: 'excludes', valueId: polished.id } });
      await tx.optionRuleTarget.create({ data: { ruleId: rule.id, valueId: matte.id } });
      const partner = await tx.partner.create({ data: { name: 'Polisher', displayName: 'Polisher', status: 'suspended' } });
      await tx.partnerOffering.create({ data: { partnerId: partner.id, optionValueId: polished.id } });
    });

    const groups = await get('/catalog/option-groups').expect(200);
    expectDocumented(z.strictObject({ data: z.array(optionGroupResponseSchema) }), groups.body);
    const body = (groups.body as { data: GroupBody[] }).data.find((entry) => entry.id === group.id);
    expect(body?.used_by.products.map((ref) => ref.id)).toEqual([product.id]);
    const polishedUse = body?.values.find((entry) => entry.id === polished.id)?.used_by;
    expect(polishedUse?.products).toHaveLength(1);
    expect(polishedUse?.rules).toBe(1);
    // A suspended partner still counts, shown as not active.
    expect(polishedUse?.partners.map((ref) => ref.active)).toEqual([false]);
    expect(polishedUse?.workflows).toEqual([]);
    // The value a rule targets counts that rule too.
    expect(body?.values.find((entry) => entry.id === matte.id)?.used_by.rules).toBe(1);
  });

  it('counts a workflow only through its current version', async () => {
    const { tenantId, get, create } = await freshTenant();
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const value = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Polished' });
    await prisma.inTenant(tenantId, async (tx) => {
      const stepType = await tx.stepType.create({ data: { key: 'polish', name: 'Polish', position: 1 } });
      const workflow = await tx.workflow.create({ data: { key: 'standard', name: 'Standard' } });
      const step = (versionId: string) => ({
        versionId,
        position: 1,
        key: 'polish',
        name: 'Polish',
        stepTypeId: stepType.id,
        priced: true,
        config: {},
      });
      const old = await tx.workflowVersion.create({ data: { workflowId: workflow.id, number: 1 } });
      const oldStep = await tx.workflowStep.create({ data: step(old.id) });
      await tx.workflowStepOption.create({ data: { stepId: oldStep.id, optionValueId: value.id } });
      // The current version's step doesn't run on the value.
      const current = await tx.workflowVersion.create({ data: { workflowId: workflow.id, number: 2 } });
      await tx.workflowStep.create({ data: step(current.id) });
    });
    const before = (await get('/catalog/option-groups').expect(200)).body as { data: GroupBody[] };
    expect(before.data[0].values[0].used_by.workflows).toEqual([]);

    await prisma.inTenant(tenantId, async (tx) => {
      const version = await tx.workflowVersion.findFirstOrThrow({ where: { number: 2 } });
      const step = await tx.workflowStep.findFirstOrThrow({ where: { versionId: version.id } });
      await tx.workflowStepOption.create({ data: { stepId: step.id, optionValueId: value.id } });
    });
    const after = (await get('/catalog/option-groups').expect(200)).body as { data: GroupBody[] };
    expect(after.data[0].values[0].used_by.workflows.map((ref) => ref.name)).toEqual(['Standard']);
  });

  it('answers a category with its product count and its workflow', async () => {
    const { tenantId, get, create } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    await create('/catalog/products', { category_id: category.id, name: 'Band', kind: 'custom' });
    await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom' });
    const bare = (await get('/catalog/categories').expect(200)).body as { data: CategoryBody[] };
    expect(bare.data[0].used_by.products).toBe(2);
    expect(bare.data[0].workflow).toBeNull();

    const workflow = await prisma.inTenant(tenantId, async (tx) => {
      const created = await tx.workflow.create({ data: { key: 'standard', name: 'Standard' } });
      await tx.category.update({ where: { id: category.id }, data: { workflowId: created.id } });
      return created;
    });
    const listed = await get('/catalog/categories').expect(200);
    expectDocumented(z.strictObject({ data: z.array(categoryResponseSchema) }), listed.body);
    expect((listed.body as { data: CategoryBody[] }).data[0].workflow).toEqual({ id: workflow.id, name: 'Standard' });
  });

  it("names a category's products with their own workflow, and a private product's customer", async () => {
    const { tenantId, get, create } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const customer = await create('/customers', { name: 'Luna Jewels' });
    const band = await create('/catalog/products', { category_id: category.id, name: 'Band', kind: 'custom' });
    const signet = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom', customer_id: customer.id });
    await prisma.inTenant(tenantId, async (tx) => {
      const own = await tx.workflow.create({ data: { key: 'own', name: 'Own' } });
      await tx.product.update({ where: { id: signet.id }, data: { workflowId: own.id, active: false } });
    });

    // A retired product with its own workflow is still listed, marked as not active.
    const listed = await get('/catalog/categories').expect(200);
    expectDocumented(z.strictObject({ data: z.array(categoryResponseSchema) }), listed.body);
    const used = (listed.body as { data: CategoryBody[] }).data[0].used_by;
    expect(used).toEqual({ products: 2, own_workflow_products: [{ id: signet.id, name: 'Signet', active: false }] });

    const own = await get(`/catalog/products/${signet.id}`).expect(200);
    expectDocumented(productResponseSchema, own.body);
    expect(own.body).toMatchObject({ own_workflow: true, customer_id: customer.id, customer: { id: customer.id, name: 'Luna Jewels' } });
    expect((await get(`/catalog/products/${band.id}`).expect(200)).body).toMatchObject({ own_workflow: false, customer: null });
  });

  it('answers a unit with its materials and step types, and null for a built-in', async () => {
    const { tenantId, get, create } = await freshTenant();
    await create('/catalog/units', { name: 'Pennyweight', key: 'dwt', dimension: 'mass', factor: '1.55517384' });
    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });
    await create('/catalog/materials', { name: 'Gold', priced_unit: 'dwt', price_source: 'manual', manual_price: '1' });
    await prisma.inTenant(tenantId, async (tx) => {
      const stepType = await tx.stepType.create({ data: { key: 'weighing', name: 'Weighing', position: 1 } });
      await tx.stepPrice.create({ data: { stepTypeId: stepType.id, failurePercent: '0', blocks: stepBlocks('grain') } });
    });

    const listed = await get('/catalog/units').expect(200);
    expectDocumented(z.strictObject({ data: z.array(unitResponseSchema) }), listed.body);
    const units = (listed.body as { data: UnitBody[] }).data;
    expect(units.find((unit) => unit.key === 'g')?.used_by).toBeNull();
    const pennyweight = units.find((unit) => unit.key === 'dwt')?.used_by;
    expect(pennyweight?.materials.map((ref) => ref.name)).toEqual(['Gold']);
    expect(pennyweight?.step_types).toEqual([]);
    expect(pennyweight?.min_size_surcharges).toBe(0);
    const grain = units.find((unit) => unit.key === 'grain')?.used_by;
    expect(grain?.materials).toEqual([]);
    expect(grain?.step_types.map((ref) => ref.name)).toEqual(['Weighing']);
  });
});
