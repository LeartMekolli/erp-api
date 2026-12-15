import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { pageSchema } from '../src/common/pagination/page';
import { PrismaService } from '../src/database/prisma.service';
import type { ChatEvent } from '../src/modules/chat/chat-events';
import {
  chatPersonSchema,
  mentionItemSchema,
  threadItemSchema,
  unreadTotalsSchema,
} from '../src/modules/chat/chat-response';
import type { ChatConversationView, ChatMessageView, ChatPerson, MentionItem, ThreadItem, UnreadTotals } from '../src/modules/chat/chat-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { orderWorkspace } from './order-fixtures';
import type { OrderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';

/** Read pointers, unread counts and totals, seen-by, archive coming back, and the thread and mention lists. */
describe('chat: read state', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let url: string;
  const createdTenants: string[] = [];
  const sockets: Socket[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  // `/chat/...` is for staff. With `portal` (a customer's `/portal/customers/:id/chat`), the same path goes to that portal.
  const api = (token: string, portal = '') => {
    const at = (path: string) => (portal ? portal + path.slice('/chat'.length) : path);
    return {
      get: (path: string) => http().get(at(path)).set('Authorization', `Bearer ${token}`),
      post: (path: string, body: object = {}) => http().post(at(path)).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(at(path)).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(at(path)).set('Authorization', `Bearer ${token}`).send(body),
      delete: (path: string) => http().delete(at(path)).set('Authorization', `Bearer ${token}`),
    };
  };
  type Api = ReturnType<typeof api>;
  const tokenOf = async (tenantId: string, userId: string) => (await tokens.issueForUser(tenantId, userId)).accessToken;
  const workspace = () => orderWorkspace(prisma, tokens, api, { runMetal, createdTenants });

  interface Who {
    id: string;
    name: string;
    api: Api;
    token: string;
  }
  const staff = async (w: OrderWorkspace, name: string, role: 'owner' | 'member' = 'member'): Promise<Who> => {
    const user = await createTestUser(prisma, w.id, { roles: [role], name });
    const token = await tokenOf(w.id, user.id);
    return { id: user.id, name, api: api(token), token };
  };
  const theOwner = async (w: OrderWorkspace): Promise<Who> => {
    const token = await tokenOf(w.id, w.ownerId);
    return { id: w.ownerId, name: 'Owner', api: api(token), token };
  };
  const customerPerson = async (w: OrderWorkspace): Promise<Who> => {
    const { userId } = await prisma.inTenant(w.id, (tx) =>
      tx.organisationMembership.findFirstOrThrow({ where: { organisationType: 'customer', organisationId: w.luna }, select: { userId: true } }),
    );
    const token = await tokenOf(w.id, userId);
    return { id: userId, name: 'Buyer', api: api(token, `/portal/customers/${w.luna}/chat`), token };
  };

  /** A group of two or more staff, the first being the creator. */
  const group = async (creator: Who, others: Who[], title = 'Talk') =>
    (await creator.api.post('/chat/groups', { title, member_ids: others.map((other) => other.id) }).expect(201)).body as ChatConversationView;
  const say = async (who: Who, conversationId: string, body: string, extra: object = {}) =>
    (await who.api.post(`/chat/conversations/${conversationId}/messages`, { body, ...extra }).expect(201)).body as ChatMessageView;
  const reply = (who: Who, conversationId: string, root: ChatMessageView, body: string) => say(who, conversationId, body, { thread_root_id: root.id });

  const view = async (who: Who, conversationId: string) =>
    (await who.api.get(`/chat/conversations/${conversationId}`).expect(200)).body as ChatConversationView;
  const totals = async (who: Who) => {
    const res = await who.api.get('/chat/unread').expect(200);
    expectDocumented(unreadTotalsSchema, res.body);
    return res.body as UnreadTotals;
  };
  const none: UnreadTotals = { conversations: 0, messages: 0, mentions: 0, threads: 0, unanswered: 0, waiting: 0 };
  const read = (who: Who, conversationId: string, message: { id: string }) =>
    who.api.post(`/chat/conversations/${conversationId}/read`, { message_id: message.id });
  const pointer = (w: OrderWorkspace, conversationId: string, userId: string) =>
    prisma.inTenant(w.id, async (tx) => {
      const state = await tx.chatUserState.findUnique({ where: { conversationId_userId: { conversationId, userId } } });
      return state?.lastReadMessageId ?? null;
    });
  const stateOf = (w: OrderWorkspace, conversationId: string, userId: string) =>
    prisma.inTenant(w.id, (tx) => tx.chatUserState.findUnique({ where: { conversationId_userId: { conversationId, userId } } }));
  const roomOf = async (w: OrderWorkspace, kind: string) => {
    const order = await w.placed();
    const owner = await theOwner(w);
    const rooms = (await owner.api.get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
    const found = rooms.find((room) => room.kind === kind);
    if (!found) throw new Error(`no ${kind} conversation`);
    return found;
  };

  const connect = (token: string) => {
    const socket = io(`${url}/chat`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    const events: ChatEvent[] = [];
    socket.on('event', (event: ChatEvent) => events.push(event));
    sockets.push(socket);
    return { socket, events, ready: new Promise<void>((resolve) => socket.once('ready', () => resolve())) };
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
  });

  afterAll(async () => {
    for (const socket of sockets) socket.close();
    await deleteTestTenants(prisma, createdTenants);
    await app.close();
  });

  describe('the read pointer', () => {
    it('counts what another person sends after the caller read', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);

      const first = await say(b, talk.id, 'one');
      expect((await view(a, talk.id)).unread_count).toBe(1);
      await read(a, talk.id, first).expect(204);
      expect((await view(a, talk.id)).unread_count).toBe(0);

      await say(b, talk.id, 'two');
      expect((await view(a, talk.id)).unread_count).toBe(1);
      expect(await totals(a)).toEqual({ ...none, conversations: 1, messages: 1 });
      // The author is never behind on their own messages.
      expect((await view(b, talk.id)).unread_count).toBe(0);
    });

    it('moves forward only: an older or the same id is a no-op', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const m1 = await say(b, talk.id, 'one');
      const m2 = await say(b, talk.id, 'two');

      await read(a, talk.id, m2).expect(204);
      await read(a, talk.id, m1).expect(204);
      await read(a, talk.id, m2).expect(204);
      expect(await pointer(w, talk.id, a.id)).toBe(m2.id);
    });

    it('refuses a message that is not on the main timeline of that conversation as a 404', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const other = await group(a, [b], 'Other');
      const root = await say(b, talk.id, 'root');
      const threadReply = await reply(b, talk.id, root, 'in the thread');
      const elsewhere = await say(b, other.id, 'elsewhere');

      await read(a, talk.id, threadReply).expect(404);
      await read(a, talk.id, elsewhere).expect(404);
      await a.api.post(`/chat/conversations/${talk.id}/unread`, { message_id: elsewhere.id }).expect(404);
      await a.api.post('/chat/conversations/00000000-0000-4000-8000-000000000000/read', { message_id: root.id }).expect(404);
      await a.api.post(`/chat/conversations/${talk.id}/read`, { message_id: 'nope' }).expect(400);
    });

    it('marks unread from a message: the pointer goes to the one before it', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const m1 = await say(b, talk.id, 'one');
      const m2 = await say(b, talk.id, 'two');
      const m3 = await say(b, talk.id, 'three');
      const m4 = await say(b, talk.id, 'four');
      await read(a, talk.id, m4).expect(204);
      expect((await view(a, talk.id)).unread_count).toBe(0);

      await a.api.post(`/chat/conversations/${talk.id}/unread`, { message_id: m3.id }).expect(204);
      expect(await pointer(w, talk.id, a.id)).toBe(m2.id);
      expect((await view(a, talk.id)).unread_count).toBe(2);
      const history = (await a.api.get(`/chat/conversations/${talk.id}/messages`).expect(200)).body as { first_unread_message_id: string | null };
      expect(history.first_unread_message_id).toBe(m3.id);

      // From the first real message the pointer lands on the group's system line, and the whole talk is unread.
      await a.api.post(`/chat/conversations/${talk.id}/unread`, { message_id: m1.id }).expect(204);
      expect((await view(a, talk.id)).unread_count).toBe(4);
    });

    it('moves the pointer to nothing when the message is the first of the timeline', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const direct = (await a.api.post('/chat/direct', { user_id: b.id }).expect(201)).body as ChatConversationView;
      const m1 = await say(b, direct.id, 'one');
      await read(a, direct.id, m1).expect(204);

      await a.api.post(`/chat/conversations/${direct.id}/unread`, { message_id: m1.id }).expect(204);
      expect(await pointer(w, direct.id, a.id)).toBeNull();
      expect((await view(a, direct.id)).unread_count).toBe(1);
    });

    it('sends read.updated to the readers and unread.changed to the caller', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const m1 = await say(b, talk.id, 'one');

      const mine = connect(a.token);
      const theirs = connect(b.token);
      await Promise.all([mine.ready, theirs.ready]);
      await read(a, talk.id, m1).expect(204);

      const updated = await waitFor(async () =>
        theirs.events.find((event): event is Extract<ChatEvent, { type: 'read.updated' }> => event.type === 'read.updated'),
      );
      expect(updated).toMatchObject({ conversation_id: talk.id, data: { user_id: a.id, last_read_message_id: m1.id } });
      const changed = await waitFor(async () =>
        mine.events.find((event): event is Extract<ChatEvent, { type: 'unread.changed' }> => event.type === 'unread.changed'),
      );
      expect(changed.conversation_id).toBeNull();
      expect(changed.data.totals).toEqual(none);
      // Reading again changes nothing, so nothing more is sent.
      const before = theirs.events.filter((event) => event.type === 'read.updated').length;
      await read(a, talk.id, m1).expect(204);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(theirs.events.filter((event) => event.type === 'read.updated')).toHaveLength(before);
    });

    it('sends unread.changed to the person a new message is for, not to its author', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);

      const mine = connect(a.token);
      const theirs = connect(b.token);
      await Promise.all([mine.ready, theirs.ready]);
      await say(b, talk.id, 'hello');

      const changed = await waitFor(async () =>
        mine.events.find((event): event is Extract<ChatEvent, { type: 'unread.changed' }> => event.type === 'unread.changed'),
      );
      expect(changed.data).toEqual({ organisation_id: null, totals: { ...none, conversations: 1, messages: 1 } });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(theirs.events.some((event) => event.type === 'unread.changed')).toBe(false);
    });
  });

  describe('seen by', () => {
    it('lists the readers whose pointer reached the message, and not the author', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const c = await staff(w, 'Cy');
      const talk = await group(a, [b, c]);
      const m1 = await say(a, talk.id, 'one');
      const m2 = await say(a, talk.id, 'two');

      expect((await a.api.get(`/chat/messages/${m1.id}/seen-by`).expect(200)).body).toEqual([]);
      await read(b, talk.id, m2).expect(204);
      await read(c, talk.id, m1).expect(204);

      const res = await a.api.get(`/chat/messages/${m1.id}/seen-by`).expect(200);
      expectDocumented(z.array(chatPersonSchema), res.body);
      expect((res.body as ChatPerson[]).map((person) => person.name)).toEqual(['Bea', 'Cy']);
      const second = (await a.api.get(`/chat/messages/${m2.id}/seen-by`).expect(200)).body as ChatPerson[];
      expect(second.map((person) => person.name)).toEqual(['Bea']);

      const history = (await a.api.get(`/chat/conversations/${talk.id}/messages`).expect(200)).body as { data: ChatMessageView[] };
      expect(history.data.find((message) => message.id === m1.id)?.seen_count).toBe(2);
      expect(history.data.find((message) => message.id === m2.id)?.seen_count).toBe(1);
    });

    it('is a 404 for a message the caller cannot read', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const outsider = await staff(w, 'Out');
      const talk = await group(a, [b]);
      const m1 = await say(a, talk.id, 'private');

      await outsider.api.get(`/chat/messages/${m1.id}/seen-by`).expect(404);
    });

    it('counts thread replies by the thread pointer', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const root = await say(a, talk.id, 'root');
      const first = await reply(b, talk.id, root, 'first');
      const second = await reply(b, talk.id, root, 'second');

      await a.api.post(`/chat/messages/${root.id}/thread/read`, { message_id: first.id }).expect(204);
      expect(((await a.api.get(`/chat/messages/${first.id}/seen-by`).expect(200)).body as ChatPerson[]).map((person) => person.id)).toEqual([a.id]);
      expect((await a.api.get(`/chat/messages/${second.id}/seen-by`).expect(200)).body).toEqual([]);
    });
  });

  describe('totals', () => {
    it('skips a muted conversation, but its mention still counts', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const loud = await group(a, [b], 'Loud');
      const quiet = await group(a, [b], 'Quiet');
      await a.api.post(`/chat/conversations/${quiet.id}/mute`, { until: '2099-01-01T00:00:00.000Z' }).expect(200);

      await say(b, quiet.id, 'noise');
      await say(b, quiet.id, `Over to you <@${a.id}>`);
      expect(await totals(a)).toEqual({ ...none, mentions: 1 });

      await say(b, loud.id, 'hello');
      expect(await totals(a)).toEqual({ ...none, conversations: 1, messages: 1, mentions: 1 });
      // The conversation itself still shows its own counts.
      expect(await view(a, quiet.id)).toMatchObject({ unread_count: 2, mention_count: 1 });
    });

    it('adds nothing for an order conversation staff do not follow, and counts it once they do', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const buyer = await customerPerson(w);
      const room = await roomOf(w, 'order_customer');

      await say(buyer, room.id, 'Where is it?');
      // The inbox notice made the owner follow the room (chat.inbox); unfollowing is what this case is about.
      await a.api.post(`/chat/conversations/${room.id}/unfollow`).expect(200);
      expect(await totals(a)).toMatchObject({ conversations: 0, messages: 0, waiting: 0 });
      expect((await view(a, room.id)).unread_count).toBe(1);

      await a.api.post(`/chat/conversations/${room.id}/follow`).expect(200);
      expect(await totals(a)).toMatchObject({ conversations: 1, messages: 1 });
      await a.api.post(`/chat/conversations/${room.id}/unfollow`).expect(200);
      expect(await totals(a)).toMatchObject({ conversations: 0, messages: 0 });
    });

    it('counts unanswered rooms for staff with chat.inbox, followed or not, and 0 for the rest', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const plain = await staff(w, 'Plain');
      const buyer = await customerPerson(w);
      const room = await roomOf(w, 'order_customer');
      await say(buyer, room.id, 'Hello?');
      // The inbox notice made the owner follow the room (chat.inbox); unfollowed, it is still unanswered but not waiting.
      await a.api.post(`/chat/conversations/${room.id}/unfollow`).expect(200);

      expect(await totals(a)).toMatchObject({ unanswered: 1, waiting: 0 });
      expect(await totals(plain)).toEqual(none);

      // A reply from staff answers it.
      await say(a, room.id, 'On its way');
      expect(await totals(a)).toMatchObject({ unanswered: 0, waiting: 0 });
    });

    it('counts a followed customer room waiting for staff as waiting, and drops it once staff reply', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const buyer = await customerPerson(w);
      const room = await roomOf(w, 'order_customer');
      await a.api.post(`/chat/conversations/${room.id}/follow`).expect(200);

      await say(buyer, room.id, 'Any news?');
      expect(await totals(a)).toMatchObject({ waiting: 1, unanswered: 1, conversations: 1, messages: 1 });
      // A buyer is never counted as waiting for anybody.
      expect(await totals(buyer)).toMatchObject({ waiting: 0, unanswered: 0 });

      await say(a, room.id, 'Shipping today');
      expect(await totals(a)).toMatchObject({ waiting: 0, unanswered: 0, conversations: 0, messages: 0 });
    });

    it('counts the unread replies of threads the caller follows, and reading the thread clears them', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const root = await say(a, talk.id, 'root');
      await read(a, talk.id, root).expect(204);
      const r1 = await reply(b, talk.id, root, 'one');
      const r2 = await reply(b, talk.id, root, 'two');

      // Replies are outside the main timeline.
      expect((await view(a, talk.id)).unread_count).toBe(0);
      expect(await totals(a)).toEqual({ ...none, threads: 2 });
      const history = (await a.api.get(`/chat/conversations/${talk.id}/messages`).expect(200)).body as { data: ChatMessageView[] };
      expect(history.data.find((message) => message.id === root.id)?.thread?.unread_count).toBe(2);

      await a.api.post(`/chat/messages/${root.id}/thread/read`, { message_id: r1.id }).expect(204);
      expect((await totals(a)).threads).toBe(1);
      await a.api.post(`/chat/messages/${root.id}/thread/read`, { message_id: r2.id }).expect(204);
      await a.api.post(`/chat/messages/${root.id}/thread/read`, { message_id: r1.id }).expect(204);
      expect(await totals(a)).toEqual(none);
    });

    it('follows a thread the caller wrote in or was mentioned in', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const c = await staff(w, 'Cy');
      const talk = await group(a, [b, c]);
      const root = await say(b, talk.id, 'root');
      await reply(c, talk.id, root, 'mine');
      // Cy wrote in it, so Cy follows; the owner is mentioned, so the owner follows.
      await reply(b, talk.id, root, `Thanks, <@${a.id}> please look`);

      expect((await totals(c)).threads).toBe(1);
      expect((await totals(a)).threads).toBe(2);
      // Bea started the thread and wrote the last reply, so nothing is ahead of her pointer.
      expect((await totals(b)).threads).toBe(0);
    });

    it('does not count a thread the caller reads without following, or a deleted reply', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const c = await staff(w, 'Cy');
      const talk = await group(a, [b, c]);
      const root = await say(b, talk.id, 'root');
      const r1 = await reply(c, talk.id, root, 'one');
      await reply(c, talk.id, root, 'two');

      // The owner never wrote, started or was named: nothing to count.
      expect((await totals(a)).threads).toBe(0);
      await a.api.post(`/chat/messages/${root.id}/thread/read`, { message_id: r1.id }).expect(204);
      const state = await prisma.inTenant(w.id, (tx) =>
        tx.chatThreadState.findUniqueOrThrow({ where: { rootMessageId_userId: { rootMessageId: root.id, userId: a.id } } }),
      );
      expect(state.following).toBe(false);
      expect((await totals(a)).threads).toBe(0);

      await c.api.delete(`/chat/messages/${r1.id}`).expect(204);
      expect((await totals(b)).threads).toBe(1);
    });
  });

  describe('archived conversations', () => {
    it('come back on a new message, unless the person muted them', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const c = await staff(w, 'Cy');
      const talk = await group(a, [b, c]);
      await b.api.post(`/chat/conversations/${talk.id}/archive`).expect(200);
      await c.api.post(`/chat/conversations/${talk.id}/mute`, { until: '2099-01-01T00:00:00.000Z' }).expect(200);
      await c.api.post(`/chat/conversations/${talk.id}/archive`).expect(200);
      expect((await view(b, talk.id)).archived).toBe(true);

      await say(a, talk.id, 'back again');

      expect((await view(b, talk.id)).archived).toBe(false);
      expect((await stateOf(w, talk.id, b.id))?.archivedAt).toBeNull();
      expect((await view(c, talk.id)).archived).toBe(true);
      expect((await stateOf(w, talk.id, c.id))?.archivedAt).not.toBeNull();
    });
  });

  describe('GET /chat/threads', () => {
    it('lists a followed thread with its two latest replies and unread count, and unread=true hides it once read', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const root = await say(a, talk.id, 'root');
      await reply(b, talk.id, root, 'one');
      const r2 = await reply(b, talk.id, root, 'two');
      const r3 = await reply(b, talk.id, root, 'three');
      // A second thread with a newer reply comes first.
      const other = await say(a, talk.id, 'second root');
      const o1 = await reply(b, talk.id, other, 'newer');

      const res = await a.api.get('/chat/threads').expect(200);
      expectDocumented(pageSchema(threadItemSchema), res.body);
      const page = res.body as { data: ThreadItem[]; next_cursor: string | null };
      expect(page.data.map((item) => item.root.id)).toEqual([other.id, root.id]);
      expect(page.data[0]).toMatchObject({ unread_count: 1, conversation: { id: talk.id } });
      expect(page.data[0].latest_replies.map((message) => message.id)).toEqual([o1.id]);
      expect(page.data[1].latest_replies.map((message) => message.id)).toEqual([r2.id, r3.id]);
      expect(page.data[1].unread_count).toBe(3);
      expect(page.data[1].root.thread).toMatchObject({ reply_count: 3, unread_count: 3 });

      await a.api.post(`/chat/messages/${root.id}/thread/read`, { message_id: r3.id }).expect(204);
      const unread = (await a.api.get('/chat/threads?unread=true').expect(200)).body as { data: ThreadItem[] };
      expect(unread.data.map((item) => item.root.id)).toEqual([other.id]);
      const all = (await a.api.get('/chat/threads').expect(200)).body as { data: ThreadItem[] };
      expect(all.data.find((item) => item.root.id === root.id)?.unread_count).toBe(0);
    });

    it('pages with a cursor, and lists nothing for a person who follows no thread', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const first = await say(a, talk.id, 'first');
      await reply(b, talk.id, first, 'x');
      const second = await say(a, talk.id, 'second');
      await reply(b, talk.id, second, 'y');

      const one = (await a.api.get('/chat/threads?limit=1').expect(200)).body as { data: ThreadItem[]; next_cursor: string | null };
      expect(one.data.map((item) => item.root.id)).toEqual([second.id]);
      expect(one.next_cursor).not.toBeNull();
      const two = (await a.api.get(`/chat/threads?limit=1&cursor=${one.next_cursor}`).expect(200)).body as { data: ThreadItem[]; next_cursor: string | null };
      expect(two.data.map((item) => item.root.id)).toEqual([first.id]);
      expect(two.next_cursor).toBeNull();

      const stranger = await staff(w, 'Out');
      expect(((await stranger.api.get('/chat/threads').expect(200)).body as { data: ThreadItem[] }).data).toEqual([]);
    });
  });

  describe('GET /chat/mentions', () => {
    it('lists a direct mention and an @everyone one, and unread turns false after reading', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      // Written first, so the caller's own send does not move the pointer past what follows.
      await say(a, talk.id, `My own <@${b.id}>`);
      const direct = await say(b, talk.id, `Hi <@${a.id}>`);
      const everyone = await say(b, talk.id, '<!everyone> standup');
      await say(b, talk.id, 'nothing for you');

      const res = await a.api.get('/chat/mentions').expect(200);
      expectDocumented(pageSchema(mentionItemSchema), res.body);
      const page = res.body as { data: MentionItem[] };
      expect(page.data.map((item) => item.message.id)).toEqual([everyone.id, direct.id]);
      expect(page.data.every((item) => item.unread && item.conversation.id === talk.id)).toBe(true);
      expect(await totals(a)).toMatchObject({ mentions: 2 });

      await read(a, talk.id, everyone).expect(204);
      const after = (await a.api.get('/chat/mentions').expect(200)).body as { data: MentionItem[] };
      expect(after.data.map((item) => item.unread)).toEqual([false, false]);
      expect(((await a.api.get('/chat/mentions?unread=true').expect(200)).body as { data: MentionItem[] }).data).toEqual([]);
      expect((await totals(a)).mentions).toBe(0);
    });

    it('marks a thread mention unread against the thread pointer', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const root = await say(a, talk.id, 'root');
      const mention = await reply(b, talk.id, root, `Ping <@${a.id}>`);
      await read(a, talk.id, root).expect(204);

      const before = (await a.api.get('/chat/mentions?unread=true').expect(200)).body as { data: MentionItem[] };
      expect(before.data.map((item) => item.message.id)).toEqual([mention.id]);
      await a.api.post(`/chat/messages/${root.id}/thread/read`, { message_id: mention.id }).expect(204);
      const after = (await a.api.get('/chat/mentions').expect(200)).body as { data: MentionItem[] };
      expect(after.data).toHaveLength(1);
      expect(after.data[0].unread).toBe(false);
    });

    it('does not list a deleted mention', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(b, talk.id, `Hi <@${a.id}>`);
      await b.api.delete(`/chat/messages/${message.id}`).expect(204);

      expect(((await a.api.get('/chat/mentions').expect(200)).body as { data: MentionItem[] }).data).toEqual([]);
      expect((await totals(a)).mentions).toBe(0);
    });
  });

  describe('the list filters', () => {
    it('unread=true keeps the conversations with an unread message anywhere past the pointer, not only a last one', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const busy = await group(a, [b], 'Busy');
      const calm = await group(a, [b], 'Calm');
      const early = await say(b, busy.id, 'first');
      await say(b, busy.id, 'second');
      await read(a, busy.id, early).expect(204);
      const seen = await say(b, calm.id, 'seen');
      await read(a, calm.id, seen).expect(204);

      const ids = (await a.api.get('/chat/conversations?unread=true').expect(200)).body as { data: ChatConversationView[] };
      expect(ids.data.map((row) => row.id)).toEqual([busy.id]);
    });
  });
});
