import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import {
  stepTypeInUseResponseSchema,
  stepTypeNameTakenResponseSchema,
  workflowSkillSchema,
  workflowStepTypeListItemSchema,
  workflowStepTypeSchema,
} from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

describe('workflow: renaming step types', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

  const http = () => request(app.getHttpServer());
  const id = (response: request.Response) => (response.body as { id: string }).id;

  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const as = (token: string) => ({
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
      delete: (path: string) => http().delete(path).set('Authorization', `Bearer ${token}`),
    });
    return {
      id: tenant.id,
      owner: as((await tokens.issueForUser(tenant.id, owner.id)).accessToken),
      as,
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

  it('lets a workflow editor rename a step, refusing a name another step has', async () => {
    const tenant = await freshTenant();
    // Edit workflows, but neither view nor edit pricing.
    const role = id(
      await tenant.owner.post('/roles', { name: 'Workflow editor', permissions: ['workflow.read', 'workflow.write'] }).expect(201),
    );
    const editorUser = await createTestUser(prisma, tenant.id, { roles: [] });
    await tenant.owner.put(`/users/${editorUser.id}/roles`, { role_ids: [role] }).expect(200);
    const editor = tenant.as((await tokens.issueForUser(tenant.id, editorUser.id)).accessToken);

    const casting = (await editor.post('/workflow/step-types', { name: 'Casting' }).expect(201)).body as { id: string };
    const polishing = (await editor.post('/workflow/step-types', { name: 'Polishing' }).expect(201)).body as { id: string };

    const renamed = await editor.patch(`/workflow/step-types/${casting.id}`, { name: 'Lost-wax casting' }).expect(200);
    expectDocumented(workflowStepTypeSchema, renamed.body);
    expect(renamed.body).toMatchObject({ id: casting.id, key: 'casting', name: 'Lost-wax casting', active: true });

    const taken = await editor.patch(`/workflow/step-types/${polishing.id}`, { name: 'lost-wax CASTING' }).expect(409);
    expectDocumented(stepTypeNameTakenResponseSchema, taken.body);
    expect(taken.body).toMatchObject({ code: 'name_taken', step_type: { id: casting.id, name: 'Lost-wax casting' } });

    // A step type may change its own case.
    const recased = await editor.patch(`/workflow/step-types/${casting.id}`, { name: 'LOST-WAX CASTING' }).expect(200);
    expect(recased.body).toMatchObject({ key: 'casting', name: 'LOST-WAX CASTING' });

    await editor.patch(`/workflow/step-types/${casting.id}`, {}).expect(400);
    await editor.patch('/workflow/step-types/00000000-0000-4000-8000-000000000000', { name: 'Anything' }).expect(404);
  });

  it('says where each step is used', async () => {
    const tenant = await freshTenant();
    const stepType = async (key: string, name: string, position: number) =>
      id(await tenant.owner.post('/pricing/step-types', { key, name, position, summary_group: 'making' }).expect(201));
    const casting = await stepType('casting', 'Casting', 10);
    const polishing = await stepType('polishing', 'Polishing', 20);
    const packing = await stepType('packing', 'Packing', 30);

    const categoryId = id(await tenant.owner.post('/catalog/categories', { key: 'cast_metal', name: 'Cast metal parts' }).expect(201));
    const productId = id(
      await tenant.owner
        .post('/catalog/products', { category_id: categoryId, key: 'ring', name: 'Ring', kind: 'custom' })
        .expect(201),
    );
    const groupId = id(await tenant.owner.post('/catalog/option-groups', { key: 'finish', name: 'Finish' }).expect(201));
    const valueId = id(await tenant.owner.post(`/catalog/option-groups/${groupId}/values`, { key: 'gold', name: 'Gold plated' }).expect(201));
    await tenant.owner.put(`/pricing/categories/${categoryId}/steps`, { step_type_ids: [casting] }).expect(200);
    await tenant.owner.put(`/pricing/products/${productId}/steps`, { step_type_ids: [casting] }).expect(200);
    await tenant.owner.put(`/pricing/option-values/${valueId}/step-effects`, { add: [casting], remove: [] }).expect(200);

    // "Cast parts" uses casting twice. A second workflow had polishing in version 1 and dropped it in version 2.
    const castParts = id(await tenant.owner.post('/workflow/workflows', { key: 'cast_parts', name: 'Cast parts' }).expect(201));
    await tenant.owner
      .put(`/workflow/workflows/${castParts}/steps`, {
        steps: [
          { key: 'casting', name: 'Casting', step_type_id: casting },
          { key: 'recast', name: 'Recast', step_type_id: casting },
        ],
      })
      .expect(200);
    const finishing = id(await tenant.owner.post('/workflow/workflows', { key: 'finishing', name: 'Finishing' }).expect(201));
    await tenant.owner
      .put(`/workflow/workflows/${finishing}/steps`, { steps: [{ key: 'polishing', name: 'Polishing', step_type_id: polishing }] })
      .expect(200);
    await tenant.owner
      .put(`/workflow/workflows/${finishing}/steps`, { steps: [{ key: 'packing', name: 'Packing', step_type_id: packing }] })
      .expect(200);

    const listed = (await tenant.owner.get('/workflow/step-types').expect(200)).body as {
      data: { id: string; used_by: unknown }[];
    };
    listed.data.forEach((row) => expectDocumented(workflowStepTypeListItemSchema, row));
    const usedBy = (stepTypeId: string) => listed.data.find((row) => row.id === stepTypeId)?.used_by;

    expect(usedBy(casting)).toEqual({
      workflows: [
        { workflow: { id: castParts, name: 'Cast parts' }, step: { key: 'casting', name: 'Casting' } },
        { workflow: { id: castParts, name: 'Cast parts' }, step: { key: 'recast', name: 'Recast' } },
      ],
      products: [{ id: productId, name: 'Ring' }],
      categories: [{ id: categoryId, name: 'Cast metal parts' }],
      option_values: [{ id: valueId, name: 'Gold plated', option: { id: groupId, name: 'Finish' } }],
    });
    // Old versions don't count.
    expect(usedBy(polishing)).toEqual({ workflows: [], products: [], categories: [], option_values: [] });
    expect(usedBy(packing)).toMatchObject({
      workflows: [{ workflow: { id: finishing, name: 'Finishing' }, step: { key: 'packing', name: 'Packing' } }],
    });
  });

  /** Casting and polishing, a category and a product in it, and an option value; one workflow. */
  async function lineSetup(tenant: Awaited<ReturnType<typeof freshTenant>>) {
    const stepType = async (key: string, name: string, position: number) =>
      id(await tenant.owner.post('/pricing/step-types', { key, name, position, summary_group: 'making' }).expect(201));
    const casting = await stepType('casting', 'Casting', 10);
    const polishing = await stepType('polishing', 'Polishing', 20);
    const categoryId = id(await tenant.owner.post('/catalog/categories', { key: 'cast_metal', name: 'Cast metal parts' }).expect(201));
    const productId = id(
      await tenant.owner
        .post('/catalog/products', { category_id: categoryId, key: 'ring', name: 'Ring', kind: 'custom' })
        .expect(201),
    );
    const groupId = id(await tenant.owner.post('/catalog/option-groups', { key: 'finish', name: 'Finish' }).expect(201));
    const valueId = id(await tenant.owner.post(`/catalog/option-groups/${groupId}/values`, { key: 'gold', name: 'Gold plated' }).expect(201));
    const workflowId = id(await tenant.owner.post('/workflow/workflows', { key: 'cast_parts', name: 'Cast parts' }).expect(201));
    return { casting, polishing, categoryId, productId, valueId, workflowId };
  }

  it('turns a step off only once nothing current uses it', async () => {
    const tenant = await freshTenant();
    const { casting, polishing, productId, workflowId } = await lineSetup(tenant);
    const steps = `/workflow/workflows/${workflowId}/steps`;
    await tenant.owner.put(steps, { steps: [{ key: 'casting', name: 'Casting', step_type_id: casting }] }).expect(200);
    await tenant.owner.put(`/pricing/products/${productId}/steps`, { step_type_ids: [casting] }).expect(200);

    const refused = await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: false }).expect(409);
    expectDocumented(stepTypeInUseResponseSchema, refused.body);
    expect(refused.body).toMatchObject({
      code: 'in_use',
      used_by: {
        workflows: [{ workflow: { id: workflowId, name: 'Cast parts' }, step: { key: 'casting', name: 'Casting' } }],
        products: [{ id: productId, name: 'Ring' }],
        categories: [],
        option_values: [],
      },
    });

    // A new version without casting and a cleared chain: nothing current uses it.
    await tenant.owner.put(steps, { steps: [{ key: 'polishing', name: 'Polishing', step_type_id: polishing }] }).expect(200);
    await tenant.owner.delete(`/pricing/products/${productId}/steps`).expect(204);
    const off = await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: false }).expect(200);
    expectDocumented(workflowStepTypeSchema, off.body);
    expect(off.body).toMatchObject({ id: casting, active: false });

    type Row = { id: string; active: boolean };
    const ids = (response: request.Response) => (response.body as { data: Row[] }).data.map((row) => row.id);
    for (const path of ['/workflow/step-types', '/pricing/step-types']) {
      expect(ids(await tenant.owner.get(path).expect(200))).not.toContain(casting);
      const all = await tenant.owner.get(`${path}?include_inactive=true`).expect(200);
      expect((all.body as { data: Row[] }).data.find((row) => row.id === casting)).toMatchObject({ active: false });
    }
    await tenant.owner.get('/workflow/step-types?include_inactive=maybe').expect(400);

    const on = await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: true }).expect(200);
    expect(on.body).toMatchObject({ id: casting, active: true });
  });

  it('names every step of a workflow that uses the step type when turning it off is refused', async () => {
    const tenant = await freshTenant();
    const { casting, workflowId } = await lineSetup(tenant);
    await tenant.owner
      .put(`/workflow/workflows/${workflowId}/steps`, {
        steps: [
          { key: 'casting', name: 'Casting', step_type_id: casting },
          { key: 'recast', name: 'Recast', step_type_id: casting },
        ],
      })
      .expect(200);

    const refused = await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: false }).expect(409);
    expectDocumented(stepTypeInUseResponseSchema, refused.body);
    expect(refused.body).toMatchObject({
      code: 'in_use',
      used_by: {
        workflows: [
          { workflow: { id: workflowId, name: 'Cast parts' }, step: { key: 'casting', name: 'Casting' } },
          { workflow: { id: workflowId, name: 'Cast parts' }, step: { key: 'recast', name: 'Recast' } },
        ],
        products: [],
        categories: [],
        option_values: [],
      },
    });
  });

  it('refuses turning a step off when only a category chain uses it', async () => {
    const tenant = await freshTenant();
    const { casting, categoryId } = await lineSetup(tenant);
    await tenant.owner.put(`/pricing/categories/${categoryId}/steps`, { step_type_ids: [casting] }).expect(200);

    const refused = await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: false }).expect(409);
    expectDocumented(stepTypeInUseResponseSchema, refused.body);
    expect(refused.body).toMatchObject({
      code: 'in_use',
      used_by: { workflows: [], products: [], categories: [{ id: categoryId, name: 'Cast metal parts' }], option_values: [] },
    });
  });

  it('lists skills, archived ones too, to someone who may only read workflows', async () => {
    const tenant = await freshTenant();
    const asRole = async (name: string, permissions: string[]) => {
      const role = id(await tenant.owner.post('/roles', { name, permissions }).expect(201));
      const user = await createTestUser(prisma, tenant.id, { roles: [] });
      await tenant.owner.put(`/users/${user.id}/roles`, { role_ids: [role] }).expect(200);
      return tenant.as((await tokens.issueForUser(tenant.id, user.id)).accessToken);
    };
    const reader = await asRole('Workflow reader', ['workflow.read']);
    const outsider = await asRole('Pricing reader', ['pricing.read']);

    const welding = id(await tenant.owner.post('/skills', { name: 'Welding' }).expect(201));
    const casting = id(await tenant.owner.post('/skills', { name: 'Casting' }).expect(201));
    await tenant.owner.patch(`/skills/${casting}`, { archived: true }).expect(200);

    const listed = await reader.get('/workflow/skills').expect(200);
    expectDocumented(z.strictObject({ data: z.array(workflowSkillSchema) }), listed.body);
    expect(listed.body).toEqual({
      data: [
        { id: casting, name: 'Casting', archived: true },
        { id: welding, name: 'Welding', archived: false },
      ],
    });

    await reader.get('/skills').expect(403);
    await outsider.get('/workflow/skills').expect(403);
  });

  it('refuses a turned-off step where it would be added', async () => {
    const tenant = await freshTenant();
    const { casting, categoryId, valueId, workflowId } = await lineSetup(tenant);
    await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: false }).expect(200);

    const field = (response: request.Response) => (response.body as { errors: { path: string }[] }).errors.map((error) => error.path);
    const steps = await tenant.owner
      .put(`/workflow/workflows/${workflowId}/steps`, { steps: [{ key: 'casting', name: 'Casting', step_type_id: casting }] })
      .expect(400);
    expect(field(steps)).toEqual(['steps.0.step_type_id']);

    const chain = await tenant.owner.put(`/pricing/categories/${categoryId}/steps`, { step_type_ids: [casting] }).expect(400);
    expect(field(chain)).toEqual(['step_type_ids.0']);

    const added = await tenant.owner.put(`/pricing/option-values/${valueId}/step-effects`, { add: [casting], remove: [] }).expect(400);
    expect(field(added)).toEqual(['add.0']);
    // Removing a step adds nothing, so a turned-off one may be named there.
    await tenant.owner.put(`/pricing/option-values/${valueId}/step-effects`, { add: [], remove: [casting] }).expect(200);
  });
});
