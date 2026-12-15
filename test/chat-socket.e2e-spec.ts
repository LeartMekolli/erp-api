import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { OpenAPIObject } from '@nestjs/swagger';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { newId } from '../src/common/ids/uuid';
import { ConfigService, createConfigService } from '../src/config/config.service';
import { PrismaService } from '../src/database/prisma.service';
import { ChatPublisher } from '../src/modules/chat/chat-publisher.service';
import type { ChatEvent } from '../src/modules/chat/chat-events';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';
import { orderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';

interface Connection {
  socket: Socket;
  events: ChatEvent[];
  errors: { code: string }[];
  ready: Promise<void>;
  disconnected: Promise<void>;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The chat socket: who gets in, who receives what, and when a connection is dropped. */
describe('chat: socket', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let publisher: ChatPublisher;
  let url: string;
  const createdTenants: string[] = [];
  const createdAdmins: string[] = [];
  const connections: Connection[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const connect = (token?: string): Connection => {
    const socket = io(`${url}/chat`, {
      auth: token === undefined ? {} : { token },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    const connection: Connection = {
      socket,
      events: [],
      errors: [],
      ready: new Promise((resolve) => socket.once('ready', () => resolve())),
      disconnected: new Promise((resolve) => socket.once('disconnect', () => resolve())),
    };
    socket.on('event', (event: ChatEvent) => connection.events.push(event));
    socket.on('error', (error: { code: string }) => connection.errors.push(error));
    connections.push(connection);
    return connection;
  };
  const ack = <T>(socket: Socket, event: string, body: object) => socket.emitWithAck(event, body) as Promise<T>;
  const removed = (conversationId: string): ChatEvent => ({ type: 'conversation.removed', conversation_id: conversationId, data: {} });

  beforeAll(async () => {
    const source = { ...process.env, CHAT_RECHECK_SECONDS: '1', API_DOCS: 'true' };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue(createConfigService(source))
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    await app.listen(0);
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    prisma = moduleRef.get(PrismaService);
    tokens = moduleRef.get(AccessTokenService);
    publisher = moduleRef.get(ChatPublisher);
  });

  afterAll(async () => {
    for (const { socket } of connections) socket.close();
    await prisma.platformAdmin.deleteMany({ where: { id: { in: createdAdmins } } });
    await deleteTestTenants(prisma, createdTenants);
    await app.close();
  });

  const tenantWithUsers = async (count = 1) => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const users = await Promise.all(Array.from({ length: count }, () => createTestUser(prisma, tenant.id, { roles: ['owner'] })));
    return { tenantId: tenant.id, users };
  };
  const tokenOf = async (tenantId: string, userId: string) => (await tokens.issueForUser(tenantId, userId)).accessToken;

  it('refuses a missing or bad token with unauthorized', async () => {
    const missing = connect();
    await missing.disconnected;
    expect(missing.errors).toEqual([{ code: 'unauthorized' }]);

    const bad = connect('not-a-token');
    await bad.disconnected;
    expect(bad.errors).toEqual([{ code: 'unauthorized' }]);
  });

  it('refuses a platform admin with forbidden', async () => {
    const admin = await prisma.platformAdmin.create({
      data: { email: `chat-${newId()}@example.test`, passwordHash: 'x', name: 'Chat Admin' },
    });
    createdAdmins.push(admin.id);
    const connection = connect((await tokens.issueForPlatformAdmin(admin.id)).accessToken);
    await connection.disconnected;
    expect(connection.errors).toEqual([{ code: 'forbidden' }]);
  });

  it('delivers a published event to that person only', async () => {
    const { tenantId, users } = await tenantWithUsers(2);
    const [first, second] = users;
    const mine = connect(await tokenOf(tenantId, first.id));
    const other = connect(await tokenOf(tenantId, second.id));
    await Promise.all([mine.ready, other.ready]);

    const conversationId = newId();
    await publisher.publish(tenantId, [{ userIds: [first.id], event: removed(conversationId) }]);

    // Both are staff, so each also gets the other's presence; only the published event is under test.
    const published = (connection: Connection) => connection.events.filter((event) => event.type !== 'presence');
    await waitFor(async () => (published(mine).length > 0 ? true : undefined));
    await pause(300);
    expect(published(mine)).toEqual([removed(conversationId)]);
    expect(published(other)).toEqual([]);
  });

  it('refuses auth.refresh for another person and keeps the old identity', async () => {
    const { tenantId, users } = await tenantWithUsers(2);
    const [first, second] = users;
    const mine = connect(await tokenOf(tenantId, first.id));
    await mine.ready;

    await expect(ack(mine.socket, 'auth.refresh', { token: await tokenOf(tenantId, second.id) })).resolves.toMatchObject({
      ok: false,
      code: 'forbidden',
    });

    // Still the first person: events for them arrive, events for the second do not.
    const toSecond = newId();
    const toFirst = newId();
    await publisher.publish(tenantId, [
      { userIds: [second.id], event: removed(toSecond) },
      { userIds: [first.id], event: removed(toFirst) },
    ]);
    await waitFor(async () => (mine.events.length > 0 ? true : undefined));
    await pause(300);
    expect(mine.events.map((event) => event.conversation_id)).toEqual([toFirst]);

    await expect(ack(mine.socket, 'auth.refresh', { token: await tokenOf(tenantId, first.id) })).resolves.toEqual({ ok: true });
  });

  it('drops a socket whose person was deactivated, as revoked, within 3 seconds', async () => {
    const { tenantId, users } = await tenantWithUsers();
    const connection = connect(await tokenOf(tenantId, users[0].id));
    await connection.ready;

    await prisma.inTenant(tenantId, (tx) => tx.user.update({ where: { id: users[0].id }, data: { status: 'deactivated' } }));

    await Promise.race([connection.disconnected, pause(3000).then(() => Promise.reject(new Error('still connected after 3 seconds')))]);
    expect(connection.errors).toEqual([{ code: 'revoked' }]);
  });

  it('drops a socket whose token was denied (logout), as revoked, within 3 seconds', async () => {
    const { tenantId, users } = await tenantWithUsers();
    const issued = await tokens.issueForUser(tenantId, users[0].id);
    const connection = connect(issued.accessToken);
    await connection.ready;

    // What POST /auth/logout writes.
    await tokens.deny(issued.jti, issued.expiresAt);

    await Promise.race([connection.disconnected, pause(3000).then(() => Promise.reject(new Error('still connected after 3 seconds')))]);
    expect(connection.errors).toEqual([{ code: 'revoked' }]);
  });

  describe('typing', () => {
    const as = (token: string) => ({
      post: (path: string, body: object = {}) => request(app.getHttpServer()).post(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => request(app.getHttpServer()).put(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => request(app.getHttpServer()).patch(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`),
    });

    it("reaches staff from a partner person in their partner conversation once per 3 seconds, and nobody from the team's", async () => {
      const w = await orderWorkspace(prisma, tokens, as, { runMetal, createdTenants });
      const order = await w.placed();
      const rooms = await prisma.inTenant(w.id, (tx) => tx.chatConversation.findMany({ where: { orderId: order.id } }));
      const partnerRoom = rooms.find((room) => room.kind === 'order_partner' && room.partnerId === w.castco.id);
      const teamRoom = rooms.find((room) => room.kind === 'order_team');
      if (!partnerRoom || !teamRoom) throw new Error('the order has no conversations');
      const partnerUser = await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType: 'partner', organisationId: w.castco.id }, select: { userId: true } }),
      );

      const staff = connect(await tokenOf(w.id, w.ownerId));
      const partner = connect(await tokenOf(w.id, partnerUser.userId));
      await Promise.all([staff.ready, partner.ready]);
      const typingIn = (connection: Connection, conversationId: string) =>
        connection.events.filter((event) => event.type === 'typing' && event.conversation_id === conversationId);

      // The team conversation is not the partner's: nothing goes out.
      partner.socket.emit('typing', { conversation_id: teamRoom.id });
      await pause(500);
      expect(typingIn(staff, teamRoom.id)).toEqual([]);

      partner.socket.emit('typing', { conversation_id: partnerRoom.id });
      await waitFor(async () => (typingIn(staff, partnerRoom.id).length > 0 ? true : undefined));
      expect(typingIn(staff, partnerRoom.id)[0]).toMatchObject({
        type: 'typing',
        data: { user_id: partnerUser.userId, expires_in_ms: 6000 },
      });

      // A second one within 3 seconds is throttled; the typist never hears their own.
      partner.socket.emit('typing', { conversation_id: partnerRoom.id });
      await pause(500);
      expect(typingIn(staff, partnerRoom.id)).toHaveLength(1);
      expect(typingIn(partner, partnerRoom.id)).toEqual([]);
    });
  });

  it('documents the events as components of the OpenAPI document', async () => {
    const doc = (await request(app.getHttpServer()).get('/docs/openapi.json').expect(200)).body as OpenAPIObject;
    expect(doc.components?.schemas).toHaveProperty('ChatEvent');
    expect(doc.components?.schemas).toHaveProperty('ChatTypingEvent');
    for (const name of ['ChatReady', 'ChatRefusal', 'ChatAck']) expect(doc.components?.schemas).toHaveProperty(name);
    expect(doc.info.description).toContain('Chat socket');
  });
});
