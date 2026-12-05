import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { seedCatalog } from '../src/cli/seed-catalog';
import { seedPricing } from '../src/cli/seed-pricing';
import { seedWorkflows } from '../src/cli/seed-workflows';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { downloadUrlResponseSchema } from '../src/modules/files/file-response';
import { stepTypeDetailSchema, defectListItemSchema } from '../src/modules/workflow/workflow-response';
import { ObjectStorage, STORAGE } from '../src/storage/object-storage';
import { measuredDesign } from './catalog-fixtures';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Staff {
  breakdown: { steps: { key: string }[] };
}

describe('pricing demo seed', () => {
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

  it('creates the demo pricing once, on top of the demo catalog, and a second run creates nothing', async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    await seedCatalog(prisma, tenant.id);

    // 10 step types, a default price for each plus casting's own for gold.
    expect(await seedPricing(prisma, tenant.id)).toEqual({ stepTypes: 10, stepPrices: 11, tiers: 2, groups: 3, speeds: 3 });
    expect(await seedPricing(prisma, tenant.id)).toEqual({ stepTypes: 0, stepPrices: 0, tiers: 0, groups: 0, speeds: 0 });
    // Each speed promises working days; a quote holds for 4 hours.
    const speeds = await prisma.inTenant(tenant.id, (tx) => tx.deliverySpeed.findMany({ orderBy: { key: 'asc' } }));
    expect(speeds.map((speed) => [speed.key, speed.workingDays])).toEqual([
      ['express', 5],
      ['rush', 2],
      ['standard', 10],
    ]);
    expect((await prisma.inTenant(tenant.id, (tx) => tx.pricingProfile.findFirstOrThrow())).quoteValidHours).toBe(4);

    // 2 skills, 3 defects, final QC, packing and a turned-off step type, and one workflow per demo category.
    const uploader = await createTestUser(prisma, tenant.id, { roles: [] });
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const storage = app.get<ObjectStorage>(STORAGE);
    const seeding = { uploaderId: uploader.id, storage };
    expect(await seedWorkflows(prisma, tenant.id, seeding)).toEqual({ skills: 2, defects: 3, stepTypes: 3, workflows: 3 });
    expect(await seedWorkflows(prisma, tenant.id, seeding)).toEqual({ skills: 0, defects: 0, stepTypes: 0, workflows: 0 });
    // The turned-off step type is used by nothing; the cast workflow's casting step has an SOP.
    const turnedOff = await prisma.inTenant(tenant.id, (tx) =>
      tx.stepType.findFirstOrThrow({
        where: { key: 'hand_engraving' },
        include: { _count: { select: { workflowSteps: true } } },
      }),
    );
    expect([turnedOff.name, turnedOff.active, turnedOff.summaryGroup]).toEqual(['Hand engraving', false, null]);
    expect(turnedOff._count).toEqual({ workflowSteps: 0 });
    const castingSop = await prisma.inTenant(tenant.id, (tx) =>
      tx.workflowStep.findFirstOrThrow({
        where: { version: { workflow: { key: 'cast_metal' } }, key: 'casting' },
        include: { sopFileVersion: { include: { file: true } } },
      }),
    );
    // The SOP belongs to the Casting step type, which the workflow's casting step shares by version.
    const castingType = await prisma.inTenant(tenant.id, (tx) => tx.stepType.findFirstOrThrow({ where: { key: 'casting' } }));
    expect(castingSop.sopFileVersion).toMatchObject({
      status: 'uploaded',
      file: { name: 'Casting SOP.pdf', kind: 'document', ownerType: 'step_type', ownerId: castingType.id },
    });
    expect(castingSop.sopFileVersionId).toBe(castingType.sopFileVersionId);
    expect(castingSop.sopFileVersion!.size).toBeGreaterThan(100);

    // The step types' and defects' defaults, as the API shows them.
    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    const get = (path: string) => request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`);
    const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set('Authorization', `Bearer ${token}`).send(body);
    const typeIds = new Map(
      (await prisma.inTenant(tenant.id, (tx) => tx.stepType.findMany({ select: { id: true, key: true } }))).map((row) => [row.key, row.id]),
    );
    const detail = async (key: string) => {
      const response = await get(`/workflow/step-types/${typeIds.get(key)}`).expect(200);
      expectDocumented(stepTypeDetailSchema, response.body);
      return response.body as {
        description: string | null;
        expected_minutes: string | null;
        customer: unknown;
        sampling: unknown;
        pass: unknown;
        fail: unknown;
        sop: { name: string } | null;
        defects: { defect: { key: string }; outcome: string; rework_to_step_type: { key: string } | null }[];
      };
    };
    const casting = await detail('casting');
    expect(casting).toMatchObject({
      description: 'Cast the metal parts from the tree.',
      expected_minutes: '45',
      customer: { visible: true, name: 'Casting', email: true },
      sop: { name: 'Casting SOP.pdf' },
    });
    expect(casting.defects.map((entry) => [entry.defect.key, entry.outcome, entry.rework_to_step_type?.key ?? null])).toEqual([
      ['porosity', 'rework', 'casting'],
      ['crack', 'scrap', null],
    ]);
    const link = await get(`/workflow/step-types/${typeIds.get('casting')}/sop`).expect(200);
    expectDocumented(downloadUrlResponseSchema, link.body);
    const bytes = Buffer.from(await (await fetch((link.body as { url: string }).url)).arrayBuffer());
    expect(bytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(bytes.toString().trimEnd().endsWith('%%EOF')).toBe(true);

    const finalQcType = await detail('final_qc');
    expect(finalQcType).toMatchObject({ sampling: { inspect: 1, of_every: 10 }, pass: { min_photos: 1 }, sop: null });
    expect(finalQcType.defects.map((entry) => [entry.defect.key, entry.outcome, entry.rework_to_step_type?.key ?? null])).toEqual([
      ['scratch', 'rework', 'polishing'],
    ]);

    const defects = (await get('/workflow/defects').expect(200)).body as {
      data: { key: string; description: string | null; outcome: string; rework_to_step_type: { key: string } | null }[];
    };
    defects.data.forEach((item) => expectDocumented(defectListItemSchema, item));
    expect(defects.data.map((item) => [item.key, item.description, item.outcome, item.rework_to_step_type?.key ?? null]).sort()).toEqual([
      ['crack', "A split through the part; it can't be repaired.", 'scrap', null],
      ['porosity', 'Small holes or voids in a cast surface.', 'rework', 'casting'],
      ['scratch', 'A visible line or mark on a finished surface.', 'rework', null],
    ]);

    // An edit survives a re-run: the seed writes only defaults that are still empty.
    await put(`/workflow/step-types/${typeIds.get('casting')}`, { name: 'Casting', description: 'Cast by the foundry.' }).expect(200);
    await seedWorkflows(prisma, tenant.id, seeding);
    const edited = await detail('casting');
    expect(edited.description).toBe('Cast by the foundry.');
    // The save cleared Casting's SOP; the seed doesn't bring it back or add a second file.
    expect(edited.sop).toBeNull();
    const castingId = typeIds.get('casting')!;
    expect(await prisma.inTenant(tenant.id, (tx) => tx.file.count({ where: { ownerType: 'step_type', ownerId: castingId } }))).toBe(1);
    // Workflow 2: casting emails customers; final QC inspects 1 of every 10. The cast steps are partners',
    // so none requires a skill; the printed parts' in-house Final QC requires the Final QC skill.
    const cast = await prisma.inTenant(tenant.id, (tx) =>
      tx.workflowStep.findMany({ where: { version: { workflow: { key: 'cast_metal' } }, key: { in: ['casting', 'final_qc'] } }, orderBy: { position: 'asc' } }),
    );
    expect(cast.map((step) => [step.key, step.doneBy, step.config])).toEqual([
      ['casting', 'partner', expect.objectContaining({ customer: { visible: true, name: 'Casting', email: true }, required_skill_id: null, sampling: null })],
      ['final_qc', 'partner', expect.objectContaining({ required_skill_id: null, sampling: { inspect: 1, of_every: 10 } })],
    ]);
    const { printedQc, finalQcSkill } = await prisma.inTenant(tenant.id, async (tx) => ({
      printedQc: await tx.workflowStep.findFirstOrThrow({ where: { version: { workflow: { key: 'printed_parts' } }, key: 'final_qc' } }),
      finalQcSkill: await tx.skill.findFirstOrThrow({ where: { name: 'Final QC' } }),
    }));
    expect([printedQc.doneBy, printedQc.config]).toEqual(['workspace', expect.objectContaining({ required_skill_id: finalQcSkill.id })]);
    expect((await prisma.inTenant(tenant.id, (tx) => tx.skill.findMany({ orderBy: { name: 'asc' } }))).map((skill) => skill.name)).toEqual([
      'Casting',
      'Final QC',
    ]);
  });

  it('seeds pricing that quotes the demo products', async () => {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    await seedCatalog(prisma, tenant.id);
    await seedPricing(prisma, tenant.id);
    await seedWorkflows(prisma, tenant.id);

    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    const http = () => request(app.getHttpServer());
    const products = (
      (await http().get('/catalog/products').set('Authorization', `Bearer ${token}`).expect(200)).body as {
        data: { id: string; key: string }[];
      }
    ).data;
    const productId = (key: string) => products.find((product) => product.key === key)?.id ?? '';
    const design = await measuredDesign(prisma, tenant.id, owner.id);
    const quote = (body: object) => http().post('/pricing/quotes').set('Authorization', `Bearer ${token}`).send(body);
    const steps = async (quoteId: string) =>
      ((await http().get(`/pricing/quotes/${quoteId}`).set('Authorization', `Bearer ${token}`).expect(200)).body as Staff).breakdown.steps.map(
        (step) => step.key,
      );

    const cast = await quote({
      product_id: productId('custom_cast_part'),
      options: { material: 'silver_925', finish: 'polished' },
      size: { scale: '1.5' },
      file_version_id: design.versionId,
      quantity: 1,
    }).expect(201);
    const castQuote = (cast.body as { quote: { id: string; unit_price: string; total: string } }).quote;
    expect(await steps(castQuote.id)).toEqual(['print_pattern', 'casting_tree', 'casting', 'polishing']);

    const plated = await quote({
      product_id: productId('custom_cast_part'),
      options: { material: 'silver_925', finish: 'gold_plated' },
      size: { scale: '1.5' },
      file_version_id: design.versionId,
      quantity: 1,
      delivery_speed: 'rush',
      customer_group: 'trade',
    }).expect(201);
    const platedQuote = (plated.body as { quote: { id: string; unit_price: string; total: string } }).quote;
    expect(await steps(platedQuote.id)).toContain('plating');

    const gold = await quote({
      product_id: productId('custom_cast_part'),
      options: { material: 'gold_18k', finish: 'raw' },
      file_version_id: design.versionId,
      quantity: 1,
    }).expect(201);
    const goldQuote = (gold.body as { quote: { id: string; unit_price: string; total: string } }).quote;
    expect(await steps(goldQuote.id)).toEqual(['print_pattern', 'casting_tree', 'casting']);

    const print = await quote({
      product_id: productId('custom_resin_print'),
      options: { material: 'resin_standard', finish: 'polished' },
      file_version_id: design.versionId,
      quantity: 1,
    }).expect(201);
    const printQuote = (print.body as { quote: { id: string; unit_price: string; total: string } }).quote;
    expect(await steps(printQuote.id)).toEqual(['print', 'cure', 'finish']);

    // Exact prices of the demo quotes, pinned so a pricing refactor can prove they don't change.
    expect({
      cast: [castQuote.unit_price, castQuote.total],
      plated: [platedQuote.unit_price, platedQuote.total],
      gold: [goldQuote.unit_price, goldQuote.total],
      print: [printQuote.unit_price, printQuote.total],
    }).toEqual({
      cast: ['167.35', '167.35'],
      plated: ['204.74', '204.74'],
      gold: ['2533.72', '2533.72'],
      print: ['10.85', '10.85'],
    });
  });
});
