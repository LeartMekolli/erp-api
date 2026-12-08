import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import {
  categoryInUseResponseSchema,
  materialInUseResponseSchema,
  optionGroupInUseResponseSchema,
  optionValueInUseResponseSchema,
  productInUseResponseSchema,
  retiredResponseSchema,
  unitInUseRetireResponseSchema,
} from '../src/modules/catalog/conflict-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Item {
  id: string;
  key: string;
  name: string;
  active: boolean;
  used_by?: { products?: { id: string; active: boolean }[] };
}
interface Refusal {
  code: string;
  path?: string;
  used_by?: { products?: { id: string }[]; materials?: { id: string }[] };
  errors?: { path: string; code: string }[];
}

describe('catalog: retire and restore', () => {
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
    const as = {
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    };
    const create = async (path: string, body: object): Promise<Item> => (await as.post(path, body).expect(201)).body as Item;
    const ids = async (path: string): Promise<string[]> =>
      ((await as.get(path).expect(200)).body as { data: { id: string }[] }).data.map((row) => row.id);
    const silver = (name = 'Silver') =>
      create('/catalog/materials', { name, priced_unit: 'g', price_source: 'manual', manual_price: '1' });
    return { tenantId: tenant.id, ...as, create, ids, silver };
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

  it('retires and restores each kind', async () => {
    const { create, patch, get, ids, silver } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const value = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Polished' });
    const material = await silver();
    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom' });

    // The product is retired first: an active product would keep its category in use.
    await patch(`/catalog/products/${product.id}`, { active: false }).expect(200);
    expect((await get(`/catalog/products/${product.id}`).expect(200)).body).toMatchObject({ active: false });
    expect(await ids('/catalog/products')).not.toContain(product.id);
    expect(await ids('/catalog/products?include_retired=true')).toContain(product.id);

    // Categories, groups, units and materials each leave their list and come back with include_retired.
    const lists: { list: string; id: string; idField: 'id' | 'key' }[] = [
      { list: '/catalog/categories', id: category.id, idField: 'id' },
      { list: '/catalog/option-groups', id: group.id, idField: 'id' },
      { list: '/catalog/units', id: 'grain', idField: 'key' },
      { list: '/catalog/materials', id: material.id, idField: 'id' },
    ];
    for (const { list, id, idField } of lists) {
      const idsOf = async (path: string) =>
        ((await get(path).expect(200)).body as { data: Record<string, string>[] }).data.map((row) => row[idField]);
      const retired = await patch(`${list}/${id}`, { active: false }).expect(200);
      expect(retired.body).toMatchObject({ active: false });
      expect(await idsOf(list)).not.toContain(id);
      expect(await idsOf(`${list}?include_retired=true`)).toContain(id);
      expect((await patch(`${list}/${id}`, { active: true }).expect(200)).body).toMatchObject({ active: true });
      expect(await idsOf(list)).toContain(id);
    }

    // A retired value leaves its group's values, and the group's own response still shows it.
    await patch(`/catalog/option-values/${value.id}`, { active: false }).expect(200);
    const groups = (await get('/catalog/option-groups').expect(200)).body as { data: { id: string; values: { id: string }[] }[] };
    expect(groups.data.find((row) => row.id === group.id)?.values).toEqual([]);
    const withRetired = (await get('/catalog/option-groups?include_retired=true').expect(200)).body as typeof groups;
    expect(withRetired.data.find((row) => row.id === group.id)?.values.map((row) => row.id)).toEqual([value.id]);
    expect((await patch(`/catalog/option-values/${value.id}`, { active: true }).expect(200)).body).toMatchObject({ active: true });

    await patch(`/catalog/products/${product.id}`, { active: true }).expect(200);
  });

  it('audits retiring and restoring a product, an option value and a material', async () => {
    const { tenantId, create, patch, silver } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom' });
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const value = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Polished' });
    const material = await silver();

    for (const path of [`/catalog/products/${product.id}`, `/catalog/option-values/${value.id}`, `/catalog/materials/${material.id}`]) {
      await patch(path, { active: false }).expect(200);
      await patch(path, { active: true }).expect(200);
    }

    const audited = await prisma.inTenant(tenantId, (tx) =>
      tx.auditEntry.findMany({
        where: { action: { in: ['product.changed', 'option_value.changed', 'material.changed'] } },
        orderBy: { id: 'asc' },
      }),
    );
    expect(audited.map((entry) => `${entry.action}:${entry.subjectId}`).sort()).toEqual(
      [
        ['product.changed', product.id],
        ['option_value.changed', value.id],
        ['material.changed', material.id],
      ]
        .flatMap(([action, id]) => [`${action}:${id}`, `${action}:${id}`])
        .sort(),
    );
    const first = audited.find((entry) => entry.subjectId === product.id);
    expect(first).toMatchObject({ before: { active: true }, after: { active: false } });
  });

  it('refuses to retire what active items use', async () => {
    const { create, patch, put, get, silver } = await freshTenant();
    const material = await silver();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom', material_id: material.id });

    const refused = await patch(`/catalog/materials/${material.id}`, { active: false }).expect(409);
    expect((refused.body as Refusal).code).toBe('in_use');
    expect((refused.body as Refusal).used_by?.products?.[0].id).toBe(product.id);
    expectDocumented(materialInUseResponseSchema, refused.body);
    const categoryRefused = await patch(`/catalog/categories/${category.id}`, { active: false }).expect(409);
    expect((categoryRefused.body as Refusal).code).toBe('in_use');
    expectDocumented(categoryInUseResponseSchema, categoryRefused.body);

    // Review focus: what only retired items use can be retired, and used_by still lists the retired user.
    await patch(`/catalog/products/${product.id}`, { active: false }).expect(200);
    await patch(`/catalog/materials/${material.id}`, { active: false }).expect(200);
    const shown = (await get(`/catalog/materials/${material.id}`).expect(200)).body as Item;
    expect(shown.used_by?.products?.[0]).toMatchObject({ id: product.id, active: false });

    // A group offered by an active product, a value offered or defaulted by one, and a part of an active assembly.
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const value = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Polished' });
    const other = await create('/catalog/products', { category_id: category.id, name: 'Band', kind: 'ready_made' });
    await put(`/catalog/products/${other.id}/options`, {
      groups: [{ group_id: group.id, required: false, default_value_id: value.id, value_ids: [value.id] }],
    }).expect(200);
    const groupRefused = await patch(`/catalog/option-groups/${group.id}`, { active: false }).expect(409);
    expect((groupRefused.body as Refusal).code).toBe('in_use');
    expectDocumented(optionGroupInUseResponseSchema, groupRefused.body);
    const valueRefused = await patch(`/catalog/option-values/${value.id}`, { active: false }).expect(409);
    expect((valueRefused.body as Refusal).used_by?.products?.[0].id).toBe(other.id);
    expectDocumented(optionValueInUseResponseSchema, valueRefused.body);

    const assembly = await create('/catalog/products', { category_id: category.id, name: 'Set', kind: 'assembly' });
    await put(`/catalog/products/${assembly.id}/parts`, { parts: [{ product_id: other.id, quantity: 1 }] }).expect(200);
    const partRefused = await patch(`/catalog/products/${other.id}`, { active: false }).expect(409);
    expect((partRefused.body as Refusal).code).toBe('in_use');
    expectDocumented(productInUseResponseSchema, partRefused.body);
  });

  it('refuses to retire a unit that materials, step prices or surcharges use', async () => {
    const { tenantId, create, patch } = await freshTenant();
    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });
    const material = await create('/catalog/materials', { name: 'Gold', priced_unit: 'grain', price_source: 'manual', manual_price: '1' });
    const byMaterial = await patch('/catalog/units/grain', { active: false }).expect(409);
    expect(byMaterial.body).toMatchObject({ code: 'in_use', used_by: { materials: [{ id: material.id }], min_size_surcharges: 0 } });
    expectDocumented(unitInUseRetireResponseSchema, byMaterial.body);

    await patch(`/catalog/materials/${material.id}`, { active: false }).expect(200);
    await create('/catalog/units', { name: 'Pennyweight', key: 'dwt', dimension: 'mass', factor: '1.55517384' });
    await prisma.inTenant(tenantId, (tx) => tx.minSizeSurcharge.create({ data: { measure: 'volume', below: '1', unit: 'dwt', amount: '2' } }));
    const bySurcharge = await patch('/catalog/units/dwt', { active: false }).expect(409);
    expect(bySurcharge.body).toMatchObject({ code: 'in_use', used_by: { min_size_surcharges: 1 } });

    // The retired material no longer holds the first unit back.
    await patch('/catalog/units/grain', { active: false }).expect(200);
  });

  it('refuses to pick a retired item', async () => {
    const { post, create, patch, put, silver } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Open', kind: 'custom' });
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const oldCategory = await create('/catalog/categories', { name: 'Old rings' });
    const oldMaterial = await silver('Old silver');
    const step = await create('/pricing/step-types', { key: 'plating', name: 'Plating', position: 40, summary_group: 'making' });
    await create('/catalog/units', { name: 'Dram', key: 'dram', dimension: 'volume', factor: '3.69' });
    await patch(`/catalog/categories/${oldCategory.id}`, { active: false }).expect(200);
    await patch(`/catalog/materials/${oldMaterial.id}`, { active: false }).expect(200);
    await patch('/catalog/units/dram', { active: false }).expect(200);

    const refusal = (response: request.Response): Refusal => {
      expect(response.status).toBe(409);
      return response.body as Refusal;
    };
    // A product is created in, or moved to, a retired category: the path names the field.
    expect(refusal(await post('/catalog/products', { category_id: oldCategory.id, name: 'In old', kind: 'custom' }))).toMatchObject({
      code: 'category_retired',
      path: 'category_id',
    });
    expect(refusal(await patch(`/catalog/products/${product.id}`, { category_id: oldCategory.id }))).toMatchObject({
      code: 'category_retired',
      path: 'category_id',
    });
    // A product, or an option value, takes a retired material.
    expect(refusal(await patch(`/catalog/products/${product.id}`, { material_id: oldMaterial.id }))).toMatchObject({
      code: 'material_retired',
      path: 'material_id',
    });
    expect(refusal(await post(`/catalog/option-groups/${group.id}/values`, { name: 'Old metal', material_id: oldMaterial.id }))).toMatchObject({
      code: 'material_retired',
      path: 'material_id',
    });
    // A step price pricing by a retired unit is a step_price_invalid 400 with the unit_retired problem at the block.
    const stepPrice = await put(`/pricing/step-types/${step.id}/prices`, {
      failure_percent: '0',
      blocks: [{ kind: 'per_measure', measure: 'volume', unit: 'dram', rate: '1' }],
    });
    expect(stepPrice.status).toBe(400);
    expect((stepPrice.body as Refusal).code).toBe('step_price_invalid');
    expect((stepPrice.body as Refusal).errors).toEqual([{ path: 'blocks.0.unit', code: 'unit_retired', message: expect.any(String) }]);
  });

  it('refuses a retired category, material, group, value, part and unit by name and path', async () => {
    const { post, patch, put, create, silver } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const value = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Polished' });
    const part = await create('/catalog/products', { category_id: category.id, name: 'Shank', kind: 'ready_made' });
    const assembly = await create('/catalog/products', { category_id: category.id, name: 'Set', kind: 'assembly' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Open', kind: 'custom' });
    const oldCategory = await create('/catalog/categories', { name: 'Old rings' });
    const oldMaterial = await silver('Old silver');
    const oldGroup = await create('/catalog/option-groups', { name: 'Old finish' });
    const oldValue = await create(`/catalog/option-groups/${oldGroup.id}/values`, { name: 'Old polish' });
    const retiredInGroup = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Matte (old)' });
    const oldPart = await create('/catalog/products', { category_id: category.id, name: 'Old shank', kind: 'ready_made' });
    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });
    await patch(`/catalog/categories/${oldCategory.id}`, { active: false }).expect(200);
    await patch(`/catalog/materials/${oldMaterial.id}`, { active: false }).expect(200);
    await patch(`/catalog/option-values/${oldValue.id}`, { active: false }).expect(200);
    await patch(`/catalog/option-values/${retiredInGroup.id}`, { active: false }).expect(200);
    await patch(`/catalog/option-groups/${oldGroup.id}`, { active: false }).expect(200);
    await patch(`/catalog/products/${oldPart.id}`, { active: false }).expect(200);
    await patch('/catalog/units/grain', { active: false }).expect(200);

    const body = async (response: request.Response): Promise<Refusal> => {
      expect(response.status).toBe(409);
      expectDocumented(retiredResponseSchema, response.body);
      return response.body as Refusal;
    };
    expect(await body(await post('/catalog/products', { category_id: oldCategory.id, name: 'X', kind: 'custom' }))).toMatchObject({
      code: 'category_retired',
      path: 'category_id',
    });
    expect(
      await body(await post('/catalog/products', { category_id: category.id, name: 'X', kind: 'custom', material_id: oldMaterial.id })),
    ).toMatchObject({ code: 'material_retired', path: 'material_id' });
    expect(await body(await patch(`/catalog/products/${product.id}`, { category_id: oldCategory.id }))).toMatchObject({
      code: 'category_retired',
      path: 'category_id',
    });
    expect(await body(await post(`/catalog/option-groups/${group.id}/values`, { name: 'Mat', material_id: oldMaterial.id }))).toMatchObject({
      code: 'material_retired',
      path: 'material_id',
    });
    expect(await body(await patch(`/catalog/option-values/${value.id}`, { material_id: oldMaterial.id }))).toMatchObject({
      code: 'material_retired',
      path: 'material_id',
    });
    expect(
      await body(await post('/catalog/materials', { name: 'Gold', priced_unit: 'grain', price_source: 'manual', manual_price: '1' })),
    ).toMatchObject({ code: 'unit_retired', path: 'priced_unit' });
    expect(
      await body(
        await put(`/catalog/products/${product.id}/options`, {
          groups: [{ group_id: group.id, required: false, value_ids: [value.id, retiredInGroup.id] }],
        }),
      ),
    ).toMatchObject({ code: 'option_value_retired', path: 'groups.0.value_ids.1' });
    expect(
      await body(await put(`/catalog/products/${product.id}/options`, { groups: [{ group_id: oldGroup.id, required: false, value_ids: [oldValue.id] }] })),
    ).toMatchObject({ code: 'option_group_retired', path: 'groups.0.group_id' });
    expect(await body(await put(`/catalog/products/${assembly.id}/parts`, { parts: [{ product_id: part.id, quantity: 1 }, { product_id: oldPart.id, quantity: 1 }] }))).toMatchObject({
      code: 'product_retired',
      path: 'parts.1.product_id',
    });
  });

  it('answers step prices naming a retired material or unit', async () => {
    const { create, patch, put, silver } = await freshTenant();
    const step = await create('/pricing/step-types', { key: 'plating', name: 'Plating', position: 40, summary_group: 'making' });
    const material = await silver();
    await create('/catalog/units', { name: 'Dram', key: 'dram', dimension: 'volume', factor: '3.69' });
    await patch(`/catalog/materials/${material.id}`, { active: false }).expect(200);
    await patch('/catalog/units/dram', { active: false }).expect(200);

    const forMaterial = await put(`/pricing/step-types/${step.id}/prices`, {
      material_id: material.id,
      failure_percent: '0',
      blocks: [{ kind: 'fixed', amount: '1' }],
    }).expect(409);
    expect(forMaterial.body).toMatchObject({ code: 'material_retired', path: 'material_id' });
    expectDocumented(retiredResponseSchema, forMaterial.body);

    const blocks = await put(`/pricing/step-types/${step.id}/prices`, {
      failure_percent: '0',
      blocks: [{ kind: 'per_measure', measure: 'volume', unit: 'dram', rate: '1' }],
    }).expect(400);
    expect((blocks.body as Refusal).code).toBe('step_price_invalid');
    expect((blocks.body as Refusal).errors).toEqual([{ path: 'blocks.0.unit', code: 'unit_retired', message: expect.any(String) }]);

    const named = await put(`/pricing/step-types/${step.id}/prices`, {
      failure_percent: '0',
      blocks: [{ kind: 'material', source: { material_id: material.id }, basis: 'weight', loss_percent: '0' }],
    }).expect(400);
    expect((named.body as Refusal).errors?.map((error) => error.code)).toContain('material_retired');
  });

  it('refuses to restore onto retired items', async () => {
    const { create, patch, silver } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const material = await silver();
    const product = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom', material_id: material.id });
    await patch(`/catalog/products/${product.id}`, { active: false }).expect(200);
    await patch(`/catalog/categories/${category.id}`, { active: false }).expect(200);
    const byCategory = await patch(`/catalog/products/${product.id}`, { active: true }).expect(409);
    expect(byCategory.body).toMatchObject({ code: 'category_retired', path: 'category_id' });

    await patch(`/catalog/categories/${category.id}`, { active: true }).expect(200);
    await patch(`/catalog/materials/${material.id}`, { active: false }).expect(200);
    const byMaterial = await patch(`/catalog/products/${product.id}`, { active: true }).expect(409);
    expect(byMaterial.body).toMatchObject({ code: 'material_retired', path: 'material_id' });
    await patch(`/catalog/materials/${material.id}`, { active: true }).expect(200);
    await patch(`/catalog/products/${product.id}`, { active: true }).expect(200);

    // A value can't come back onto a retired group or material, a material not onto a retired unit.
    const group = await create('/catalog/option-groups', { name: 'Finish' });
    const value = await create(`/catalog/option-groups/${group.id}/values`, { name: 'Polished' });
    await patch(`/catalog/option-values/${value.id}`, { active: false }).expect(200);
    await patch(`/catalog/option-groups/${group.id}`, { active: false }).expect(200);
    const byGroup = await patch(`/catalog/option-values/${value.id}`, { active: true }).expect(409);
    expect(byGroup.body).toMatchObject({ code: 'option_group_retired' });

    await create('/catalog/units', { name: 'Grain', key: 'grain', dimension: 'mass', factor: '0.0648' });
    const gold = await create('/catalog/materials', { name: 'Gold', priced_unit: 'grain', price_source: 'manual', manual_price: '1' });
    await patch(`/catalog/materials/${gold.id}`, { active: false }).expect(200);
    await patch('/catalog/units/grain', { active: false }).expect(200);
    const byUnit = await patch(`/catalog/materials/${gold.id}`, { active: true }).expect(409);
    expect(byUnit.body).toMatchObject({ code: 'unit_retired', path: 'priced_unit' });
  });

  it('keeps built-in units from being retired', async () => {
    const { patch, get } = await freshTenant();
    const refused = await patch('/catalog/units/g', { active: false }).expect(409);
    expect((refused.body as Refusal).code).toBe('unit_seeded');
    const units = (await get('/catalog/units').expect(200)).body as { data: { key: string; active: boolean }[] };
    expect(units.data.find((unit) => unit.key === 'g')).toMatchObject({ active: true });
  });

  it('ignores include_retired when a customer is given', async () => {
    const { create, patch, ids } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const product = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom', published: true });
    const customer = await create('/customers', { name: 'Luna Jewels' });
    expect(await ids(`/catalog/products?customer_id=${customer.id}`)).toContain(product.id);
    await patch(`/catalog/products/${product.id}`, { active: false }).expect(200);
    expect(await ids(`/catalog/products?customer_id=${customer.id}&include_retired=true`)).not.toContain(product.id);
  });
});
