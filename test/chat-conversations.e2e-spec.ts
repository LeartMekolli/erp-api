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
import { chatPersonSchema, conversationSchema } from '../src/modules/chat/chat-response';
import type { ChatConversationView } from '../src/modules/chat/chat-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';

const conversationPage = pageSchema(conversationSchema);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Conversations: the list, direct messages, groups, following and an order's conversations. */
describe('chat: conversations', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let url: string;
  const createdTenants: string[] = [];
  const sockets: Socket[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  /** A client signed in as one person; unlike the fixtures' client it can also DELETE. */
  const api = (token: string) => ({
    get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
    put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
    delete: (path: string) => http().delete(path).set('Authorization', `Bearer ${token}`),
  });
  type Api = ReturnType<typeof api>;
  const tokenOf = async (tenantId: string, userId: string) => (await tokens.issueForUser(tenantId, userId)).accessToken;
  const as = (token: string) => api(token);

  const workspace = () => orderWorkspace(prisma, tokens, as, { runMetal, createdTenants });

  /** The owner as a client, with the order's conversations as it lists them. */
  const owner = async (w: OrderWorkspace) => api(await tokenOf(w.id, w.ownerId));
  const member = async (w: OrderWorkspace, name: string): Promise<{ id: string; api: Api; token: string }> => {
    const user = await createTestUser(prisma, w.id, { roles: ['member'], name });
    const token = await tokenOf(w.id, user.id);
    return { id: user.id, api: api(token), token };
  };
  const personId = async (w: OrderWorkspace, organisationType: 'partner' | 'customer', organisationId: string) =>
    (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType, organisationId }, select: { userId: true } }),
      )
    ).userId;
  const personApi = async (w: OrderWorkspace, organisationType: 'partner' | 'customer', organisationId: string) =>
    api(await tokenOf(w.id, await personId(w, organisationType, organisationId)));

  const roomsOf = async (w: OrderWorkspace, order: Order) => {
    const body = (await (await owner(w)).get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
    return body;
  };
  const roomOfKind = (rooms: ChatConversationView[], kind: string) => {
    const found = rooms.find((room) => room.kind === kind);
    if (!found) throw new Error(`no ${kind} conversation`);
    return found;
  };

  /** A message written straight to the database: sending is Task 5's route. */
  const say = (w: OrderWorkspace, conversationId: string, authorUserId: string, body: string, at: Date = new Date()) =>
    prisma.inTenant(w.id, async (tx) => {
      const message = await tx.chatMessage.create({ data: { conversationId, kind: 'user', authorUserId, body, createdAt: at } });
      await tx.chatConversation.update({ where: { id: conversationId }, data: { lastMessageId: message.id, lastMessageAt: at } });
      return message;
    });

  const group = async (client: Api, title: string, memberIds: string[]) =>
    (await client.post('/chat/groups', { title, member_ids: memberIds }).expect(201)).body as ChatConversationView;
  const listIds = async (client: Api, query = '') =>
    ((await client.get(`/chat/conversations${query}`).expect(200)).body as { data: ChatConversationView[] }).data.map((row) => row.id);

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

  describe('direct conversations', () => {
    it('is one per pair, whoever asks first', async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');

      const first = await a.post('/chat/direct', { user_id: b.id }).expect(201);
      expectDocumented(conversationSchema, first.body);
      const body = first.body as ChatConversationView;
      expect(body).toMatchObject({ kind: 'direct', title: null, other_person: { id: b.id, name: 'Bea', kind: 'staff', active: true } });
      expect(body.members.map((person) => person.id).sort()).toEqual([w.ownerId, b.id].sort());

      const again = await a.post('/chat/direct', { user_id: b.id }).expect(200);
      const reverse = await b.api.post('/chat/direct', { user_id: w.ownerId }).expect(200);
      expect((again.body as ChatConversationView).id).toBe(body.id);
      expect((reverse.body as ChatConversationView).id).toBe(body.id);
      expect((reverse.body as ChatConversationView).other_person?.id).toBe(w.ownerId);
    });

    it('is a 404 for a person who is not a contact, such as oneself', async () => {
      const w = await workspace();
      const a = await owner(w);
      await a.post('/chat/direct', { user_id: w.ownerId }).expect(404);
    });

    it("lets staff open one with a partner's person, who may answer a staff member only after that member wrote to them", async () => {
      const w = await workspace();
      const order = await w.placed();
      const castcoPerson = await personId(w, 'partner', w.castco.id);
      const a = await owner(w);
      const m = await member(w, 'Mo');

      const opened = await a.post('/chat/direct', { user_id: castcoPerson }).expect(201);
      expectDocumented(conversationSchema, opened.body);

      const castco = await personApi(w, 'partner', w.castco.id);
      // The partner's person starts with no staff to write to.
      // A partner person uses the partner portal routes: `/chat` is for staff.
      const portal = `/partner-portal/partners/${w.castco.id}/chat`;
      await castco.post(`${portal}/direct`, { user_id: m.id }).expect(404);
      const people = await castco.get(`${portal}/people`).expect(200);
      expectDocumented(pageSchema(chatPersonSchema), people.body);
      expect((people.body as { data: unknown[] }).data).toEqual([]);

      const rooms = await roomsOf(w, order);
      const room = rooms.find((candidate) => candidate.kind === 'order_partner');
      await say(w, room!.id, m.id, 'Hello CastCo');
      await castco.post(`${portal}/direct`, { user_id: m.id }).expect(201);
      const after = (await castco.get(`${portal}/people`).expect(200)).body as { data: { id: string }[] };
      expect(after.data.map((person) => person.id)).toEqual([m.id]);
    });

    it('lists people the caller may write to, a page at a time, and filters them by name', async () => {
      const w = await workspace();
      const a = await owner(w);
      await member(w, 'Zed Quill');
      await member(w, 'Ana Quill');
      const page = await a.get('/chat/people?limit=1').expect(200);
      expectDocumented(pageSchema(chatPersonSchema), page.body);
      expect((page.body as { next_cursor: string | null }).next_cursor).not.toBeNull();

      const found = (await a.get('/chat/people?q=quill').expect(200)).body as { data: { name: string }[] };
      expect(found.data.map((person) => person.name).sort()).toEqual(['Ana Quill', 'Zed Quill']);
    });
  });

  describe('groups', () => {
    it('refuses a title of 0 or 81 characters as a 400 on title, and a non-staff member', async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');
      for (const title of ['', ' ', 'x'.repeat(81)]) {
        const res = await a.post('/chat/groups', { title, member_ids: [b.id] }).expect(400);
        expect((res.body as { errors: { path: string }[] }).errors.map((error) => error.path)).toEqual(['title']);
      }
      await a.post('/chat/groups', { title: 'x'.repeat(80), member_ids: [b.id] }).expect(201);

      const castcoPerson = await personId(w, 'partner', w.castco.id);
      const res = await a.post('/chat/groups', { title: 'Partners', member_ids: [castcoPerson] }).expect(400);
      expect((res.body as { errors: { path: string }[] }).errors[0].path).toBe('member_ids');
    });

    it('is created with a system line, renamed, and grown', async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');
      const c = await member(w, 'Cy');

      const created = await group(a, 'Ops', [b.id]);
      expectDocumented(conversationSchema, created);
      expect(created).toMatchObject({ kind: 'group', title: 'Ops', read_only: false, following: null, order: null, jobs: null });
      expect(created.members).toHaveLength(2);
      expect(created.last_message?.preview).toMatch(/created the group$/);

      const renamed = await b.api.patch(`/chat/groups/${created.id}`, { title: 'Operations' }).expect(200);
      expectDocumented(conversationSchema, renamed.body);
      expect(renamed.body).toMatchObject({ title: 'Operations' });
      expect((renamed.body as ChatConversationView).last_message?.preview).toBe('Bea renamed the group to Operations');

      const grown = await a.post(`/chat/groups/${created.id}/members`, { user_ids: [c.id, b.id] }).expect(201);
      expectDocumented(conversationSchema, grown.body);
      expect((grown.body as ChatConversationView).members.map((person) => person.id).sort()).toEqual([w.ownerId, b.id, c.id].sort());
      const lines = await prisma.inTenant(w.id, (tx) =>
        tx.chatMessage.findMany({ where: { conversationId: created.id, kind: 'system' }, orderBy: { id: 'asc' } }),
      );
      // Bea was already in: one member_added, for Cy.
      expect(lines.map((line) => line.systemEvent)).toEqual(['group_created', 'renamed', 'member_added']);
      expect(lines[1]).toMatchObject({ systemOldTitle: 'Ops', systemNewTitle: 'Operations' });
      expect(lines[2].systemSubjectUserId).toBe(c.id);

      // A person outside the group does not find it.
      const outsider = await member(w, 'Out');
      await outsider.api.patch(`/chat/groups/${created.id}`, { title: 'Mine' }).expect(404);
      await outsider.api.get(`/chat/conversations/${created.id}`).expect(404);
    });

    it('lets only the creator or a moderator remove a member, who then loses the group and hears of it', async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');
      const c = await member(w, 'Cy');
      const created = await group(a, 'Ops', [b.id, c.id]);

      // Bea is a member, not the creator, and holds no chat.moderate: her view says so.
      expect((await b.api.get(`/chat/conversations/${created.id}`).expect(200)).body).toMatchObject({ can_remove_members: false });
      await b.api.delete(`/chat/groups/${created.id}/members/${c.id}`).expect(403);

      const cySocket = connect(c.token);
      await cySocket.ready;
      const removed = await a.delete(`/chat/groups/${created.id}/members/${c.id}`).expect(200);
      expectDocumented(conversationSchema, removed.body);
      expect(removed.body).toMatchObject({ can_remove_members: true });
      expect((removed.body as ChatConversationView).members.map((person) => person.id).sort()).toEqual([w.ownerId, b.id].sort());

      await waitFor(async () =>
        cySocket.events.some((event) => event.type === 'conversation.removed' && event.conversation_id === created.id) ? true : undefined,
      );
      await c.api.get(`/chat/conversations/${created.id}`).expect(404);
      expect(await listIds(c.api)).not.toContain(created.id);
      // Removing someone who is not in it is a 404.
      await a.delete(`/chat/groups/${created.id}/members/${c.id}`).expect(404);
    });

    it('lets someone who left read the group up to when they left, read-only, and closes it when the last member leaves', async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');
      const created = await group(a, 'Ops', [b.id]);

      const left = await b.api.post(`/chat/groups/${created.id}/leave`).expect(200);
      expectDocumented(conversationSchema, left.body);
      expect(left.body).toMatchObject({ read_only: true, read_only_reason: 'left_group' });
      // Their list no longer carries it, but they still read it.
      expect(await listIds(b.api)).not.toContain(created.id);
      const read = await b.api.get(`/chat/conversations/${created.id}`).expect(200);
      expect(read.body).toMatchObject({ read_only_reason: 'left_group' });

      // What is said after they left is not theirs to see, even as the last message.
      await pause(5);
      await a.patch(`/chat/groups/${created.id}`, { title: 'Ops 2' }).expect(200);
      const after = (await b.api.get(`/chat/conversations/${created.id}`).expect(200)).body as ChatConversationView;
      expect(after.last_message?.preview ?? '').not.toContain('renamed');
      await b.api.post(`/chat/groups/${created.id}/leave`).expect(409);
      await b.api.patch(`/chat/groups/${created.id}`, { title: 'Back' }).expect(409);

      await a.post(`/chat/groups/${created.id}/leave`).expect(200);
      const closed = await prisma.inTenant(w.id, (tx) => tx.chatConversation.findUniqueOrThrow({ where: { id: created.id } }));
      expect(closed.closedAt).not.toBeNull();
      const view = (await a.get(`/chat/conversations/${created.id}`).expect(200)).body as ChatConversationView;
      expect(view).toMatchObject({ read_only: true, read_only_reason: 'group_closed' });
    });

    it('lets a moderator who is not in the group remove a member', async () => {
      const w = await workspace();
      const a = await member(w, 'Creator');
      const b = await member(w, 'Bea');
      const created = await group(a.api, 'Ops', [b.id]);
      // A creator without chat.moderate may remove; the view tells them.
      expect((await a.api.get(`/chat/conversations/${created.id}`).expect(200)).body).toMatchObject({ can_remove_members: true });
      // The workspace owner holds chat.moderate.
      const moderator = await owner(w);
      const removed = await moderator.delete(`/chat/groups/${created.id}/members/${b.id}`).expect(200);
      expect(removed.body).toMatchObject({ can_remove_members: true });
      await b.api.get(`/chat/conversations/${created.id}`).expect(404);
    });
  });

  describe('lists', () => {
    it("lists a person's groups and direct conversations, newest activity first, with a cursor", async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');
      const first = await group(a, 'First', [b.id]);
      await pause(5);
      const second = await group(a, 'Second', [b.id]);
      const direct = (await a.post('/chat/direct', { user_id: b.id }).expect(201)).body as ChatConversationView;

      const all = await a.get('/chat/conversations').expect(200);
      expectDocumented(conversationPage, all.body);
      // A direct conversation with no message has no activity yet, so it comes last.
      expect(await listIds(a)).toEqual([second.id, first.id, direct.id]);

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = (await a.get(`/chat/conversations?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`).expect(200)).body as {
          data: { id: string }[];
          next_cursor: string | null;
        };
        seen.push(...page.data.map((row) => row.id));
        cursor = page.next_cursor;
      } while (cursor);
      expect(seen).toEqual([second.id, first.id, direct.id]);

      expect(await listIds(a, '?kind=group')).toEqual([second.id, first.id]);
      expect(await listIds(a, '?kind=direct')).toEqual([direct.id]);
      expect(await listIds(a, '?q=sec')).toEqual([second.id]);
      expect(await listIds(a, '?q=bea')).toEqual([second.id, first.id, direct.id]);
    });

    it('shows an order conversation after follow and drops it after unfollow', async () => {
      const w = await workspace();
      const order = await w.placed();
      const a = await owner(w);
      const team = roomOfKind(await roomsOf(w, order), 'order_team');
      expect(await listIds(a)).not.toContain(team.id);

      const followed = await a.post(`/chat/conversations/${team.id}/follow`).expect(200);
      expectDocumented(conversationSchema, followed.body);
      expect(followed.body).toMatchObject({ following: true });
      expect(await listIds(a)).toContain(team.id);
      expect(await listIds(a, `?order_id=${order.id}`)).toEqual([team.id]);

      const unfollowed = await a.post(`/chat/conversations/${team.id}/unfollow`).expect(200);
      expectDocumented(conversationSchema, unfollowed.body);
      expect(unfollowed.body).toMatchObject({ following: false });
      expect(await listIds(a)).not.toContain(team.id);
    });

    it('answers a 400 to follow on a conversation that is not an order conversation', async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');
      const created = await group(a, 'Ops', [b.id]);
      await a.post(`/chat/conversations/${created.id}/follow`).expect(400);
      await a.post(`/chat/conversations/${created.id}/unfollow`).expect(400);
    });

    it('mutes and archives for the caller only, and archived ones leave the default list', async () => {
      const w = await workspace();
      const a = await owner(w);
      const b = await member(w, 'Bea');
      const created = await group(a, 'Ops', [b.id]);

      const until = new Date(Date.now() + 3_600_000).toISOString();
      const muted = await a.post(`/chat/conversations/${created.id}/mute`, { until }).expect(200);
      expectDocumented(conversationSchema, muted.body);
      expect(new Date((muted.body as ChatConversationView).muted_until as string).toISOString()).toBe(until);
      expect(((await b.api.get(`/chat/conversations/${created.id}`).expect(200)).body as ChatConversationView).muted_until).toBeNull();
      const unmuted = await a.post(`/chat/conversations/${created.id}/mute`, { until: null }).expect(200);
      expect((unmuted.body as ChatConversationView).muted_until).toBeNull();
      await a.post(`/chat/conversations/${created.id}/mute`, { until: 'tomorrow' }).expect(400);

      const archived = await a.post(`/chat/conversations/${created.id}/archive`).expect(200);
      expectDocumented(conversationSchema, archived.body);
      expect(archived.body).toMatchObject({ archived: true });
      expect(await listIds(a)).not.toContain(created.id);
      expect(await listIds(a, '?archived=true')).toEqual([created.id]);
      expect(await listIds(b.api)).toContain(created.id);

      const back = await a.post(`/chat/conversations/${created.id}/unarchive`).expect(200);
      expect(back.body).toMatchObject({ archived: false });
      expect(await listIds(a)).toContain(created.id);
    });

    it('refuses unanswered=true without chat.inbox, and lists the unanswered rooms for a holder, followed or not', async () => {
      const w = await workspace();
      const order = await w.placed();
      const a = await owner(w);
      const m = await member(w, 'Mo');
      await m.api.get('/chat/conversations?unanswered=true').expect(403);
      expect(await listIds(m.api, '?unanswered=false')).toEqual([]);

      const customerRoom = roomOfKind(await roomsOf(w, order), 'order_customer');
      expect(await listIds(a, '?unanswered=true')).toEqual([]);
      await say(w, customerRoom.id, await personId(w, 'customer', w.luna), 'Where is my order?');
      await prisma.inTenant(w.id, (tx) => tx.chatConversation.update({ where: { id: customerRoom.id }, data: { unansweredSince: new Date() } }));
      expect(await listIds(a, '?unanswered=true')).toEqual([customerRoom.id]);
      const view = (await a.get(`/chat/conversations/${customerRoom.id}`).expect(200)).body as ChatConversationView;
      expect(view.unanswered).toBe(true);
    });

    it('need_you keeps a conversation with an unread mention and a followed customer room waiting for staff', async () => {
      const w = await workspace();
      const order = await w.placed();
      const a = await owner(w);
      const m = await member(w, 'Mo');
      const rooms = await roomsOf(w, order);
      const team = roomOfKind(rooms, 'order_team');
      const customerRoom = roomOfKind(rooms, 'order_customer');
      await a.post(`/chat/conversations/${team.id}/follow`).expect(200);
      await a.post(`/chat/conversations/${customerRoom.id}/follow`).expect(200);

      const buyer = await personId(w, 'customer', w.luna);
      await say(w, customerRoom.id, buyer, 'Is it shipped?');
      await prisma.inTenant(w.id, (tx) => tx.chatConversation.update({ where: { id: customerRoom.id }, data: { unansweredSince: new Date() } }));

      const talk = await group(a, 'Talk', [m.id]);
      const mention = await say(w, talk.id, m.id, `Hi <@${w.ownerId}>`);
      await prisma.inTenant(w.id, (tx) => tx.chatMention.create({ data: { messageId: mention.id, userId: w.ownerId } }));
      // A group with no mention, which is not what the caller is needed in.
      await group(a, 'Quiet', [m.id]);

      const need = await listIds(a, '?need_you=true');
      expect(need.sort()).toEqual([customerRoom.id, talk.id].sort());

      // Once read, the mention no longer asks for the caller.
      await prisma.inTenant(w.id, (tx) =>
        tx.chatUserState.create({ data: { conversationId: talk.id, userId: w.ownerId, lastReadMessageId: mention.id } }),
      );
      expect(await listIds(a, '?need_you=true')).toEqual([customerRoom.id]);
      expect(await listIds(a, '?unread=true')).toEqual([customerRoom.id]);

      expect((await listIds(a, '?kind=order')).sort()).toEqual([customerRoom.id, team.id].sort());
    });
  });

  describe("an order's conversations", () => {
    it('lists the team, the customer and the partner, not followed, with what staff need to know', async () => {
      const w = await workspace();
      const order = await w.placed();
      const rooms = await roomsOf(w, order);
      expectDocumented(z.array(conversationSchema), rooms);
      expect(rooms.map((room) => room.kind)).toEqual(['order_team', 'order_customer', 'order_partner']);
      expect(rooms.map((room) => room.following)).toEqual([false, false, false]);
      for (const room of rooms) expect(room.order).toEqual({ id: order.id, number: order.number });

      const [team, customerRoom, partnerRoom] = rooms;
      expect(team).toMatchObject({ title: null, partner: null, jobs: null, customer: { name: 'Luna Jewels' }, unanswered: false });
      expect(customerRoom).toMatchObject({ customer: { name: 'Luna Jewels' }, partner: null, jobs: null });
      expect(partnerRoom).toMatchObject({ partner: { id: w.castco.id, name: 'CastCo' }, customer: { name: 'Luna Jewels' } });

      const line = await prisma.inTenant(w.id, (tx) =>
        tx.orderLine.findFirstOrThrow({ where: { orderId: order.id }, select: { quantity: true, product: { select: { name: true } } } }),
      );
      expect(partnerRoom.jobs).toEqual([{ group_id: order.lines[0].group_id, product: { name: line.product.name }, quantity: line.quantity }]);
    });

    it('is a 404 for an order that does not exist, and needs order.read', async () => {
      const w = await workspace();
      const a = await owner(w);
      await a.get('/orders/0194a1b0-0000-7000-8000-000000000000/conversations').expect(404);
      const castco = await personApi(w, 'partner', w.castco.id);
      await castco.get('/orders/0194a1b0-0000-7000-8000-000000000000/conversations').expect(403);
    });

    it('lists participants, the people who wrote, newest first', async () => {
      const w = await workspace();
      const order = await w.placed();
      const a = await owner(w);
      const m = await member(w, 'Mo');
      const team = roomOfKind(await roomsOf(w, order), 'order_team');
      const now = Date.now();
      await say(w, team.id, w.ownerId, 'First', new Date(now - 3000));
      await say(w, team.id, m.id, 'Second', new Date(now - 2000));
      await say(w, team.id, w.ownerId, 'Third', new Date(now - 1000));
      await say(w, team.id, m.id, 'Fourth', new Date(now - 500));

      const view = (await a.get(`/chat/conversations/${team.id}`).expect(200)).body as ChatConversationView;
      expect(view.participants.map((person) => person.id)).toEqual([m.id, w.ownerId]);
      expect(view.participants[0]).toMatchObject({ name: 'Mo', kind: 'staff', active: true });
      expect(view.last_message).toMatchObject({ preview: 'Fourth', author_name: 'Mo', deleted: false, has_attachments: false });
      // Mo's two messages are unread for the owner; the owner's own are not.
      expect(view.unread_count).toBe(2);
    });

    it("shows a partner no order, no customer person and no other partner's room, and a buyer no partner person", async () => {
      const w = await workspace();
      const order = await w.placed();
      const rooms = await roomsOf(w, order);
      const partnerRoom = roomOfKind(rooms, 'order_partner');
      const customerRoom = roomOfKind(rooms, 'order_customer');
      const team = roomOfKind(rooms, 'order_team');
      const castcoPerson = await personId(w, 'partner', w.castco.id);
      const buyer = await personId(w, 'customer', w.luna);
      await say(w, partnerRoom.id, w.ownerId, 'Please start', new Date(Date.now() - 2000));
      await say(w, partnerRoom.id, castcoPerson, 'Started', new Date(Date.now() - 1000));
      await say(w, customerRoom.id, w.ownerId, 'Welcome', new Date(Date.now() - 2000));
      await say(w, customerRoom.id, buyer, 'Hello', new Date(Date.now() - 1000));

      const castco = await personApi(w, 'partner', w.castco.id);
      const castcoChat = `/partner-portal/partners/${w.castco.id}/chat`;
      const mine = await castco.get(`${castcoChat}/conversations`).expect(200);
      expectDocumented(conversationPage, mine.body);
      const list = (mine.body as { data: ChatConversationView[] }).data;
      expect(list.map((room) => room.id)).toEqual([partnerRoom.id]);
      const view = list[0];
      expect(view).toMatchObject({ order: null, partner: null, customer: null, following: null, unanswered: false });
      expect(view.jobs).toHaveLength(1);
      expect(view.participants.map((person) => person.id).sort()).toEqual([w.ownerId, castcoPerson].sort());
      expect(JSON.stringify(view)).not.toContain(order.id);
      await castco.get(`${castcoChat}/conversations/${team.id}`).expect(404);
      await castco.get(`${castcoChat}/conversations/${customerRoom.id}`).expect(404);

      const buyerApi = await personApi(w, 'customer', w.luna);
      const theirs = (await buyerApi.get(`/portal/customers/${w.luna}/chat/conversations`).expect(200)).body as { data: ChatConversationView[] };
      expect(theirs.data.map((room) => room.id)).toEqual([customerRoom.id]);
      expect(theirs.data[0].participants.map((person) => person.id).sort()).toEqual([w.ownerId, buyer].sort());
      expect(theirs.data[0]).toMatchObject({ order: { id: order.id, number: order.number }, partner: null, customer: null, jobs: null });

      // Following and the inbox are staff's: the staff routes refuse outsiders, and the portals have neither.
      await buyerApi.post(`/chat/conversations/${customerRoom.id}/follow`).expect(403);
      await castco.get('/chat/conversations?unanswered=true').expect(403);
      await castco.post(`${castcoChat}/direct`, { user_id: w.ownerId }).expect(201);
    });

    it("marks CastCo's conversation read-only as job_ended after the job moves, while the new partner can write", async () => {
      const w = await workspace();
      const order = await w.placed();
      const partnerRoom = roomOfKind(await roomsOf(w, order), 'order_partner');
      const castco = await personApi(w, 'partner', w.castco.id);
      const castcoRoom = `/partner-portal/partners/${w.castco.id}/chat/conversations/${partnerRoom.id}`;
      expect(await castco.get(castcoRoom).expect(200)).toMatchObject({
        body: { read_only: false, read_only_reason: null },
      });

      await w.staff.post(`/partners/jobs/${order.lines[0].group_id}/reassign`, { partner_id: w.metalworks.id }).expect(201);

      const view = (await castco.get(castcoRoom).expect(200)).body as ChatConversationView;
      expect(view).toMatchObject({ read_only: true, read_only_reason: 'job_ended' });
      expect(view.jobs).toHaveLength(1);

      const rooms = await roomsOf(w, order);
      expect(rooms.filter((room) => room.kind === 'order_partner').map((room) => room.partner?.name)).toEqual(['CastCo', 'MetalWorks']);
    });
  });

  it('counts unread and mention_count from the main timeline: not the caller\'s own, not thread replies, not system lines', async () => {
    const w = await workspace();
    const a = await owner(w);
    const m = await member(w, 'Mo');
    const talk = await group(a, 'Talk', [m.id]);

    const first = await say(w, talk.id, m.id, 'One');
    await pause(5);
    const second = await say(w, talk.id, m.id, `Hi <@${w.ownerId}>`);
    await prisma.inTenant(w.id, (tx) => tx.chatMention.create({ data: { messageId: second.id, userId: w.ownerId } }));
    await pause(5);
    await say(w, talk.id, w.ownerId, 'Mine');
    await prisma.inTenant(w.id, (tx) =>
      tx.chatMessage.create({ data: { conversationId: talk.id, kind: 'user', authorUserId: m.id, body: 'In a thread', threadRootId: first.id } }),
    );

    const view = (await a.get(`/chat/conversations/${talk.id}`).expect(200)).body as ChatConversationView;
    expect(view).toMatchObject({ unread_count: 2, mention_count: 1 });
    const listed = ((await a.get('/chat/conversations').expect(200)).body as { data: ChatConversationView[] }).data.find((row) => row.id === talk.id);
    expect(listed).toMatchObject({ unread_count: 2, mention_count: 1 });
    // The other side sees only the owner's message.
    const theirs = (await m.api.get(`/chat/conversations/${talk.id}`).expect(200)).body as ChatConversationView;
    expect(theirs).toMatchObject({ unread_count: 1, mention_count: 0 });
  });
});
