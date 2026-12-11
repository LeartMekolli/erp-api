import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { newId } from '../src/common/ids/uuid';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { speedChoicesResponseSchema } from '../src/modules/pricing/pricing-response';
import {
  quotePreviewResultSchema,
  quoteResponseSchema,
  quoteResultResponseSchema,
  quoteSummaryResponseSchema,
} from '../src/modules/pricing/quote-response';
import { pricedAssembly } from './assembly-fixtures';
import { measuredDesign } from './catalog-fixtures';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';
import { pricedCastPart } from './pricing-fixtures';
import type { PricedCastPart } from './pricing-fixtures';

interface Summary {
  id: string;
  quantity: number;
  currency: string;
  lines: { label: string; amount: string }[];
  unit_price: string;
  total: string;
  expired: boolean;
}
interface Staff {
  id: string;
  unit_price: string;
  total: string;
  expired: boolean;
  materials: { key: string; unit_price: string; source: string }[];
  workflow: { id: string; name: string; version: number; steps: { key: string; name: string }[] } | null;
  breakdown: {
    steps: { key: string; blocks: { kind: string; quantity?: string; unit?: string }[] }[];
    adjustments: { kind: string; percent: string; amount: string }[];
  };
}
interface Preview {
  accepted: true;
  price: { unit_price: string; total: string; lines: { label: string; amount: string }[] };
  breakdown: {
    total: string;
    steps: { key: string }[];
    parts: { position: number; product: { name: string }; quantity: number }[];
  } | null;
}
interface Refused {
  accepted: false;
  reasons: { code: string; message: string; step?: string; rule_id?: string }[];
}

describe('pricing: saved quotes', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];
  // Feed snapshots are platform-wide and outlive test runs; a metal of this run's own has none, so silver is at its fallback.
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());

  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const member = await createTestUser(prisma, tenant.id, { roles: ['member'] });
    const as = (token: string) => ({
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    });
    return {
      id: tenant.id,
      ownerId: owner.id,
      owner: as((await tokens.issueForUser(tenant.id, owner.id)).accessToken),
      member: as((await tokens.issueForUser(tenant.id, member.id)).accessToken),
    };
  }
  type Tenant = Awaited<ReturnType<typeof freshTenant>>;

  const walkthrough = (tenant: Tenant) =>
    pricedCastPart(tenant.owner, prisma, { id: tenant.id, staffUserId: tenant.ownerId, runMetal });
  type Setup = PricedCastPart;

  const silverPolished = (setup: Setup, extra: object = {}) => ({
    product_id: setup.productId,
    options: { material: 'silver_925', finish: 'polished' },
    size: { scale: '1.5' },
    file_version_id: setup.versionId,
    quantity: 1,
    ...extra,
  });

  async function quote(as: Tenant['owner'], body: object): Promise<Summary> {
    const response = await as.post('/pricing/quotes', body).expect(201);
    expectDocumented(quoteResultResponseSchema, response.body);
    return (response.body as { quote: Summary }).quote;
  }

  const quoteCount = (tenantId: string) => prisma.inTenant(tenantId, (tx) => tx.quote.count());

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

  it('quotes one piece with every step, and twenty for less each', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);

    const one = await quote(tenant.owner, silverPolished(setup));
    // Steps 3.405 + 57 + 46.2062625 + 9.25, + overhead 2, × 1.4 = 165.0057675.
    expect(one).toMatchObject({ quantity: 1, currency: expect.any(String), unit_price: '165.01', total: '165.01', expired: false });
    const sum = one.lines.reduce((total, line) => total + Math.round(Number(line.amount) * 100), 0);
    expect(sum).toBe(16501);

    const staff = await tenant.owner.get(`/pricing/quotes/${one.id}`).expect(200);
    expectDocumented(quoteResponseSchema, staff.body);
    const view = staff.body as Staff;
    expect(view.breakdown.steps.map((step) => step.key)).toEqual(['print_pattern', 'casting_tree', 'casting', 'polishing']);
    // The applicable steps of the workflow, priced or not, in workflow order: plating doesn't run for polished.
    expect(view.workflow).toEqual({
      id: setup.workflow.workflowId,
      name: 'Cast rings',
      version: 1,
      steps: [
        { key: 'print_pattern', name: 'Print pattern' },
        { key: 'casting_tree', name: 'Casting tree' },
        { key: 'casting', name: 'Casting' },
        { key: 'polishing', name: 'Polishing' },
        { key: 'final_qc', name: 'Final QC' },
        { key: 'packing', name: 'Packing' },
      ],
    });
    const casting = view.breakdown.steps.find((step) => step.key === 'casting')!;
    expect(casting.blocks[0]).toMatchObject({ kind: 'material', quantity: '34.965', unit: 'g' });
    expect(view.materials.map((material) => [material.key, material.unit_price, material.source]).sort()).toEqual([
      ['pattern_resin', '0.12', 'manual'],
      ['silver_925', '0.85', 'fallback'],
    ]);
    // The fixture's profile holds a quote for 168 hours.
    const holds = new Date((staff.body as { expires_at: string }).expires_at).getTime() - Date.now();
    expect(holds).toBeGreaterThan(167 * 3_600_000);
    expect(holds).toBeLessThanOrEqual(168 * 3_600_000);

    const summary = await tenant.owner.get(`/pricing/quotes/${one.id}/summary`).expect(200);
    expectDocumented(quoteSummaryResponseSchema, summary.body);
    expect(summary.body).toMatchObject({ id: one.id, product: { id: setup.productId, name: 'Custom cast part' }, unit_price: '165.01' });

    // Shared tree and setup, then the 10+ tier: 77.2257675 − 5 % = 73.364479125.
    const twenty = await quote(tenant.owner, silverPolished(setup, { quantity: 20 }));
    expect(twenty).toMatchObject({ quantity: 20, unit_price: '73.36', total: '1467.20' });
    expect(twenty.lines.map((line) => line.label)).toContain('quantity_discount');

    const list = await tenant.owner.get('/pricing/quotes').expect(200);
    expect((list.body as { data: { id: string }[] }).data.map((row) => row.id)).toEqual([twenty.id, one.id]);
  });

  it("prices the workflow's applicable priced steps, by the run rules", async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    const viewOf = async (options: object) => {
      const saved = await quote(tenant.owner, silverPolished(setup, { options }));
      return (await tenant.owner.get(`/pricing/quotes/${saved.id}`).expect(200)).body as Staff;
    };

    const plated = await viewOf({ material: 'silver_925', finish: 'gold_plated' });
    expect(plated.breakdown.steps.map((step) => step.key)).toEqual(['print_pattern', 'casting_tree', 'casting', 'polishing', 'plating']);
    expect(plated.workflow!.steps.map((step) => step.key)).toEqual([
      'print_pattern',
      'casting_tree',
      'casting',
      'polishing',
      'plating',
      'final_qc',
      'packing',
    ]);

    const raw = await viewOf({ material: 'silver_925', finish: 'raw' });
    expect(raw.breakdown.steps.map((step) => step.key)).toEqual(['print_pattern', 'casting_tree', 'casting']);
    expect(raw.workflow!.steps.map((step) => step.key)).toEqual(['print_pattern', 'casting_tree', 'casting', 'final_qc', 'packing']);
  });

  it('charges a step type once however many steps use it', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    const first = await quote(tenant.owner, silverPolished(setup));

    // Version 2: a second polishing step, always run.
    await setup.workflow.setSteps([{ key: 'polishing_2', name: 'Polishing again', step_type_id: setup.steps.polishing }]);
    const second = await quote(tenant.owner, silverPolished(setup));

    const view = async (summary: Summary) => (await tenant.owner.get(`/pricing/quotes/${summary.id}`).expect(200)).body as Staff;
    const v2 = await view(second);
    expect(v2.workflow!.version).toBe(2);
    expect(v2.workflow!.steps.map((step) => step.key)).toContain('polishing_2');
    expect(v2.breakdown.steps.map((step) => step.key)).toEqual(['print_pattern', 'casting_tree', 'casting', 'polishing']);
    expect(second.unit_price).toBe(first.unit_price);
    expect(second.total).toBe(first.total);
  });

  it('records the version and the steps the quote ran on, and keeps them when a later version is saved', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    const versionOne = await prisma.inTenant(tenant.id, (tx) =>
      tx.workflowVersion.findFirstOrThrow({ where: { workflowId: setup.workflow.workflowId, number: 1 }, include: { steps: { orderBy: { position: 'asc' } } } }),
    );
    const saved = await quote(tenant.owner, silverPolished(setup));

    const applicable = new Set(['print_pattern', 'casting_tree', 'casting', 'polishing', 'final_qc', 'packing']);
    const row = await prisma.inTenant(tenant.id, (tx) => tx.quote.findUniqueOrThrow({ where: { id: saved.id } }));
    expect(row.workflowVersionId).toBe(versionOne.id);
    expect(row.stepIds).toEqual(versionOne.steps.filter((step) => applicable.has(step.key)).map((step) => step.id));

    await setup.workflow.setSteps([{ key: 'polishing_2', name: 'Polishing again', step_type_id: setup.steps.polishing }]);
    const later = await prisma.inTenant(tenant.id, (tx) => tx.quote.findUniqueOrThrow({ where: { id: saved.id } }));
    expect(later.workflowVersionId).toBe(versionOne.id);
    const fresh = await quote(tenant.owner, silverPolished(setup));
    const freshRow = await prisma.inTenant(tenant.id, (tx) => tx.quote.findUniqueOrThrow({ where: { id: fresh.id } }));
    expect(freshRow.workflowVersionId).not.toBe(versionOne.id);
    expect(freshRow.stepIds).toHaveLength(row.stepIds.length + 1);
  });

  it('adds and removes steps by option, and applies the speed and group named', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    const stepsOf = async (summary: Summary) =>
      ((await tenant.owner.get(`/pricing/quotes/${summary.id}`).expect(200)).body as Staff).breakdown.steps.map((step) => step.key);

    const plated = await quote(tenant.owner, silverPolished(setup, { options: { material: 'silver_925', finish: 'gold_plated' } }));
    expect(await stepsOf(plated)).toEqual(['print_pattern', 'casting_tree', 'casting', 'polishing', 'plating']);
    // Plating 13.5 cm² × 0.4 = 5.4 more cost, × 1.4.
    expect(Number(plated.unit_price)).toBeCloseTo(165.01 + 7.56, 2);

    const raw = await quote(tenant.owner, silverPolished(setup, { options: { material: 'silver_925', finish: 'raw' } }));
    expect(await stepsOf(raw)).toEqual(['print_pattern', 'casting_tree', 'casting']);

    const rush = await quote(tenant.owner, silverPolished(setup, { delivery_speed: 'rush', customer_group: 'trade' }));
    const adjustments = ((await tenant.owner.get(`/pricing/quotes/${rush.id}`).expect(200)).body as Staff).breakdown.adjustments;
    expect(adjustments.map((line) => [line.kind, line.percent])).toEqual([
      ['customer_group', '-10'],
      ['delivery_speed', '30'],
    ]);
    expect(rush.lines.map((line) => line.label)).toEqual(['material', 'making', 'finishing', 'your_discount', 'delivery_speed']);
  });

  it('refuses without saving: a refused configuration, a priced step with no price, a material without a price', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    const refused = async (body: object): Promise<Refused> => {
      const response = await tenant.owner.post('/pricing/quotes', body).expect(200);
      expectDocumented(quoteResultResponseSchema, response.body);
      return response.body as Refused;
    };

    const brassGold = await refused(silverPolished(setup, { options: { material: 'brass', finish: 'gold_plated' } }));
    expect(brassGold.reasons.map((reason) => reason.code)).toEqual(['rule_requires']);

    // A priced step type with no price, on a step of the workflow.
    const engraving = (
      (await tenant.owner.post('/pricing/step-types', { key: 'engraving', name: 'Engraving', position: 60, summary_group: 'finishing' }).expect(201))
        .body as { id: string }
    ).id;
    await setup.workflow.setSteps([{ key: 'engraving', name: 'Engraving', step_type_id: engraving }]);

    const unpriced = await refused(silverPolished(setup));
    expect(unpriced.reasons).toEqual([
      { code: 'step_price_missing', step: 'engraving', step_name: 'Engraving', message: expect.stringContaining('engraving') },
    ]);

    // A step's own material priced in another currency has no usable price.
    const wax = (
      (await tenant.owner
        .post('/catalog/materials', { key: 'wax', name: 'Wax', priced_unit: 'g', price_source: 'manual', manual_price: '0.01', currency: 'JPY' })
        .expect(201)).body as { id: string }
    ).id;
    await tenant.owner
      .put(`/pricing/step-types/${engraving}/prices`, {
        failure_percent: '0',
        blocks: [{ kind: 'material', source: { material_id: wax }, basis: 'piece', loss_percent: '0' }],
      })
      .expect(400);
    await tenant.owner
      .put(`/pricing/step-types/${setup.steps.casting}/prices`, {
        material_id: setup.silver,
        failure_percent: '0',
        blocks: [{ kind: 'batch', size: 8, cost_per_batch: '1', material: { source: { material_id: wax }, amount: '2', unit: 'g' } }],
      })
      .expect(200);
    await tenant.owner.put(`/pricing/step-types/${engraving}/prices`, { failure_percent: '0', blocks: [{ kind: 'fixed', amount: '4' }] }).expect(200);
    const noPrice = await refused(silverPolished(setup));
    expect(noPrice.reasons).toEqual([
      {
        code: 'price_missing',
        step: 'casting',
        step_name: 'casting',
        message: expect.stringContaining('wax'),
        material_id: wax,
        price_reason: 'currency_mismatch',
      },
    ]);

    expect(await quoteCount(tenant.id)).toBe(0);
  });

  it('refuses a product with no workflow, and quotes it once its workflow has priced steps', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    // Its own workflow, which has no steps yet, replaces the category's.
    const empty = (
      (await tenant.owner.post('/workflow/workflows', { key: 'empty', name: 'Empty' }).expect(201)).body as { id: string }
    ).id;
    await tenant.owner.put(`/workflow/products/${setup.productId}/workflow`, { workflow_id: empty }).expect(200);

    const response = await tenant.owner.post('/pricing/quotes', silverPolished(setup)).expect(200);
    expectDocumented(quoteResultResponseSchema, response.body);
    expect((response.body as Refused).reasons).toEqual([
      { code: 'workflow_missing', message: 'Product Custom cast part has no workflow' },
    ]);

    await tenant.owner
      .put(`/workflow/workflows/${empty}/steps`, {
        steps: [
          { key: 'print_pattern', name: 'Print pattern', step_type_id: setup.steps.printPattern },
          { key: 'casting_tree', name: 'Casting tree', step_type_id: setup.steps.castingTree },
          { key: 'casting', name: 'Casting', step_type_id: setup.steps.casting },
          { key: 'polishing', name: 'Polishing', step_type_id: setup.steps.polishing },
        ],
      })
      .expect(200);
    expect(await quoteCount(tenant.id)).toBe(0);

    // The workflow runs these four steps always, so a gold plated part is charged the same four.
    const plated = await quote(tenant.owner, silverPolished(setup, { options: { material: 'silver_925', finish: 'gold_plated' } }));
    const view = (await tenant.owner.get(`/pricing/quotes/${plated.id}`).expect(200)).body as Staff;
    expect(view.breakdown.steps.map((step) => step.key)).toEqual(['print_pattern', 'casting_tree', 'casting', 'polishing']);
    expect(await quoteCount(tenant.id)).toBe(1);
  });

  it('refuses when no priced step of the workflow applies, without saving', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    // Its own workflow, whose only priced step runs for gold plating alone.
    const goldOnly = (
      (await tenant.owner.post('/workflow/workflows', { key: 'gold_only', name: 'Gold only' }).expect(201)).body as { id: string }
    ).id;
    await tenant.owner
      .put(`/workflow/workflows/${goldOnly}/steps`, {
        steps: [{ key: 'plating', name: 'Plating', step_type_id: setup.steps.plating, runs: { when: 'chosen', option_value_ids: [setup.v.gold] } }],
      })
      .expect(200);
    await tenant.owner.put(`/workflow/products/${setup.productId}/workflow`, { workflow_id: goldOnly }).expect(200);

    const response = await tenant.owner.post('/pricing/quotes', silverPolished(setup)).expect(200);
    expectDocumented(quoteResultResponseSchema, response.body);
    expect((response.body as Refused).reasons).toEqual([
      { code: 'no_steps', message: 'No priced step of workflow Gold only applies to this configuration' },
    ]);
    expect(await quoteCount(tenant.id)).toBe(0);
  });

  it('refuses a quantity that is not a whole number of pieces from 1 to 1,000,000', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    for (const quantity of [0, -1, 1.5, '10', 1_000_001]) {
      const response = await tenant.owner.post('/pricing/quotes', silverPolished(setup, { quantity }));
      expect({ quantity, status: response.status }).toEqual({ quantity, status: 400 });
      expect(JSON.stringify(response.body)).toContain('quantity');
    }
    expect(await quoteCount(tenant.id)).toBe(0);
  });

  it("never prices with another workspace's product, file, group or speed", async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const setupA = await walkthrough(a);
    const setupB = await walkthrough(b);

    await a.owner.post('/pricing/quotes', silverPolished(setupA, { product_id: setupB.productId })).expect(404);
    await a.owner.post('/pricing/quotes', silverPolished(setupA, { file_version_id: setupB.versionId })).expect(404);
    await b.owner.post('/pricing/customer-groups', { key: 'vip', name: 'VIP', percent: '-50' }).expect(201);
    await b.owner.post('/pricing/delivery-speeds', { key: 'same_day', name: 'Same day', surcharge_percent: '100' }).expect(201);
    for (const extra of [{ customer_group: 'vip' }, { delivery_speed: 'same_day' }, { customer_group: 'nobody' }]) {
      const response = await a.owner.post('/pricing/quotes', silverPolished(setupA, extra));
      expect({ extra, status: response.status }).toEqual({ extra, status: 400 });
      expect(JSON.stringify(response.body)).toContain(Object.keys(extra)[0]);
    }
    expect(await quoteCount(a.id)).toBe(0);

    const own = await quote(b.owner, silverPolished(setupB));
    await a.owner.get(`/pricing/quotes/${own.id}`).expect(404);
    await a.owner.get(`/pricing/quotes/${own.id}/summary`).expect(404);
    await a.owner.get(`/pricing/quotes/${newId()}`).expect(404);
  });

  it('holds the saved price when prices change, and says when it has expired', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);
    const saved = await quote(tenant.owner, silverPolished(setup));
    const before = (await tenant.owner.get(`/pricing/quotes/${saved.id}`).expect(200)).body as Staff;
    const summaryBefore = (await tenant.owner.get(`/pricing/quotes/${saved.id}/summary`).expect(200)).body as Summary;

    await tenant.owner.put(`/catalog/materials/${setup.silver}/price-override`, { price: '0.95', reason: 'supplier' }).expect(200);
    await tenant.owner
      .put(`/pricing/step-types/${setup.steps.polishing}/prices`, { failure_percent: '0', blocks: [{ kind: 'fixed', amount: '99' }] })
      .expect(200);
    expect((await tenant.owner.get(`/pricing/quotes/${saved.id}`).expect(200)).body).toEqual(before);

    // A new quote sees the new prices.
    const fresh = await quote(tenant.owner, silverPolished(setup));
    expect(fresh.unit_price).not.toBe(saved.unit_price);

    await prisma.inTenant(tenant.id, (tx) => tx.quote.update({ where: { id: saved.id }, data: { expiresAt: new Date(Date.now() - 1000) } }));
    const expired = (await tenant.owner.get(`/pricing/quotes/${saved.id}`).expect(200)).body as Staff;
    expect(expired).toMatchObject({ expired: true, unit_price: before.unit_price, total: before.total, breakdown: before.breakdown });
    const expiredSummary = (await tenant.owner.get(`/pricing/quotes/${saved.id}/summary`).expect(200)).body as Summary;
    expect(expiredSummary).toMatchObject({ expired: true, lines: summaryBefore.lines, unit_price: summaryBefore.unit_price });
  });

  it('lets members list the delivery speeds without pricing.read', async () => {
    const tenant = await freshTenant();
    await walkthrough(tenant);
    const response = await tenant.member.get('/pricing/quotes/delivery-speeds').expect(200);
    expectDocumented(speedChoicesResponseSchema, response.body);
    expect(response.body).toEqual({
      data: [
        { key: 'rush', name: 'Rush', working_days: expect.any(Number), is_default: false },
        { key: 'standard', name: 'Standard', working_days: expect.any(Number), is_default: true },
      ],
    });
    await tenant.member.get('/pricing/delivery-speeds').expect(403);
  });

  it('lets members quote and read the summary, but not the staff breakdown', async () => {
    const tenant = await freshTenant();
    const setup = await walkthrough(tenant);

    const mine = await quote(tenant.member, silverPolished(setup));
    expect(JSON.stringify(mine)).not.toMatch(/margin|overhead|hourly|minutes|breakdown/);
    await tenant.member.get(`/pricing/quotes/${mine.id}/summary`).expect(200);
    await tenant.member.get(`/pricing/quotes/${mine.id}`).expect(403);
    await tenant.member.get('/pricing/quotes').expect(403);
  });

  describe('pricing without saving', () => {
    it('previews a price without saving', async () => {
      const tenant = await freshTenant();
      const setup = await walkthrough(tenant);
      const body = silverPolished(setup, { quantity: 20 });
      const before = await quoteCount(tenant.id);

      const previewed = await tenant.owner.post('/pricing/quotes/preview', body).expect(200);
      expectDocumented(quotePreviewResultSchema, previewed.body);
      const preview = previewed.body as Preview;
      expect(preview.accepted).toBe(true);
      expect(await quoteCount(tenant.id)).toBe(before);

      const saved = await quote(tenant.owner, body);
      expect(preview.price.total).toBe(saved.total);
      expect(preview.price.unit_price).toBe(saved.unit_price);
      expect(preview.price.lines).toEqual(saved.lines);
      expect(await quoteCount(tenant.id)).toBe(before + 1);
    });

    it('answers the breakdown only with pricing.read', async () => {
      const tenant = await freshTenant();
      const setup = await walkthrough(tenant);

      const member = await tenant.member.post('/pricing/quotes/preview', silverPolished(setup)).expect(200);
      expectDocumented(quotePreviewResultSchema, member.body);
      expect(member.body).toMatchObject({ accepted: true, breakdown: null });

      const owner = await tenant.owner.post('/pricing/quotes/preview', silverPolished(setup)).expect(200);
      const staff = owner.body as Preview;
      expect(staff.breakdown?.steps.map((step) => step.key)).toEqual(['print_pattern', 'casting_tree', 'casting', 'polishing']);
      expect(staff.breakdown?.total).toBe(staff.price.total);
    });

    it("lists an assembly's parts without quote ids", async () => {
      const tenant = await freshTenant();
      const set = await pricedAssembly(tenant.owner, prisma, { id: tenant.id, staffUserId: tenant.ownerId, runMetal });
      const before = await quoteCount(tenant.id);

      const response = await tenant.owner
        .post('/pricing/quotes/preview', { product_id: set.set, options: { material: 'silver_925', finish: 'polished' }, quantity: 3 })
        .expect(200);
      expectDocumented(quotePreviewResultSchema, response.body);
      const parts = (response.body as Preview).breakdown!.parts;
      expect(parts.map((part) => [part.product.name, part.quantity])).toEqual([
        ['Pendant', 3],
        ['Bail', 6],
      ]);
      for (const part of parts) expect(part).not.toHaveProperty('quote_id');
      expect(await quoteCount(tenant.id)).toBe(before);
    });

    it('refuses as a saved quote would', async () => {
      const tenant = await freshTenant();
      const setup = await walkthrough(tenant);
      const body = silverPolished(setup, { options: { material: 'brass', finish: 'gold_plated' } });

      const saved = await tenant.owner.post('/pricing/quotes', body).expect(200);
      const previewed = await tenant.owner.post('/pricing/quotes/preview', body).expect(200);
      expectDocumented(quotePreviewResultSchema, previewed.body);
      expect(previewed.body).toEqual(saved.body);
      expect((previewed.body as Refused).reasons.map((reason) => reason.code)).toEqual(['rule_requires']);
      expect(await quoteCount(tenant.id)).toBe(0);
    });
  });

  it("quotes for a customer of the workspace only, with the customer's own group", async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const setup = await walkthrough(a);
    const foreign = ((await b.owner.post('/customers', { name: 'Mira Studio' }).expect(201)).body as { id: string }).id;
    const luna = ((await a.owner.post('/customers', { name: 'Luna Jewels' }).expect(201)).body as { id: string }).id;

    const plain = await quote(a.owner, silverPolished(setup));
    expect((await a.owner.get(`/pricing/quotes/${plain.id}`).expect(200)).body).toMatchObject({ customer_id: null });

    // A file owned by the very id asked for, so only the customer can make it a 404.
    const designOf = async (customerId: string) => (await measuredDesign(prisma, a.id, a.ownerId, { customerId })).versionId;
    const unknown = newId();
    for (const customerId of [foreign, unknown]) {
      const refused = await a.owner
        .post('/pricing/quotes', silverPolished(setup, { customer_id: customerId, file_version_id: await designOf(customerId) }))
        .expect(404);
      expect((refused.body as { detail: string }).detail).toBe('Customer not found');
    }
    // The customer's group applies; naming one as well is a contradiction.
    await a.owner
      .post('/pricing/quotes', silverPolished(setup, { customer_id: luna, customer_group: 'trade', file_version_id: await designOf(luna) }))
      .expect(400);
    expect(await quoteCount(a.id)).toBe(1);
  });
});
