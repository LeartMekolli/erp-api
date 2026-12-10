import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { pricingPermissionRequiredResponseSchema } from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';
import { pricedCastPart } from './pricing-fixtures';

/** Changing the priced steps of a workflow, or which workflow prices a product, changes what customers are charged. */
describe('workflow: pricing changes need pricing.write', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  const id = (response: request.Response) => (response.body as { id: string }).id;

  function clientFor(token: string) {
    return {
      post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
      delete: (path: string) => http().delete(path).set('Authorization', `Bearer ${token}`),
    };
  }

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

  /** The cast fixture, an owner, and an editor whose role has workflow.read and workflow.write only. */
  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const ownerUser = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const owner = clientFor((await tokens.issueForUser(tenant.id, ownerUser.id)).accessToken);
    const role = id(await owner.post('/roles', { name: 'Workflow editor', permissions: ['workflow.read', 'workflow.write'] }).expect(201));
    const editorUser = await createTestUser(prisma, tenant.id, { roles: [] });
    await owner.put(`/users/${editorUser.id}/roles`, { role_ids: [role] }).expect(200);
    const editor = clientFor((await tokens.issueForUser(tenant.id, editorUser.id)).accessToken);

    const part = await pricedCastPart(owner, prisma, { id: tenant.id, staffUserId: ownerUser.id, runMetal });
    const types = part.steps;
    const { finalQc, packing } = part.workflow.notPriced;
    const { gold, raw, polished } = part.v;

    /** The cast ring's steps, equal in pricing to the fixture's; `change` edits them by key. */
    const steps = (change: (step: Record<string, unknown>) => Record<string, unknown> = (step) => step) => ({
      steps: [
        { key: 'print_pattern', name: 'Print pattern', step_type_id: types.printPattern },
        { key: 'casting_tree', name: 'Casting tree', step_type_id: types.castingTree },
        { key: 'casting', name: 'Casting', step_type_id: types.casting },
        { key: 'polishing', name: 'Polishing', step_type_id: types.polishing, runs: { when: 'not_chosen', option_value_ids: [raw] } },
        { key: 'plating', name: 'Plating', step_type_id: types.plating, runs: { when: 'chosen', option_value_ids: [gold] } },
        { key: 'final_qc', name: 'Final QC', step_type_id: finalQc },
        { key: 'packing', name: 'Packing', step_type_id: packing },
      ].map(change),
    });
    const workflowPath = (workflowId: string) => `/workflow/workflows/${workflowId}`;
    const version = async (workflowId: string) =>
      ((await owner.get(workflowPath(workflowId)).expect(200)).body as { current_version: { number: number } }).current_version.number;
    const workflow = async (name: string, body: object) => {
      const workflowId = id(await owner.post('/workflow/workflows', { name }).expect(201));
      await owner.put(`${workflowPath(workflowId)}/steps`, body).expect(200);
      return workflowId;
    };
    return { tenantId: tenant.id, owner, editor, part, steps, workflowPath, version, workflow, ids: { gold, raw, polished }, types };
  }

  const refused = (response: request.Response, steps: string[]) => {
    expect(response.status).toBe(403);
    const body = response.body as { code: string; steps: string[] };
    expect(body.code).toBe('pricing_permission_required');
    expect(body.steps).toEqual(steps);
    expectDocumented(pricingPermissionRequiredResponseSchema, response.body);
  };

  it('refuses a save that changes what is charged, and saves nothing', async () => {
    const t = await freshTenant();
    const path = `${t.workflowPath(t.part.workflow.workflowId)}/steps`;
    const before = await t.version(t.part.workflow.workflowId);

    // A run rule of a priced step.
    const rule = t.steps((step) =>
      step.key === 'plating' ? { ...step, runs: { when: 'chosen', option_value_ids: [t.ids.gold, t.ids.polished] } } : step,
    );
    refused(await t.editor.put(path, rule), ['plating']);

    // A new priced step.
    const extra = t.steps();
    extra.steps.splice(5, 0, { key: 'plating_2', name: 'Plating again', step_type_id: t.types.plating });
    refused(await t.editor.put(path, extra), ['plating_2']);

    // Who does a priced step.
    refused(await t.editor.put(path, t.steps((step) => (step.key === 'casting' ? { ...step, done_by: 'workspace' } : step))), ['casting']);

    expect(await t.version(t.part.workflow.workflowId)).toBe(before);

    // The owner has pricing.write.
    await t.owner.put(path, rule).expect(200);
    expect(await t.version(t.part.workflow.workflowId)).toBe(before + 1);
  });

  it('allows a save that leaves what is charged alone', async () => {
    const t = await freshTenant();
    const path = `${t.workflowPath(t.part.workflow.workflowId)}/steps`;

    // Reordered steps: the final QC and packing swap places.
    const reordered = t.steps();
    reordered.steps.push(reordered.steps.splice(5, 1)[0]);
    await t.editor.put(path, reordered).expect(200);

    // A checklist.
    await t.editor
      .put(
        path,
        t.steps((step) =>
          step.key === 'final_qc' ? { ...step, checklist: [{ key: 'clean', label: 'Clean', required: true, kind: 'yes_no', passing_answer: true }] } : step,
        ),
      )
      .expect(200);

    // The run rule of a step nobody prices.
    await t.editor
      .put(path, t.steps((step) => (step.key === 'final_qc' ? { ...step, runs: { when: 'chosen', option_value_ids: [t.ids.gold] } } : step)))
      .expect(200);
  });

  it('refuses giving a category a workflow that prices differently', async () => {
    const t = await freshTenant();
    const other = await t.workflow('Cast pendants', { steps: [{ key: 'casting', name: 'Casting', step_type_id: t.types.casting }] });
    const path = `/workflow/categories/${t.part.categoryId}/workflow`;

    refused(await t.editor.put(path, { workflow_id: other }), ['casting_tree', 'plating', 'polishing', 'print_pattern']);
    await t.owner.put(path, { workflow_id: other }).expect(200);
  });

  it('judges a product by its effective workflow: its own, else its category', async () => {
    const t = await freshTenant();
    const same = await t.workflow('Cast rings again', t.steps());
    const different = await t.workflow('Cast pendants', { steps: [{ key: 'casting', name: 'Casting', step_type_id: t.types.casting }] });
    const path = `/workflow/products/${t.part.productId}/workflow`;

    // Equal in pricing to the category's: allowed.
    await t.editor.put(path, { workflow_id: same }).expect(200);
    await t.editor.delete(path).expect(204);

    // Priced differently: only with pricing.write, either way round.
    refused(await t.editor.put(path, { workflow_id: different }), ['casting_tree', 'plating', 'polishing', 'print_pattern']);
    await t.owner.put(path, { workflow_id: different }).expect(200);
    refused(await t.editor.delete(path), ['casting_tree', 'plating', 'polishing', 'print_pattern']);
    await t.owner.delete(path).expect(204);
  });

  it('refuses moving a product to a category whose workflow prices it differently', async () => {
    const t = await freshTenant();
    const role = id(await t.owner.post('/roles', { name: 'Catalog editor', permissions: ['catalog.read', 'catalog.write'] }).expect(201));
    const catalogUser = await createTestUser(prisma, t.tenantId, { roles: [] });
    await t.owner.put(`/users/${catalogUser.id}/roles`, { role_ids: [role] }).expect(200);
    const catalogEditor = clientFor((await tokens.issueForUser(t.tenantId, catalogUser.id)).accessToken);
    const category = async (key: string, name: string, workflowId: string) => {
      const categoryId = id(await t.owner.post('/catalog/categories', { key, name, required_measures: [] }).expect(201));
      await t.owner.put(`/workflow/categories/${categoryId}/workflow`, { workflow_id: workflowId }).expect(200);
      return categoryId;
    };
    const samePriced = await category('cast_rings_again', 'Cast rings again', await t.workflow('Cast rings again', t.steps()));
    const pendants = await category(
      'cast_pendants',
      'Cast pendants',
      await t.workflow('Cast pendants', { steps: [{ key: 'casting', name: 'Casting', step_type_id: t.types.casting }] }),
    );
    const move = (client: typeof catalogEditor, categoryId: string) =>
      client.patch(`/catalog/products/${t.part.productId}`, { category_id: categoryId });

    // Priced differently: only with pricing.write, and nothing moves.
    refused(await move(catalogEditor, pendants), ['casting_tree', 'plating', 'polishing', 'print_pattern']);
    expect(((await t.owner.get(`/catalog/products/${t.part.productId}`).expect(200)).body as { category_id: string }).category_id).toBe(
      t.part.categoryId,
    );
    // Equal in pricing: allowed.
    await move(catalogEditor, samePriced).expect(200);
    await move(t.owner, pendants).expect(200);

    // A product on its own workflow keeps it, so a move changes nothing it is charged.
    await t.owner.put(`/workflow/products/${t.part.productId}/workflow`, { workflow_id: await t.workflow('Own', t.steps()) }).expect(200);
    await move(catalogEditor, samePriced).expect(200);
  });
});
