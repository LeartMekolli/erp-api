import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { categoryResponseSchema } from '../src/modules/catalog/product-response';
import { optionGroupResponseSchema } from '../src/modules/catalog/option-response';
import { unitResponseSchema } from '../src/modules/catalog/units';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { measuredDesign } from './catalog-fixtures';
import { measureMissingResponseSchema, unitInUseResponseSchema } from '../src/modules/catalog/conflict-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Item {
  id: string;
  key: string;
  name: string;
}
interface Refusal {
  code: string;
  products?: { id: string; name: string }[];
  used_by?: { materials: { id: string }[]; step_types: { id: string }[]; min_size_surcharges: number };
}

describe('catalog: edits for categories, option groups and units', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

  const http = () => request(app.getHttpServer());

  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const member = await createTestUser(prisma, tenant.id, { roles: ['member'] });
    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    const memberToken = (await tokens.issueForUser(tenant.id, member.id)).accessToken;
    const as = {
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
    };
    const create = async (path: string, body: object): Promise<Item> => (await as.post(path, body).expect(201)).body as Item;
    return { tenantId: tenant.id, userId: owner.id, memberToken, ...as, create };
  }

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

  it('renames a category and an option group', async () => {
    const { tenantId, create, patch } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const group = await create('/catalog/option-groups', { name: 'Finish' });

    const renamedCategory = await patch(`/catalog/categories/${category.id}`, { name: 'Bands' }).expect(200);
    expectDocumented(categoryResponseSchema, renamedCategory.body);
    expect(renamedCategory.body).toMatchObject({ id: category.id, key: category.key, name: 'Bands' });

    const renamedGroup = await patch(`/catalog/option-groups/${group.id}`, { name: 'Surface' }).expect(200);
    expectDocumented(optionGroupResponseSchema, renamedGroup.body);
    expect(renamedGroup.body).toMatchObject({ id: group.id, key: group.key, name: 'Surface' });

    const audited = await prisma.inTenant(tenantId, (tx) =>
      tx.auditEntry.findMany({ where: { action: { in: ['category.changed', 'option_group.changed'] } } }),
    );
    expect(audited.map((entry) => entry.action).sort()).toEqual(['category.changed', 'option_group.changed']);
  });

  it('refuses a name another category or group has, and answers 404 and 400', async () => {
    const { create, patch } = await freshTenant();
    const rings = await create('/catalog/categories', { name: 'Rings' });
    await create('/catalog/categories', { name: 'Bands' });
    const finish = await create('/catalog/option-groups', { name: 'Finish' });
    await create('/catalog/option-groups', { name: 'Surface' });

    const category = await patch(`/catalog/categories/${rings.id}`, { name: 'bands' }).expect(409);
    expect(category.body).toMatchObject({ code: 'name_taken' });
    const group = await patch(`/catalog/option-groups/${finish.id}`, { name: 'surface' }).expect(409);
    expect(group.body).toMatchObject({ code: 'name_taken' });
    // Its own name in another case is fine.
    await patch(`/catalog/categories/${rings.id}`, { name: 'RINGS' }).expect(200);

    await patch('/catalog/categories/019e0000-0000-7000-8000-000000000000', { name: 'X' }).expect(404);
    await patch('/catalog/option-groups/019e0000-0000-7000-8000-000000000000', { name: 'X' }).expect(404);
    await patch(`/catalog/categories/${rings.id}`, { key: 'other' }).expect(400);
    await patch(`/catalog/option-groups/${finish.id}`, { key: 'other' }).expect(400);
  });

  it('adds a required measure only when ready-made files have it', async () => {
    const { tenantId, userId, create, patch, put } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'ready_made' });
    const design = await measuredDesign(prisma, tenantId, userId, { measures: [['volume', '1000', 'mm3']] });
    await put(`/catalog/products/${product.id}/design-file`, { file_version_id: design.versionId }).expect(200);

    const refused = await patch(`/catalog/categories/${category.id}`, { required_measures: ['bounding_box_x'] }).expect(409);
    expect((refused.body as Refusal).code).toBe('measure_missing');
    expect((refused.body as Refusal).products).toEqual([{ id: product.id, name: 'Signet' }]);
    expectDocumented(measureMissingResponseSchema, refused.body);

    // A measure the file has is fine, and removing one always works.
    await patch(`/catalog/categories/${category.id}`, { required_measures: ['volume'] }).expect(200);
    const removed = await patch(`/catalog/categories/${category.id}`, { required_measures: [] }).expect(200);
    expect(removed.body).toMatchObject({ required_measures: [] });

    // A retired product no longer holds the category back.
    await prisma.inTenant(tenantId, (tx) => tx.product.update({ where: { id: product.id }, data: { active: false } }));
    await patch(`/catalog/categories/${category.id}`, { required_measures: ['bounding_box_x'] }).expect(200);
  });

  it('edits a workspace unit', async () => {
    const { create, patch } = await freshTenant();
    await create('/catalog/units', { name: 'Pennyweight', key: 'dwt', dimension: 'mass', factor: '1.55517384' });

    const renamed = await patch('/catalog/units/dwt', { name: 'Penny weight' }).expect(200);
    expectDocumented(unitResponseSchema, renamed.body);
    expect(renamed.body).toMatchObject({ key: 'dwt', name: 'Penny weight', factor: '1.55517384' });

    const unused = await patch('/catalog/units/dwt', { factor: '1.6' }).expect(200);
    expect(unused.body).toMatchObject({ factor: '1.6' });

    const material = await create('/catalog/materials', { name: 'Gold', priced_unit: 'dwt', price_source: 'manual', manual_price: '1' });
    const refused = await patch('/catalog/units/dwt', { factor: '1.7' }).expect(409);
    expect((refused.body as Refusal).code).toBe('unit_in_use');
    expect((refused.body as Refusal).used_by?.materials[0].id).toBe(material.id);
    expectDocumented(unitInUseResponseSchema, refused.body);
    // Writing the same factor changes nothing, and a rename is still fine while the unit is used.
    await patch('/catalog/units/dwt', { factor: '1.60' }).expect(200);
    await patch('/catalog/units/dwt', { name: 'Pennyweight' }).expect(200);

    const builtIn = await patch('/catalog/units/g', { factor: '2' }).expect(409);
    expect((builtIn.body as Refusal).code).toBe('unit_seeded');
    await patch('/catalog/units/nope', { name: 'Nope' }).expect(404);
    await patch('/catalog/units/dwt', { dimension: 'volume' }).expect(400);
    await patch('/catalog/units/dwt', { factor: '0' }).expect(400);
  });

  it('retires and restores a category, an option group and a unit', async () => {
    const { tenantId, create, patch } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    await create('/catalog/units', { name: 'Pennyweight', key: 'dwt', dimension: 'mass', factor: '1.55517384' });

    for (const path of [`/catalog/categories/${category.id}`, `/catalog/option-groups/${group.id}`, '/catalog/units/dwt']) {
      expect((await patch(path, { active: false }).expect(200)).body).toMatchObject({ active: false });
      expect((await patch(path, { active: true }).expect(200)).body).toMatchObject({ active: true });
    }

    const audited = await prisma.inTenant(tenantId, (tx) =>
      tx.auditEntry.findMany({ where: { action: { in: ['category.changed', 'option_group.changed', 'unit.changed'] } } }),
    );
    // One entry for each retire and each restore.
    expect(audited.map((entry) => entry.action).sort()).toEqual([
      'category.changed',
      'category.changed',
      'option_group.changed',
      'option_group.changed',
      'unit.changed',
      'unit.changed',
    ]);
  });

  it('refuses a name another unit or a built-in unit has', async () => {
    const { create, patch } = await freshTenant();
    await create('/catalog/units', { name: 'Pennyweight', key: 'dwt', dimension: 'mass', factor: '1.55517384' });
    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });

    const other = await patch('/catalog/units/dwt', { name: 'grain' }).expect(409);
    expect(other.body).toMatchObject({ code: 'name_taken', unit: { key: 'grain' } });
    const builtIn = await patch('/catalog/units/dwt', { name: 'gram' }).expect(409);
    expect(builtIn.body).toMatchObject({ code: 'name_taken', unit: { key: 'g' } });
    await patch('/catalog/units/dwt', { name: 'PENNYWEIGHT' }).expect(200);
  });

  it('refuses a factor change while a step price uses the unit', async () => {
    const { tenantId, create, patch } = await freshTenant();
    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });
    await prisma.inTenant(tenantId, async (tx) => {
      const stepType = await tx.stepType.create({ data: { key: 'weighing', name: 'Weighing', position: 1 } });
      await tx.stepPrice.create({
        data: { stepTypeId: stepType.id, failurePercent: '0', blocks: [{ kind: 'per_measure', measure: 'volume', unit: 'grain', rate: '1' }] },
      });
    });
    const refused = await patch('/catalog/units/grain', { factor: '0.07' }).expect(409);
    expect((refused.body as Refusal).code).toBe('unit_in_use');
    expect((refused.body as Refusal).used_by?.step_types).toHaveLength(1);
  });

  it('refuses a factor change while a min-size surcharge names the unit', async () => {
    const { tenantId, create, patch } = await freshTenant();
    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });
    await prisma.inTenant(tenantId, (tx) =>
      tx.minSizeSurcharge.create({ data: { measure: 'volume', below: '1', unit: 'grain', amount: '2' } }),
    );
    const refused = await patch('/catalog/units/grain', { factor: '0.07' }).expect(409);
    expect((refused.body as Refusal).code).toBe('unit_in_use');
    expect((refused.body as Refusal).used_by).toMatchObject({ materials: [], step_types: [], min_size_surcharges: 1 });
    await patch('/catalog/units/grain', { name: 'Grains' }).expect(200);
  });

  it('keeps edits to those who can write the catalog', async () => {
    const { memberToken, create } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    await http()
      .patch(`/catalog/categories/${category.id}`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ name: 'Bands' })
      .expect(403);
  });
});
