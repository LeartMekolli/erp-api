import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { seedDemoOwner } from '../src/cli/seed-settings';
import { PrismaService } from '../src/database/prisma.service';
import { InvitationAcceptService } from '../src/modules/auth/invitation-accept.service';
import { IDENTITY_NOTIFIER } from '../src/modules/identity/identity-notifier';
import { TenantService } from '../src/platform/tenant.service';
import { CapturingIdentityNotifier } from './capturing-notifier';

const PASSWORD = 'shared-demo-password-1';

describe('demo owner seed', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let deps: { tenants: TenantService; invitations: InvitationAcceptService };
  const notifier = new CapturingIdentityNotifier();
  const slug = `demo-owner-${Date.now().toString(36)}`;
  const ownerEmail = `owner@${slug}.example.test`;
  const input = { name: 'Demo owner test', slug, currency: 'EUR', locale: 'en', timezone: 'UTC', ownerEmail };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(IDENTITY_NOTIFIER)
      .useValue(notifier)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = moduleRef.get(PrismaService);
    deps = { tenants: moduleRef.get(TenantService), invitations: moduleRef.get(InvitationAcceptService) };
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { slug } });
    await app.close();
  });

  it('creates the workspace with an owner who can sign in, and emails nobody', async () => {
    await expect(seedDemoOwner(deps, input, PASSWORD)).resolves.toBe('created');

    await request(app.getHttpServer()).post('/auth/login').send({ email: ownerEmail, password: PASSWORD, workspace: slug }).expect(200);
    expect(notifier.lastInvitationFor(ownerEmail)).toBeUndefined();
  });

  it('gives the owner the system owner role', async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug }, select: { id: true } });

    const user = await prisma.inTenant(tenant.id, (tx) =>
      tx.user.findFirstOrThrow({ where: { email: ownerEmail }, include: { roles: { include: { role: true } } } }),
    );

    expect(user.roles.map((one) => [one.role.name, one.role.isSystem])).toEqual([['owner', true]]);
  });

  it('answers exists the second time and changes nothing', async () => {
    await expect(seedDemoOwner(deps, input, PASSWORD)).resolves.toBe('exists');

    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug }, select: { id: true } });
    await expect(prisma.inTenant(tenant.id, (tx) => tx.user.count({ where: { email: ownerEmail } }))).resolves.toBe(1);
  });
});
