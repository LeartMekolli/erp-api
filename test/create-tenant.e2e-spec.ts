import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ZodError } from 'zod';
import { CliModule } from '../src/cli/run-cli';
import { PrismaService } from '../src/database/prisma.service';
import { IDENTITY_NOTIFIER } from '../src/modules/identity/identity-notifier';
import { TenantService } from '../src/platform/tenant.service';
import { CapturingIdentityNotifier } from './capturing-notifier';

/** The service as the CLI and seed use it: no HTTP. */
describe('tenant provisioning service', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let tenants: TenantService;
  const slug = `test-${Date.now().toString(36)}`;
  const input = {
    name: 'Test',
    slug,
    currency: 'EUR',
    locale: 'en',
    timezone: 'UTC',
    ownerEmail: 'owner@example.test',
  };
  const system = { type: 'system' } as const;

  const notifier = new CapturingIdentityNotifier();

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [CliModule] })
      .overrideProvider(IDENTITY_NOTIFIER)
      .useValue(notifier)
      .compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    tenants = moduleRef.get(TenantService);
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { slug: { startsWith: slug } } });
    // Closes the database pool and the queue connections together.
    await moduleRef.close();
  });

  it('creates a tenant with a v7 id', async () => {
    const created = await tenants.provision(input, system);

    expect(created.slug).toBe(slug);
    expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    await expect(prisma.tenant.findUniqueOrThrow({ where: { slug } })).resolves.toMatchObject({
      defaultCurrency: 'EUR',
      defaultLocale: 'en',
      timezone: 'UTC',
    });
  });

  it('emails the owner by default and returns no token', async () => {
    const email = 'owner-default@example.test';
    const created = await tenants.provision({ ...input, slug: `${slug}-mail`, ownerEmail: email }, system);

    expect(created.ownerToken).toBeUndefined();
    expect(notifier.lastInvitationFor(email)).toMatchObject({ tenantId: created.id, invitationId: created.invitationId });
  });

  it('with notifyOwner false emails nobody and returns the owner token', async () => {
    const email = 'owner-silent@example.test';
    const created = await tenants.provision({ ...input, slug: `${slug}-quiet`, ownerEmail: email }, system, {
      notifyOwner: false,
    });

    expect(created.ownerToken).toEqual(expect.any(String));
    expect(notifier.lastInvitationFor(email)).toBeUndefined();
    await expect(
      prisma.inTenant(created.id, (tx) => tx.invitation.count({ where: { id: created.invitationId } })),
    ).resolves.toBe(1);
  });

  it('refuses a duplicate slug with a conflict', async () => {
    await expect(tenants.provision({ ...input, name: 'Again' }, system)).rejects.toThrow(ConflictException);
  });

  it('refuses invalid input before writing anything', async () => {
    const badSlug = `${slug}-bad`;

    await expect(tenants.provision({ ...input, slug: badSlug, currency: 'EURO' }, system)).rejects.toThrow(
      ZodError,
    );
    await expect(prisma.tenant.count({ where: { slug: badSlug } })).resolves.toBe(0);
  });
});
