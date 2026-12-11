import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { seedCatalog, seedPlaceholderDesign, seedPrivateProduct } from '../src/cli/seed-catalog';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { measuredDesign } from './catalog-fixtures';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Product {
  id: string;
  key: string;
  design_file: { version_id: string } | null;
}

describe('catalog demo seed', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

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

  it('creates the demo catalog once, and a second run creates nothing', async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);

    // The pendant set adds a category, the bought chain (a material no option picks) and three products:
    // the pendant, the bail and the set made of them.
    expect(await seedCatalog(prisma, tenant.id)).toEqual({
      categories: 3,
      materials: 8,
      optionGroups: 2,
      optionValues: 10,
      optionRules: 2,
      products: 7,
    });
    expect(await seedCatalog(prisma, tenant.id)).toEqual({
      categories: 0,
      materials: 0,
      optionGroups: 0,
      optionValues: 0,
      optionRules: 0,
      products: 0,
    });
  });

  it('seeds one retired material, value and product, and a material overridden by staff', async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const staff = await createTestUser(prisma, tenant.id, { roles: ['owner'] });

    await seedCatalog(prisma, tenant.id, { overrideByUserId: staff.id });
    // A second run keeps the override and the retired rows as they are.
    await seedCatalog(prisma, tenant.id, { overrideByUserId: staff.id });

    const rows = await prisma.inTenant(tenant.id, async (tx) => ({
      materials: await tx.material.findMany({ where: { active: false } }),
      values: await tx.optionValue.findMany({ where: { active: false }, include: { productOffers: true } }),
      products: await tx.product.findMany({ where: { active: false } }),
      overridden: await tx.material.findMany({ where: { overrideByUserId: staff.id } }),
    }));
    expect(rows.materials.map((material) => material.name)).toEqual(['Brass (old supplier)']);
    expect(rows.values.map((value) => [value.name, value.productOffers.length])).toEqual([['Satin', 0]]);
    expect(rows.products.map((product) => product.name)).toEqual(['Signet ring (discontinued)']);
    expect(rows.overridden).toHaveLength(1);
    expect(rows.overridden[0]).toMatchObject({ overridePrice: expect.anything(), overrideReason: expect.any(String) });
    expect(rows.overridden[0].overrideAt).toBeInstanceOf(Date);
  });

  it("seeds a customer's private product on its own workflow, once", async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    await seedCatalog(prisma, tenant.id);
    // What seedCustomers and seedWorkflows leave: the customer, and the category's workflow.
    const { customer, workflow } = await prisma.inTenant(tenant.id, async (tx) => {
      const customer = await tx.customer.create({ data: { name: 'Luna Jewels' } });
      const workflow = await tx.workflow.create({ data: { key: 'cast_metal', name: 'Cast metal parts' } });
      await tx.category.updateMany({ where: { key: 'cast_metal' }, data: { workflowId: workflow.id } });
      return { customer, workflow };
    });

    expect(await seedPrivateProduct(prisma, tenant.id)).toBe(true);
    expect(await seedPrivateProduct(prisma, tenant.id)).toBe(false);

    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    const listed = await request(app.getHttpServer())
      .get('/catalog/products?scope=private').set('Authorization', `Bearer ${token}`).expect(200);
    const rows = (listed.body as { data: { name: string; customer: unknown; own_workflow: boolean; options: unknown[] }[] }).data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Luna crest pendant', customer: { id: customer.id, name: 'Luna Jewels' }, own_workflow: true });
    expect(rows[0].options).toHaveLength(2);
    expect(await prisma.inTenant(tenant.id, (tx) => tx.product.count({ where: { workflowId: workflow.id } }))).toBe(1);
  });

  it('makes the pendant set of a pendant and a bail, ready-made, with the design given', async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });

    // One placeholder design, found again by a second run.
    const design = await seedPlaceholderDesign(prisma, tenant.id, owner.id);
    expect(await seedPlaceholderDesign(prisma, tenant.id, owner.id)).toBe(design);
    const version = await prisma.inTenant(tenant.id, (tx) => tx.fileVersion.findUniqueOrThrow({ where: { id: design }, include: { measures: true } }));
    expect(version.status).toBe('measured');
    expect(version.measures.map((measure) => measure.type).sort()).toEqual(
      ['bounding_box_x', 'bounding_box_y', 'bounding_box_z', 'surface_area', 'volume'],
    );

    await seedCatalog(prisma, tenant.id, { partVersionId: design });
    const products = await prisma.inTenant(tenant.id, (tx) =>
      tx.product.findMany({
        where: { key: { in: ['pendant_part', 'bail_part', 'pendant_set'] } },
        include: { parts: { orderBy: { position: 'asc' }, include: { part: { select: { key: true } } } }, material: { select: { key: true } } },
      }),
    );
    const byKey = (key: string) => products.find((product) => product.key === key)!;
    expect(products.map((product) => [product.key, product.kind, product.published]).sort()).toEqual([
      ['bail_part', 'ready_made', true],
      ['pendant_set', 'assembly', true],
      ['pendant_part', 'ready_made', true],
    ].sort());
    // The parts carry the design; the bail is fixed in size and in material; the set has none of its own.
    expect([byKey('pendant_part').fileVersionId, byKey('bail_part').fileVersionId]).toEqual([design, design]);
    expect(byKey('pendant_part').sizing).toMatchObject({ mode: 'named', sizes: [{ key: 'S', name: 'Small' }, { key: 'M', name: 'Medium' }, { key: 'L', name: 'Large' }] });
    expect(byKey('bail_part')).toMatchObject({ sizing: { mode: 'none' }, material: { key: 'resin_standard' } });
    expect(byKey('pendant_set').fileVersionId).toBeNull();
    expect(byKey('pendant_set').parts.map((part) => [part.part.key, part.quantity, part.size])).toEqual([
      ['pendant_part', 1, { named: 'M' }],
      ['bail_part', 1, null],
    ]);
    expect(await seedCatalog(prisma, tenant.id, { partVersionId: design })).toMatchObject({ products: 0, materials: 0, categories: 0 });
  });

  it('seeds a catalog the check accepts and refuses as configured', async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const ringFile = await measuredDesign(prisma, tenant.id, owner.id);
    await seedCatalog(prisma, tenant.id, { ringVersionId: ringFile.versionId });

    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    const http = () => request(app.getHttpServer());
    const products = (
      (await http().get('/catalog/products').set('Authorization', `Bearer ${token}`).expect(200)).body as { data: Product[] }
    ).data;
    expect(products.map((product) => product.key).sort()).toEqual([
      'bail_part',
      'custom_cast_part',
      'custom_resin_print',
      'pendant_part',
      'pendant_set',
      'ring_model_12',
    ]);
    const byKey = (key: string) => products.find((product) => product.key === key)?.id ?? '';
    expect(products.find((product) => product.key === 'ring_model_12')?.design_file).toMatchObject({
      version_id: ringFile.versionId,
    });

    const customerFile = await measuredDesign(prisma, tenant.id, owner.id);
    const check = (productId: string, body: object) =>
      http().post(`/catalog/products/${productId}/check`).set('Authorization', `Bearer ${token}`).send(body).expect(200);

    const cast = await check(byKey('custom_cast_part'), {
      options: { material: 'silver_925', finish: 'polished' },
      size: { scale: '1.5' },
      file_version_id: customerFile.versionId,
    });
    expect(cast.body).toMatchObject({ accepted: true, material: { key: 'silver_925' } });

    const goldOnBrass = await check(byKey('custom_cast_part'), {
      options: { material: 'brass', finish: 'gold_plated' },
      file_version_id: customerFile.versionId,
    });
    expect(goldOnBrass.body).toMatchObject({ accepted: false, reasons: [{ code: 'rule_requires' }] });

    const polishedNylon = await check(byKey('custom_resin_print'), {
      options: { material: 'nylon_pa12', finish: 'polished' },
      file_version_id: customerFile.versionId,
    });
    expect(polishedNylon.body).toMatchObject({ accepted: false, reasons: [{ code: 'rule_excludes' }] });

    const ring = await check(byKey('ring_model_12'), { options: { material: 'gold_18k' }, size: { named: 'S' } });
    expect(ring.body).toMatchObject({ accepted: true, scale: '0.9', material: { key: 'gold_18k' } });
  });
});
