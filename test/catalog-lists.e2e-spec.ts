import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Item {
  id: string;
  name: string;
  category?: { id: string; name: string };
  material?: { id: string; name: string } | null;
}
interface PageBody {
  data: Item[];
  next_cursor: string | null;
}

describe('catalog: product and material lists', () => {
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
    const post = (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body);
    const get = (path: string) => http().get(path).set('Authorization', `Bearer ${token}`);
    const create = async (path: string, body: object): Promise<Item> => (await post(path, body).expect(201)).body as Item;
    const ids = async (path: string): Promise<string[]> => ((await get(path).expect(200)).body as PageBody).data.map((row) => row.id);
    /** Every page of `path` (which already has a `limit`), in order. */
    const allPages = async (path: string): Promise<string[]> => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const body = (await get(cursor ? `${path}&cursor=${encodeURIComponent(cursor)}` : path).expect(200)).body as PageBody;
        seen.push(...body.data.map((row) => row.id));
        cursor = body.next_cursor;
      } while (cursor);
      return seen;
    };
    return { tenantId: tenant.id, post, get, create, ids, allPages };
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

  it('filters products', async () => {
    const { create, ids } = await freshTenant();
    const rings = await create('/catalog/categories', { name: 'Rings' });
    const chains = await create('/catalog/categories', { name: 'Chains' });
    const customer = await create('/customers', { name: 'Brightline' });
    const ring = await create('/catalog/products', { category_id: rings.id, name: 'Ring', kind: 'custom', published: true });
    const chain = await create('/catalog/products', { category_id: chains.id, name: 'Chain', kind: 'ready_made', published: true });
    const set = await create('/catalog/products', { category_id: chains.id, name: 'Set', kind: 'assembly' });
    const own = await create('/catalog/products', {
      category_id: rings.id,
      name: 'Signet',
      kind: 'custom',
      published: true,
      customer_id: customer.id,
    });

    expect(await ids(`/catalog/products?category_id=${chains.id}&sort=name`)).toEqual([chain.id, set.id]);
    expect(await ids('/catalog/products?kind=assembly')).toEqual([set.id]);
    expect((await ids('/catalog/products?published=false')).sort()).toEqual([set.id]);
    expect((await ids('/catalog/products?published=true')).sort()).toEqual([ring.id, chain.id, own.id].sort());
    expect(await ids('/catalog/products?scope=private')).toEqual([own.id]);
    expect((await ids('/catalog/products?scope=shared')).sort()).toEqual([ring.id, chain.id, set.id].sort());
    // `q` is part of the name, in any case.
    expect(await ids('/catalog/products?q=rin')).toEqual([ring.id]);
    expect(await ids('/catalog/products?q=RIN')).toEqual([ring.id]);
    // With a customer, what it can see; the other filters narrow that.
    expect((await ids(`/catalog/products?customer_id=${customer.id}`)).sort()).toEqual([ring.id, chain.id, own.id].sort());
    expect(await ids(`/catalog/products?customer_id=${customer.id}&scope=private`)).toEqual([own.id]);
    expect(await ids(`/catalog/products?customer_id=${customer.id}&category_id=${chains.id}`)).toEqual([chain.id]);
  });

  it('sorts by name across pages', async () => {
    const { create, allPages } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Jewelry' });
    const customer = await create('/customers', { name: 'Brightline' });
    const make = (name: string, customerId?: string) =>
      create('/catalog/products', { category_id: category.id, name, kind: 'custom', customer_id: customerId });
    const ringShared = await make('Ring');
    const ringPrivate = await make('Ring', customer.id);
    const band = await make('Band');
    const chain = await make('Chain');
    const anklet = await make('Anklet');

    const rings = [ringShared.id, ringPrivate.id].sort();
    const expected = [anklet.id, band.id, chain.id, ...rings];
    const paged = await allPages('/catalog/products?limit=2&sort=name');
    expect(paged).toEqual(expected);
    expect(new Set(paged).size).toBe(5);

    // Newest first is still the default.
    const newest = await allPages('/catalog/products?limit=2');
    expect(newest).toEqual([anklet.id, chain.id, band.id, ringPrivate.id, ringShared.id]);
  });

  it('names category and material on each row', async () => {
    const { create, get } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    const silver = await create('/catalog/materials', { name: 'Silver', priced_unit: 'g', price_source: 'manual', manual_price: '1' });
    const fixed = await create('/catalog/products', { category_id: category.id, name: 'Signet', kind: 'custom', material_id: silver.id });
    const open = await create('/catalog/products', { category_id: category.id, name: 'Band', kind: 'custom' });

    const rows = ((await get('/catalog/products?sort=name').expect(200)).body as PageBody).data;
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(fixed.id)).toMatchObject({ category: { id: category.id, name: 'Rings' }, material: { id: silver.id, name: 'Silver' } });
    expect(byId.get(open.id)).toMatchObject({ category: { id: category.id, name: 'Rings' }, material: null });
    expect(((await get(`/catalog/products/${fixed.id}`).expect(200)).body as Item).material).toEqual({ id: silver.id, name: 'Silver' });
  });

  it('searches and sorts materials', async () => {
    const { create, ids, allPages } = await freshTenant();
    const make = (name: string) => create('/catalog/materials', { name, priced_unit: 'g', price_source: 'manual', manual_price: '1' });
    const silver = await make('Silver');
    const gold = await make('Gold');
    const sterling = await make('Sterling');
    const bronze = await make('Bronze');

    expect(await ids('/catalog/materials?q=ER')).toEqual([sterling.id, silver.id]);
    expect(await ids('/catalog/materials?sort=name')).toEqual([bronze.id, gold.id, silver.id, sterling.id]);
    expect(await allPages('/catalog/materials?limit=3&sort=name')).toEqual([bronze.id, gold.id, silver.id, sterling.id]);
    expect(await ids('/catalog/materials')).toEqual([bronze.id, sterling.id, gold.id, silver.id]);
  });

  it('refuses a cursor from another sort', async () => {
    const { create, get } = await freshTenant();
    const category = await create('/catalog/categories', { name: 'Rings' });
    for (const name of ['Band', 'Chain', 'Ring']) {
      await create('/catalog/products', { category_id: category.id, name, kind: 'custom' });
    }
    const byName = (await get('/catalog/products?limit=1&sort=name').expect(200)).body as PageBody;
    const byNewest = (await get('/catalog/products?limit=1').expect(200)).body as PageBody;
    expect(byName.next_cursor).not.toBeNull();
    expect(byNewest.next_cursor).not.toBeNull();

    await get(`/catalog/products?limit=1&cursor=${encodeURIComponent(byName.next_cursor!)}`).expect(400);
    await get(`/catalog/products?limit=1&sort=name&cursor=${encodeURIComponent(byNewest.next_cursor!)}`).expect(400);
    await get(`/catalog/materials?limit=1&cursor=${encodeURIComponent(byName.next_cursor!)}`).expect(400);
  });
});
