import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import type { ChatEvent } from '../src/modules/chat/chat-events';
import { chatMessageSchema, conversationReadOnlyResponseSchema } from '../src/modules/chat/chat-response';
import type { ChatConversationView, ChatMessageView } from '../src/modules/chat/chat-response';
import { downloadUrlResponseSchema } from '../src/modules/files/file-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { measuredDesign } from './catalog-fixtures';
import { createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';
import { putToSignedUrl } from './storage';
import { waitFor } from './wait-for';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Problem = { errors?: { path: string; message: string }[]; code?: string };

/** Sending, editing and deleting messages: tokens, files, threads, following, the unanswered mark and the socket events. */
describe('chat: messages', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let url: string;
  const createdTenants: string[] = [];
  const sockets: Socket[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  // `/chat/...` is for staff. With `portal` (a partner's `/partner-portal/partners/:id/chat`), the same path goes to that portal.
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

  const owner = async (w: OrderWorkspace) => api(await tokenOf(w.id, w.ownerId));
  const member = async (w: OrderWorkspace, name: string) => {
    const user = await createTestUser(prisma, w.id, { roles: ['member'], name });
    const token = await tokenOf(w.id, user.id);
    return { id: user.id, name, api: api(token), token };
  };
  const personId = async (w: OrderWorkspace, organisationType: 'partner' | 'customer', organisationId: string) =>
    (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType, organisationId }, select: { userId: true } }),
      )
    ).userId;
  const person = async (w: OrderWorkspace, organisationType: 'partner' | 'customer', organisationId: string) => {
    const id = await personId(w, organisationType, organisationId);
    const token = await tokenOf(w.id, id);
    const portal = organisationType === 'partner' ? `/partner-portal/partners/${organisationId}/chat` : `/portal/customers/${organisationId}/chat`;
    return { id, token, api: api(token, portal) };
  };

  const roomsOf = async (w: OrderWorkspace, order: Order) =>
    (await (await owner(w)).get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
  const roomOf = (rooms: ChatConversationView[], kind: string) => {
    const found = rooms.find((room) => room.kind === kind);
    if (!found) throw new Error(`no ${kind} conversation`);
    return found;
  };
  /** An order with its rooms: team, customer and CastCo's. */
  const orderRooms = async (w: OrderWorkspace) => {
    const order = await w.placed();
    const rooms = await roomsOf(w, order);
    return { order, team: roomOf(rooms, 'order_team'), customer: roomOf(rooms, 'order_customer'), partner: roomOf(rooms, 'order_partner') };
  };
  const upload = async (w: OrderWorkspace, status = 'uploaded') => (await measuredDesign(prisma, w.id, w.ownerId, { status, measures: [] })).versionId;

  const send = (client: Api, conversationId: string, body: object) => client.post(`/chat/conversations/${conversationId}/messages`, body);
  const sent = async (client: Api, conversationId: string, body: object) => (await send(client, conversationId, body).expect(201)).body as ChatMessageView;
  const problem = (res: request.Response) => res.body as Problem;
  const paths = (res: request.Response) => (problem(res).errors ?? []).map((error) => error.path);

  const connect = (token: string) => {
    const socket = io(`${url}/chat`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    const events: ChatEvent[] = [];
    socket.on('event', (event: ChatEvent) => events.push(event));
    sockets.push(socket);
    return { socket, events, ready: new Promise<void>((resolve) => socket.once('ready', () => resolve())) };
  };
  const messageEvent = (events: ChatEvent[], type: 'message.created' | 'message.updated' | 'message.deleted', id: string) =>
    waitFor(async () =>
      events.find((event) => event.type === type && event.data.message.id === id) as Extract<ChatEvent, { type: typeof type }> | undefined,
    );

  const stateOf = (w: OrderWorkspace, conversationId: string, userId: string) =>
    prisma.inTenant(w.id, (tx) => tx.chatUserState.findUnique({ where: { conversationId_userId: { conversationId, userId } } }));
  const conversationRow = (w: OrderWorkspace, id: string) => prisma.inTenant(w.id, (tx) => tx.chatConversation.findUniqueOrThrow({ where: { id } }));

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

  describe('the body and the files', () => {
    it('refuses a body of 4001 characters, and an empty one without a file, as a 400 on body', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);

      expect(paths(await send(a, team.id, { body: 'x'.repeat(4001) }).expect(400))).toEqual(['body']);
      expect(paths(await send(a, team.id, { body: '' }).expect(400))).toEqual(['body']);
      expect(paths(await send(a, team.id, { body: '   ' }).expect(400))).toEqual(['body']);
      await send(a, team.id, { body: 'x'.repeat(4000) }).expect(201);
    });

    it('sends a file with no text, and refuses 11 files as a 400', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const file = await upload(w);

      const res = await send(a, team.id, { body: '', attachments: [file] }).expect(201);
      expectDocumented(chatMessageSchema, res.body);
      expect(res.body).toMatchObject({
        kind: 'user',
        body: '',
        attachments: [{ file_version_id: file, name: 'part.stl', content_type: 'model/stl', size: 684 }],
      });

      const eleven = Array.from({ length: 11 }, () => randomUUID());
      const refused = await send(a, team.id, { body: 'too many', attachments: eleven }).expect(400);
      expect(paths(refused).some((path) => path.startsWith('attachments'))).toBe(true);
    });

    it('answers a 404 on attachments.0 for a pending upload or a file that does not exist', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);

      const pending = await send(a, team.id, { body: 'see file', attachments: [await upload(w, 'pending')] }).expect(404);
      expect(paths(pending)).toEqual(['attachments.0']);
      const missing = await send(a, team.id, { body: 'see file', attachments: [randomUUID()] }).expect(404);
      expect(paths(missing)).toEqual(['attachments.0']);
    });

    it("gives a signed link to an attachment only to people who can read the message, and not for a file it doesn't have", async () => {
      const w = await workspace();
      const { team, partner } = await orderRooms(w);
      const a = await owner(w);
      const file = await upload(w);
      const message = await sent(a, team.id, { body: 'file', attachments: [file] });

      const link = await a.get(`/chat/messages/${message.id}/attachments/${file}/url`).expect(200);
      expectDocumented(downloadUrlResponseSchema, link.body);
      await a.get(`/chat/messages/${message.id}/attachments/${randomUUID()}/url`).expect(404);
      const castco = await person(w, 'partner', w.castco.id);
      await castco.api.get(`/chat/messages/${message.id}/attachments/${file}/url`).expect(404);

      // A partner attaches only what it uploaded itself: staff's file is a 404.
      await send(castco.api, partner.id, { body: 'mine', attachments: [file] }).expect(404);
    });

    it("lets staff attach someone else's file only with file.read", async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const accountant = await createTestUser(prisma, w.id, { roles: ['accountant'], name: 'Acc' });
      const acc = { id: accountant.id, api: api(await tokenOf(w.id, accountant.id)) };
      const group = (await a.post('/chat/groups', { title: 'Crew', member_ids: [bea.id, acc.id] }).expect(201)).body as ChatConversationView;
      const ownersFile = await upload(w);

      const refused = await send(acc.api, group.id, { body: 'see', attachments: [ownersFile] }).expect(404);
      expect(paths(refused)).toEqual(['attachments.0']);
      await sent(bea.api, group.id, { body: 'see', attachments: [ownersFile] });
    });

    it("lets a partner send a PDF it uploaded in its order conversation, which staff download", async () => {
      const w = await workspace();
      const { partner } = await orderRooms(w);
      const a = await owner(w);
      const castco = await person(w, 'partner', w.castco.id);
      const bytes = Buffer.from('a job sheet');
      const files = `/partner-portal/partners/${w.castco.id}/files`;

      const started = (
        await http()
          .post(files)
          .set('Authorization', `Bearer ${castco.token}`)
          .send({ name: 'sheet.pdf', content_type: 'application/pdf', size: bytes.length })
          .expect(201)
      ).body as { file: { id: string; kind: string }; version: { id: string }; upload: { url: string; headers: Record<string, string> } };
      expect(started.file.kind).toBe('document');
      const put = await putToSignedUrl(started.upload.url, bytes, started.upload.headers);
      await put.arrayBuffer();
      await http().post(`${files}/${started.file.id}/versions/${started.version.id}/complete`).set('Authorization', `Bearer ${castco.token}`).expect(200);

      const message = await sent(castco.api, partner.id, { body: 'job sheet', attachments: [started.version.id] });
      expect(message.attachments.map((attachment) => attachment.content_type)).toEqual(['application/pdf']);
      const link = await a.get(`/chat/messages/${message.id}/attachments/${started.version.id}/url`).expect(200);
      expectDocumented(downloadUrlResponseSchema, link.body);
    });

    it("keeps a customer's file to rooms of that customer's orders, and a partner's file away from customers and other partners", async () => {
      const w = await workspace();
      const { team, customer, partner } = await orderRooms(w);
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const group = (await a.post('/chat/groups', { title: 'Crew', member_ids: [bea.id] }).expect(201)).body as ChatConversationView;
      const dm = (await a.post('/chat/direct', { user_id: bea.id }).expect(201)).body as ChatConversationView;

      const other = ((await a.post('/customers', { name: 'Sol Studio' }).expect(201)).body as { id: string }).id;
      const ofOther = (await measuredDesign(prisma, w.id, w.ownerId, { status: 'uploaded', measures: [], customerId: other })).versionId;
      const ofLuna = (await measuredDesign(prisma, w.id, w.ownerId, { status: 'uploaded', measures: [], customerId: w.luna })).versionId;
      const ofCastco = (await measuredDesign(prisma, w.id, w.ownerId, { status: 'uploaded', measures: [], partnerId: w.castco.id })).versionId;
      const ofMetalworks = (await measuredDesign(prisma, w.id, w.ownerId, { status: 'uploaded', measures: [], partnerId: w.metalworks.id })).versionId;
      const attach = (conversationId: string, file: string) => send(a, conversationId, { body: 'file', attachments: [file] });

      // Another customer's file goes into none of Luna's order rooms.
      for (const room of [team, customer, partner]) expect(paths(await attach(room.id, ofOther).expect(404))).toEqual(['attachments.0']);
      // Luna's own goes into its order's rooms, the partner's included, but not into a group or a direct conversation.
      for (const room of [team, customer, partner]) await attach(room.id, ofLuna).expect(201);
      expect(paths(await attach(group.id, ofLuna).expect(404))).toEqual(['attachments.0']);
      await attach(dm.id, ofLuna).expect(404);

      // CastCo's file stays among staff and CastCo.
      await attach(team.id, ofCastco).expect(201);
      await attach(group.id, ofCastco).expect(201);
      await attach(partner.id, ofCastco).expect(201);
      await attach(customer.id, ofCastco).expect(404);
      await attach(partner.id, ofMetalworks).expect(404);
    });
  });

  describe('tokens', () => {
    it("refuses a mention of someone who can't read the conversation, naming the token, and accepts one who can", async () => {
      const w = await workspace();
      const { team, customer } = await orderRooms(w);
      const a = await owner(w);
      const castcoId = await personId(w, 'partner', w.castco.id);
      const buyerId = await personId(w, 'customer', w.luna);

      const refused = await send(a, team.id, { body: `Hi <@${castcoId}>` }).expect(400);
      expect(paths(refused)).toEqual(['body']);
      expect(problem(refused).errors?.[0].message).toContain(`<@${castcoId}>`);

      const ok = await send(a, customer.id, { body: `Hi <@${buyerId}>` }).expect(201);
      expectDocumented(chatMessageSchema, ok.body);
      expect((ok.body as ChatMessageView).mentions).toEqual([{ user_id: buyerId, name: 'Test User' }]);

      // A malformed token is plain text.
      const plain = await send(a, team.id, { body: 'Hi <@not-a-uuid>' }).expect(201);
      expect((plain.body as ChatMessageView).mentions).toEqual([]);
    });

    it('allows @everyone in a group and an order conversation, not in a direct conversation', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const bea = await member(w, 'Bea');

      const dm = (await a.post('/chat/direct', { user_id: bea.id }).expect(201)).body as ChatConversationView;
      const refused = await send(a, dm.id, { body: 'hey <!everyone>' }).expect(400);
      expect(paths(refused)).toEqual(['body']);
      expect(problem(refused).errors?.[0].message).toContain('<!everyone>');

      const group = (await a.post('/chat/groups', { title: 'Team', member_ids: [bea.id] }).expect(201)).body as ChatConversationView;
      expect((await sent(a, group.id, { body: '<!everyone> lunch' })).mentions_everyone).toBe(true);
      expect((await sent(a, team.id, { body: '<!everyone> heads up' })).mentions_everyone).toBe(true);
    });

    it('shows staff the number of a referenced order and a partner none', async () => {
      const w = await workspace();
      const first = await orderRooms(w);
      const other = await w.placed();
      const a = await owner(w);
      const castco = await person(w, 'partner', w.castco.id);
      const listening = connect(castco.token);
      await listening.ready;

      const message = await sent(a, first.partner.id, { body: `Same as <#order:${other.id}>` });
      expectDocumented(chatMessageSchema, message);
      expect(message.references).toEqual([{ type: 'order', id: other.id, number: other.number }]);

      // The partner gets no order id: the token is `<#order>`, there are no references, and no payload carries the id.
      const seen = await messageEvent(listening.events, 'message.created', message.id);
      expect(seen.data.message).toMatchObject({ body: 'Same as <#order>', references: [] });
      expect(JSON.stringify(seen)).not.toContain(other.id);
      const asPartner = (await castco.api.get(`/chat/conversations/${first.partner.id}`).expect(200)).body;
      expect(asPartner.last_message.preview).toBe('Same as an order');
      expect(JSON.stringify(asPartner)).not.toContain(other.id);

      const unknown = await send(a, first.team.id, { body: `<#order:${randomUUID()}>` }).expect(400);
      expect(paths(unknown)).toEqual(['body']);
    });

    it("refuses an order of another customer in a customer's room, naming the token, and allows it in the team room", async () => {
      const w = await workspace();
      const first = await orderRooms(w);
      const foreign = await w.placed();
      const a = await owner(w);
      const otherCustomer = ((await w.staff.post('/customers', { name: 'Other Jewels' }).expect(201)).body as { id: string }).id;
      await prisma.inTenant(w.id, (tx) => tx.order.update({ where: { id: foreign.id }, data: { customerId: otherCustomer } }));

      const refused = await send(a, first.customer.id, { body: `Compare with <#order:${foreign.id}>` }).expect(400);
      expect(paths(refused)).toEqual(['body']);
      expect(problem(refused).errors?.[0].message).toContain(`<#order:${foreign.id}>`);

      await send(a, first.customer.id, { body: `This is <#order:${first.order.id}>` }).expect(201);
      await send(a, first.team.id, { body: `Staff only: <#order:${foreign.id}>` }).expect(201);
    });
  });

  describe('sending', () => {
    it('stores the message once for a retried client_message_id, even when both sends race, and publishes it once', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const mine = connect(await tokenOf(w.id, w.ownerId));
      const theirs = connect(bea.token);
      await Promise.all([mine.ready, theirs.ready]);
      const clientMessageId = randomUUID();

      const [one, two] = await Promise.all([
        send(a, team.id, { body: 'only once', client_message_id: clientMessageId }),
        send(a, team.id, { body: 'only once', client_message_id: clientMessageId }),
      ]);
      expect([one.status, two.status].sort((a, b) => a - b)).toEqual([200, 201]);
      expect((one.body as ChatMessageView).id).toBe((two.body as ChatMessageView).id);
      expect((one.body as ChatMessageView).client_message_id).toBe(clientMessageId);

      const rows = await prisma.inTenant(w.id, (tx) => tx.chatMessage.count({ where: { conversationId: team.id, clientMessageId } }));
      expect(rows).toBe(1);

      await messageEvent(mine.events, 'message.created', (one.body as ChatMessageView).id);
      await pause(300);
      const created = (events: ChatEvent[]) => events.filter((event) => event.type === 'message.created' && event.data.message.body === 'only once');
      expect(created(mine.events)).toHaveLength(1);
      expect(created(theirs.events)).toHaveLength(1);
      // The client id is the author's own: other readers never get it.
      const other = created(theirs.events)[0];
      expect(other.type === 'message.created' && other.data.message.client_message_id).toBeNull();
    });

    it("sets the message's time and the conversation's last_message_at to one instant", async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const message = await sent(await owner(w), team.id, { body: 'now' });
      const row = await conversationRow(w, team.id);
      expect(row.lastMessageId).toBe(message.id);
      expect(row.lastMessageAt?.toISOString()).toBe(message.created_at);
    });

    it('refuses CastCo after its job moved, as a 409 conversation_read_only', async () => {
      const w = await workspace();
      const { order, partner } = await orderRooms(w);
      const castco = await person(w, 'partner', w.castco.id);
      await send(castco.api, partner.id, { body: 'on it' }).expect(201);

      await w.staff.post(`/partners/jobs/${order.lines[0].group_id}/reassign`, { partner_id: w.metalworks.id }).expect(201);
      const refused = await send(castco.api, partner.id, { body: 'still there?' }).expect(409);
      expectDocumented(conversationReadOnlyResponseSchema, refused.body);
      expect(refused.body).toMatchObject({ code: 'conversation_read_only', reason: 'job_ended' });
    });

    it('is a 404 for a conversation the caller cannot read, and for one that does not exist', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const castco = await person(w, 'partner', w.castco.id);
      await send(castco.api, team.id, { body: 'let me in' }).expect(404);
      await send(await owner(w), randomUUID(), { body: 'nobody here' }).expect(404);
    });

    it('answers a 429 to the 31st message within 10 seconds', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const dm =(await a.post('/chat/direct', { user_id: bea.id }).expect(201)).body as ChatConversationView;

      for (let count = 1; count <= 30; count += 1) {
        await send(a, dm.id, { body: `message ${count}` }).expect(201);
      }
      await send(a, dm.id, { body: 'message 31' }).expect(429);
    }, 30_000); // 31 sequential sends, each a transaction of its own

    it("sets a staff member following on their first message in an order conversation, and moves the pointer to it", async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const bea = await member(w, 'Bea');
      const view = async () => (await bea.api.get(`/chat/conversations/${team.id}`).expect(200)).body as ChatConversationView;
      expect((await view()).following).toBe(false);

      const message = await sent(bea.api, team.id, { body: 'first' });
      expect((await view()).following).toBe(true);
      const state = await stateOf(w, team.id, bea.id);
      expect(state).toMatchObject({ following: true, followReason: 'wrote', lastReadMessageId: message.id });
    });

    it('makes a mentioned staff member follow an order conversation, with the reason mentioned', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const cy = await member(w, 'Cy');

      await sent(a, team.id, { body: `Cy, look <@${cy.id}>` });
      expect(await stateOf(w, team.id, cy.id)).toMatchObject({ following: true, followReason: 'mentioned' });
    });

    it("marks a partner's message unanswered and clears it when staff write", async () => {
      const w = await workspace();
      const { partner } = await orderRooms(w);
      const castco = await person(w, 'partner', w.castco.id);

      await sent(castco.api, partner.id, { body: 'question' });
      expect((await conversationRow(w, partner.id)).unansweredSince).not.toBeNull();
      await sent(await owner(w), partner.id, { body: 'answer' });
      expect((await conversationRow(w, partner.id)).unansweredSince).toBeNull();
    });
  });

  describe('replies and threads', () => {
    it('hangs a reply on a main-timeline message, keeps it out of the conversation preview, and counts it on the root', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const root = await sent(a, team.id, { body: 'root' });
      const later = await sent(a, team.id, { body: 'later' });

      const reply = await sent(bea.api, team.id, { body: 'in thread', thread_root_id: root.id });
      expectDocumented(chatMessageSchema, reply);
      expect(reply).toMatchObject({ thread_root_id: root.id, thread: null });

      const row = await prisma.inTenant(w.id, (tx) => tx.chatMessage.findUniqueOrThrow({ where: { id: root.id } }));
      expect(row.threadReplyCount).toBe(1);
      expect((await conversationRow(w, team.id)).lastMessageId).toBe(later.id);
      expect(await prisma.inTenant(w.id, (tx) => tx.chatThreadState.findMany({ where: { rootMessageId: root.id }, select: { userId: true } }))).toEqual(
        expect.arrayContaining([{ userId: bea.id }, { userId: w.ownerId }]),
      );
    });

    it('refuses a reply to a reply as a 400 on thread_root_id', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const root = await sent(a, team.id, { body: 'root' });
      const reply = await sent(a, team.id, { body: 'reply', thread_root_id: root.id });

      expect(paths(await send(a, team.id, { body: 'nested', thread_root_id: reply.id }).expect(400))).toEqual(['thread_root_id']);
      expect(paths(await send(a, team.id, { body: 'nowhere', thread_root_id: randomUUID() }).expect(400))).toEqual(['thread_root_id']);
    });

    it('quotes a message with a preview, and refuses a quote across the thread boundary', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const root = await sent(a, team.id, { body: 'root of the thread' });
      const outside = await sent(a, team.id, { body: 'outside the thread' });

      const quoting = await sent(a, team.id, { body: 'agreed', reply_to_message_id: outside.id });
      expect(quoting.reply_to).toEqual({ id: outside.id, author_name: 'Test User', preview: 'outside the thread', deleted: false });

      const inside = await sent(a, team.id, { body: 'inside', thread_root_id: root.id, reply_to_message_id: root.id });
      expect(inside.reply_to?.id).toBe(root.id);
      const refused = await send(a, team.id, { body: 'across', thread_root_id: root.id, reply_to_message_id: outside.id }).expect(400);
      expect(paths(refused)).toEqual(['reply_to_message_id']);
      const elsewhere = await send(a, team.id, { body: 'across', reply_to_message_id: inside.id }).expect(400);
      expect(paths(elsewhere)).toEqual(['reply_to_message_id']);
    });
  });

  describe('editing', () => {
    it('lets only the author edit, sets edited_at and publishes message.updated', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const listening = connect(bea.token);
      await listening.ready;
      const message = await sent(a, team.id, { body: 'draft' });

      await bea.api.patch(`/chat/messages/${message.id}`, { body: 'hijack' }).expect(403);
      const same = await a.patch(`/chat/messages/${message.id}`, { body: 'draft' }).expect(200);
      expect((same.body as ChatMessageView).edited_at).toBeNull();

      const edited = await a.patch(`/chat/messages/${message.id}`, { body: `  final, with <@${bea.id}>  ` }).expect(200);
      expectDocumented(chatMessageSchema, edited.body);
      const body = edited.body as ChatMessageView;
      expect(body.body).toBe(`final, with <@${bea.id}>`);
      expect(body.edited_at).not.toBeNull();
      expect(body.mentions).toEqual([{ user_id: bea.id, name: 'Bea' }]);

      const event = await messageEvent(listening.events, 'message.updated', message.id);
      expect(event.data.message.body).toBe(`final, with <@${bea.id}>`);

      // Dropping the mention drops its row; a token nobody can read is still refused.
      const dropped = await a.patch(`/chat/messages/${message.id}`, { body: 'final' }).expect(200);
      expect((dropped.body as ChatMessageView).mentions).toEqual([]);
      const castcoId = await personId(w, 'partner', w.castco.id);
      expect(paths(await a.patch(`/chat/messages/${message.id}`, { body: `<@${castcoId}>` }).expect(400))).toEqual(['body']);
      await a.patch(`/chat/messages/${message.id}`, { body: '' }).expect(400);
    });

    it('is a 404 for a message the caller cannot read and a 409 once it is deleted', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const castco = await person(w, 'partner', w.castco.id);
      const message = await sent(a, team.id, { body: 'mine' });

      await castco.api.patch(`/chat/messages/${message.id}`, { body: 'nope' }).expect(404);
      await a.delete(`/chat/messages/${message.id}`).expect(204);
      const refused = await a.patch(`/chat/messages/${message.id}`, { body: 'back' }).expect(409);
      expect(problem(refused).code).toBe('message_deleted');
    });
  });

  describe('deleting', () => {
    it('clears the body, files, mentions, reactions, pin and saves, keeps the row and publishes message.deleted', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const listening = connect(bea.token);
      await listening.ready;
      const file = await upload(w);
      const message = await sent(a, team.id, { body: `secret <@${bea.id}>`, attachments: [file] });
      await prisma.inTenant(w.id, async (tx) => {
        await tx.chatReaction.create({ data: { messageId: message.id, userId: bea.id, emoji: '👍' } });
        await tx.chatPin.create({ data: { conversationId: team.id, messageId: message.id, pinnedByUserId: w.ownerId } });
        await tx.chatSaved.create({ data: { userId: bea.id, messageId: message.id } });
      });

      await a.delete(`/chat/messages/${message.id}`).expect(204);
      const left = await prisma.inTenant(w.id, async (tx) => ({
        row: await tx.chatMessage.findUniqueOrThrow({ where: { id: message.id } }),
        mentions: await tx.chatMention.count({ where: { messageId: message.id } }),
        attachments: await tx.chatMessageAttachment.count({ where: { messageId: message.id } }),
        reactions: await tx.chatReaction.count({ where: { messageId: message.id } }),
        pins: await tx.chatPin.count({ where: { messageId: message.id } }),
        saves: await tx.chatSaved.count({ where: { messageId: message.id } }),
      }));
      expect(left.row.body).toBe('');
      expect(left.row.deletedAt).not.toBeNull();
      expect([left.mentions, left.attachments, left.reactions, left.pins, left.saves]).toEqual([0, 0, 0, 0, 0]);

      const event = await messageEvent(listening.events, 'message.deleted', message.id);
      expectDocumented(chatMessageSchema, event.data.message);
      expect(event.data.message).toMatchObject({ body: '', attachments: [], mentions: [], reactions: [], pinned: false });
      expect(event.data.message.deleted_at).not.toBeNull();

      // Deleting again changes nothing and sends nothing.
      await a.delete(`/chat/messages/${message.id}`).expect(204);
      await pause(200);
      expect(listening.events.filter((candidate) => candidate.type === 'message.deleted')).toHaveLength(1);
    });

    it('lets a moderator delete in a group, refuses one in a direct conversation, and refuses a member without the permission', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const cy = await member(w, 'Cy');

      const group = (await a.post('/chat/groups', { title: 'Crew', member_ids: [bea.id, cy.id] }).expect(201)).body as ChatConversationView;
      const inGroup = await sent(bea.api, group.id, { body: 'in the group' });
      await cy.api.delete(`/chat/messages/${inGroup.id}`).expect(403);
      await a.delete(`/chat/messages/${inGroup.id}`).expect(204);

      const dm = (await a.post('/chat/direct', { user_id: bea.id }).expect(201)).body as ChatConversationView;
      const inDirect = await sent(bea.api, dm.id, { body: 'private' });
      await a.delete(`/chat/messages/${inDirect.id}`).expect(403);
      await bea.api.delete(`/chat/messages/${inDirect.id}`).expect(204);
    });
  });
});
