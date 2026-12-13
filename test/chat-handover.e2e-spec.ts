import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { newId } from '../src/common/ids/uuid';
import { PrismaService } from '../src/database/prisma.service';
import { chatEventSchema } from '../src/modules/chat/chat-events';
import type { ChatEvent } from '../src/modules/chat/chat-events';
import type { ChatConversationView } from '../src/modules/chat/chat-response';
import { ChatPublisher } from '../src/modules/chat/chat-publisher.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { measuredDesign } from './catalog-fixtures';
import { createTestUser, deleteTestTenants } from './factories';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';

interface Connection {
  userId: string;
  socket: Socket;
  events: ChatEvent[];
}

const ADDRESS = { name: 'Luna Jewels', line1: 'Hauptstraße 1', city: 'Berlin', postal_code: '10115', country: 'DE' };

/** A job hand-over tells the partner people live: a conversation opens on accept or move, and turns read-only when the job goes. */
describe('chat: job hand-over events', () => {
  jest.setTimeout(60_000);

  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let publisher: ChatPublisher;
  let url: string;
  let w: OrderWorkspace;
  let castcoUser: string;
  let metalworksUser: string;
  const createdTenants: string[] = [];
  const open: Connection[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  const tokenOf = async (userId: string) => (await tokens.issueForUser(w.id, userId)).accessToken;

  const connect = async (userId: string): Promise<Connection> => {
    const socket = io(`${url}/chat`, {
      auth: { token: await tokenOf(userId) },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    const connection: Connection = { userId, socket, events: [] };
    socket.on('event', (event: ChatEvent) => connection.events.push(event));
    open.push(connection);
    await new Promise<void>((resolve) => socket.once('ready', () => resolve()));
    return connection;
  };

  const userOf = async (partnerId: string) =>
    (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType: 'partner', organisationId: partnerId }, select: { userId: true } }),
      )
    ).userId;

  const roomOf = async (orderId: string, partnerId: string) =>
    prisma.inTenant(w.id, (tx) => tx.chatConversation.findFirstOrThrow({ where: { kind: 'order_partner', orderId, partnerId } }));

  /** The conversation event of this type for this conversation, waited for. Narrowed to the two events that carry a view. */
  const view = async (connection: Connection, type: 'conversation.created' | 'conversation.updated', conversationId: string): Promise<ChatConversationView> => {
    const event = await waitFor(async () => connection.events.find((e) => e.type === type && e.conversation_id === conversationId));
    if (event.type !== 'conversation.created' && event.type !== 'conversation.updated') throw new Error('wrong event');
    return event.data.conversation;
  };

  /** After the request that caused events has returned, a marker proves every earlier event for the person has arrived. */
  const settled = async (connection: Connection): Promise<void> => {
    const marker = newId();
    await publisher.publish(w.id, [
      { userIds: [connection.userId], event: { type: 'conversation.removed', conversation_id: marker, data: {} } },
    ]);
    await waitFor(async () => connection.events.find((e) => e.type === 'conversation.removed' && e.conversation_id === marker));
  };

  const expectNoOrder = (shown: unknown, order: { id: string; number?: number }) => {
    const text = JSON.stringify(shown);
    expect(text).not.toContain(order.id);
    if (order.number !== undefined) expect(text).not.toMatch(new RegExp(`Order ${order.number}\\b`));
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    await app.listen(0);
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    prisma = moduleRef.get(PrismaService);
    tokens = moduleRef.get(AccessTokenService);
    publisher = moduleRef.get(ChatPublisher);

    w = await orderWorkspace(prisma, tokens, (token) => ({
      post: (path, body = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path, body) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path, body) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path) => http().get(path).set('Authorization', `Bearer ${token}`),
    }), { runMetal, createdTenants });
    castcoUser = await userOf(w.castco.id);
    metalworksUser = await userOf(w.metalworks.id);
  });

  afterEach(async () => {
    // Every event any socket received matches its schema, the only source of event shapes.
    const received = open.flatMap((connection) => connection.events);
    for (const { socket } of open) socket.close();
    open.length = 0;
    for (const event of received) expect(chatEventSchema.safeParse(event).success).toBe(true);
  });

  afterAll(async () => {
    for (const { socket } of open) socket.close();
    await deleteTestTenants(prisma, createdTenants);
    await app?.close();
  });

  it('opens the conversation for the partner person who accepts, with no order in it', async () => {
    const order = await w.placed({ inHouse: true });
    const group = order.lines[0].group_id;
    const castco = await connect(castcoUser);

    // An offer alone gives the partner no conversation.
    await w.staff.post(`/partners/jobs/${group}/offer`, { partner_id: w.castco.id }).expect(201);
    await settled(castco);
    expect(castco.events.filter((event) => event.type === 'conversation.created')).toEqual([]);

    await w.castco.person.post(`/partner-portal/partners/${w.castco.id}/jobs/${group}/accept`).expect(200);
    const room = await roomOf(order.id, w.castco.id);
    const conversation = await view(castco, 'conversation.created', room.id);
    expect(conversation).toMatchObject({ id: room.id, kind: 'order_partner', order: null, read_only: false, read_only_reason: null });
    expect(conversation.jobs).toEqual([expect.objectContaining({ group_id: group })]);
    expectNoOrder(castco.events, order);

    // MetalWorks has no part in this job and hears nothing.
    const metalworks = await connect(metalworksUser);
    await settled(metalworks);
    expect(metalworks.events.filter((event) => event.type === 'conversation.created')).toEqual([]);
  });

  it('turns the first partner read-only and opens the conversation for the second when staff move the job', async () => {
    const order = await w.placed();
    const group = order.lines[0].group_id;
    const castcoRoom = await roomOf(order.id, w.castco.id);
    const [castco, metalworks] = [await connect(castcoUser), await connect(metalworksUser)];

    await w.staff.post(`/partners/jobs/${group}/reassign`, { partner_id: w.metalworks.id }).expect(201);

    const left = await view(castco, 'conversation.updated', castcoRoom.id);
    expect(left).toMatchObject({ id: castcoRoom.id, order: null, read_only: true, read_only_reason: 'job_ended' });

    const metalRoom = await roomOf(order.id, w.metalworks.id);
    const gained = await view(metalworks, 'conversation.created', metalRoom.id);
    expect(gained).toMatchObject({ id: metalRoom.id, kind: 'order_partner', order: null, read_only: false });
    expect(gained.jobs).toEqual([expect.objectContaining({ group_id: group })]);

    expectNoOrder(castco.events, order);
    expectNoOrder(metalworks.events, order);

    // The first partner can still read but no longer write.
    const blocked = await w.castco.person
      .post(`/partner-portal/partners/${w.castco.id}/chat/conversations/${castcoRoom.id}/messages`, { body: 'Still there?' })
      .expect(409);
    expect(blocked.body).toMatchObject({ code: 'conversation_read_only', reason: 'job_ended' });
    await w.metalworks.person
      .post(`/partner-portal/partners/${w.metalworks.id}/chat/conversations/${metalRoom.id}/messages`, { body: 'Got it' })
      .expect(201);
  });

  it('leaves the partner whose accepted job is cancelled with its order line reading, read-only', async () => {
    const order = await w.placed();
    const room = await roomOf(order.id, w.castco.id);
    const castco = await connect(castcoUser);

    await w.staff.post(`/orders/${order.id}/cancel`, { reason: 'Customer phoned', refund: { amount: '0.00' } }).expect(200);

    // A job that ended was held once: the partner keeps reading but can no longer write.
    const left = await view(castco, 'conversation.updated', room.id);
    expect(left).toMatchObject({ id: room.id, order: null, read_only: true, read_only_reason: 'job_ended' });
    expect(castco.events.filter((e) => e.type === 'conversation.removed' && e.conversation_id === room.id)).toEqual([]);
    expectNoOrder(castco.events, order);

    const base = `/partner-portal/partners/${w.castco.id}/chat/conversations/${room.id}`;
    await w.castco.person.get(base).expect(200);
    await w.castco.person.get(`${base}/messages`).expect(200);
    const blocked = await w.castco.person.post(`${base}/messages`, { body: 'Anything left?' }).expect(409);
    expect(blocked.body).toMatchObject({ code: 'conversation_read_only', reason: 'job_ended' });
  });

  /** A partner person belonging to each of `partnerIds`, signed in. */
  const partnerPerson = async (partnerIds: string[]) => {
    const user = await createTestUser(prisma, w.id, { roles: [] });
    await prisma.inTenant(w.id, async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { kind: 'partner' } });
      for (const organisationId of partnerIds) {
        await tx.organisationMembership.create({ data: { userId: user.id, organisationType: 'partner', organisationId, role: 'member' } });
      }
    });
    return user.id;
  };

  it('judges a person of two partners by the partner that owns the room', async () => {
    const both = await partnerPerson([w.castco.id, w.metalworks.id]);
    const order = await w.placed({ inHouse: true });
    const group = order.lines[0].group_id;
    const person = await connect(both);

    await w.staff.post(`/partners/jobs/${group}/offer`, { partner_id: w.metalworks.id }).expect(201);
    await w.metalworks.person.post(`/partner-portal/partners/${w.metalworks.id}/jobs/${group}/accept`).expect(200);

    // MetalWorks holds the job: its room is writable for this person, though CastCo is their oldest partner and holds nothing.
    const room = await roomOf(order.id, w.metalworks.id);
    const conversation = await view(person, 'conversation.created', room.id);
    expect(conversation).toMatchObject({ id: room.id, kind: 'order_partner', order: null, read_only: false, read_only_reason: null });

    await w.staff.post(`/chat/conversations/${room.id}/messages`, { body: 'Please confirm the date' }).expect(201);
    await waitFor(async () => person.events.find((e) => e.type === 'message.created' && e.conversation_id === room.id));
    await w.metalworks.person
      .post(`/partner-portal/partners/${w.metalworks.id}/chat/conversations/${room.id}/messages`, { body: 'Confirmed' })
      .expect(201);
    expectNoOrder(person.events, order);
  });

  it('sends a person of two partners one unread.changed per partner, each with its own totals, and staff one with no organisation', async () => {
    const both = await partnerPerson([w.castco.id, w.metalworks.id]);
    const order = await w.placed({ inHouse: true });
    const group = order.lines[0].group_id;
    await w.staff.post(`/partners/jobs/${group}/offer`, { partner_id: w.metalworks.id }).expect(201);
    await w.metalworks.person.post(`/partner-portal/partners/${w.metalworks.id}/jobs/${group}/accept`).expect(200);
    const room = await roomOf(order.id, w.metalworks.id);
    const person = await connect(both);
    const staff = await connect(w.ownerId);
    await settled(person);
    await settled(staff);
    person.events.length = 0;
    staff.events.length = 0;

    // A message from MetalWorks's own person reaches the staff member who follows the room and the person of both.
    await w.metalworks.person
      .post(`/partner-portal/partners/${w.metalworks.id}/chat/conversations/${room.id}/messages`, { body: 'Cast on Monday' })
      .expect(201);
    const unread = (connection: Connection) =>
      connection.events.filter((e): e is Extract<ChatEvent, { type: 'unread.changed' }> => e.type === 'unread.changed');
    await waitFor(async () => (unread(person).length >= 2 ? true : undefined));
    await settled(person);

    const events = unread(person);
    expect(new Set(events.map((e) => e.data.organisation_id))).toEqual(new Set([w.castco.id, w.metalworks.id]));
    expect(events).toHaveLength(2);
    const of = (partnerId: string) => events.find((e) => e.data.organisation_id === partnerId)!.data.totals;
    expect(of(w.metalworks.id).messages).toBeGreaterThan(0);
    expect(of(w.castco.id)).toMatchObject({ conversations: 0, messages: 0 });
    // Staff get theirs with no organisation (the owner follows the room only if it wrote there, so there may be none).
    for (const event of unread(staff)) expect(event.data.organisation_id).toBeNull();
  });

  it('stops live events for a partner person who was removed from their partner', async () => {
    const removed = await partnerPerson([w.castco.id]);
    const direct = await w.staff.post('/chat/direct', { user_id: removed }).expect(201);
    const message = await w.staff.post(`/chat/conversations/${direct.body.id}/messages`, { body: 'Hello' }).expect(201);
    const person = await connect(removed);
    await settled(person);

    await prisma.inTenant(w.id, (tx) => tx.organisationMembership.deleteMany({ where: { userId: removed } }));
    await w.staff.put(`/chat/messages/${message.body.id}/reactions/${encodeURIComponent('👍')}`, {}).expect(204);

    // The marker arrives after anything the reaction would have sent them.
    await settled(person);
    expect(person.events.filter((e) => e.type === 'reaction.changed')).toEqual([]);
  });

  it('sends conversation.updated, not a second created, when a partner takes another job of the same order', async () => {
    const [first, second] = [await w.quoted(), await w.quoted()];
    const order = (
      await w.staff
        .post('/orders', { customer_id: w.luna, lines: [{ quote_id: first }, { quote_id: second }], address: ADDRESS, shipping_method: 'courier' })
        .expect(201)
    ).body as Order;
    await w.pay(order);
    const [one, two] = order.lines.map((line) => line.group_id);
    const castco = await connect(castcoUser);

    await w.staff.post(`/partners/jobs/${one}/offer`, { partner_id: w.castco.id }).expect(201);
    await w.castco.person.post(`/partner-portal/partners/${w.castco.id}/jobs/${one}/accept`).expect(200);
    const room = await roomOf(order.id, w.castco.id);
    await view(castco, 'conversation.created', room.id);

    await w.staff.post(`/partners/jobs/${two}/offer`, { partner_id: w.castco.id }).expect(201);
    await w.castco.person.post(`/partner-portal/partners/${w.castco.id}/jobs/${two}/accept`).expect(200);
    const updated = await view(castco, 'conversation.updated', room.id);
    expect((updated.jobs ?? []).map((job) => job.group_id).sort()).toEqual([one, two].sort());

    await settled(castco);
    expect(castco.events.filter((e) => e.type === 'conversation.created' && e.conversation_id === room.id)).toHaveLength(1);
    expectNoOrder(castco.events, order);
  });

  it('opens the customer conversation live for the customer people when an order is placed, and for nobody of a partner', async () => {
    const buyerId = (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType: 'customer', organisationId: w.luna }, select: { userId: true } }),
      )
    ).userId;
    const buyer = await connect(buyerId);
    const castco = await connect(castcoUser);

    const order = await w.placed({ unpaid: true });
    const room = await prisma.inTenant(w.id, (tx) => tx.chatConversation.findFirstOrThrow({ where: { kind: 'order_customer', orderId: order.id } }));

    const conversation = await view(buyer, 'conversation.created', room.id);
    expect(conversation).toMatchObject({ id: room.id, kind: 'order_customer', order: expect.objectContaining({ id: order.id }) });

    await settled(castco);
    expect(castco.events.filter((e) => e.type === 'conversation.created')).toEqual([]);
  });

  it('opens the conversation for a workshop the customer picked, with no offer', async () => {
    await w.staff.patch(`/partners/${w.metalworks.id}/limits`, { accepts_direct_orders: true }).expect(200);
    await w.staff.patch(`/customers/${w.luna}`, { may_pick_partner: true }).expect(200);
    const design = (await measuredDesign(prisma, w.id, w.ownerId, { customerId: w.luna })).versionId;
    const metalworks = await connect(metalworksUser);

    const quote = (
      await w.buyer
        .post(`/portal/customers/${w.luna}/quotes`, {
          product_id: w.set.cast.productId,
          options: { material: 'silver_925', finish: 'polished' },
          size: { scale: '1.5' },
          quantity: 10,
          file_version_id: design,
          partner_id: w.metalworks.id,
        })
        .expect(201)
    ).body as { quote: { id: string } };
    const order = (
      await w.buyer
        .post(`/portal/customers/${w.luna}/orders`, { lines: [{ quote_id: quote.quote.id }], address: ADDRESS, shipping_method: 'courier' })
        .expect(201)
    ).body as Order;
    // The picked workshop holds the job from placing, before the line knows its group (the room comes from
    // the group's arrival on the line); payment starts the order as it would for real.
    await w.pay(order);

    const room = await roomOf(order.id, w.metalworks.id);
    const conversation = await view(metalworks, 'conversation.created', room.id);
    expect(conversation).toMatchObject({ id: room.id, kind: 'order_partner', order: null, read_only: false });
    expect(conversation.jobs).toHaveLength(1);
    expectNoOrder(metalworks.events, order);
  });
});
