import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { searchPageSchema } from '../src/modules/chat/chat-response';
import type { ChatConversationView, ChatMessageView, ChatSearchPage } from '../src/modules/chat/chat-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { measuredDesign } from './catalog-fixtures';
import { createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { orderWorkspace } from './order-fixtures';
import type { OrderWorkspace } from './order-fixtures';

/** Searching the messages the caller can read. */
describe('chat: search', () => {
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

  const roomsOf = async (client: Api, orderId: string) => {
    const rooms = (await client.get(`/orders/${orderId}/conversations`).expect(200)).body as ChatConversationView[];
    const team = rooms.find((room) => room.kind === 'order_team');
    const partner = rooms.find((room) => room.kind === 'order_partner');
    if (!team || !partner) throw new Error('missing order conversations');
    return { team, partner };
  };
  const group = async (client: Api, title: string, memberIds: string[]) =>
    (await client.post('/chat/groups', { title, member_ids: memberIds }).expect(201)).body as ChatConversationView;
  const sent = async (client: Api, conversationId: string, body: object) =>
    (await client.post(`/chat/conversations/${conversationId}/messages`, body).expect(201)).body as ChatMessageView;
  const search = async (client: Api, query: string) => {
    const res = await client.get(`/chat/search${query}`).expect(200);
    expectDocumented(searchPageSchema, res.body);
    return res.body as ChatSearchPage;
  };
  const idsOf = (page: ChatSearchPage) => page.data.map((hit) => hit.message.id);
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

  it('finds a word in the team conversation for staff, with the conversation and a highlighted snippet', async () => {
    const w = await workspace();
    const order = await w.placed();
    const a = await owner(w);
    const { team } = await roomsOf(a, order.id);
    const hit = await sent(a, team.id, { body: 'We saw porosity near the gate on the first cast' });
    await sent(a, team.id, { body: 'Nothing else to report' });

    const page = await search(a, '?q=porosity');
    expect(idsOf(page)).toEqual([hit.id]);
    expect(page.data[0].conversation.id).toBe(team.id);
    expect(page.data[0].snippet).toContain('<<porosity>>');
    expect(page.next_cursor).toBeNull();

    // The match is on whole words without regard to case, and every word must be there.
    expect(idsOf(await search(a, '?q=POROSITY%20gate'))).toEqual([hit.id]);
    expect(idsOf(await search(a, '?q=porosity%20welding'))).toEqual([]);
    expect(idsOf(await search(a, `?q=porosity&author_id=${w.ownerId}`))).toEqual([hit.id]);
    expect(idsOf(await search(a, `?q=porosity&author_id=${(await member(w, 'Bea')).id}`))).toEqual([]);
    expect(idsOf(await search(a, `?q=porosity&conversation_id=${team.id}`))).toEqual([hit.id]);
    expect(idsOf(await search(a, `?q=porosity&order_id=${order.id}`))).toEqual([hit.id]);
    expect(idsOf(await search(a, `?q=porosity&order_id=${(await w.placed()).id}`))).toEqual([]);
    expect(idsOf(await search(a, '?q=porosity&from=2999-01-01T00:00:00Z'))).toEqual([]);
    expect(idsOf(await search(a, '?q=porosity&to=2999-01-01T00:00:00Z'))).toEqual([hit.id]);
  });

  it("finds only the messages in the partner person's own conversation", async () => {
    const w = await workspace();
    const order = await w.placed();
    const a = await owner(w);
    const castco = await personOf(w, 'partner', w.castco.id);
    const { team, partner } = await roomsOf(a, order.id);
    const internal = await sent(a, team.id, { body: 'Internal note about porosity' });
    const shared = await sent(a, partner.id, { body: 'Please check for porosity before shipping' });

    expect(idsOf(await search(a, '?q=porosity'))).toEqual([shared.id, internal.id]);
    const seen = await search(castco.api, '?q=porosity');
    expect(idsOf(seen)).toEqual([shared.id]);
    expect(seen.data[0].conversation.id).toBe(partner.id);
    expect(JSON.stringify(seen)).not.toContain(internal.id);
    expect(JSON.stringify(seen)).not.toContain(team.id);

    // A conversation the person cannot read is empty, not an error.
    expect(idsOf(await search(castco.api, `?q=porosity&conversation_id=${team.id}`))).toEqual([]);
  });

  it('never gives a partner an order id, in the message, the conversation or the snippet', async () => {
    const w = await workspace();
    const order = await w.placed();
    const other = await w.placed();
    const a = await owner(w);
    const castco = await personOf(w, 'partner', w.castco.id);
    const { partner } = await roomsOf(a, order.id);
    const message = await sent(a, partner.id, { body: `Same porosity as <#order:${other.id}> so the tooling is shared` });

    const staff = await search(a, '?q=porosity');
    expect(staff.data[0].message.references).toEqual([{ type: 'order', id: other.id, number: other.number }]);
    // The snippet reads as the message does: staff see the order's number, never its token.
    expect(staff.data[0].snippet).toContain(`<<porosity>> as #${other.number} so the tooling is shared`);

    const seen = await search(castco.api, '?q=porosity');
    expect(idsOf(seen)).toEqual([message.id]);
    expect(seen.data[0].message).toMatchObject({ body: 'Same porosity as <#order> so the tooling is shared', references: [] });
    expect(seen.data[0].snippet).toContain('<<porosity>> as an order so the tooling is shared');
    expect(JSON.stringify(seen)).not.toContain(other.id);
    expect(JSON.stringify(seen)).not.toContain(order.id);

    // The hidden id cannot be searched for either.
    expect(idsOf(await search(castco.api, `?q=${other.id}`))).toEqual([]);

    // A partner has no order id to filter by: an empty page, whichever order it is.
    expect(await search(castco.api, `?q=porosity&order_id=${order.id}`)).toEqual({ data: [], next_cursor: null });
    expect(await search(castco.api, `?q=porosity&order_id=${other.id}`)).toEqual({ data: [], next_cursor: null });
  });

  it('cuts the snippet from names, never from inside a mention token', async () => {
    const w = await workspace();
    const a = await owner(w);
    const bea = await member(w, 'Bea');
    const g = await group(a, 'Foundry', [bea.id]);
    const words = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen';
    await sent(a, g.id, { body: `<@${bea.id}> <!everyone> ${words} porosity ${words} <@${bea.id}>` });

    const [hit] = (await search(bea.api, '?q=porosity')).data;
    expect(hit.snippet).toContain('<<porosity>>');
    expect(hit.snippet).not.toMatch(/<@|<!|[0-9a-f]{4}-[0-9a-f]{4}/);
    expect(hit.snippet).not.toContain(bea.id.slice(-12));
  });

  it('never finds a deleted message', async () => {
    const w = await workspace();
    const a = await owner(w);
    const bea = await member(w, 'Bea');
    const g = await group(a, 'Foundry', [bea.id]);
    const kept = await sent(a, g.id, { body: 'Porosity found in batch 4' });
    const removed = await sent(a, g.id, { body: 'Porosity found in batch 5' });
    expect(idsOf(await search(bea.api, '?q=porosity'))).toEqual([removed.id, kept.id]);

    await a.delete(`/chat/messages/${removed.id}`).expect(204);
    expect(idsOf(await search(bea.api, '?q=porosity'))).toEqual([kept.id]);
  });

  it('narrows with has=file', async () => {
    const w = await workspace();
    const a = await owner(w);
    const bea = await member(w, 'Bea');
    const g = await group(a, 'Foundry', [bea.id]);
    await sent(a, g.id, { body: 'Porosity without a picture' });
    const withFile = await sent(a, g.id, { body: 'Porosity with a scan', attachments: [await upload(w)] });
    const mentioned = await sent(a, g.id, { body: `Porosity again <@${bea.id}>` });

    expect(idsOf(await search(bea.api, '?q=porosity&has=file'))).toEqual([withFile.id]);
    expect(idsOf(await search(bea.api, '?q=porosity&has=mention'))).toEqual([mentioned.id]);
    expect(idsOf(await search(bea.api, '?q=porosity&has=pin'))).toEqual([]);
    expect(await search(bea.api, '?q=porosity')).toHaveProperty('data.length', 3);
  });

  it('does not search a conversation the caller is not in, and stops at what a leaver could read', async () => {
    const w = await workspace();
    const a = await owner(w);
    const bea = await member(w, 'Bea');
    const cara = await member(w, 'Cara');
    const g = await group(a, 'Foundry', [bea.id]);
    await sent(a, g.id, { body: 'Porosity before' });

    expect(idsOf(await search(cara.api, '?q=porosity'))).toEqual([]);
    expect(idsOf(await search(bea.api, '?q=porosity'))).toHaveLength(1);

    await bea.api.post(`/chat/groups/${g.id}/leave`).expect(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sent(a, g.id, { body: 'Porosity after' });
    const before = await search(bea.api, '?q=porosity');
    expect(before.data.map((hit) => hit.message.body)).toEqual(['Porosity before']);
  });

  it('pages newest first with a cursor, and refuses a bad query', async () => {
    const w = await workspace();
    const a = await owner(w);
    const bea = await member(w, 'Bea');
    const g = await group(a, 'Foundry', [bea.id]);
    const ids: string[] = [];
    for (const index of [1, 2, 3, 4, 5]) ids.push((await sent(a, g.id, { body: `Porosity report ${index}` })).id);
    const newestFirst = [...ids].reverse();

    const first = await search(bea.api, '?q=porosity&limit=2');
    expect(idsOf(first)).toEqual(newestFirst.slice(0, 2));
    const second = await search(bea.api, `?q=porosity&limit=2&cursor=${encodeURIComponent(first.next_cursor ?? '')}`);
    expect(idsOf(second)).toEqual(newestFirst.slice(2, 4));
    const third = await search(bea.api, `?q=porosity&limit=2&cursor=${encodeURIComponent(second.next_cursor ?? '')}`);
    expect(idsOf(third)).toEqual(newestFirst.slice(4));
    expect(third.next_cursor).toBeNull();

    await a.get('/chat/search').expect(400);
    await a.get('/chat/search?q=').expect(400);
    await a.get(`/chat/search?q=${'x'.repeat(201)}`).expect(400);
    await a.get('/chat/search?q=porosity&has=video').expect(400);
    await a.get('/chat/search?q=porosity&cursor=garbage').expect(400);
  });
});
