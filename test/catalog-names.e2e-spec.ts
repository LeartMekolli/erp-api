import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import {
  categoryNameTakenResponseSchema,
  materialNameTakenResponseSchema,
  optionGroupNameTakenResponseSchema,
  optionValueNameTakenResponseSchema,
  productNameTakenResponseSchema,
  unitNameTakenResponseSchema,
} from '../src/modules/catalog/conflict-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Item {
  id: string;
  key: string;
  name?: string;
}

describe('catalog: names and keys', () => {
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
    };
    const create = async (path: string, body: object): Promise<Item> => (await as.post(path, body).expect(201)).body as Item;
    const category = (name: string, key?: string) => create('/catalog/categories', { name, key });
    const group = (name: string, key?: string) => create('/catalog/option-groups', { name, key });
    const value = (groupId: string, name: string, key?: string) =>
      create(`/catalog/option-groups/${groupId}/values`, { name, key });
    const material = (name: string, key?: string) =>
      create('/catalog/materials', { name, key, priced_unit: 'g', price_source: 'manual', manual_price: '1' });
    const unit = (name: string, key?: string) => create('/catalog/units', { name, key, dimension: 'mass', factor: '2' });
    const product = (categoryId: string, name: string, extra: object = {}) =>
      create('/catalog/products', { category_id: categoryId, name, kind: 'custom', ...extra });
    const customer = async (name: string) => ((await as.post('/customers', { name }).expect(201)).body as { id: string }).id;
    return { tenantId: tenant.id, ...as, create, category, group, value, material, unit, product, customer };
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

  it('creates each kind without a key, made from the name', async () => {
    const t = await freshTenant();

    const category = await t.category('Silver 925');
    const group = await t.group('Silver 925');
    expect(category.key).toBe('silver_925');
    expect(group.key).toBe('silver_925');
    expect((await t.value(group.id, 'Silver 925')).key).toBe('silver_925');
    expect((await t.product(category.id, 'Silver 925')).key).toBe('silver_925');
    expect((await t.material('Silver 925')).key).toBe('silver_925');
    expect((await t.unit('Silver 925')).key).toBe('silver_925');

    // Taken keys are numbered, whatever name they came with; a unit's key stays within 32 characters.
    expect((await t.material('Sterling', 'sterling')).key).toBe('sterling');
    expect((await t.material('Sterling 2')).key).toBe('sterling_2');
    expect((await t.material('Sterling!')).key).toBe('sterling_3');
    const long = await t.unit('A unit with a very long name that goes on and on');
    expect(long.key.length).toBeLessThanOrEqual(32);
    expect((await t.unit('A unit with a very long name that goes on and on!')).key).toMatch(/_2$/);
  });

  it('numbers a generated key past one that was given explicitly', async () => {
    const t = await freshTenant();
    await t.material('Sterling', 'silver_925');
    expect((await t.material('Silver 925')).key).toBe('silver_925_2');
  });

  it('never gives a unit the key of a built-in one', async () => {
    const t = await freshTenant();
    // The name "Mm" would make the key `mm`, which a built-in unit has.
    expect((await t.unit('Mm')).key).toBe('mm_2');
  });

  it('refuses a name in use, in any case, with the existing item', async () => {
    const t = await freshTenant();

    const category = await t.category('Rings');
    const refused = await t.post('/catalog/categories', { name: 'rings' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'name_taken', category: { id: category.id, name: 'Rings', active: true } });
    expectDocumented(categoryNameTakenResponseSchema, refused.body);

    const group = await t.group('Finish');
    const value = await t.value(group.id, 'Polished');
    const groupRefused = await t.post('/catalog/option-groups', { name: 'FINISH' }).expect(409);
    expect(groupRefused.body).toMatchObject({
      code: 'name_taken',
      option_group: { id: group.id, values: [expect.objectContaining({ id: value.id })] },
    });
    expectDocumented(optionGroupNameTakenResponseSchema, groupRefused.body);

    const material = await t.material('Silver');
    const materialRefused = await t.post('/catalog/materials', {
      name: 'SILVER',
      priced_unit: 'g',
      price_source: 'manual',
      manual_price: '2',
    });
    expect(materialRefused.status).toBe(409);
    expect(materialRefused.body).toMatchObject({ code: 'name_taken', material: { id: material.id, current_price: { unit_price: '1' } } });
    expectDocumented(materialNameTakenResponseSchema, materialRefused.body);

    // A built-in unit's name counts too, and the answer is that unit.
    const builtIn = await t.post('/catalog/units', { name: 'gram', dimension: 'mass', factor: '3' }).expect(409);
    expect(builtIn.body).toMatchObject({ code: 'name_taken', unit: { key: 'g', name: 'Gram', seeded: true, active: true } });
    expectDocumented(unitNameTakenResponseSchema, builtIn.body);

    const own = await t.unit('Pennyweight');
    const ownRefused = await t.post('/catalog/units', { name: 'pennyweight', dimension: 'mass', factor: '3' }).expect(409);
    expect(ownRefused.body).toMatchObject({ code: 'name_taken', unit: { key: own.key, seeded: false } });
    expectDocumented(unitNameTakenResponseSchema, ownRefused.body);
  });

  it('counts a retired item as taking its name', async () => {
    const t = await freshTenant();
    const category = await t.category('Rings');
    await t.patch(`/catalog/categories/${category.id}`, { active: false }).expect(200);
    const refused = await t.post('/catalog/categories', { name: 'Rings' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'name_taken', category: { id: category.id, active: false } });
  });

  it('scopes product names to the shared catalog or one customer', async () => {
    const t = await freshTenant();
    const category = await t.category('Rings');
    const a = await t.customer('Luna Jewels');
    const b = await t.customer('Sol Rings');

    const shared = await t.product(category.id, 'Ring');
    await t.product(category.id, 'Ring', { customer_id: a });
    const bsRing = await t.product(category.id, 'Ring', { customer_id: b });

    const refused = await t.post('/catalog/products', { category_id: category.id, name: 'RING', kind: 'custom' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'name_taken', product: { id: shared.id, customer_id: null } });
    expectDocumented(productNameTakenResponseSchema, refused.body);
    await t.post('/catalog/products', { category_id: category.id, name: 'ring', kind: 'custom', customer_id: a }).expect(409);

    // Moving into a scope that has the name is refused; the shared one is just as taken.
    const moved = await t.patch(`/catalog/products/${bsRing.id}`, { customer_id: a }).expect(409);
    expect(moved.body).toMatchObject({ code: 'name_taken', product: { customer_id: a } });
    await t.patch(`/catalog/products/${bsRing.id}`, { customer_id: null }).expect(409);

    // A free name in the target scope moves, and a rename into a taken name is refused.
    const other = await t.product(category.id, 'Band', { customer_id: b });
    await t.patch(`/catalog/products/${other.id}`, { name: 'Ring' }).expect(409);
    await t.patch(`/catalog/products/${other.id}`, { customer_id: a }).expect(200);
  });

  it('scopes option value names to the group', async () => {
    const t = await freshTenant();
    const finish = await t.group('Finish');
    const surface = await t.group('Surface');

    const first = await t.value(finish.id, 'Polished');
    await t.value(surface.id, 'Polished');
    const refused = await t.post(`/catalog/option-groups/${finish.id}/values`, { name: 'polished' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'name_taken', option_value: { id: first.id, group_id: finish.id } });
    expectDocumented(optionValueNameTakenResponseSchema, refused.body);

    // The same rule on a rename.
    const matte = await t.value(finish.id, 'Matte');
    const renamed = await t.patch(`/catalog/option-values/${matte.id}`, { name: 'POLISHED' }).expect(409);
    expect(renamed.body).toMatchObject({ code: 'name_taken', option_value: { id: first.id } });
  });

  it('renames to its own name in another case', async () => {
    const t = await freshTenant();
    const material = await t.material('silver');
    const renamed = await t.patch(`/catalog/materials/${material.id}`, { name: 'Silver' }).expect(200);
    expect(renamed.body).toMatchObject({ id: material.id, name: 'Silver' });

    const brass = await t.material('Brass');
    const refused = await t.patch(`/catalog/materials/${brass.id}`, { name: 'SILVER' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'name_taken', material: { id: material.id } });

    const group = await t.group('Finish');
    const value = await t.value(group.id, 'raw');
    await t.patch(`/catalog/option-values/${value.id}`, { name: 'Raw' }).expect(200);
  });

  it('refuses a key in use with key_taken', async () => {
    const t = await freshTenant();
    await t.category('Rings', 'rings');
    const category = await t.post('/catalog/categories', { name: 'Bands', key: 'rings' }).expect(409);
    expect(category.body).toMatchObject({ code: 'key_taken' });

    await t.group('Finish', 'finish');
    expect((await t.post('/catalog/option-groups', { name: 'Surface', key: 'finish' }).expect(409)).body).toMatchObject({ code: 'key_taken' });

    const group = await t.group('Colour');
    await t.value(group.id, 'Red', 'red');
    const value = await t.post(`/catalog/option-groups/${group.id}/values`, { name: 'Crimson', key: 'red' }).expect(409);
    expect(value.body).toMatchObject({ code: 'key_taken' });

    await t.material('Silver', 'silver');
    const material = await t.post('/catalog/materials', {
      name: 'Sterling',
      key: 'silver',
      priced_unit: 'g',
      price_source: 'manual',
      manual_price: '1',
    });
    expect(material.status).toBe(409);
    expect(material.body).toMatchObject({ code: 'key_taken' });

    const cat = await t.category('Cast');
    await t.product(cat.id, 'Ring', { key: 'ring' });
    const product = await t.post('/catalog/products', { category_id: cat.id, name: 'Band', kind: 'custom', key: 'ring' }).expect(409);
    expect(product.body).toMatchObject({ code: 'key_taken' });

    // A built-in unit's key is taken in every workspace.
    const unit = await t.post('/catalog/units', { name: 'Grain', key: 'g', dimension: 'mass', factor: '0.06' }).expect(409);
    expect(unit.body).toMatchObject({ code: 'key_taken' });
  });
});
