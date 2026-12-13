import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { createTestTenant, deleteTestTenants } from './factories';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';

const ADDRESS = { name: 'Luna Jewels', line1: 'Hauptstraße 1', city: 'Berlin', postal_code: '10115', country: 'DE' };

/**
 * Chat's tables: an order gets its team and customer conversations when it is placed and one per partner
 * when a partner accepts a job of it, both made by triggers; one room of each kind per order; rows stay
 * inside their workspace; message text is searchable; owners hold the chat permissions.
 */
describe('chat: schema', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];
  // Feed snapshots are platform-wide and outlive test runs; a metal of this run's own has none, so silver is at its fallback.
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  const as = (token: string) => ({
    post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
    put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
    get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
  });

  const workspace = () => orderWorkspace(prisma, tokens, as, { runMetal, createdTenants });
  const rooms = (w: OrderWorkspace, orderId: string) =>
    prisma.inTenant(w.id, (tx) => tx.chatConversation.findMany({ where: { orderId }, orderBy: [{ kind: 'asc' }, { partnerId: 'asc' }] }));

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

  it('placing an order creates its team and customer conversations', async () => {
    const w = await workspace();
    const order = await w.placed({ unpaid: true });

    const found = await rooms(w, order.id);
    expect(found.map((room) => room.kind)).toEqual(['order_customer', 'order_team']);
    expect(found.every((room) => room.partnerId === null)).toBe(true);
  });

  it('accepting a job creates one partner conversation per partner', async () => {
    const w = await workspace();
    const order = await w.placed();
    // CastCo accepted line 0 as the order was placed.
    const partnerRooms = async () => (await rooms(w, order.id)).filter((room) => room.kind === 'order_partner').map((room) => room.partnerId);
    expect(await partnerRooms()).toEqual([w.castco.id]);

    // Handed on to MetalWorks, which holds the job as accepted: a room of its own, and CastCo's stays.
    await w.staff.post(`/partners/jobs/${order.lines[0].group_id}/reassign`, { partner_id: w.metalworks.id }).expect(201);
    expect((await partnerRooms()).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(
      [w.castco.id, w.metalworks.id].toSorted((a, b) => a.localeCompare(b)),
    );

    // A second line of one order accepted by the same partner adds nothing.
    const lines = [{ quote_id: await w.quoted() }, { quote_id: await w.quoted() }];
    const two = (await w.staff.post('/orders', { customer_id: w.luna, lines, address: ADDRESS, shipping_method: 'courier' }).expect(201)).body as Order;
    await w.pay(two);
    for (const line of two.lines) {
      await w.staff.post(`/partners/jobs/${line.group_id}/offer`, { partner_id: w.castco.id }).expect(201);
      await w.castco.person.post(`/partner-portal/partners/${w.castco.id}/jobs/${line.group_id}/accept`).expect(200);
    }
    const ofTwo = (await rooms(w, two.id)).filter((room) => room.kind === 'order_partner').map((room) => room.partnerId);
    expect(ofTwo).toEqual([w.castco.id]);
    // The first order is untouched.
    expect((await partnerRooms()).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(
      [w.castco.id, w.metalworks.id].toSorted((a, b) => a.localeCompare(b)),
    );
  });

  it('a second team conversation for the same order is refused', async () => {
    const w = await workspace();
    const order = await w.placed({ unpaid: true });

    await expect(
      prisma.inTenant(w.id, (tx) => tx.$executeRaw`INSERT INTO chat_conversation (id, kind, order_id) VALUES (gen_random_uuid(), 'order_team', ${order.id}::uuid)`),
    ).rejects.toThrow(/duplicate key|unique/i);
    expect(await rooms(w, order.id)).toHaveLength(2);
  });

  it('rows of another tenant are invisible', async () => {
    const w = await workspace();
    const order = await w.placed({ unpaid: true });
    const other = await createTestTenant(prisma);
    createdTenants.push(other.id);

    const seen = await prisma.inTenant(other.id, async (tx) => ({
      all: await tx.chatConversation.count(),
      ofOrder: await tx.chatConversation.count({ where: { orderId: order.id } }),
    }));
    expect(seen).toEqual({ all: 0, ofOrder: 0 });
    expect(await rooms(w, order.id)).toHaveLength(2);
  });

  it('message text is searchable', async () => {
    const w = await workspace();
    const order = await w.placed({ unpaid: true });
    const room = (await rooms(w, order.id))[0];

    const found = await prisma.inTenant(w.id, async (tx) => {
      await tx.chatMessage.create({ data: { conversationId: room.id, kind: 'user', authorUserId: w.ownerId, body: 'Porosity on piece 3' } });
      await tx.chatMessage.create({ data: { conversationId: room.id, kind: 'user', authorUserId: w.ownerId, body: 'Polished and packed' } });
      return tx.$queryRaw<{ body: string }[]>`SELECT body FROM chat_message WHERE to_tsvector('simple', body) @@ plainto_tsquery('simple', 'porosity')`;
    });
    expect(found.map((row) => row.body)).toEqual(['Porosity on piece 3']);
  });

  it('owners hold the chat permissions', async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);

    const granted = await prisma.inTenant(tenant.id, async (tx) => {
      const owner = await tx.role.findFirstOrThrow({ where: { name: 'owner', isSystem: true } });
      return (await tx.rolePermission.findMany({ where: { roleId: owner.id } })).map((row) => row.permission);
    });
    expect(granted).toEqual(expect.arrayContaining(['chat.moderate', 'chat.inbox']));
  });
});
