import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import {
  feedMetalHistoryResponseSchema,
  feedMetalsResponseSchema,
} from '../src/modules/catalog/feed-metals-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('catalog: feed metals', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

  // Snapshots are platform data shared by every suite: this run's rows carry its own provider and
  // metal keys, so no other suite's snapshots change what is expected here.
  const run = randomBytes(4).toString('hex');
  const provider = `test-${run}`;
  const silver = `silver_${run}`;
  const copper = `copper_${run}`;
  const aging = `aging_${run}`;

  const http = () => request(app.getHttpServer());

  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    return {
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
    };
  }

  const feedMaterial = (metal: string) => ({
    name: `Material ${metal}`,
    priced_unit: 'g',
    price_source: 'feed',
    feed_metal: metal,
    fallback_price: '0.85',
  });

  /** Midnight UTC `daysAgo` days back, plus `hours`. */
  const at = (daysAgo: number, hours = 0): Date => {
    const midnight = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime();
    return new Date(midnight - daysAgo * DAY_MS + hours * 60 * 60 * 1000);
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = moduleRef.get(PrismaService);
    tokens = moduleRef.get(AccessTokenService);
    await prisma.metalPriceSnapshot.createMany({
      data: [
        { provider, metal: silver, currency: 'EUR', pricePerGram: '0.9', fetchedAt: at(1, 8) },
        { provider, metal: silver, currency: 'EUR', pricePerGram: '1.1', fetchedAt: at(1, 20) },
        { provider, metal: silver, currency: 'EUR', pricePerGram: '1.3', fetchedAt: at(3, 10) },
        { provider, metal: silver, currency: 'EUR', pricePerGram: '1.5', fetchedAt: at(3, 15) },
        // In another currency only: listed for a EUR workspace, but without a price.
        { provider, metal: copper, currency: 'USD', pricePerGram: '0.01', fetchedAt: at(1, 8) },
        { provider, metal: aging, currency: 'EUR', pricePerGram: '2', fetchedAt: at(1, 8) },
      ],
    });
  });

  afterAll(async () => {
    await prisma.metalPriceSnapshot.deleteMany({ where: { provider } });
    await deleteTestTenants(prisma, createdTenants);
    await app.close();
  });

  it('lists metals with the workspace price', async () => {
    const { get } = await freshTenant();
    const res = await get('/catalog/feed-metals').expect(200);
    expectDocumented(feedMetalsResponseSchema, res.body);
    const data = (res.body as { data: { metal: string; name: string; price_per_gram: string | null; currency: string | null; as_of: string | null }[] }).data;
    const metals = data.map((row) => row.metal);
    expect(metals).toEqual([...metals].sort());
    expect(data.find((row) => row.metal === silver)).toMatchObject({
      name: `Silver ${run}`,
      price_per_gram: '1.1',
      currency: 'EUR',
      as_of: at(1, 20).toISOString(),
    });
    expect(data.find((row) => row.metal === copper)).toEqual({
      metal: copper,
      name: `Copper ${run}`,
      price_per_gram: null,
      currency: null,
      as_of: null,
    });
  });

  it("returns one point per day, the day's last price", async () => {
    const { get } = await freshTenant();
    const day = at(3).toISOString().slice(0, 10);
    const res = await get(`/catalog/feed-metals/${silver}/history?from=${day}&to=${day}`).expect(200);
    expectDocumented(feedMetalHistoryResponseSchema, res.body);
    expect(res.body).toEqual({ metal: silver, currency: 'EUR', points: [{ day, price_per_gram: '1.5' }] });

    const from = at(4).toISOString().slice(0, 10);
    const to = at(1).toISOString().slice(0, 10);
    const range = await get(`/catalog/feed-metals/${silver}/history?from=${from}&to=${to}`).expect(200);
    expect((range.body as { points: unknown[] }).points).toEqual([
      { day, price_per_gram: '1.5' },
      { day: to, price_per_gram: '1.1' },
    ]);
  });

  it('refuses an unknown metal on create', async () => {
    const { post } = await freshTenant();
    const res = await post('/catalog/materials', feedMaterial('unobtainium')).expect(400);
    expect(res.body).toMatchObject({ code: 'feed_metal_unknown' });
    expect((res.body as { errors: { path: string }[] }).errors).toContainEqual(
      expect.objectContaining({ path: 'feed_metal', code: 'feed_metal_unknown' }),
    );
    await post('/catalog/materials', feedMaterial(silver)).expect(201);
  });

  it('lets an existing material be updated without touching feed_metal', async () => {
    const { post, patch } = await freshTenant();
    const created = await post('/catalog/materials', feedMaterial(aging)).expect(201);
    const id = (created.body as { id: string }).id;

    // The metal's only snapshots fall out of the 30-day window.
    await prisma.metalPriceSnapshot.updateMany({ where: { provider, metal: aging }, data: { fetchedAt: at(40) } });

    await patch(`/catalog/materials/${id}`, { name: 'Renamed aging material' }).expect(200);
    // Picking the quiet metal again, as a new choice, is refused.
    const other = await post('/catalog/materials', feedMaterial(silver)).expect(201);
    await patch(`/catalog/materials/${(other.body as { id: string }).id}`, { feed_metal: aging }).expect(400);
  });

  it("404 for an unknown metal's history", async () => {
    const { get } = await freshTenant();
    const day = at(1).toISOString().slice(0, 10);
    await get(`/catalog/feed-metals/unobtainium/history?from=${day}&to=${day}`).expect(404);
  });
});
