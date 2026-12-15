import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { seedCatalog, seedPlaceholderDesign } from '../src/cli/seed-catalog';
import { seedChat } from '../src/cli/seed-chat';
import { seedCustomers } from '../src/cli/seed-customers';
import { seedDemoOrders } from '../src/cli/seed-demo-orders';
import { seedOrders } from '../src/cli/seed-orders';
import { seedPartners } from '../src/cli/seed-partners';
import { seedPayments } from '../src/cli/seed-payments';
import { seedPricing } from '../src/cli/seed-pricing';
import { seedProduction } from '../src/cli/seed-production';
import { seedStaff } from '../src/cli/seed-staff';
import { seedWorkflows } from '../src/cli/seed-workflows';
import { PrismaService } from '../src/database/prisma.service';
import { ClaimsService } from '../src/modules/claims/claims.service';
import { unreadTotalsSchema } from '../src/modules/chat/chat-response';
import { CourierAccountService } from '../src/modules/couriers/courier-account.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { CommentsService } from '../src/modules/orders/comments.service';
import { OrderStatesService } from '../src/modules/orders/order-states.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { JobsService } from '../src/modules/partners/jobs.service';
import { InvoicesService } from '../src/modules/payments/invoices.service';
import { PaidByHandService } from '../src/modules/payments/paid-by-hand.service';
import { PaymentAccountService } from '../src/modules/payments/payment-account.service';
import { PayoutAccountsService } from '../src/modules/payments/payout-accounts.service';
import { RefundsService } from '../src/modules/payments/refunds.service';
import { QuotesService } from '../src/modules/pricing/quotes.service';
import { MovesService } from '../src/modules/workflow/moves.service';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

const PASSWORD = 'demo-password-123';
const KEYS = {
  secretKey: 'sk_test_51SecretValueAAAA',
  publishableKey: 'pk_test_51PublishableBBBB',
  webhookSecret: 'whsec_paymentsCCCC',
  connectWebhookSecret: 'whsec_connectDDDD',
};

/**
 * The demo chat seed: every state the chat screens show exists once, the denormalised fields match what the
 * services keep, the demo owner has unread messages, and a second run changes nothing.
 */
describe('chat seed', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];
  let tenantId: string;
  let ownerId: string;
  let first: { messages: number };

  const counts = (id: string) =>
    prisma.inTenant(id, async (tx) => ({
      conversations: await tx.chatConversation.count(),
      members: await tx.chatMember.count(),
      messages: await tx.chatMessage.count(),
      attachments: await tx.chatMessageAttachment.count(),
      mentions: await tx.chatMention.count(),
      reactions: await tx.chatReaction.count(),
      pins: await tx.chatPin.count(),
      saved: await tx.chatSaved.count(),
      states: await tx.chatUserState.count(),
      threadStates: await tx.chatThreadState.count(),
    }));

  // The whole demo up to the orders, then the chat on top: far more work than one request.
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = moduleRef.get(PrismaService);
    tokens = moduleRef.get(AccessTokenService);

    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    tenantId = tenant.id;
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    ownerId = owner.id;
    const design = await seedPlaceholderDesign(prisma, tenant.id, owner.id);
    await seedCatalog(prisma, tenant.id, { partVersionId: design });
    await seedPricing(prisma, tenant.id);
    await seedWorkflows(prisma, tenant.id);
    const acting = await createTestUser(prisma, tenant.id, { roles: [] });
    await seedStaff(prisma, tenant.id, { actingUserId: acting.id, password: PASSWORD });
    await seedCustomers(prisma, tenant.id, { password: PASSWORD });
    await seedPartners(prisma, tenant.id, { password: PASSWORD });
    await seedOrders(prisma, tenant.id);
    await seedProduction({ prisma, accounts: app.get(CourierAccountService) }, tenant.id);
    await seedPayments({ prisma, accounts: app.get(PaymentAccountService), payoutAccounts: app.get(PayoutAccountsService) }, tenant.id, KEYS);
    await seedDemoOrders(
      {
        prisma,
        quotes: app.get(QuotesService),
        orders: app.get(OrdersService),
        states: app.get(OrderStatesService),
        paidByHand: app.get(PaidByHandService),
        refunds: app.get(RefundsService),
        invoices: app.get(InvoicesService),
        jobs: app.get(JobsService),
        moves: app.get(MovesService),
        comments: app.get(CommentsService),
        claims: app.get(ClaimsService),
      },
      tenant.id,
      acting.id,
    );
    first = await seedChat(prisma, tenant.id);
  }, 300_000);

  afterAll(async () => {
    await deleteTestTenants(prisma, createdTenants);
    await app.close();
  });

  it('runs twice with the same rows', async () => {
    expect(first.messages).toBeGreaterThan(0);
    const before = await counts(tenantId);
    expect(before.messages).toBe(first.messages);
    expect(await seedChat(prisma, tenantId)).toEqual({ messages: 0 });
    expect(await counts(tenantId)).toEqual(before);
  });

  it('has one message of each state', async () => {
    await prisma.inTenant(tenantId, async (tx) => {
      expect(await tx.chatMessage.count({ where: { kind: 'user', editedAt: { not: null }, deletedAt: null } })).toBeGreaterThan(0);
      const deleted = await tx.chatMessage.findMany({ where: { deletedAt: { not: null } } });
      expect(deleted.length).toBeGreaterThan(0);
      for (const message of deleted) expect(message.body).toBe('');

      const roots = await tx.chatMessage.findMany({ where: { threadReplyCount: { gt: 0 } } });
      expect(roots.length).toBeGreaterThan(0);
      for (const root of roots) {
        const replies = await tx.chatMessage.findMany({ where: { threadRootId: root.id }, orderBy: { createdAt: 'asc' } });
        expect(replies).toHaveLength(root.threadReplyCount);
        expect(root.threadLastReplyAt).toEqual(replies[replies.length - 1].createdAt);
      }

      expect(await tx.chatPin.count()).toBeGreaterThan(0);
      const reacted = await tx.chatReaction.groupBy({ by: ['messageId', 'emoji'] });
      expect(reacted.length).toBeGreaterThanOrEqual(2);
      expect(await tx.chatMessageAttachment.count()).toBeGreaterThan(0);
      expect(await tx.chatMention.count()).toBeGreaterThan(0);
      expect(await tx.chatMessage.count({ where: { body: { contains: '<#order:' } } })).toBeGreaterThan(0);
      const lines = await tx.chatMessage.findMany({ where: { kind: 'system' } });
      expect(new Set(lines.map((line) => line.systemEvent))).toEqual(new Set(['group_created', 'member_added', 'renamed']));
    });
  });

  it('covers every kind of conversation, without duplicating the ones the orders made', async () => {
    await prisma.inTenant(tenantId, async (tx) => {
      const withMessages = await tx.chatConversation.findMany({ where: { messages: { some: {} } }, include: { members: true } });
      const kinds = withMessages.map((conversation) => conversation.kind).sort();
      expect(kinds).toEqual(['direct', 'direct', 'group', 'order_customer', 'order_partner', 'order_team', 'order_team']);

      // One order conversation per order and kind (and partner): the triggers made them, the seed wrote into them.
      const orderRooms = await tx.chatConversation.findMany({ where: { orderId: { not: null } }, select: { kind: true, orderId: true, partnerId: true } });
      expect(new Set(orderRooms.map((room) => `${room.kind}:${room.orderId}:${room.partnerId}`)).size).toBe(orderRooms.length);

      const group = withMessages.find((conversation) => conversation.kind === 'group')!;
      expect(group.title).toBe('Casting floor');
      expect(group.members).toHaveLength(3);
      // One of the two direct conversations is the owner's with a person of Northcast Foundry.
      const partnerPeople = await tx.user.findMany({ where: { kind: 'partner', email: 'owner@northcast.example.test' }, select: { id: true } });
      const withFoundry = withMessages.filter(
        (conversation) => conversation.kind === 'direct' && conversation.members.some((member) => member.userId === partnerPeople[0].id),
      );
      expect(withFoundry).toHaveLength(1);
    });
  });

  it('keeps the last message, its time and the order of messages consistent', async () => {
    await prisma.inTenant(tenantId, async (tx) => {
      const conversations = await tx.chatConversation.findMany({ where: { messages: { some: {} } } });
      for (const conversation of conversations) {
        const messages = await tx.chatMessage.findMany({ where: { conversationId: conversation.id }, orderBy: { id: 'asc' } });
        // Time and id agree, strictly.
        for (let index = 1; index < messages.length; index++) {
          expect(messages[index].createdAt.getTime()).toBeGreaterThan(messages[index - 1].createdAt.getTime());
        }
        const main = messages.filter((message) => message.threadRootId === null);
        const last = main[main.length - 1];
        expect(conversation.lastMessageId).toBe(last.id);
        expect(conversation.lastMessageAt).toEqual(last.createdAt);
        expect(conversation.createdAt.getTime()).toBeLessThan(messages[0].createdAt.getTime());
      }

      // The only unanswered conversation is the customer's, and its last message is the buyer's.
      const waiting = conversations.filter((conversation) => conversation.unansweredSince !== null);
      expect(waiting.map((conversation) => conversation.kind)).toEqual(['order_customer']);
      const last = await tx.chatMessage.findUniqueOrThrow({ where: { id: waiting[0].lastMessageId! }, include: { author: true } });
      expect(last.author?.kind).toBe('customer');
      expect(waiting[0].unansweredSince).toEqual(last.createdAt);
    });
  });

  it('has the owner follow the first order and not the second, with unread messages for the demo owner', async () => {
    await prisma.inTenant(tenantId, async (tx) => {
      const teams = await tx.chatConversation.findMany({
        where: { kind: 'order_team', messages: { some: {} } },
        include: { userStates: { where: { userId: ownerId } } },
      });
      expect(teams).toHaveLength(2);
      expect(teams.map((team) => team.userStates.filter((state) => state.following).length).sort((a, b) => a - b)).toEqual([0, 1]);
    });

    const token = (await tokens.issueForUser(tenantId, ownerId)).accessToken;
    const unread = await request(app.getHttpServer()).get('/chat/unread').set('Authorization', `Bearer ${token}`).expect(200);
    expectDocumented(unreadTotalsSchema, unread.body);
    // The staff DM, the group and the customer conversation each hold something unread; one customer message waits.
    expect(unread.body).toMatchObject({ conversations: 3, unanswered: 1 });
    expect((unread.body as { messages: number }).messages).toBeGreaterThan(0);

    const list = await request(app.getHttpServer()).get('/chat/conversations?limit=50').set('Authorization', `Bearer ${token}`).expect(200);
    const titles = (list.body as { data: { title: string | null }[] }).data.map((conversation) => conversation.title);
    expect(titles).toContain('Casting floor');
  });
});
