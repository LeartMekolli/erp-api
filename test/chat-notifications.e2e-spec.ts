import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { JobsService } from '../src/jobs/jobs.service';
import { buildJobId } from '../src/jobs/registry';
import { PresenceService } from '../src/modules/chat/presence.service';
import type { ChatConversationView } from '../src/modules/chat/chat-response';
import { UnreadEmailHandler } from '../src/modules/chat/unread-email.handler';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { feedEntrySchema } from '../src/modules/notifications/feed.controller';
import { pageSchema } from '../src/common/pagination/page';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';
import { expectDocumented } from './documented';
import { messagesTo, waitForMessage } from './mailpit';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';
import { waitFor } from './wait-for';
import { startTestWorker } from './worker-harness';

interface FeedItem {
  event_key: string;
  title: string;
  body: string;
  chat: { conversation_id: string; message_id: string; thread_root_id: string | null; partner_id: string | null } | null;
}

/** Mention, @everyone, inbox and unread-email notices of chat, through the worker, the feed and Mailpit. */
describe('chat: notifications', () => {
  // These tests wait for the worker to dispatch and for real email through Mailpit.
  jest.setTimeout(60_000);

  let app: INestApplication;
  let worker: TestingModule;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let jobs: JobsService;
  let presence: PresenceService;
  let unreadEmail: UnreadEmailHandler;
  const createdTenants: string[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  const api = (token: string) => ({
    get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
    put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
  });
  const tokenOf = async (tenantId: string, userId: string) => (await tokens.issueForUser(tenantId, userId)).accessToken;
  const workspace = () => orderWorkspace(prisma, tokens, api, { runMetal, createdTenants });

  const staffMember = async (tenantId: string, name: string, role: 'owner' | 'member') => {
    const user = await createTestUser(prisma, tenantId, { roles: [role], name });
    return { id: user.id, email: user.email, api: api(await tokenOf(tenantId, user.id)) };
  };
  const personId = async (w: OrderWorkspace, organisationType: 'partner' | 'customer', organisationId: string) =>
    (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType, organisationId }, select: { userId: true } }),
      )
    ).userId;
  const emailOf = async (tenantId: string, userId: string) =>
    (await prisma.inTenant(tenantId, (tx) => tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } }))).email;

  /** An order with its rooms. */
  const orderRooms = async (w: OrderWorkspace) => {
    const order: Order = await w.placed();
    const rooms = (await w.staff.get(`/orders/${order.id}/conversations`).expect(200)).body as ChatConversationView[];
    const roomOf = (kind: string) => {
      const found = rooms.find((room) => room.kind === kind);
      if (!found) throw new Error(`no ${kind} conversation`);
      return found;
    };
    return { order, team: roomOf('order_team'), customer: roomOf('order_customer'), partner: roomOf('order_partner') };
  };

  const say = (client: { post: (path: string, body?: object) => request.Test }, conversationId: string, body: string) =>
    client.post(`/chat/conversations/${conversationId}/messages`, { body }).expect(201);

  /** A message from a partner or customer person, through their portal: `/chat` is for staff. */
  const sayInPortal = (client: { post: (path: string, body?: object) => request.Test }, portal: string, conversationId: string, body: string) =>
    client.post(`${portal}/conversations/${conversationId}/messages`, { body }).expect(201);

  /** How many notices of `event` were raised for `userId`. Raising is done when the send answers; dispatch is later. */
  const raised = (tenantId: string, userId: string, event: string) =>
    prisma.inTenant(tenantId, (tx) => tx.notification.count({ where: { eventKey: event, subjectId: userId } }));

  /** The recipient's feed entries of `event`, once `count` of them have been dispatched. */
  const feedOf = (client: { get: (path: string) => request.Test }, event: string, count = 1) =>
    waitFor(async () => {
      const page = (await client.get('/notifications?limit=100').expect(200)).body as { data: FeedItem[] };
      expectDocumented(pageSchema(feedEntrySchema), page);
      const found = page.data.filter((entry) => entry.event_key === event);
      return found.length >= count ? found : undefined;
    }, 20_000);

  const stateOf = (tenantId: string, conversationId: string, userId: string) =>
    prisma.inTenant(tenantId, (tx) => tx.chatUserState.findUnique({ where: { conversationId_userId: { conversationId, userId } } }));
  const setState = (tenantId: string, conversationId: string, userId: string, data: { following?: boolean; mutedUntil?: Date | null }) =>
    prisma.inTenant(tenantId, (tx) =>
      tx.chatUserState.upsert({
        where: { conversationId_userId: { conversationId, userId } },
        create: { conversationId, userId, ...data },
        update: data,
      }),
    );

  beforeAll(async () => {
    process.env.QUEUE_PREFIX = `t${randomBytes(6).toString('hex')}`;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = moduleRef.get(PrismaService);
    tokens = moduleRef.get(AccessTokenService);
    jobs = moduleRef.get(JobsService);
    presence = moduleRef.get(PresenceService);
    unreadEmail = moduleRef.get(UnreadEmailHandler);
    worker = await startTestWorker();
  });

  afterAll(async () => {
    await worker?.close();
    await deleteTestTenants(prisma, createdTenants);
    await app?.close();
  });

  describe('mentions', () => {
    it('puts a direct mention in the mentioned person\'s feed with the conversation and the message', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const grace = await staffMember(w.id, 'Grace', 'owner');

      const sent = (await say(w.staff, team.id, `Please look, <@${grace.id}>`)).body as { id: string };

      const [entry] = await feedOf(grace.api, 'chat.mentioned');
      expect(entry.chat).toEqual({ conversation_id: team.id, message_id: sent.id, thread_root_id: null, partner_id: null });
      expect(entry.title).toBe(`Test User mentioned you in Order ${team.order?.number}`);
      expect(entry.body).toContain('Please look, @Grace');
      expect(await raised(w.id, w.ownerId, 'chat.mentioned')).toBe(0);
    });

    it('names the thread of a mention made in a thread reply', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const grace = await staffMember(w.id, 'Grace', 'owner');

      const root = (await say(w.staff, team.id, 'Polish check')).body as { id: string };
      const reply = (
        await w.staff
          .post(`/chat/conversations/${team.id}/messages`, { body: `Over to you, <@${grace.id}>`, thread_root_id: root.id })
          .expect(201)
      ).body as { id: string };

      const [entry] = await feedOf(grace.api, 'chat.mentioned');
      expect(entry.chat).toEqual({ conversation_id: team.id, message_id: reply.id, thread_root_id: root.id, partner_id: null });
    });

    it('does not notify a person who mentions themselves', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);

      await say(w.staff, team.id, `Note to self <@${w.ownerId}>`);

      expect(await raised(w.id, w.ownerId, 'chat.mentioned')).toBe(0);
    });

    it('lets a mute stop @everyone but not a direct mention', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const quiet = await staffMember(w.id, 'Quinn', 'owner');
      const loud = await staffMember(w.id, 'Lou', 'owner');
      const later = new Date(Date.now() + 3_600_000);
      await setState(w.id, team.id, quiet.id, { following: true, mutedUntil: later });
      await setState(w.id, team.id, loud.id, { following: true });

      await say(w.staff, team.id, 'Everyone <!everyone> please look');
      expect(await raised(w.id, quiet.id, 'chat.mentioned')).toBe(0);
      expect(await raised(w.id, loud.id, 'chat.mentioned')).toBe(1);

      await say(w.staff, team.id, `Just you <@${quiet.id}>`);
      expect(await raised(w.id, quiet.id, 'chat.mentioned')).toBe(1);
      const [entry] = await feedOf(quiet.api, 'chat.mentioned');
      expect(entry.body).toContain('Just you @Quinn');
    });

    it('does not tell staff who do not follow an order conversation about @everyone', async () => {
      const w = await workspace();
      const { team } = await orderRooms(w);
      const stranger = await staffMember(w.id, 'Sam', 'owner');

      await say(w.staff, team.id, 'Everyone <!everyone>');

      expect(await raised(w.id, stranger.id, 'chat.mentioned')).toBe(0);
    });

    it('never gives a partner an order number or id, in the feed or in the email', async () => {
      const w = await workspace();
      const { order, partner } = await orderRooms(w);
      const person = await personId(w, 'partner', w.castco.id);
      const email = await emailOf(w.id, person);

      await say(w.staff, partner.id, `Hello <@${person}>, this is about <#order:${order.id}> and it is urgent`);

      // Only the mention: the partner also has a job offer notice from setting up the order.
      const feed = await waitFor(async () => {
        const rows = await prisma.inTenant(w.id, (tx) =>
          tx.notificationRecipient.findMany({ where: { userId: person, notification: { is: { eventKey: 'chat.mentioned' } } } }),
        );
        return rows.length > 0 ? rows : undefined;
      }, 20_000);
      const [entry] = feed;
      expect(entry.title).toMatch(/^Test User mentioned you in Job: /);
      expect(entry.body).toContain('an order and it is urgent');
      const shown = JSON.stringify(entry);
      expect(shown).not.toContain(order.id);
      expect(shown).not.toContain(`Order ${order.number}`);
      // The notice names the workshop it is for, so a person of two workshops opens it in the right one.
      const [item] = await feedOf(w.castco.person, 'chat.mentioned');
      expect(item.chat).toMatchObject({ conversation_id: partner.id, thread_root_id: null, partner_id: w.castco.id });

      const message = await waitForMessage(email, 10_000, /mentioned you/);
      for (const text of [message.subject, message.text, message.html]) {
        expect(text).not.toContain(order.id);
        expect(text).not.toContain(`Order ${order.number}`);
      }
      expect(message.text).toContain('/partner-portal/');
      expect(message.text).toContain(`/chat/${partner.id}`);
    });

    it('sends no notice to a customer of a workspace without a customer site, and one once it has a site', async () => {
      const w = await workspace();
      const { customer } = await orderRooms(w);
      const buyer = await personId(w, 'customer', w.luna);

      await say(w.staff, customer.id, `Hi <@${buyer}>, your order is moving`);
      expect(await raised(w.id, buyer, 'chat.mentioned')).toBe(0);

      await prisma.inTenant(w.id, (tx) => tx.tenant.update({ where: { id: w.id }, data: { customerSiteOrigin: 'https://shop.example.test' } }));
      await say(w.staff, customer.id, `Again <@${buyer}>`);
      expect(await raised(w.id, buyer, 'chat.mentioned')).toBe(1);

      const [entry] = await feedOf(w.buyer, 'chat.mentioned');
      expect(entry.body).toContain(`https://shop.example.test/chat/${customer.id}`);
    });
  });

  describe('the inbox notice', () => {
    it('tells the inbox holders once, makes them follow, and again only after staff have replied', async () => {
      const w = await workspace();
      const { partner } = await orderRooms(w);
      const marked = () => prisma.inTenant(w.id, (tx) => tx.chatConversation.findUniqueOrThrow({ where: { id: partner.id } }));

      const castcoPortal = `/partner-portal/partners/${w.castco.id}/chat`;
      await sayInPortal(w.castco.person, castcoPortal, partner.id, 'Is the casting date firm?');

      expect(await raised(w.id, w.ownerId, 'chat.unanswered')).toBe(1);
      expect(await stateOf(w.id, partner.id, w.ownerId)).toMatchObject({ following: true, followReason: 'inbox' });
      expect((await marked()).inboxNotifiedAt).not.toBeNull();
      const [entry] = await feedOf(w.staff, 'chat.unanswered');
      expect(entry.chat?.conversation_id).toBe(partner.id);
      expect(entry.title).toMatch(/^New message from .* in Order \d+ with CastCo$/);

      // Nobody follows any more, but the inbox was told and no staff member has written since.
      await setState(w.id, partner.id, w.ownerId, { following: false });
      await sayInPortal(w.castco.person, castcoPortal, partner.id, 'Hello?');
      expect(await raised(w.id, w.ownerId, 'chat.unanswered')).toBe(1);

      // Staff reply, which clears the mark; unfollowing and another outsider message tell the inbox again.
      await say(w.staff, partner.id, 'Yes, it is firm.');
      expect((await marked()).inboxNotifiedAt).toBeNull();
      await setState(w.id, partner.id, w.ownerId, { following: false });
      await sayInPortal(w.castco.person, castcoPortal, partner.id, 'Thanks');
      expect(await raised(w.id, w.ownerId, 'chat.unanswered')).toBe(2);
    });

    it('does not tell the inbox when a staff member already follows the conversation', async () => {
      const w = await workspace();
      const { customer } = await orderRooms(w);
      await setState(w.id, customer.id, w.ownerId, { following: true });

      await sayInPortal(w.buyer, `/portal/customers/${w.luna}/chat`, customer.id, 'Where is my order?');

      expect(await raised(w.id, w.ownerId, 'chat.unanswered')).toBe(0);
    });
  });

  describe('the unread email', () => {
    it('queues a delayed job for a direct message, one per person and conversation', async () => {
      const tenant = await createTestTenant(prisma);
      createdTenants.push(tenant.id);
      const ada = await staffMember(tenant.id, 'Ada', 'member');
      const bo = await staffMember(tenant.id, 'Bo', 'member');
      const direct = (await ada.api.post('/chat/direct', { user_id: bo.id }).expect(201)).body as ChatConversationView;

      await say(bo.api, direct.id, 'Are you free?');
      await say(bo.api, direct.id, 'Hello?');

      const jobId = buildJobId('chat.unread_email', [direct.id, ada.id]);
      const job = await jobs.queue('notifications').getJob(jobId);
      expect(job?.opts.delay).toBe(600_000);
      expect(job?.data).toEqual({ tenantId: tenant.id, conversationId: direct.id, userId: ada.id });
      expect(await jobs.queue('notifications').getJob(buildJobId('chat.unread_email', [direct.id, bo.id]))).toBeUndefined();
    });

    it('pushes the waiting job out to ten minutes after the latest message, and keeps it to one job', async () => {
      const tenant = await createTestTenant(prisma);
      createdTenants.push(tenant.id);
      const ada = await staffMember(tenant.id, 'Ada', 'member');
      const bo = await staffMember(tenant.id, 'Bo', 'member');
      const direct = (await ada.api.post('/chat/direct', { user_id: bo.id }).expect(201)).body as ChatConversationView;
      const queue = jobs.queue('notifications');
      const jobId = buildJobId('chat.unread_email', [direct.id, ada.id]);

      await say(bo.api, direct.id, 'Are you free?');
      // Nine minutes pass: the job is nearly due.
      const waiting = await queue.getJob(jobId);
      await waiting?.changeDelay(60_000);
      expect((await queue.getJob(jobId))?.delay).toBe(60_000);

      await say(bo.api, direct.id, 'Hello?');

      const pushed = await queue.getJob(jobId);
      expect(pushed?.delay).toBe(600_000);
      expect(await pushed?.isDelayed()).toBe(true);
      expect(pushed?.id).toBe(waiting?.id);
    });

    it('sends one email to an offline person who has not read, none again within the hour, none after reading, none while online', async () => {
      const tenant = await createTestTenant(prisma);
      createdTenants.push(tenant.id);
      const ada = await staffMember(tenant.id, 'Ada', 'member');
      const bo = await staffMember(tenant.id, 'Bo', 'member');
      const cy = await staffMember(tenant.id, 'Cy', 'member');
      const dee = await staffMember(tenant.id, 'Dee', 'member');
      const talk = async (from: typeof ada, to: typeof ada) => {
        const direct = (await to.api.post('/chat/direct', { user_id: from.id }).expect(201)).body as ChatConversationView;
        const message = (await say(from.api, direct.id, `Are you free, ${to.id.slice(0, 4)}?`)).body as { id: string };
        return { conversationId: direct.id, messageId: message.id };
      };
      // The per-item method of the job, never a sweep: it touches only this workspace's person and conversation.
      const due = (conversationId: string) => unreadEmail.handle({ tenantId: tenant.id, conversationId, userId: ada.id });

      const first = await talk(bo, ada);
      await due(first.conversationId);

      expect(await raised(tenant.id, ada.id, 'chat.unread_message')).toBe(1);
      const message = await waitForMessage(ada.email);
      expect(message.subject).toBe('Unread message from Bo');
      expect(message.text).toContain('Are you free');
      expect(message.text).toContain(`/chat/${first.conversationId}`);

      await due(first.conversationId);
      expect(await raised(tenant.id, ada.id, 'chat.unread_message')).toBe(1);
      expect(await messagesTo(ada.email)).toHaveLength(1);

      // Read: nothing is due.
      const second = await talk(cy, ada);
      await ada.api.post(`/chat/conversations/${second.conversationId}/read`, { message_id: second.messageId }).expect(204);
      await due(second.conversationId);
      expect(await raised(tenant.id, ada.id, 'chat.unread_message')).toBe(1);

      // Online: nothing is due, and the hour was not used up, so the same call sends once she is gone.
      const third = await talk(dee, ada);
      await presence.online(tenant.id, ada.id);
      try {
        await due(third.conversationId);
        expect(await raised(tenant.id, ada.id, 'chat.unread_message')).toBe(1);
      } finally {
        await presence.offline(tenant.id, ada.id);
      }
      await due(third.conversationId);
      expect(await raised(tenant.id, ada.id, 'chat.unread_message')).toBe(2);
    });
  });
});
