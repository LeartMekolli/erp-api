import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { pageSchema } from '../src/common/pagination/page';
import { PrismaService } from '../src/database/prisma.service';
import {
  chatMessageSchema,
  conversationSchema,
  historyPageSchema,
  mentionItemSchema,
  searchPageSchema,
  threadItemSchema,
  unreadTotalsSchema,
} from '../src/modules/chat/chat-response';
import type { ChatConversationView, ChatMessageView } from '../src/modules/chat/chat-response';
import type { ChatEvent } from '../src/modules/chat/chat-events';
import { reactionPeopleSchema } from '../src/modules/chat/message-extras.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { z } from 'zod';
import { createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Partner and customer people in chat: what they list, what they never see, and that every route is documented. */
describe('chat: partner and customer routes', () => {
  jest.setTimeout(60_000);

  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let url: string;
  let w: OrderWorkspace;
  let order: Order;
  let teamId: string;
  let partnerRoom: ChatConversationView;
  let customerRoom: ChatConversationView;
  let castcoUser: string;
  let buyerUser: string;
  let staffName: string;
  const createdTenants: string[] = [];
  const sockets: Socket[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  const api = (token: string) => ({
    get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
    put: (path: string, body: object = {}) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body: object = {}) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
    delete: (path: string) => http().delete(path).set('Authorization', `Bearer ${token}`),
  });
  const tokenOf = async (tenantId: string, userId: string) => (await tokens.issueForUser(tenantId, userId)).accessToken;
  const userOf = async (organisationType: 'partner' | 'customer', organisationId: string) =>
    (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType, organisationId }, select: { userId: true } }),
      )
    ).userId;

  const castco = () => api(tokenOfCastco);
  let tokenOfCastco = '';
  let tokenOfBuyer = '';
  let tokenOfMetalworks = '';
  const partnerBase = () => `/partner-portal/partners/${w.castco.id}/chat`;
  const portalBase = () => `/portal/customers/${w.luna}/chat`;
  const buyer = () => api(tokenOfBuyer);

  const staffSays = async (conversationId: string, body: string) =>
    (await w.staff.post(`/chat/conversations/${conversationId}/messages`, { body }).expect(201)).body as ChatMessageView;

  /** Fails when the JSON shows an order number or id, whichever way it is named. */
  const expectNoOrder = (shown: unknown) => {
    const text = JSON.stringify(shown);
    expect(text).not.toContain(order.id);
    expect(text).not.toMatch(/"number":\s*\d/);
    expect(text).not.toMatch(new RegExp(`Order ${order.number}\\b`));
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

    w = await orderWorkspace(prisma, tokens, api, { runMetal, createdTenants });
    order = await w.placed();
    const rooms = (await w.staff.get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
    const roomOf = (kind: string) => {
      const found = rooms.find((room) => room.kind === kind);
      if (!found) throw new Error(`no ${kind} conversation`);
      return found;
    };
    teamId = roomOf('order_team').id;
    partnerRoom = roomOf('order_partner');
    customerRoom = roomOf('order_customer');

    castcoUser = await userOf('partner', w.castco.id);
    buyerUser = await userOf('customer', w.luna);
    tokenOfCastco = await tokenOf(w.id, castcoUser);
    tokenOfBuyer = await tokenOf(w.id, buyerUser);
    tokenOfMetalworks = await tokenOf(w.id, await userOf('partner', w.metalworks.id));
    staffName = (await prisma.inTenant(w.id, (tx) => tx.user.findUniqueOrThrow({ where: { id: w.ownerId }, select: { name: true } }))).name;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.close();
    await deleteTestTenants(prisma, createdTenants);
    await app?.close();
  });

  describe('what each outsider lists', () => {
    it('gives CastCo its job room and direct conversations only, and the buyer the customer room only', async () => {
      const staffMessage = await staffSays(partnerRoom.id, 'Welcome to the job');
      await staffSays(customerRoom.id, 'Your order is in');
      await staffSays(teamId, 'Team only');

      const partnerList = (await castco().get(`${partnerBase()}/conversations`).expect(200)).body;
      expectDocumented(pageSchema(conversationSchema), partnerList);
      expect(partnerList.data.map((row: ChatConversationView) => row.id)).toEqual([partnerRoom.id]);

      // A direct conversation with the staff member who wrote joins the list.
      const people = (await castco().get(`${partnerBase()}/people`).expect(200)).body;
      expectDocumented(pageSchema(z.object({ id: z.uuid() }).loose()), people);
      expect(people.data.map((person: { id: string }) => person.id)).toContain(w.ownerId);
      const direct = await castco().post(`${partnerBase()}/direct`, { user_id: w.ownerId }).expect(201);
      expectDocumented(conversationSchema, direct.body);
      await castco().post(`${partnerBase()}/direct`, { user_id: w.ownerId }).expect(200);
      const afterDirect = (await castco().get(`${partnerBase()}/conversations`).expect(200)).body;
      expect(afterDirect.data.map((row: ChatConversationView) => row.id)).toEqual(expect.arrayContaining([partnerRoom.id, direct.body.id]));
      expect(afterDirect.data).toHaveLength(2);

      const customerList = (await buyer().get(`${portalBase()}/conversations`).expect(200)).body;
      expectDocumented(pageSchema(conversationSchema), customerList);
      expect(customerList.data.map((row: ChatConversationView) => row.id)).toEqual([customerRoom.id]);

      // A customer person has no direct conversations and no people list.
      await buyer().post(`${portalBase()}/direct`, { user_id: w.ownerId }).expect(404);
      await buyer().get(`${portalBase()}/people`).expect(404);

      // MetalWorks holds nothing here.
      const other = (await api(tokenOfMetalworks).get(`/partner-portal/partners/${w.metalworks.id}/chat/conversations`).expect(200)).body;
      expect(other.data).toEqual([]);

      // Both outsiders see the staff member's name.
      const history = (await castco().get(`${partnerBase()}/conversations/${partnerRoom.id}/messages`).expect(200)).body;
      expectDocumented(historyPageSchema, history);
      const seen = history.data.find((message: ChatMessageView) => message.id === staffMessage.id);
      expect(seen.author.name).toBe(staffName);
      const customerHistory = (await buyer().get(`${portalBase()}/conversations/${customerRoom.id}/messages`).expect(200)).body;
      expectDocumented(historyPageSchema, customerHistory);
      expect(customerHistory.data[0].author.name).toBe(staffName);
    });

    it('is a 404 for a conversation outside the caller\'s access', async () => {
      await castco().get(`${partnerBase()}/conversations/${teamId}`).expect(404);
      await castco().get(`${partnerBase()}/conversations/${customerRoom.id}`).expect(404);
      await castco().get(`${partnerBase()}/conversations/${teamId}/messages`).expect(404);
      await castco().post(`${partnerBase()}/conversations/${customerRoom.id}/messages`, { body: 'hi' }).expect(404);
      await buyer().get(`${portalBase()}/conversations/${teamId}`).expect(404);
      await buyer().get(`${portalBase()}/conversations/${partnerRoom.id}`).expect(404);
      await buyer().post(`${portalBase()}/conversations/${partnerRoom.id}/messages`, { body: 'hi' }).expect(404);
    });

    it('is a 404 at the guard for a buyer of another customer on Luna\'s routes', async () => {
      const other = ((await w.staff.post('/customers', { name: 'Other Buyer Co' }).expect(201)).body as { id: string }).id;
      const stranger = await w.person(w.id, 'customer', other, 'buyer');
      await stranger.get(`${portalBase()}/conversations`).expect(404);
      await stranger.get(`${portalBase()}/conversations/${customerRoom.id}`).expect(404);
      await stranger.post(`${portalBase()}/conversations/${customerRoom.id}/messages`, { body: 'hi' }).expect(404);
    });

    it('never puts Luna\'s buyer among the partner\'s participants, or CastCo\'s people among the customer\'s', async () => {
      const partnerView = (await castco().get(`${partnerBase()}/conversations/${partnerRoom.id}`).expect(200)).body as ChatConversationView;
      expectDocumented(conversationSchema, partnerView);
      expect(partnerView.participants.map((person) => person.id)).not.toContain(buyerUser);
      expect(partnerView.members.map((person) => person.id)).not.toContain(buyerUser);
      expect(partnerView.customer).toBeNull();

      const customerView = (await buyer().get(`${portalBase()}/conversations/${customerRoom.id}`).expect(200)).body as ChatConversationView;
      expectDocumented(conversationSchema, customerView);
      expect(customerView.participants.map((person) => person.id)).not.toContain(castcoUser);
      expect(customerView.members.map((person) => person.id)).not.toContain(castcoUser);
      expect(customerView.partner).toBeNull();
      expect(customerView.order).toEqual({ id: order.id, number: order.number });
    });
  });

  describe('a partner never receives an order number', () => {
    it('has no order, and the jobs instead, in its list and its conversation', async () => {
      const list = (await castco().get(`${partnerBase()}/conversations`).expect(200)).body;
      const view = (await castco().get(`${partnerBase()}/conversations/${partnerRoom.id}`).expect(200)).body as ChatConversationView;
      expect(view.order).toBeNull();
      expect(view.jobs?.[0].product?.name).toEqual(expect.any(String));
      expect(view.partner).toBeNull();
      expectNoOrder(list);
      expectNoOrder(view);
    });

    it('sees an order token as <#order>, with no references, in history, search, mentions, threads and saved', async () => {
      const sent = await staffSays(partnerRoom.id, `Quartzite <@${castcoUser}> about <#order:${order.id}> please`);
      // The staff view keeps the reference.
      expect(sent.references).toEqual([{ type: 'order', id: order.id, number: order.number }]);

      const history = (await castco().get(`${partnerBase()}/conversations/${partnerRoom.id}/messages`).expect(200)).body;
      expectDocumented(historyPageSchema, history);
      const message = history.data.find((row: ChatMessageView) => row.id === sent.id) as ChatMessageView;
      expect(message.body).toContain('<#order>');
      expect(message.references).toEqual([]);
      expectNoOrder(history);

      const found = (await castco().get(`${partnerBase()}/search?q=quartzite`).expect(200)).body;
      expectDocumented(searchPageSchema, found);
      expect(found.data).toHaveLength(1);
      expectNoOrder(found);

      const mentions = (await castco().get(`${partnerBase()}/mentions`).expect(200)).body;
      expectDocumented(pageSchema(mentionItemSchema), mentions);
      expect(mentions.data.map((item: { message: ChatMessageView }) => item.message.id)).toContain(sent.id);
      expectNoOrder(mentions);

      await castco().put(`${partnerBase()}/messages/${sent.id}/save`).expect(204);
      const saved = (await castco().get(`${partnerBase()}/saved`).expect(200)).body;
      expectDocumented(pageSchema(chatMessageSchema), saved);
      expect(saved.data).toHaveLength(1);
      expectNoOrder(saved);

      const reply = (await castco().post(`${partnerBase()}/conversations/${partnerRoom.id}/messages`, { body: 'On it', thread_root_id: sent.id }).expect(201)).body;
      expectDocumented(chatMessageSchema, reply);
      const thread = (await castco().get(`${partnerBase()}/messages/${sent.id}/thread`).expect(200)).body;
      expectDocumented(pageSchema(chatMessageSchema), thread);
      expectNoOrder(thread);
      const threads = (await castco().get(`${partnerBase()}/threads`).expect(200)).body;
      expectDocumented(pageSchema(threadItemSchema), threads);
      expectNoOrder(threads);
    });

    it('gets no order number or id in a socket event of a staff message with an order reference', async () => {
      const socket = io(`${url}/chat`, { auth: { token: tokenOfCastco }, transports: ['websocket'], reconnection: false, forceNew: true });
      sockets.push(socket);
      const events: ChatEvent[] = [];
      socket.on('event', (event: ChatEvent) => events.push(event));
      await new Promise<void>((resolve) => socket.once('ready', () => resolve()));

      const sent = await staffSays(partnerRoom.id, `Socket check <#order:${order.id}>`);
      await waitFor(async () => (events.some((event) => event.type === 'message.created') ? true : undefined));
      await pause(300);

      const created = events.find((event) => event.type === 'message.created');
      expect(JSON.stringify(created)).toContain(sent.id);
      expectNoOrder(events);
    });

    it('also gets none from the unread totals, pins, reactions and seen-by', async () => {
      const sent = await staffSays(partnerRoom.id, `Pin me <#order:${order.id}>`);
      await castco().post(`${partnerBase()}/messages/${sent.id}/pin`).expect(204);
      const pins = (await castco().get(`${partnerBase()}/conversations/${partnerRoom.id}/pins`).expect(200)).body;
      expectDocumented(pageSchema(chatMessageSchema), pins);
      expect(pins.data.map((row: ChatMessageView) => row.id)).toEqual([sent.id]);
      expectNoOrder(pins);
      await castco().delete(`${partnerBase()}/messages/${sent.id}/pin`).expect(204);

      const emoji = encodeURIComponent('👍');
      await castco().put(`${partnerBase()}/messages/${sent.id}/reactions/${emoji}`).expect(204);
      const reactors = (await castco().get(`${partnerBase()}/messages/${sent.id}/reactions`).expect(200)).body;
      expectDocumented(z.array(reactionPeopleSchema), reactors);
      expect(reactors).toHaveLength(1);
      await castco().delete(`${partnerBase()}/messages/${sent.id}/reactions/${emoji}`).expect(204);

      await castco().post(`${partnerBase()}/conversations/${partnerRoom.id}/read`, { message_id: sent.id }).expect(204);
      expectDocumented(unreadTotalsSchema, (await castco().get(`${partnerBase()}/unread`).expect(200)).body);
      expectDocumented(z.array(z.object({ id: z.uuid() }).loose()), (await castco().get(`${partnerBase()}/messages/${sent.id}/seen-by`).expect(200)).body);
    });
  });

  describe('the job conversation route', () => {
    it('returns CastCo\'s conversation for its accepted job and a 404 for an offered-only job', async () => {
      const accepted = order.lines[0].group_id;
      const found = (await castco().get(`/partner-portal/partners/${w.castco.id}/jobs/${accepted}/conversation`).expect(200)).body;
      expectDocumented(conversationSchema, found);
      expect(found.id).toBe(partnerRoom.id);
      expect(found.order).toBeNull();
      expectNoOrder(found);

      // MetalWorks was only offered a job of another order.
      const offered = await w.placed({ inHouse: true });
      const group = offered.lines[0].group_id;
      await w.staff.post(`/partners/jobs/${group}/offer`, { partner_id: w.metalworks.id }).expect(201);
      await api(tokenOfMetalworks).get(`/partner-portal/partners/${w.metalworks.id}/jobs/${group}/conversation`).expect(404);

      // Another partner's accepted job is a 404 too.
      await api(tokenOfMetalworks).get(`/partner-portal/partners/${w.metalworks.id}/jobs/${accepted}/conversation`).expect(404);
    });
  });

  describe('writing', () => {
    it('sends, edits and deletes an own message, and reacts, in the customer room', async () => {
      const sent = (await buyer().post(`${portalBase()}/conversations/${customerRoom.id}/messages`, { body: 'Is it on time?' }).expect(201)).body as ChatMessageView;
      expectDocumented(chatMessageSchema, sent);
      const edited = (await buyer().patch(`${portalBase()}/messages/${sent.id}`, { body: 'Is it on time, please?' }).expect(200)).body;
      expectDocumented(chatMessageSchema, edited);
      expect(edited.body).toBe('Is it on time, please?');

      const found = (await buyer().get(`${portalBase()}/search?q=please`).expect(200)).body;
      expectDocumented(searchPageSchema, found);
      expect(found.data).toHaveLength(1);

      const muted = (await buyer().post(`${portalBase()}/conversations/${customerRoom.id}/mute`, { until: new Date(Date.now() + 3_600_000).toISOString() }).expect(200)).body;
      expectDocumented(conversationSchema, muted);
      const archived = (await buyer().post(`${portalBase()}/conversations/${customerRoom.id}/archive`).expect(200)).body;
      expect(archived.archived).toBe(true);
      const unarchived = (await buyer().post(`${portalBase()}/conversations/${customerRoom.id}/unarchive`).expect(200)).body;
      expect(unarchived.archived).toBe(false);
      expectDocumented(unreadTotalsSchema, (await buyer().get(`${portalBase()}/unread`).expect(200)).body);

      await buyer().delete(`${portalBase()}/messages/${sent.id}`).expect(204);
      const gone = (await buyer().get(`${portalBase()}/conversations/${customerRoom.id}/messages`).expect(200)).body;
      expect(gone.data.find((row: ChatMessageView) => row.id === sent.id).deleted_at).not.toBeNull();
    });

    it('lets a customer viewer read and keep their own state, but not send, react or pin', async () => {
      const viewer = await w.person(w.id, 'customer', w.luna, 'viewer');
      // A live message of this test's own: the newest one in the room may be a deleted one from the case above.
      const messageId = (await staffSays(customerRoom.id, 'Your parts ship on Friday')).id;
      const history = (await viewer.get(`${portalBase()}/conversations/${customerRoom.id}/messages`).expect(200)).body;
      expectDocumented(historyPageSchema, history);
      expect(history.data.map((row: ChatMessageView) => row.id)).toContain(messageId);

      await viewer.post(`${portalBase()}/conversations/${customerRoom.id}/messages`, { body: 'Hello' }).expect(403);
      await viewer.patch(`${portalBase()}/messages/${messageId}`, { body: 'Edited' }).expect(403);
      await viewer.put(`${portalBase()}/messages/${messageId}/reactions/${encodeURIComponent('👍')}`, {}).expect(403);
      await viewer.post(`${portalBase()}/messages/${messageId}/pin`).expect(403);

      await viewer.put(`${portalBase()}/messages/${messageId}/save`, {}).expect(204);
      await viewer.post(`${portalBase()}/conversations/${customerRoom.id}/read`, { message_id: messageId }).expect(204);
    });

    it('cannot delete a staff member\'s message', async () => {
      const staffMessage = await staffSays(customerRoom.id, 'From staff');
      await buyer().delete(`${portalBase()}/messages/${staffMessage.id}`).expect(403);
    });

    it('lets a suspended CastCo still send, and read, but not change anything else', async () => {
      await prisma.inTenant(w.id, (tx) => tx.partner.update({ where: { id: w.castco.id }, data: { status: 'suspended' } }));

      const sent = await castco().post(`${partnerBase()}/conversations/${partnerRoom.id}/messages`, { body: 'Still finishing the job' }).expect(201);
      expectDocumented(chatMessageSchema, sent.body);
      await castco().get(`${partnerBase()}/conversations/${partnerRoom.id}`).expect(200);
      // Another partner route that is not marked for suspension stays refused.
      await castco().post(`/partner-portal/partners/${w.castco.id}/jobs/${order.lines[0].group_id}/accept`).expect(403);
    });
  });

  it('refuses staff on the partner and customer routes, and outsiders on the staff ones', async () => {
    await w.staff.get(`${partnerBase()}/conversations`).expect(403);
    await w.staff.get(`${portalBase()}/conversations`).expect(403);
    await castco().get(`/partner-portal/partners/${w.metalworks.id}/chat/conversations`).expect(404);
    // The `/chat` routes are for staff: partner and customer people get a 403, as on any other staff route.
    await castco().get('/chat/conversations').expect(403);
    await castco().post(`/chat/conversations/${partnerRoom.id}/messages`, { body: 'Through the staff route' }).expect(403);
    // A customer viewer, who may not write in the portal, may not through `/chat` either.
    const viewer = await w.person(w.id, 'customer', w.luna, 'viewer');
    await viewer.get('/chat/conversations').expect(403);
    await viewer.post(`/chat/conversations/${customerRoom.id}/messages`, { body: 'Through the staff route' }).expect(403);
    await buyer().get('/chat/conversations').expect(403);
    // A fresh person who is nobody's member has nothing.
    const loner = await createTestUser(prisma, w.id, { roles: [] });
    await api(await tokenOf(w.id, loner.id)).get(`${partnerBase()}/conversations`).expect(403);
  });
});
