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
import { chatMessageSchema, conversationReadOnlyResponseSchema } from '../src/modules/chat/chat-response';
import type { ChatConversationView, ChatMessageView } from '../src/modules/chat/chat-response';
import { reactionPeopleSchema } from '../src/modules/chat/message-extras.service';
import type { ReactionPeople } from '../src/modules/chat/message-extras.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { orderWorkspace } from './order-fixtures';
import type { OrderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';

const messagePage = pageSchema(chatMessageSchema);
type Problem = { errors?: { path: string; message: string }[]; code?: string };

/** Reactions, pins and saved messages: the emoji rule, idempotence, the pin limit, who may write, and the events. */
describe('chat: reactions, pins and saved messages', () => {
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
      put: (path: string, body: object = {}) => http().put(at(path)).set('Authorization', `Bearer ${token}`).send(body),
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
  const staff = async (w: OrderWorkspace, name: string): Promise<Who> => {
    const user = await createTestUser(prisma, w.id, { roles: ['member'], name });
    const token = await tokenOf(w.id, user.id);
    return { id: user.id, name, api: api(token), token };
  };
  const theOwner = async (w: OrderWorkspace): Promise<Who> => {
    const token = await tokenOf(w.id, w.ownerId);
    return { id: w.ownerId, name: 'Owner', api: api(token), token };
  };
  const castcoPerson = async (w: OrderWorkspace): Promise<Who> => {
    const { userId } = await prisma.inTenant(w.id, (tx) =>
      tx.organisationMembership.findFirstOrThrow({ where: { organisationType: 'partner', organisationId: w.castco.id }, select: { userId: true } }),
    );
    const token = await tokenOf(w.id, userId);
    return { id: userId, name: 'CastCo', api: api(token, `/partner-portal/partners/${w.castco.id}/chat`), token };
  };

  const group = async (creator: Who, others: Who[], title = 'Talk') =>
    (await creator.api.post('/chat/groups', { title, member_ids: others.map((other) => other.id) }).expect(201)).body as ChatConversationView;
  const say = async (who: Who, conversationId: string, body: string) =>
    (await who.api.post(`/chat/conversations/${conversationId}/messages`, { body }).expect(201)).body as ChatMessageView;
  const problem = (res: request.Response) => res.body as Problem;

  const emojiPath = (id: string, emoji: string) => `/chat/messages/${id}/reactions/${encodeURIComponent(emoji)}`;
  const reactionCount = (w: OrderWorkspace, messageId: string) => prisma.inTenant(w.id, (tx) => tx.chatReaction.count({ where: { messageId } }));
  const history = async (who: Who, conversationId: string, query = '') => {
    const res = await who.api.get(`/chat/conversations/${conversationId}/messages${query}`).expect(200);
    return (res.body as { data: ChatMessageView[] }).data;
  };
  const pinsOf = async (who: Who, conversationId: string, query = '') => {
    const res = await who.api.get(`/chat/conversations/${conversationId}/pins${query}`).expect(200);
    expectDocumented(messagePage, res.body);
    return res.body as { data: ChatMessageView[]; next_cursor: string | null };
  };
  const savedOf = async (who: Who, query = '') => {
    const res = await who.api.get(`/chat/saved${query}`).expect(200);
    expectDocumented(messagePage, res.body);
    return res.body as { data: ChatMessageView[]; next_cursor: string | null };
  };

  const connect = (token: string) => {
    const socket = io(`${url}/chat`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    const events: ChatEvent[] = [];
    socket.on('event', (event: ChatEvent) => events.push(event));
    sockets.push(socket);
    return { socket, events, ready: new Promise<void>((resolve) => socket.once('ready', () => resolve())) };
  };
  const eventOf = <T extends 'reaction.changed' | 'pin.changed'>(events: ChatEvent[], type: T, messageId: string, nth = 1) =>
    waitFor(async () => {
      const found = events.filter((event) => event.type === type && (event.data as { message_id?: string }).message_id === messageId);
      return found.length >= nth ? (found[nth - 1] as Extract<ChatEvent, { type: T }>) : undefined;
    });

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

  describe('reactions', () => {
    it('keeps one reaction when the same emoji is put twice, and shows it as mine and as a count', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'hello');

      await b.api.put(emojiPath(message.id, '👍')).expect(204);
      await b.api.put(emojiPath(message.id, '👍')).expect(204);
      await a.api.put(emojiPath(message.id, '👍')).expect(204);
      expect(await reactionCount(w, message.id)).toBe(2);

      const [asBea] = await history(b, talk.id);
      expect(asBea.reactions).toEqual([{ emoji: '👍', count: 2, mine: true, user_ids: [b.id, a.id] }]);
      const [asOwner] = await history(a, talk.id);
      expect(asOwner.reactions[0]).toMatchObject({ count: 2, mine: true });

      await b.api.delete(emojiPath(message.id, '👍')).expect(204);
      await b.api.delete(emojiPath(message.id, '👍')).expect(204);
      expect((await history(b, talk.id))[0].reactions).toEqual([{ emoji: '👍', count: 1, mine: false, user_ids: [a.id] }]);
    });

    it('lists who reacted, by emoji', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'hello');
      await a.api.put(emojiPath(message.id, '🎉')).expect(204);
      await b.api.put(emojiPath(message.id, '🎉')).expect(204);
      await b.api.put(emojiPath(message.id, '👍')).expect(204);

      const res = await b.api.get(`/chat/messages/${message.id}/reactions`).expect(200);
      expectDocumented(z.array(reactionPeopleSchema), res.body);
      const groups = res.body as ReactionPeople[];
      expect(groups.map((entry) => entry.emoji)).toEqual(['🎉', '👍']);
      expect(groups[0].people.map((person) => person.id)).toEqual([a.id, b.id]);
      expect(groups[1].people.map((person) => person.name)).toEqual(['Bea']);
    });

    it('accepts one grapheme of at most 16 bytes and refuses the rest as a 400', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'hello');

      for (const bad of ['ab', '👍👍', 'a'.repeat(17), '👨‍👩‍👧‍👦']) {
        const refused = await a.api.put(emojiPath(message.id, bad)).expect(400);
        expect(problem(refused).errors?.length).toBeGreaterThan(0);
      }
      for (const good of ['🇩🇪', '👩‍💻']) await a.api.put(emojiPath(message.id, good)).expect(204);
      expect(await reactionCount(w, message.id)).toBe(2);
    });

    it('sends reaction.changed with every group and every user, to everyone who reads the conversation', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'hello');
      const live = connect(b.token);
      await live.ready;

      await a.api.put(emojiPath(message.id, '👍')).expect(204);
      const first = await eventOf(live.events, 'reaction.changed', message.id);
      expect(first.conversation_id).toBe(talk.id);
      expect(first.data.reactions).toEqual([{ emoji: '👍', count: 1, user_ids: [a.id] }]);

      // The repeat changes nothing, so it sends nothing; the next change is the second event.
      await a.api.put(emojiPath(message.id, '👍')).expect(204);
      await b.api.put(emojiPath(message.id, '👍')).expect(204);
      const second = await eventOf(live.events, 'reaction.changed', message.id, 2);
      expect(second.data.reactions).toEqual([{ emoji: '👍', count: 2, user_ids: [a.id, b.id] }]);
      expect(live.events.filter((event) => event.type === 'reaction.changed')).toHaveLength(2);
    });

    it('removes the reactions of a deleted message and refuses new ones', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'oops');
      await b.api.put(emojiPath(message.id, '👍')).expect(204);
      expect(await reactionCount(w, message.id)).toBe(1);

      await a.api.delete(`/chat/messages/${message.id}`).expect(204);
      expect(await reactionCount(w, message.id)).toBe(0);
      await b.api.put(emojiPath(message.id, '👍')).expect(404);
    });

    it('is a 404 for a message the caller cannot read', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const outsider = await staff(w, 'Out');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'private');

      await outsider.api.put(emojiPath(message.id, '👍')).expect(404);
      await outsider.api.get(`/chat/messages/${message.id}/reactions`).expect(404);
      await outsider.api.put(`/chat/messages/${message.id}/save`).expect(404);
      await outsider.api.post(`/chat/messages/${message.id}/pin`).expect(404);
      await outsider.api.get(`/chat/conversations/${talk.id}/pins`).expect(404);
    });

    it('refuses a reaction from CastCo once its job moved, as a 409 conversation_read_only', async () => {
      const w = await workspace();
      const order = await w.placed();
      const a = await theOwner(w);
      const castco = await castcoPerson(w);
      const rooms = (await a.api.get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
      const room = rooms.find((entry) => entry.kind === 'order_partner') as ChatConversationView;
      const message = await say(a, room.id, 'for CastCo');
      await castco.api.put(emojiPath(message.id, '👍')).expect(204);

      await w.staff.post(`/partners/jobs/${order.lines[0].group_id}/reassign`, { partner_id: w.metalworks.id }).expect(201);
      const refused = await castco.api.put(emojiPath(message.id, '🎉')).expect(409);
      expectDocumented(conversationReadOnlyResponseSchema, refused.body);
      expect(refused.body).toMatchObject({ code: 'conversation_read_only', reason: 'job_ended' });
    });
  });

  describe('pins', () => {
    it('pins and unpins, lists the newest pin first, and feeds the has=pin filter', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const one = await say(a, talk.id, 'one');
      const two = await say(a, talk.id, 'two');
      await say(a, talk.id, 'three');

      await b.api.post(`/chat/messages/${one.id}/pin`).expect(204);
      await b.api.post(`/chat/messages/${one.id}/pin`).expect(204);
      await b.api.post(`/chat/messages/${two.id}/pin`).expect(204);

      const listed = await pinsOf(a, talk.id);
      expect(listed.data.map((message) => message.body)).toEqual(['two', 'one']);
      expect(listed.data.every((message) => message.pinned)).toBe(true);
      expect((await history(a, talk.id, '?has=pin')).map((message) => message.body)).toEqual(['two', 'one']);

      const firstPage = await pinsOf(a, talk.id, '?limit=1');
      expect(firstPage.data.map((message) => message.body)).toEqual(['two']);
      const secondPage = await pinsOf(a, talk.id, `?limit=1&cursor=${encodeURIComponent(firstPage.next_cursor as string)}`);
      expect(secondPage.data.map((message) => message.body)).toEqual(['one']);
      expect(secondPage.next_cursor).toBeNull();

      await a.api.delete(`/chat/messages/${two.id}/pin`).expect(204);
      await a.api.delete(`/chat/messages/${two.id}/pin`).expect(204);
      expect((await pinsOf(a, talk.id)).data.map((message) => message.body)).toEqual(['one']);
      expect((await history(a, talk.id)).find((message) => message.id === two.id)?.pinned).toBe(false);
    });

    it('sends pin.changed to the readers, once per change', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'look');
      const live = connect(b.token);
      await live.ready;

      await a.api.post(`/chat/messages/${message.id}/pin`).expect(204);
      await a.api.post(`/chat/messages/${message.id}/pin`).expect(204);
      expect((await eventOf(live.events, 'pin.changed', message.id)).data).toEqual({ message_id: message.id, pinned: true });
      await a.api.delete(`/chat/messages/${message.id}/pin`).expect(204);
      expect((await eventOf(live.events, 'pin.changed', message.id, 2)).data).toEqual({ message_id: message.id, pinned: false });
      expect(live.events.filter((event) => event.type === 'pin.changed')).toHaveLength(2);
    });

    it('refuses the 51st pin of a conversation as a 409 pin_limit', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      // The rate limit allows 30 sends in 10 seconds, so the messages and 50 pins are written straight to the database.
      const ids = await prisma.inTenant(w.id, async (tx) => {
        const made: string[] = [];
        for (let index = 0; index < 51; index += 1) {
          const row = await tx.chatMessage.create({ data: { conversationId: talk.id, kind: 'user', authorUserId: a.id, body: `m${index}` } });
          made.push(row.id);
        }
        await tx.chatPin.createMany({ data: made.slice(0, 50).map((messageId) => ({ conversationId: talk.id, messageId, pinnedByUserId: a.id })) });
        return made;
      });

      const refused = await a.api.post(`/chat/messages/${ids[50]}/pin`).expect(409);
      expect(problem(refused).code).toBe('pin_limit');
      // An already pinned message is still a no-op, and room frees up when one is unpinned.
      await a.api.post(`/chat/messages/${ids[0]}/pin`).expect(204);
      await a.api.delete(`/chat/messages/${ids[0]}/pin`).expect(204);
      await a.api.post(`/chat/messages/${ids[50]}/pin`).expect(204);
    });

    it('is a 409 for CastCo once its job moved, a write for writers only, and CastCo never sees an order id in a pin', async () => {
      const w = await workspace();
      const order = await w.placed();
      const a = await theOwner(w);
      const castco = await castcoPerson(w);
      const rooms = (await a.api.get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
      const room = rooms.find((entry) => entry.kind === 'order_partner') as ChatConversationView;
      const message = await say(a, room.id, `About <#order:${order.id}>`);
      await a.api.post(`/chat/messages/${message.id}/pin`).expect(204);

      const asStaff = await pinsOf(a, room.id);
      expect(asStaff.data[0].references).toEqual([{ type: 'order', id: order.id, number: order.number }]);
      const asPartner = await pinsOf(castco, room.id);
      expect(asPartner.data[0].body).toBe('About <#order>');
      expect(asPartner.data[0].references).toEqual([]);
      expect(JSON.stringify(asPartner)).not.toContain(order.id);

      await w.staff.post(`/partners/jobs/${order.lines[0].group_id}/reassign`, { partner_id: w.metalworks.id }).expect(201);
      await castco.api.post(`/chat/messages/${message.id}/pin`).expect(409);
      await castco.api.delete(`/chat/messages/${message.id}/pin`).expect(409);
      // Reading is still allowed.
      expect((await pinsOf(castco, room.id)).data).toHaveLength(1);
    });
  });

  describe('saved messages', () => {
    it('saves and unsaves for the caller only, newest save first', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const one = await say(b, talk.id, 'one');
      const two = await say(b, talk.id, 'two');

      await a.api.put(`/chat/messages/${two.id}/save`).expect(204);
      await a.api.put(`/chat/messages/${one.id}/save`).expect(204);
      await a.api.put(`/chat/messages/${one.id}/save`).expect(204);

      const saved = await savedOf(a);
      expect(saved.data.map((message) => message.body)).toEqual(['one', 'two']);
      expect(saved.data.every((message) => message.saved)).toBe(true);
      expect((await savedOf(b)).data).toEqual([]);
      expect((await history(b, talk.id)).every((message) => !message.saved)).toBe(true);

      const firstPage = await savedOf(a, '?limit=1');
      expect(firstPage.data.map((message) => message.body)).toEqual(['one']);
      const secondPage = await savedOf(a, `?limit=1&cursor=${encodeURIComponent(firstPage.next_cursor as string)}`);
      expect(secondPage.data.map((message) => message.body)).toEqual(['two']);

      await a.api.delete(`/chat/messages/${one.id}/save`).expect(204);
      await a.api.delete(`/chat/messages/${one.id}/save`).expect(204);
      expect((await savedOf(a)).data.map((message) => message.body)).toEqual(['two']);
    });

    it('drops a saved message from the list when the caller loses access to its conversation', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'keep me');
      await b.api.put(`/chat/messages/${message.id}/save`).expect(204);
      expect((await savedOf(b)).data).toHaveLength(1);

      await prisma.inTenant(w.id, (tx) => tx.chatMember.deleteMany({ where: { conversationId: talk.id, userId: b.id } }));
      expect((await savedOf(b)).data).toEqual([]);
      await b.api.put(`/chat/messages/${message.id}/save`).expect(404);
    });

    it('drops a saved message that was deleted', async () => {
      const w = await workspace();
      const a = await theOwner(w);
      const b = await staff(w, 'Bea');
      const talk = await group(a, [b]);
      const message = await say(a, talk.id, 'gone soon');
      await b.api.put(`/chat/messages/${message.id}/save`).expect(204);

      await a.api.delete(`/chat/messages/${message.id}`).expect(204);
      expect((await savedOf(b)).data).toEqual([]);
    });
  });
});
