import { randomBytes, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { pageSchema } from '../src/common/pagination/page';
import { PrismaService } from '../src/database/prisma.service';
import { chatMessageSchema, historyPageSchema } from '../src/modules/chat/chat-response';
import type { ChatConversationView, ChatMessageView, HistoryPage } from '../src/modules/chat/chat-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { measuredDesign } from './catalog-fixtures';
import { createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { orderWorkspace } from './order-fixtures';
import type { OrderWorkspace } from './order-fixtures';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const threadPageSchema = pageSchema(chatMessageSchema);

/** Paging a conversation's main timeline and reading threads. */
describe('chat: history and threads', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  // `/chat/...` is for staff. With `portal` (an organisation's portal chat path), the same path goes to that portal.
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
    return { id: user.id, name, api: api(await tokenOf(w.id, user.id)) };
  };
  const personOf = async (w: OrderWorkspace, organisationType: 'partner' | 'customer', organisationId: string) => {
    const { userId } = await prisma.inTenant(w.id, (tx) =>
      tx.organisationMembership.findFirstOrThrow({ where: { organisationType, organisationId }, select: { userId: true } }),
    );
    const portal = organisationType === 'partner' ? `/partner-portal/partners/${organisationId}/chat` : `/portal/customers/${organisationId}/chat`;
    return { id: userId, api: api(await tokenOf(w.id, userId), portal) };
  };

  const direct = async (client: Api, userId: string) => (await client.post('/chat/direct', { user_id: userId }).expect(201)).body as ChatConversationView;
  const group = async (client: Api, title: string, memberIds: string[]) =>
    (await client.post('/chat/groups', { title, member_ids: memberIds }).expect(201)).body as ChatConversationView;
  const sent = async (client: Api, conversationId: string, body: object) =>
    (await client.post(`/chat/conversations/${conversationId}/messages`, body).expect(201)).body as ChatMessageView;
  /** Sends `count` messages one after the other and returns their ids, oldest first. */
  const sendMany = async (client: Api, conversationId: string, count: number) => {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) ids.push((await sent(client, conversationId, { body: `message ${index}` })).id);
    return ids;
  };
  const history = async (client: Api, conversationId: string, query = '') => {
    const res = await client.get(`/chat/conversations/${conversationId}/messages${query}`).expect(200);
    expectDocumented(historyPageSchema, res.body);
    return res.body as HistoryPage;
  };
  const idsOf = (page: { data: { id: string }[] }) => page.data.map((message) => message.id);
  const upload = async (w: OrderWorkspace) => (await measuredDesign(prisma, w.id, w.ownerId, { status: 'uploaded', measures: [] })).versionId;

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

  describe('the main timeline', () => {
    it('pages 25 messages newest first, 10 at a time, and stops at the start', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const dm = await direct(a, bea.id);
      const all = await sendMany(a, dm.id, 25);
      const newestFirst = [...all].reverse();

      const first = await history(bea.api, dm.id, '?limit=10');
      expect(idsOf(first)).toEqual(newestFirst.slice(0, 10));
      expect(first.next_cursor).not.toBeNull();

      const second = await history(bea.api, dm.id, `?limit=10&cursor=${encodeURIComponent(first.next_cursor ?? '')}`);
      expect(idsOf(second)).toEqual(newestFirst.slice(10, 20));

      const third = await history(bea.api, dm.id, `?limit=10&cursor=${encodeURIComponent(second.next_cursor ?? '')}`);
      expect(idsOf(third)).toEqual(newestFirst.slice(20));
      expect(third.next_cursor).toBeNull();

      // `before` starts the same walk at any message.
      const before = await history(bea.api, dm.id, `?limit=3&before=${all[10]}`);
      expect(idsOf(before)).toEqual([all[9], all[8], all[7]]);
    });

    it('returns newer messages oldest first with after, and pages forward with the cursor', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const dm = await direct(a, bea.id);
      const all = await sendMany(a, dm.id, 25);

      const rest = await history(a, dm.id, `?after=${all[19]}&limit=10`);
      expect(idsOf(rest)).toEqual(all.slice(20));
      expect(rest.next_cursor).toBeNull();

      const firstTwo = await history(a, dm.id, `?after=${all[19]}&limit=2`);
      expect(idsOf(firstTwo)).toEqual([all[20], all[21]]);
      const nextTwo = await history(a, dm.id, `?after=${all[19]}&limit=2&cursor=${encodeURIComponent(firstTwo.next_cursor ?? '')}`);
      expect(idsOf(nextTwo)).toEqual([all[22], all[23]]);
    });

    it('centres around a message, a deleted one as its placeholder, and refuses what is not in the main timeline', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const dm = await direct(a, bea.id);
      const all = await sendMany(a, dm.id, 25);
      await a.delete(`/chat/messages/${all[12]}`).expect(204);

      const page = await history(bea.api, dm.id, `?around=${all[12]}&limit=6`);
      expect(idsOf(page)).toEqual(all.slice(9, 16));
      expect(page.next_cursor).toBeNull();
      expect(page.data[3]).toMatchObject({ id: all[12], body: '' });
      expect(page.data[3].deleted_at).not.toBeNull();

      const edge = await history(bea.api, dm.id, `?around=${all[0]}&limit=6`);
      expect(idsOf(edge)).toEqual(all.slice(0, 4));

      const reply = await sent(a, dm.id, { body: 'in a thread', thread_root_id: all[3] });
      await bea.api.get(`/chat/conversations/${dm.id}/messages?around=${reply.id}`).expect(404);
      await bea.api.get(`/chat/conversations/${dm.id}/messages?around=${randomUUID()}`).expect(404);
      await bea.api.get(`/chat/conversations/${dm.id}/messages?around=${all[3]}&cursor=abc`).expect(400);
    });

    it('refuses more than one of before, after and around, and a bad cursor', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const dm = await direct(a, bea.id);
      const [one] = await sendMany(a, dm.id, 1);

      await a.get(`/chat/conversations/${dm.id}/messages?before=${one}&after=${one}`).expect(400);
      await a.get(`/chat/conversations/${dm.id}/messages?after=${one}&around=${one}`).expect(400);
      await a.get(`/chat/conversations/${dm.id}/messages?cursor=abc`).expect(400);
      await a.get(`/chat/conversations/${dm.id}/messages?has=video`).expect(400);
    });

    it('filters with has=file and has=mention', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const cara = await member(w, 'Cara');
      const g = await group(a, 'Ops', [bea.id, cara.id]);
      await sent(a, g.id, { body: 'plain' });
      const withFile = await sent(a, g.id, { body: '', attachments: [await upload(w)] });
      const mentionsBea = await sent(a, g.id, { body: `hi <@${bea.id}>` });
      const everyone = await sent(a, g.id, { body: '<!everyone> lunch' });

      expect(idsOf(await history(bea.api, g.id, '?has=file'))).toEqual([withFile.id]);
      // Bea is mentioned by name once and through @everyone once; Cara only through @everyone.
      expect(idsOf(await history(bea.api, g.id, '?has=mention'))).toEqual([everyone.id, mentionsBea.id]);
      expect(idsOf(await history(cara.api, g.id, '?has=mention'))).toEqual([everyone.id]);
      expect(idsOf(await history(bea.api, g.id, '?has=pin'))).toEqual([]);
    });

    it("gives a member who left a group its history only up to when they left, however they page", async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const g = await group(a, 'Ops', [bea.id]);
      const before = await sent(a, g.id, { body: 'before she left' });
      await pause(5);
      await bea.api.post(`/chat/groups/${g.id}/leave`).expect(200);
      await pause(5);
      const after = await sent(a, g.id, { body: 'after she left' });

      const page = await history(bea.api, g.id);
      expect(idsOf(page)).toContain(before.id);
      expect(idsOf(page)).not.toContain(after.id);
      expect(JSON.stringify(page)).not.toContain('after she left');
      expect(idsOf(await history(bea.api, g.id, `?after=${before.id}`))).not.toContain(after.id);
      expect(idsOf(await history(bea.api, g.id, `?around=${before.id}`))).not.toContain(after.id);
      await bea.api.get(`/chat/conversations/${g.id}/messages?around=${after.id}`).expect(404);

      // The member who stayed sees all of it.
      expect(idsOf(await history(a, g.id))).toContain(after.id);
    });

    it('answers 404 for a conversation the caller cannot read, as for one that does not exist', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const cara = await member(w, 'Cara');
      const dm = await direct(a, bea.id);
      await sendMany(a, dm.id, 1);

      await cara.api.get(`/chat/conversations/${dm.id}/messages`).expect(404);
      await a.get(`/chat/conversations/${randomUUID()}/messages`).expect(404);
    });

    it("sets first_unread_message_id to the first message after the caller's pointer that is not theirs", async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const dm = await direct(a, bea.id);
      const [m1, m2, m3] = await sendMany(a, dm.id, 3);

      // Bea has read nothing.
      expect((await history(bea.api, dm.id)).first_unread_message_id).toBe(m1);
      // The sender has read what they wrote.
      expect((await history(a, dm.id)).first_unread_message_id).toBeNull();

      await prisma.inTenant(w.id, (tx) =>
        tx.chatUserState.upsert({
          where: { conversationId_userId: { conversationId: dm.id, userId: bea.id } },
          create: { conversationId: dm.id, userId: bea.id, lastReadMessageId: m1 },
          update: { lastReadMessageId: m1 },
        }),
      );
      expect((await history(bea.api, dm.id)).first_unread_message_id).toBe(m2);
      // It does not depend on the page asked for.
      expect((await history(bea.api, dm.id, `?around=${m3}`)).first_unread_message_id).toBe(m2);

      // Her own message is never her first unread one. Writing moves her pointer to it, so put it back at m3.
      const hers = await sent(bea.api, dm.id, { body: 'my turn' });
      const next = await sent(a, dm.id, { body: 'and another' });
      await prisma.inTenant(w.id, (tx) =>
        tx.chatUserState.update({
          where: { conversationId_userId: { conversationId: dm.id, userId: bea.id } },
          data: { lastReadMessageId: m3 },
        }),
      );
      expect((await history(bea.api, dm.id)).first_unread_message_id).toBe(next.id);
      // The sender's pointer is at his last message, which is after her message, so nothing is unread for him.
      expect((await history(a, dm.id)).first_unread_message_id).toBeNull();
      expect(hers.id).not.toBe(next.id);
    });
  });

  describe('threads', () => {
    it('keeps replies out of the main timeline and reads a thread as its root and replies, oldest first', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const g = await group(a, 'Ops', [bea.id]);
      const root = await sent(a, g.id, { body: 'a question' });
      const one = await sent(bea.api, g.id, { body: 'first reply', thread_root_id: root.id });
      const two = await sent(a, g.id, { body: 'second reply', thread_root_id: root.id });
      const three = await sent(bea.api, g.id, { body: 'third reply', thread_root_id: root.id });

      const main = await history(a, g.id);
      expect(idsOf(main)).toContain(root.id);
      expect(idsOf(main)).not.toContain(one.id);
      expect(idsOf(main)).not.toContain(two.id);
      const shown = main.data.find((message) => message.id === root.id);
      expect(shown?.thread).toMatchObject({ reply_count: 3, participant_ids: [bea.id, w.ownerId] });
      expect(shown?.thread?.last_reply_at).toBe(three.created_at);

      const all = await a.get(`/chat/messages/${root.id}/thread`).expect(200);
      expectDocumented(threadPageSchema, all.body);
      expect(idsOf(all.body as HistoryPage)).toEqual([root.id, one.id, two.id, three.id]);
      expect((all.body as HistoryPage).next_cursor).toBeNull();
      expect((all.body as HistoryPage).data[1]).toMatchObject({ thread_root_id: root.id });

      // The root comes with the first page only; `limit` counts replies.
      const firstPage = (await a.get(`/chat/messages/${root.id}/thread?limit=2`).expect(200)).body as HistoryPage;
      expectDocumented(threadPageSchema, firstPage);
      expect(idsOf(firstPage)).toEqual([root.id, one.id, two.id]);
      const secondPage = (
        await a.get(`/chat/messages/${root.id}/thread?limit=2&cursor=${encodeURIComponent(firstPage.next_cursor ?? '')}`).expect(200)
      ).body as HistoryPage;
      expect(idsOf(secondPage)).toEqual([three.id]);
      expect(secondPage.next_cursor).toBeNull();
    });

    it('answers a thread with no replies as the root alone, and 404 for a reply, a system line or a message the caller cannot read', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const cara = await member(w, 'Cara');
      const g = await group(a, 'Ops', [bea.id]);
      const lone = await sent(a, g.id, { body: 'nobody answered' });
      const root = await sent(a, g.id, { body: 'asked' });
      const reply = await sent(bea.api, g.id, { body: 'answered', thread_root_id: root.id });

      expect(idsOf((await a.get(`/chat/messages/${lone.id}/thread`).expect(200)).body as HistoryPage)).toEqual([lone.id]);
      await a.get(`/chat/messages/${reply.id}/thread`).expect(404);
      await a.get(`/chat/messages/${randomUUID()}/thread`).expect(404);
      await cara.api.get(`/chat/messages/${root.id}/thread`).expect(404);

      const system = await prisma.inTenant(w.id, (tx) => tx.chatMessage.findFirstOrThrow({ where: { conversationId: g.id, kind: 'system' } }));
      await a.get(`/chat/messages/${system.id}/thread`).expect(404);
    });

    it('cuts a thread at the moment a member left the group', async () => {
      const w = await workspace();
      const a = await owner(w);
      const bea = await member(w, 'Bea');
      const g = await group(a, 'Ops', [bea.id]);
      const root = await sent(a, g.id, { body: 'asked' });
      const early = await sent(a, g.id, { body: 'early', thread_root_id: root.id });
      await pause(5);
      await bea.api.post(`/chat/groups/${g.id}/leave`).expect(200);
      await pause(5);
      const late = await sent(a, g.id, { body: 'late', thread_root_id: root.id });

      const seen = (await bea.api.get(`/chat/messages/${root.id}/thread`).expect(200)).body as HistoryPage;
      expect(idsOf(seen)).toEqual([root.id, early.id]);
      expect(JSON.stringify(seen)).not.toContain(late.id);
    });
  });

  describe('what a partner reads', () => {
    it('never carries an order id in a partner history page or thread, while staff keep the reference', async () => {
      const w = await workspace();
      const order = await w.placed();
      const other = await w.placed();
      const a = await owner(w);
      const castco = await personOf(w, 'partner', w.castco.id);
      const rooms = (await a.get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
      const partnerRoom = rooms.find((room) => room.kind === 'order_partner');
      const teamRoom = rooms.find((room) => room.kind === 'order_team');
      if (!partnerRoom || !teamRoom) throw new Error('missing order conversations');

      const message = await sent(a, partnerRoom.id, { body: `Same as <#order:${other.id}>` });
      const reply = await sent(a, partnerRoom.id, { body: `Also <#order:${other.id}>`, thread_root_id: message.id });

      const page = await history(castco.api, partnerRoom.id);
      const seen = page.data.find((item) => item.id === message.id);
      expect(seen).toMatchObject({ body: 'Same as <#order>', references: [] });
      expect(JSON.stringify(page)).not.toContain(other.id);
      expect(JSON.stringify(page)).not.toContain(order.id);

      const around = await history(castco.api, partnerRoom.id, `?around=${message.id}`);
      expect(JSON.stringify(around)).not.toContain(other.id);

      const thread = (await castco.api.get(`/chat/messages/${message.id}/thread`).expect(200)).body as HistoryPage;
      expectDocumented(threadPageSchema, thread);
      expect(idsOf(thread)).toContain(reply.id);
      expect(JSON.stringify(thread)).not.toContain(other.id);

      // Staff read the same message with its reference and number.
      const staffPage = await history(a, partnerRoom.id);
      expect(staffPage.data.find((item) => item.id === message.id)?.references).toEqual([{ type: 'order', id: other.id, number: other.number }]);

      // A partner has no access to the team conversation, nor to its messages.
      await sent(a, teamRoom.id, { body: 'internal' });
      await castco.api.get(`/chat/conversations/${teamRoom.id}/messages`).expect(404);
    });
  });
});
