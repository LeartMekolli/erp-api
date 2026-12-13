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
import type { ChatConversationView, ChatMessageView } from '../src/modules/chat/chat-response';
import { ChatPublisher } from '../src/modules/chat/chat-publisher.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { createTestUser, deleteTestTenants } from './factories';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';

interface Connection {
  userId: string;
  socket: Socket;
  events: ChatEvent[];
}

/** Every live chat event, one case per type: who receives it, what they see in it, and who does not. */
describe('chat: live events', () => {
  jest.setTimeout(60_000);

  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let publisher: ChatPublisher;
  let url: string;
  let w: OrderWorkspace;
  let order: Order;
  let teamId: string;
  let partnerRoomId: string;
  let staffB: string;
  let staffF: string;
  let castcoUser: string;
  let staffName: string;
  const createdTenants: string[] = [];
  const open: Connection[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  const api = (token: string) => ({
    get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
    put: (path: string, body: object = {}) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body: object = {}) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
    delete: (path: string) => http().delete(path).set('Authorization', `Bearer ${token}`),
  });
  const tokenOf = async (userId: string) => (await tokens.issueForUser(w.id, userId)).accessToken;
  const as = async (userId: string) => api(await tokenOf(userId));

  /** Opens a socket for one person and waits until the server says it is ready. Closed after each case. */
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

  const userOf = async (organisationType: 'partner' | 'customer', organisationId: string) =>
    (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType, organisationId }, select: { userId: true } }),
      )
    ).userId;

  /** The first event of this type (and conversation) a person has received, waited for up to 5 seconds. */
  const next = (connection: Connection, type: ChatEvent['type'], match: (event: ChatEvent) => boolean = () => true): Promise<ChatEvent> =>
    waitFor(async () => connection.events.find((event) => event.type === type && match(event)));
  const all = (connection: Connection, type: ChatEvent['type'], conversationId?: string) =>
    connection.events.filter((event) => event.type === type && (conversationId === undefined || event.conversation_id === conversationId));

  /**
   * Waits until everything published before this call has reached the person. Events travel one Redis channel in
   * publish order and the gateway hands them on in that order, so a marker that arrives means every earlier event
   * for them did too. Call it after the HTTP request that caused the events has returned, which is after its publishes.
   */
  const settled = async (connection: Connection): Promise<void> => {
    const marker = newId();
    await publisher.publish(w.id, [
      { userIds: [connection.userId], event: { type: 'conversation.removed', conversation_id: marker, data: {} } },
    ]);
    await next(connection, 'conversation.removed', (event) => event.conversation_id === marker);
  };

  const expectNoOrder = (shown: unknown) => {
    const text = JSON.stringify(shown);
    expect(text).not.toContain(order.id);
    expect(text).not.toMatch(new RegExp(`Order ${order.number}\\b`));
  };

  const staffSays = async (conversationId: string, body: string): Promise<ChatMessageView> =>
    (await (await as(w.ownerId)).post(`/chat/conversations/${conversationId}/messages`, { body }).expect(201)).body as ChatMessageView;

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

    w = await orderWorkspace(prisma, tokens, (token) => api(token), { runMetal, createdTenants });
    order = await w.placed();
    const rooms = await prisma.inTenant(w.id, (tx) => tx.chatConversation.findMany({ where: { orderId: order.id } }));
    const team = rooms.find((room) => room.kind === 'order_team');
    const partnerRoom = rooms.find((room) => room.kind === 'order_partner' && room.partnerId === w.castco.id);
    if (!team || !partnerRoom) throw new Error('the order has no conversations');
    teamId = team.id;
    partnerRoomId = partnerRoom.id;

    // Staff B holds order.read, so the order's rooms are open to them; staff F follows the team room, B does not.
    staffB = (await createTestUser(prisma, w.id, { roles: ['owner'], name: 'Staff B' })).id;
    staffF = (await createTestUser(prisma, w.id, { roles: ['owner'], name: 'Staff F' })).id;
    castcoUser = await userOf('partner', w.castco.id);
    staffName = (await prisma.inTenant(w.id, (tx) => tx.user.findUniqueOrThrow({ where: { id: w.ownerId }, select: { name: true } }))).name;
    await (await as(staffF)).post(`/chat/conversations/${teamId}/follow`).expect(200);
  });

  afterEach(async () => {
    // Every event any socket received matches its schema, the only source of event shapes.
    const received = open.flatMap((connection) => connection.events);
    for (const socket of open.map((connection) => connection.socket)) socket.close();
    open.length = 0;
    for (const event of received) expect(chatEventSchema.safeParse(event).success).toBe(true);
  });

  afterAll(async () => {
    for (const { socket } of open) socket.close();
    await deleteTestTenants(prisma, createdTenants);
    await app?.close();
  });

  it('message.created, message.updated and message.deleted reach another staff member and the partner, who sees no order', async () => {
    const [a, b, partner] = [await connect(w.ownerId), await connect(staffB), await connect(castcoUser)];
    const sent = await staffSays(partnerRoomId, `Please check <#order:${order.id}>`);

    for (const connection of [b, partner]) {
      const created = await next(connection, 'message.created', (event) => event.conversation_id === partnerRoomId);
      if (created.type !== 'message.created') throw new Error('wrong event');
      expect(created.data.message).toMatchObject({ id: sent.id, conversation_id: partnerRoomId, author: { id: w.ownerId, name: staffName } });
    }
    const asPartner = await next(partner, 'message.created', (event) => event.conversation_id === partnerRoomId);
    if (asPartner.type !== 'message.created') throw new Error('wrong event');
    expect(asPartner.data.message.references.every((reference) => reference.number === null)).toBe(true);
    expectNoOrder(partner.events);

    await (await as(w.ownerId)).patch(`/chat/messages/${sent.id}`, { body: 'Please check the order again' }).expect(200);
    for (const connection of [b, partner]) {
      const updated = await next(connection, 'message.updated', (event) => event.conversation_id === partnerRoomId);
      if (updated.type !== 'message.updated') throw new Error('wrong event');
      expect(updated.data.message).toMatchObject({ id: sent.id, body: 'Please check the order again' });
      expect(updated.data.message.edited_at).not.toBeNull();
    }

    await (await as(w.ownerId)).delete(`/chat/messages/${sent.id}`).expect(204);
    for (const connection of [b, partner]) {
      const deleted = await next(connection, 'message.deleted', (event) => event.conversation_id === partnerRoomId);
      if (deleted.type !== 'message.deleted') throw new Error('wrong event');
      expect(deleted.data.message.id).toBe(sent.id);
      expect(deleted.data.message.deleted_at).not.toBeNull();
    }
    expectNoOrder(partner.events);
    expect(a.events.length).toBeGreaterThan(0);
  });

  it('gives the partner the staff name and no order in every conversation event, and tells only the caller about a mute', async () => {
    const a = await connect(w.ownerId);
    const partner = await connect(castcoUser);
    const partnerToken = await tokenOf(castcoUser);

    const until = new Date(Date.now() + 3_600_000).toISOString();
    await api(partnerToken).post(`/partner-portal/partners/${w.castco.id}/chat/conversations/${partnerRoomId}/mute`, { until }).expect(200);

    const updated = await next(partner, 'conversation.updated', (event) => event.conversation_id === partnerRoomId);
    if (updated.type !== 'conversation.updated') throw new Error('wrong event');
    const conversation: ChatConversationView = updated.data.conversation;
    expect(conversation).toMatchObject({ id: partnerRoomId, kind: 'order_partner', order: null, partner: null, customer: null });
    expect(conversation.muted_until).not.toBeNull();
    expectNoOrder(partner.events);

    // Mute is the caller's own: the staff member hears nothing about it.
    await settled(a);
    expect(all(a, 'conversation.updated', partnerRoomId)).toEqual([]);

    await api(partnerToken).post(`/partner-portal/partners/${w.castco.id}/chat/conversations/${partnerRoomId}/mute`, { until: null }).expect(200);
  });

  it('reaction.changed reaches everyone who reads the conversation', async () => {
    const [a, partner] = [await connect(w.ownerId), await connect(castcoUser)];
    const sent = await staffSays(partnerRoomId, 'React to this');
    const b = await as(staffB);

    await b.put(`/chat/messages/${sent.id}/reactions/${encodeURIComponent('👍')}`).expect(204);
    for (const connection of [a, partner]) {
      const changed = await next(connection, 'reaction.changed', (event) => event.conversation_id === partnerRoomId);
      if (changed.type !== 'reaction.changed') throw new Error('wrong event');
      expect(changed.data).toEqual({ message_id: sent.id, reactions: [{ emoji: '👍', count: 1, user_ids: [staffB] }] });
    }

    await b.delete(`/chat/messages/${sent.id}/reactions/${encodeURIComponent('👍')}`).expect(204);
    await waitFor(async () => (all(a, 'reaction.changed', partnerRoomId).length === 2 ? true : undefined));
    const removed = all(a, 'reaction.changed', partnerRoomId)[1];
    if (removed.type !== 'reaction.changed') throw new Error('wrong event');
    expect(removed.data).toEqual({ message_id: sent.id, reactions: [] });
  });

  it('pin.changed reaches everyone who reads the conversation, on a pin and an unpin', async () => {
    const [b, partner] = [await connect(staffB), await connect(castcoUser)];
    const sent = await staffSays(partnerRoomId, 'Pin this');
    const a = await as(w.ownerId);

    await a.post(`/chat/messages/${sent.id}/pin`).expect(204);
    await a.delete(`/chat/messages/${sent.id}/pin`).expect(204);
    for (const connection of [b, partner]) {
      await waitFor(async () => (all(connection, 'pin.changed', partnerRoomId).length === 2 ? true : undefined));
      const pins = all(connection, 'pin.changed', partnerRoomId).map((event) => (event.type === 'pin.changed' ? event.data : null));
      expect(pins).toEqual([
        { message_id: sent.id, pinned: true },
        { message_id: sent.id, pinned: false },
      ]);
    }
  });

  it('read.updated tells the readers where a person has read up to', async () => {
    const [a, partner] = [await connect(w.ownerId), await connect(castcoUser)];
    const sent = await staffSays(partnerRoomId, 'Read this');

    await (await as(staffB)).post(`/chat/conversations/${partnerRoomId}/read`, { message_id: sent.id }).expect(204);
    for (const connection of [a, partner]) {
      const read = await next(connection, 'read.updated', (event) => event.conversation_id === partnerRoomId);
      if (read.type !== 'read.updated') throw new Error('wrong event');
      expect(read.data).toEqual({ user_id: staffB, last_read_message_id: sent.id });
    }
    expectNoOrder(partner.events);
  });

  it('unread.changed goes to the outsider and to followers, and not to a staff member who only has the order open', async () => {
    const [a, b, f, partner] = [await connect(w.ownerId), await connect(staffB), await connect(staffF), await connect(castcoUser)];

    // B has the order page open (order.read) but does not follow the team conversation.
    const state = (await (await as(staffB)).get(`/chat/conversations/${teamId}`).expect(200)).body as ChatConversationView;
    expect(state.following).toBe(false);

    const sent = await staffSays(teamId, 'Team only');
    const created = (connection: Connection) => all(connection, 'message.created', teamId);

    // The follower and the person with the page open both get the message; only the follower gets new totals.
    await next(f, 'message.created', (event) => event.conversation_id === teamId);
    await next(b, 'message.created', (event) => event.conversation_id === teamId);
    await next(f, 'unread.changed');
    await settled(b);
    await settled(partner);
    expect(created(b)).toHaveLength(1);
    expect(all(b, 'unread.changed')).toEqual([]);
    expect(all(a, 'unread.changed')).toEqual([]);
    expect(created(f)).toHaveLength(1);
    expect(created(f)[0]).toMatchObject({ data: { message: { id: sent.id } } });

    // The team conversation is not the partner's: nothing of it reaches them.
    expect(partner.events.some((event) => event.conversation_id === teamId)).toBe(false);
    expect(all(partner, 'unread.changed')).toEqual([]);

    // A message in the partner's room does reach the partner's totals.
    await staffSays(partnerRoomId, 'For CastCo');
    await next(partner, 'unread.changed');
    await settled(partner);
    expect(all(partner, 'unread.changed')).toHaveLength(1);
  });

  it('conversation.created, conversation.updated and conversation.removed reach the people a conversation starts, changes and ends for', async () => {
    const [a, b] = [await connect(w.ownerId), await connect(staffB)];
    const staffA = await as(w.ownerId);

    const group = (await staffA.post('/chat/groups', { title: 'Casting crew', member_ids: [staffB] }).expect(201)).body as ChatConversationView;
    const created = await next(b, 'conversation.created', (event) => event.conversation_id === group.id);
    if (created.type !== 'conversation.created') throw new Error('wrong event');
    expect(created.data.conversation).toMatchObject({ id: group.id, kind: 'group', title: 'Casting crew' });
    await next(a, 'conversation.created', (event) => event.conversation_id === group.id);

    await staffA.patch(`/chat/groups/${group.id}`, { title: 'Casting and polish' }).expect(200);
    const updated = await next(b, 'conversation.updated', (event) => event.conversation_id === group.id);
    if (updated.type !== 'conversation.updated') throw new Error('wrong event');
    expect(updated.data.conversation).toMatchObject({ id: group.id, title: 'Casting and polish' });

    await staffA.delete(`/chat/groups/${group.id}/members/${staffB}`).expect(200);
    const removed = await next(b, 'conversation.removed', (event) => event.conversation_id === group.id);
    expect(removed).toEqual({ type: 'conversation.removed', conversation_id: group.id, data: {} });

    // The member who was taken out hears nothing more of the group.
    await staffA.post(`/chat/conversations/${group.id}/messages`, { body: 'Without B' }).expect(201);
    await settled(b);
    expect(all(b, 'message.created', group.id).filter((event) => event.type === 'message.created' && event.data.message.kind === 'user')).toEqual([]);
  });

  it('typing reaches the other readers of the conversation and never the typist', async () => {
    const [a, b] = [await connect(w.ownerId), await connect(staffB)];

    a.socket.emit('typing', { conversation_id: teamId });
    const typing = await next(b, 'typing', (event) => event.conversation_id === teamId);
    expect(typing).toEqual({
      type: 'typing',
      conversation_id: teamId,
      data: { user_id: w.ownerId, name: staffName, expires_in_ms: 6000 },
    });
    await settled(a);
    expect(all(a, 'typing')).toEqual([]);
  });

  it('presence tells staff when a person comes online, and when they leave, with the time they were last seen', async () => {
    // A person of their own: no other case holds a socket for them, so their count starts at zero.
    const walker = (await createTestUser(prisma, w.id, { roles: ['owner'], name: 'Staff Walker' })).id;
    const a = await connect(w.ownerId);

    const walkerConnection = await connect(walker);
    const online = await next(a, 'presence', (event) => event.type === 'presence' && event.data.user_id === walker && event.data.online);
    expect(online).toEqual({ type: 'presence', conversation_id: null, data: { user_id: walker, online: true, last_seen_at: null } });

    walkerConnection.socket.close();
    const offline = await next(a, 'presence', (event) => event.type === 'presence' && event.data.user_id === walker && !event.data.online);
    if (offline.type !== 'presence') throw new Error('wrong event');
    expect(offline.conversation_id).toBeNull();
    expect(offline.data.last_seen_at).not.toBeNull();
    expect(Number.isNaN(Date.parse(offline.data.last_seen_at ?? ''))).toBe(false);
  });
});
