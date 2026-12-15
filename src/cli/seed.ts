import { ConflictException, Module } from '@nestjs/common';
import { LoggingModule } from '../common/logging/logging.module';
import { ReportingModule } from '../common/reporting/reporting.module';
import { ConfigService } from '../config/config.service';
import { PrismaService } from '../database/prisma.service';
import { BrandProfileService } from '../modules/ai/customer-tools/brand-profile.service';
import { ArticlesService } from '../modules/ai/knowledge/articles.service';
import { KnowledgeModule } from '../modules/ai/knowledge/knowledge.module';
import { AuditModule } from '../modules/audit/audit.module';
import { ClaimsModule } from '../modules/claims/claims.module';
import { InvitationAcceptService } from '../modules/auth/invitation-accept.service';
import { ClaimsService } from '../modules/claims/claims.service';
import { CourierAccountService } from '../modules/couriers/courier-account.service';
import { IdempotencyModule } from '../modules/idempotency/idempotency.module';
import { CommentsService } from '../modules/orders/comments.service';
import { OrderStatesService } from '../modules/orders/order-states.service';
import { NotificationsModule } from '../modules/notifications/notifications.module';
import { OrdersService } from '../modules/orders/orders.service';
import { JobsService } from '../modules/partners/jobs.service';
import { InvoicesService } from '../modules/payments/invoices.service';
import { PaidByHandService } from '../modules/payments/paid-by-hand.service';
import { PaymentAccountService } from '../modules/payments/payment-account.service';
import { PaymentsModule } from '../modules/payments/payments.module';
import { RefundsService } from '../modules/payments/refunds.service';
import { QuotesService } from '../modules/pricing/quotes.service';
import { MovesService } from '../modules/workflow/moves.service';
import { CampaignsService } from '../modules/payments/credits/campaigns.service';
import { CreditPacksService } from '../modules/payments/credits/credit-packs.service';
import { PayoutAccountsService } from '../modules/payments/payout-accounts.service';
import { PlansService } from '../modules/payments/plans/plans.service';
import type { CreateTenantInput } from '../platform/tenant-input';
import { TenantService } from '../platform/tenant.service';
import { STORAGE } from '../storage/object-storage';
import { StorageModule } from '../storage/storage.module';
import { createPlatformAdmin } from './platform-admins';
import { CliModule, runCli } from './run-cli';
import { seedAi } from './seed-ai';
import { seedCatalog, seedPlaceholderDesign, seedPrivateProduct } from './seed-catalog';
import { seedChat } from './seed-chat';
import { seedClaims } from './seed-claims';
import { seedCustomers } from './seed-customers';
import { seedDemoOrders } from './seed-demo-orders';
import { seedHistory } from './seed-history';
import { seedOrders } from './seed-orders';
import { seedPartners } from './seed-partners';
import { seedPayments } from './seed-payments';
import { seedPlans } from './seed-plans';
import { seedPricing } from './seed-pricing';
import { seedProduction } from './seed-production';
import { seedStaff } from './seed-staff';
import { describeAccounts, seedDemoOwner, seedGuard } from './seed-settings';
import { seedWorkflows } from './seed-workflows';

const SEED_ADMIN = { email: 'admin@example.test', name: 'Platform Admin' };

const SEED_TENANTS: CreateTenantInput[] = [
  {
    name: 'Demo',
    slug: 'demo',
    currency: 'EUR',
    locale: 'en',
    timezone: 'UTC',
    ownerEmail: 'owner@demo.example.test',
  },
  // Test traffic lives in its own tenant instead of behind a test flag (ADR 0001).
  {
    name: 'Sandbox',
    slug: 'sandbox',
    currency: 'EUR',
    locale: 'en',
    timezone: 'UTC',
    ownerEmail: 'owner@sandbox.example.test',
  },
];

/**
 * The seed also stores the demo's payment account and creates payout accounts through the provider,
 * and writes the demo's knowledge articles, so it loads Payments, the knowledge base and the global
 * modules their imports rely on, as the worker does (without consuming jobs). The brand profile service
 * is provided on its own: the AI module would bring the AI and image providers the seed never calls. So
 * is the courier account service, which only seals and stores the demo's key. The demo orders use the
 * Orders, Pricing, Partners, Workflow and Payments services, which Payments' imports already load, and
 * Claims for the delivered order's remake. The demo owner is created signed in, by accepting its own
 * invitation, so the seed also carries the invitation accept service and the notifications it raises.
 */
@Module({
  imports: [
    CliModule,
    LoggingModule,
    ReportingModule,
    StorageModule,
    IdempotencyModule,
    PaymentsModule,
    KnowledgeModule,
    AuditModule,
    ClaimsModule,
    NotificationsModule,
  ],
  providers: [BrandProfileService, CourierAccountService, InvitationAcceptService],
})
class SeedModule {}

/**
 * Idempotent: existing records are skipped, any other failure stops the run.
 * The demo workspace also gets the example catalog (`seed-catalog.ts`), its pricing (`seed-pricing.ts`),
 * its workflows (`seed-workflows.ts`), a floor member without the Final QC skill (`seed-staff.ts`),
 * demo customers (`seed-customers.ts`), demo partners (`seed-partners.ts`), its ordering setup
 * (`seed-orders.ts`), its claim settings, an accountant and the accountant's monthly files (`seed-claims.ts`), its fake
 * courier account, a live-rate method, daily capacities and the job summary (`seed-production.ts`), its payments (`seed-payments.ts`, keys from `DEMO_STRIPE_*`),
 * demo orders in every state the Orders screen shows (`seed-demo-orders.ts`), a year of finished orders
 * behind them with the on-time target (`seed-history.ts`), its plans, packs
 * and campaign (`seed-plans.ts`) and its AI limit, knowledge articles, AI plan switches and a brand
 * profile (`seed-ai.ts`). Refuses production unless `ALLOW_DEMO_SEED=true` (`seedGuard`). With
 * `DEMO_PASSWORD` set, every demo account shares it (the admin, the demo owner, the staff, customer and
 * partner people and the accountant) and no password is printed; the demo owner is created already
 * accepted (`seedDemoOwner`), so nobody is emailed for it. Without it, each account gets a generated password,
 * printed here once. The other owners'
 * invitations are emailed: queued here, sent by the worker, readable in
 * Mailpit locally.
 */
void runCli(async (app) => {
  const config = app.get(ConfigService);
  seedGuard({ NODE_ENV: config.get('NODE_ENV'), ALLOW_DEMO_SEED: config.get('ALLOW_DEMO_SEED') });
  // One password for every demo account when set; otherwise each account gets a generated one, printed once.
  const demoPassword = config.get('DEMO_PASSWORD');

  const admin = await createPlatformAdmin(app.get(PrismaService), { ...SEED_ADMIN, password: demoPassword });
  process.stdout.write(
    admin
      ? `created platform admin ${admin.email}${demoPassword === undefined ? ` with password ${admin.password}` : ', signing in with DEMO_PASSWORD'}\n`
      : `platform admin ${SEED_ADMIN.email} already exists\n`,
  );

  const tenants = app.get(TenantService);
  for (const seed of SEED_TENANTS) {
    try {
      if (seed.slug === 'demo' && demoPassword !== undefined) {
        // The demo's owner signs in with DEMO_PASSWORD at once, so nobody is emailed.
        const owner = await seedDemoOwner({ tenants, invitations: app.get(InvitationAcceptService) }, seed, demoPassword);
        process.stdout.write(
          owner === 'created'
            ? `created tenant ${seed.slug} with its owner ${seed.ownerEmail}, signing in with DEMO_PASSWORD\n`
            : `tenant ${seed.slug} already exists; its owner was not created\n`,
        );
        continue;
      }
      await tenants.provision(seed, { type: 'system' });
      process.stdout.write(
        `created tenant ${seed.slug}, invitation emailed to ${seed.ownerEmail}` +
          ' (sent by the worker; locally, read it at http://localhost:8025)\n',
      );
    } catch (error) {
      if (!(error instanceof ConflictException)) {
        throw error;
      }
      process.stdout.write(`tenant ${seed.slug} already exists\n`);
    }
  }

  // The demo workspace gets an example catalog for made-to-order 3D objects.
  const prisma = app.get(PrismaService);
  const demo = await prisma.tenant.findUniqueOrThrow({ where: { slug: 'demo' }, select: { id: true } });
  // The placeholder design of the demo's ready-made parts is a file, so it has an uploader: a staff user
  // that can't sign in (its password hash matches nothing). The owner may not exist yet (it is created by
  // invitation unless DEMO_PASSWORD is set), so the file is not attributed to it.
  const uploaderEmail = 'catalog@demo.example.test';
  const uploader = await prisma.inTenant(demo.id, async (tx) => {
    const found = await tx.user.findFirst({ where: { email: uploaderEmail } });
    if (found) return found;
    const { defaultLocale } = await tx.tenant.findUniqueOrThrow({ where: { id: demo.id }, select: { defaultLocale: true } });
    return tx.user.create({ data: { email: uploaderEmail, name: 'Demo catalog', passwordHash: '!', locale: defaultLocale, kind: 'staff' } });
  });
  const partVersionId = await seedPlaceholderDesign(prisma, demo.id, uploader.id);
  const created = await seedCatalog(prisma, demo.id, { partVersionId, overrideByUserId: uploader.id });
  process.stdout.write(
    `catalog for demo: created ${created.categories} categories, ${created.materials} materials, ` +
      `${created.optionGroups} option groups, ${created.optionValues} option values, ${created.optionRules} rules, ` +
      `${created.products} products\n`,
  );

  const pricing = await seedPricing(prisma, demo.id);
  process.stdout.write(
    `pricing for demo: created ${pricing.stepTypes} step types, ${pricing.stepPrices} step prices, ` +
      `${pricing.tiers} discount tiers, ${pricing.groups} customer groups, ${pricing.speeds} delivery speeds\n`,
  );

  const workflows = await seedWorkflows(prisma, demo.id, { uploaderId: uploader.id, storage: app.get(STORAGE) });
  process.stdout.write(
    `workflows for demo: created ${workflows.skills} skills, ${workflows.defects} defects, ${workflows.stepTypes} step types, ${workflows.workflows} workflows\n`,
  );

  // The catalog user moves the demo orders through the in-house Final QC, so it holds that skill.
  const staff = await seedStaff(prisma, demo.id, { actingUserId: uploader.id, password: demoPassword });
  process.stdout.write(
    `staff for demo: ${staff.counts.skills ? 'gave the catalog user Final QC, ' : ''}created ${staff.counts.members} floor members, ${staff.counts.people} people, ${staff.counts.roles} roles, ${staff.counts.invitations} invitations` +
      describeAccounts(staff.created, staff.password, demoPassword, 'for ') +
      '\n',
  );

  const customers = await seedCustomers(prisma, demo.id, { password: demoPassword });
  process.stdout.write(
    `customers for demo: created ${customers.counts.customers} customers, ${customers.counts.people} people` +
      describeAccounts(['anna@luna.example.test', 'ben@luna.example.test', 'mira@mira.example.test'], customers.password, demoPassword) +
      '\n',
  );
  if (await seedPrivateProduct(prisma, demo.id)) {
    process.stdout.write('catalog for demo: created a private product for Luna Jewels, on its own workflow\n');
  }

  const partners = await seedPartners(prisma, demo.id, { password: demoPassword });
  process.stdout.write(
    `partners for demo: created ${partners.counts.partners} partners, ${partners.counts.people} people` +
      describeAccounts(
        ['owner@northcast.example.test', 'owner@layerline.example.test', 'owner@emberline.example.test'],
        partners.password,
        demoPassword,
      ) +
      '\n',
  );

  const orders = await seedOrders(prisma, demo.id);
  process.stdout.write(
    `orders for demo: created ${orders.shippingMethods} shipping methods, ${orders.taxRates} tax rates` +
      (orders.calendar ? ', the business calendar' : '') +
      (orders.scheduling ? ', the job due dates' : '') +
      '\n',
  );

  const claims = await seedClaims(prisma, demo.id, { password: demoPassword });
  process.stdout.write(
    `claims for demo: ${claims.counts.claims ? 'set the claim window and reasons, ' : ''}` +
      `created ${claims.counts.accountants} accountants` +
      describeAccounts(['accountant@demo.example.test'], claims.password, demoPassword) +
      (claims.counts.schedules ? ", turned on the accountant's monthly files" : '') +
      '\n',
  );

  const production = await seedProduction({ prisma, accounts: app.get(CourierAccountService) }, demo.id);
  process.stdout.write(
    `production for demo: ${production.account ? 'set the fake courier account, ' : ''}` +
      `created ${production.liveMethods} live-rate shipping methods, ${production.capacities} daily capacities` +
      (production.jobSummary ? ', turned on the partner job summary' : '') +
      '\n',
  );

  const secretKey = config.get('DEMO_STRIPE_SECRET_KEY');
  const keys = secretKey
    ? {
        secretKey,
        publishableKey: config.get('DEMO_STRIPE_PUBLISHABLE_KEY')!,
        webhookSecret: config.get('DEMO_STRIPE_WEBHOOK_SECRET')!,
        connectWebhookSecret: config.get('DEMO_STRIPE_CONNECT_WEBHOOK_SECRET')!,
      }
    : null;
  const payments = await seedPayments(
    { prisma, accounts: app.get(PaymentAccountService), payoutAccounts: app.get(PayoutAccountsService) },
    demo.id,
    keys,
  );
  process.stdout.write(
    `payments for demo: created ${payments.customers} customers, ${payments.terms} payment terms` +
      (keys
        ? `, ${payments.account} payment accounts, ${payments.payoutAccounts} payout accounts\n`
        : '; no DEMO_STRIPE_* keys, so the payment account and payout accounts are skipped\n'),
  );

  // Placed, paid, made and shipped as the demo's catalog user, and accepted as each workshop's owner.
  const demoOrders = await seedDemoOrders(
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
    demo.id,
    uploader.id,
  );
  const { needs_you: needs } = demoOrders.counts;
  process.stdout.write(
    `orders for demo: created ${demoOrders.customers} customers, ${demoOrders.orders} orders ` +
      `(${needs.total} need you today: ${needs.late} late, ${needs.to_ship} to ship, ${needs.to_collect} to collect, ${needs.due_soon} due soon)` +
      (demoOrders.remakes ? '; remade 2 pieces of the delivered order under a claim' : '') +
      (demoOrders.notInvoiced
        ? `; no payment account, so ${demoOrders.notInvoiced} shipped pay-later ${demoOrders.notInvoiced === 1 ? 'order is' : 'orders are'} not invoiced`
        : '') +
      '\n',
  );

  // A year of finished orders behind them, for the dashboards' charts, and the on-time target.
  const history = await seedHistory(
    {
      prisma,
      quotes: app.get(QuotesService),
      orders: app.get(OrdersService),
      states: app.get(OrderStatesService),
      paidByHand: app.get(PaidByHandService),
      jobs: app.get(JobsService),
    },
    demo.id,
    new Date(),
  );
  process.stdout.write(`history for demo: created ${history.orders} finished orders and ${history.payouts} partner payouts (${history.pending} pending)\n`);

  // Chat on top of the demo orders: the conversations the orders made, plus direct ones and a group. It
  // needs the demo owner, which exists only once invited unless DEMO_PASSWORD is set.
  const chat = await seedChat(prisma, demo.id);
  process.stdout.write(
    chat.messages > 0
      ? `chat for demo: wrote ${chat.messages} messages\n`
      : 'chat for demo: nothing written (already seeded, or the demo owner does not exist yet; run the seed again once it does)\n',
  );

  // Audited as the demo's catalog user, which can't sign in, like the catalog's uploads.
  const plans = await seedPlans(
    { prisma, plans: app.get(PlansService), packs: app.get(CreditPacksService), campaigns: app.get(CampaignsService) },
    demo.id,
    uploader.id,
  );
  process.stdout.write(
    `plans for demo: ${plans.starter ? 'set Starter to 10 credits and 2 members, ' : ''}` +
      `created ${plans.plans} plans, ${plans.packs} credit packs, ${plans.campaigns} campaigns` +
      (keys ? ', published to Stripe\n' : '; no DEMO_STRIPE_* keys, so the plans are not published\n'),
  );

  // Written as the demo's catalog user too; publishing queues the articles' indexing for the worker.
  const ai = await seedAi(
    { prisma, articles: app.get(ArticlesService), plans: app.get(PlansService), profiles: app.get(BrandProfileService) },
    demo.id,
    uploader.id,
    { pastRuns: true },
  );
  process.stdout.write(
    `ai for demo: ${ai.limit ? 'set the monthly limit to 20.00 USD, ' : ''}created ${ai.articles} knowledge articles` +
      ` (indexed by the worker), turned on the AI tools on ${ai.plans} plans` +
      (ai.profiles ? ', gave Luna Jewels a brand profile' : '') +
      (ai.runs ? `, added ${ai.runs} past runs` : '') +
      '\n',
  );
}, SeedModule);
