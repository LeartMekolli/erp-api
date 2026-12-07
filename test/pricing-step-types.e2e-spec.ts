import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import {
  pricingProfileResponseSchema,
  stepTypeHasPricesResponseSchema,
  stepTypeListItemSchema,
  stepTypeResponseSchema,
} from '../src/modules/pricing/pricing-response';
import type { StepTypeListItem } from '../src/modules/pricing/pricing-response';
import { stepTypeNameTakenResponseSchema } from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

describe('pricing: step types and the pricing profile', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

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
      owner: as((await tokens.issueForUser(tenant.id, owner.id)).accessToken),
      member: as((await tokens.issueForUser(tenant.id, member.id)).accessToken),
    };
  }

  const casting = { key: 'casting', name: 'Casting', position: 30, summary_group: 'making' };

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

  it('creates, lists and edits step types', async () => {
    const tenant = await freshTenant();

    const created = await tenant.owner.post('/pricing/step-types', casting).expect(201);
    expectDocumented(stepTypeResponseSchema, created.body);
    expect(created.body).toMatchObject(casting);
    await tenant.owner.post('/pricing/step-types', { key: 'polishing', name: 'Polishing', position: 40, summary_group: 'finishing' }).expect(201);

    const listed = await tenant.owner.get('/pricing/step-types').expect(200);
    const data = (listed.body as { data: { key: string }[] }).data;
    expect(data.map((step) => step.key)).toEqual(['casting', 'polishing']);
    data.forEach((step) => expectDocumented(stepTypeListItemSchema, step));

    const { id } = created.body as { id: string };
    // Turning a step off is the workflow route's job; here it is an unknown field.
    await tenant.owner.patch(`/pricing/step-types/${id}`, { active: false }).expect(400);
    const edited = await tenant.owner.patch(`/pricing/step-types/${id}`, { name: 'Lost-wax casting', position: 35 }).expect(200);
    expect(edited.body).toMatchObject({ key: 'casting', name: 'Lost-wax casting', position: 35 });
  });

  it('says on the list which steps have a default price and how many materials have their own', async () => {
    const tenant = await freshTenant();
    const id = (response: request.Response) => (response.body as { id: string }).id;
    const castingId = id(await tenant.owner.post('/pricing/step-types', casting).expect(201));
    const polishing = id(
      await tenant.owner.post('/pricing/step-types', { key: 'polishing', name: 'Polishing', position: 40, summary_group: 'finishing' }).expect(201),
    );
    await tenant.owner.post('/pricing/step-types', { key: 'final_qc', name: 'Final QC', position: 90, summary_group: null }).expect(201);
    const material = async (key: string) =>
      id(await tenant.owner.post('/catalog/materials', { key, name: key, priced_unit: 'g', price_source: 'manual', manual_price: '1' }).expect(201));
    const brass = await material('brass');
    const bronze = await material('bronze');

    const price = { failure_percent: '0', blocks: [{ kind: 'fixed', amount: '5' }] };
    await tenant.owner.put(`/pricing/step-types/${castingId}/prices`, price).expect(200);
    await tenant.owner.put(`/pricing/step-types/${castingId}/prices`, { ...price, material_id: brass }).expect(200);
    await tenant.owner.put(`/pricing/step-types/${castingId}/prices`, { ...price, material_id: bronze }).expect(200);
    // Polishing has only a material's own price: quotes in any other material are refused.
    await tenant.owner.put(`/pricing/step-types/${polishing}/prices`, { ...price, material_id: brass }).expect(200);

    const listed = (await tenant.owner.get('/pricing/step-types').expect(200)).body as { data: StepTypeListItem[] };
    listed.data.forEach((step) => expectDocumented(stepTypeListItemSchema, step));
    expect(listed.data.map((step) => [step.key, step.has_default_price, step.material_price_count])).toEqual([
      ['casting', true, 2],
      ['polishing', false, 1],
      ['final_qc', false, 0],
    ]);
  });

  it('keeps steps nobody prices, such as final QC, as not-priced step types', async () => {
    const tenant = await freshTenant();

    const priced = await tenant.owner.post('/pricing/step-types', casting).expect(201);
    expect(priced.body).toMatchObject({ key: 'casting', priced: true });

    const finalQc = await tenant.owner
      .post('/pricing/step-types', { key: 'final_qc', name: 'Final QC', position: 90, summary_group: null })
      .expect(201);
    expectDocumented(stepTypeResponseSchema, finalQc.body);
    expect(finalQc.body).toMatchObject({ key: 'final_qc', summary_group: null, priced: false });

    // A step type nothing uses yet can change between priced and not priced.
    const { id } = priced.body as { id: string };
    const unpriced = await tenant.owner.patch(`/pricing/step-types/${id}`, { summary_group: null }).expect(200);
    expect(unpriced.body).toMatchObject({ summary_group: null, priced: false });
    const repriced = await tenant.owner.patch(`/pricing/step-types/${id}`, { summary_group: 'making' }).expect(200);
    expect(repriced.body).toMatchObject({ summary_group: 'making', priced: true });
  });

  it('keeps a step type with a step price priced, naming only the step price', async () => {
    const tenant = await freshTenant();
    const { id } = (await tenant.owner.post('/pricing/step-types', casting).expect(201)).body as { id: string };
    await tenant.owner.put(`/pricing/step-types/${id}/prices`, { failure_percent: '0', blocks: [{ kind: 'fixed', amount: '5' }] }).expect(200);

    const refused = await tenant.owner.patch(`/pricing/step-types/${id}`, { summary_group: null }).expect(409);
    expectDocumented(stepTypeHasPricesResponseSchema, refused.body);
    expect(refused.body).toMatchObject({ code: 'step_type_has_prices', detail: 'Casting has a step price, so it stays priced' });
  });

  it('refuses a name another step type has on create and rename', async () => {
    const tenant = await freshTenant();
    const existing = (await tenant.owner.post('/pricing/step-types', casting).expect(201)).body as { id: string };
    const polishing = (
      await tenant.owner.post('/pricing/step-types', { key: 'polishing', name: 'Polishing', position: 40, summary_group: 'finishing' }).expect(201)
    ).body as { id: string };

    const created = await tenant.owner
      .post('/pricing/step-types', { key: 'other_casting', name: 'CASTING', position: 50, summary_group: 'making' })
      .expect(409);
    expectDocumented(stepTypeNameTakenResponseSchema, created.body);
    expect(created.body).toMatchObject({ code: 'name_taken', step_type: { id: existing.id, key: 'casting', name: 'Casting' } });

    const renamed = await tenant.owner.patch(`/pricing/step-types/${polishing.id}`, { name: 'casting' }).expect(409);
    expectDocumented(stepTypeNameTakenResponseSchema, renamed.body);
    expect(renamed.body).toMatchObject({ code: 'name_taken', step_type: { id: existing.id } });

    await tenant.owner.patch(`/pricing/step-types/${existing.id}`, { name: 'CASTING' }).expect(200);
  });

  it('keeps the name a workflow gives a step when the step type is renamed', async () => {
    const tenant = await freshTenant();
    const stepType = (await tenant.owner.post('/pricing/step-types', casting).expect(201)).body as { id: string };
    const workflow = (await tenant.owner.post('/workflow/workflows', { name: 'Cast rings' }).expect(201)).body as { id: string };
    await tenant.owner
      .put(`/workflow/workflows/${workflow.id}/steps`, { steps: [{ key: 'casting', name: 'Casting', step_type_id: stepType.id }] })
      .expect(200);

    await tenant.owner.patch(`/pricing/step-types/${stepType.id}`, { name: 'Lost-wax casting' }).expect(200);

    const read = await tenant.owner.get(`/workflow/workflows/${workflow.id}`).expect(200);
    const steps = (read.body as { current_version: { steps: { name: string; step_type: { name: string } }[] } }).current_version.steps;
    expect(steps.map((step) => step.name)).toEqual(['Casting']);
  });

  it('makes a free key from the name when none is sent', async () => {
    const tenant = await freshTenant();
    const create = async (name: string) =>
      ((await tenant.owner.post('/pricing/step-types', { name, position: 30, summary_group: 'making' }).expect(201)).body as { id: string; key: string });

    const first = await create('Casting');
    expectDocumented(stepTypeResponseSchema, first);
    expect(first.key).toBe('casting');
    // Renamed, the key stays; a new "Casting" gets the next free one.
    await tenant.owner.patch(`/pricing/step-types/${first.id}`, { name: 'Lost-wax casting' }).expect(200);
    expect((await create('Casting')).key).toBe('casting_2');
    // The renamed step holds its new name, in any case.
    await tenant.owner.post('/pricing/step-types', { name: 'LOST-WAX CASTING', position: 30, summary_group: 'making' }).expect(409);
    expect((await create('3D print')).key).toBe('step_3d_print');

    // Creates at the same time never pick the same key, even from different names with the same base.
    const keys = await Promise.all(['Plating', 'Plating!', 'Plating?'].map(create));
    expect(keys.map((step) => step.key).sort()).toEqual(['plating', 'plating_2', 'plating_3']);

    // A key sent is used as it is, and a taken one is still a 409.
    await tenant.owner.post('/pricing/step-types', { ...casting, name: 'Sand casting', key: 'casting_2' }).expect(409);
  });

  it('refuses bad step types', async () => {
    const tenant = await freshTenant();
    await tenant.owner.post('/pricing/step-types', casting).expect(201);

    await tenant.owner.post('/pricing/step-types', casting).expect(409);
    for (const body of [
      { ...casting, key: 'other', summary_group: 'other' },
      { ...casting, key: 'Casting Two' },
      { ...casting, key: 'other', position: -1 },
      { ...casting, key: 'other', position: 1.5 },
    ]) {
      const response = await tenant.owner.post('/pricing/step-types', body);
      expect({ body, status: response.status }).toEqual({ body, status: 400 });
    }
  });

  it('keeps the pricing profile, with defaults until it is set, and audits changes', async () => {
    const tenant = await freshTenant();

    const defaults = await tenant.owner.get('/pricing/profile').expect(200);
    expectDocumented(pricingProfileResponseSchema, defaults.body);
    expect(defaults.body).toEqual({ margin_percent: '0', overhead_per_piece: '0', quote_valid_hours: 4 });

    const set = await tenant.owner
      .put('/pricing/profile', { margin_percent: '40', overhead_per_piece: '2', quote_valid_hours: 48 })
      .expect(200);
    expectDocumented(pricingProfileResponseSchema, set.body);
    expect(set.body).toEqual({ margin_percent: '40', overhead_per_piece: '2', quote_valid_hours: 48 });
    expect((await tenant.owner.get('/pricing/profile').expect(200)).body).toEqual(set.body);

    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'pricing.changed' }, orderBy: { id: 'asc' } }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      subjectType: 'pricing_profile',
      before: { margin_percent: '0', overhead_per_piece: '0', quote_valid_hours: 4 },
      after: { margin_percent: '40', overhead_per_piece: '2', quote_valid_hours: 48 },
    });

    for (const body of [
      { margin_percent: '40', overhead_per_piece: '2', quote_valid_hours: 0 },
      { margin_percent: '1e2', overhead_per_piece: '2', quote_valid_hours: 4 },
      { margin_percent: '1001', overhead_per_piece: '2', quote_valid_hours: 4 },
      { margin_percent: '40', overhead_per_piece: '-1', quote_valid_hours: 4 },
      { margin_percent: '40', overhead_per_piece: 'abc', quote_valid_hours: 4 },
      { margin_percent: '40', overhead_per_piece: '2', quote_valid_hours: 721 },
    ]) {
      const response = await tenant.owner.put('/pricing/profile', body);
      expect({ body, status: response.status }).toEqual({ body, status: 400 });
    }
  });

  it('keeps pricing to staff who may see it, and to the workspace', async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const { id } = (await a.owner.post('/pricing/step-types', casting).expect(201)).body as { id: string };

    await a.member.get('/pricing/step-types').expect(403);
    await a.member.get('/pricing/profile').expect(403);
    await a.member.post('/pricing/step-types', { ...casting, key: 'other' }).expect(403);

    await b.owner.patch(`/pricing/step-types/${id}`, { name: 'Taken' }).expect(404);
    expect(((await b.owner.get('/pricing/step-types').expect(200)).body as { data: unknown[] }).data).toEqual([]);
  });
});
