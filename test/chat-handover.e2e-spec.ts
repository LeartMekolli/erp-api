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
import { deleteTestTenants } from './factories';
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

  it('takes the conversation away from the partner whose accepted job is cancelled with its order line', async () => {
    const order = await w.placed();
    const room = await roomOf(order.id, w.castco.id);
    const castco = await connect(castcoUser);

    await w.staff.post(`/orders/${order.id}/cancel`, { reason: 'Customer phoned', refund: { amount: '0.00' } }).expect(200);

    // A cancelled job is not held, so the partner can no longer read the room: it is removed, not left read-only.
    const removed = await waitFor(async () => castco.events.find((e) => e.type === 'conversation.removed' && e.conversation_id === room.id));
    expect(removed.data).toEqual({});
    expectNoOrder(castco.events, order);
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
