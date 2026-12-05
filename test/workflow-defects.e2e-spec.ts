import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { defectDetailSchema, defectListItemSchema, defectNameTakenResponseSchema } from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Defect {
  id: string;
  key: string;
  name: string;
  active: boolean;
}

describe('workflow: the defect catalogue', () => {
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
    const customer = await createTestUser(prisma, tenant.id, { roles: [] });
    await prisma.inTenant(tenant.id, (tx) => tx.user.update({ where: { id: customer.id }, data: { kind: 'customer' } }));
    const as = (token: string) => ({
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    });
    return {
      id: tenant.id,
      owner: as((await tokens.issueForUser(tenant.id, owner.id)).accessToken),
      member: as((await tokens.issueForUser(tenant.id, member.id)).accessToken),
      customer: as((await tokens.issueForUser(tenant.id, customer.id)).accessToken),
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

  it('creates, lists and deactivates defects, auditing changes', async () => {
    const tenant = await freshTenant();

    const created = await tenant.owner.post('/workflow/defects', { key: 'porosity', name: 'Porosity' }).expect(201);
    expectDocumented(defectDetailSchema, created.body);
    expect(created.body).toMatchObject({
      key: 'porosity',
      name: 'Porosity',
      active: true,
      description: null,
      outcome: 'rework',
      rework_to_step_type: null,
    });
    await tenant.owner.post('/workflow/defects', { key: 'crack', name: 'Crack' }).expect(201);

    const listed = await tenant.member.get('/workflow/defects').expect(200);
    const data = (listed.body as { data: Defect[] }).data;
    expect(data.map((defect) => defect.key)).toEqual(['crack', 'porosity']);
    data.forEach((defect) => expectDocumented(defectListItemSchema, defect));

    const { id } = created.body as Defect;
    const edited = await tenant.owner.patch(`/workflow/defects/${id}`, { name: 'Gas porosity', active: false }).expect(200);
    expectDocumented(defectDetailSchema, edited.body);
    expect(edited.body).toMatchObject({ key: 'porosity', name: 'Gas porosity', active: false });
    const after = (await tenant.owner.get('/workflow/defects').expect(200)).body as { data: Defect[] };
    expect(after.data.find((defect) => defect.id === id)).toMatchObject({ active: false });

    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectType: 'defect' } }),
    );
    expect(entries).toHaveLength(3);
  });

  it('says which workflow steps use each defect', async () => {
    const tenant = await freshTenant();
    const id = (response: request.Response) => (response.body as { id: string }).id;
    const stepTypeId = id(await tenant.owner.post('/workflow/step-types', { name: 'Casting' }).expect(201));
    const used = id(await tenant.owner.post('/workflow/defects', { name: 'Porosity' }).expect(201));
    const unused = id(await tenant.owner.post('/workflow/defects', { name: 'Crack' }).expect(201));
    const workflowId = id(await tenant.owner.post('/workflow/workflows', { key: 'cast_parts', name: 'Cast parts' }).expect(201));
    await tenant.owner
      .put(`/workflow/workflows/${workflowId}/steps`, {
        steps: [
          { key: 'casting', name: 'Casting', step_type_id: stepTypeId, defects: [{ defect_id: used, outcome: 'scrap' }] },
          { key: 'recast', name: 'Recast', step_type_id: stepTypeId },
        ],
      })
      .expect(200);

    const listed = (await tenant.owner.get('/workflow/defects').expect(200)).body as { data: (Defect & { used_by: unknown })[] };
    listed.data.forEach((defect) => expectDocumented(defectListItemSchema, defect));
    expect(listed.data.find((defect) => defect.id === used)?.used_by).toEqual({
      workflows: [{ workflow: { id: workflowId, name: 'Cast parts' }, step: { key: 'casting', name: 'Casting' } }],
      step_types: [],
    });
    expect(listed.data.find((defect) => defect.id === unused)?.used_by).toEqual({ workflows: [], step_types: [] });
  });

  it('refuses duplicate and malformed defects', async () => {
    const tenant = await freshTenant();
    await tenant.owner.post('/workflow/defects', { key: 'porosity', name: 'Porosity' }).expect(201);

    await tenant.owner.post('/workflow/defects', { key: 'porosity', name: 'Again' }).expect(409);
    for (const body of [{ key: 'Porosity Two', name: 'x' }, { key: 'scratch', name: '' }, { key: 'scratch' }]) {
      const response = await tenant.owner.post('/workflow/defects', body);
      expect({ body, status: response.status }).toEqual({ body, status: 400 });
    }
  });

  it('makes a defect key from the name, numbered when taken', async () => {
    const tenant = await freshTenant();

    const first = await tenant.owner.post('/workflow/defects', { name: 'Deep scratch' }).expect(201);
    expectDocumented(defectDetailSchema, first.body);
    expect(first.body).toMatchObject({ key: 'deep_scratch', name: 'Deep scratch' });

    await tenant.owner.patch(`/workflow/defects/${(first.body as Defect).id}`, { name: 'Gouge' }).expect(200);
    const second = await tenant.owner.post('/workflow/defects', { name: 'Deep scratch' }).expect(201);
    expect(second.body).toMatchObject({ key: 'deep_scratch_2', name: 'Deep scratch' });

    await tenant.owner.post('/workflow/defects', { key: 'deep_scratch', name: 'Other' }).expect(409);
  });

  it('refuses a name another defect has, in any case, naming it', async () => {
    const tenant = await freshTenant();
    const scratch = (await tenant.owner.post('/workflow/defects', { name: 'Scratch' }).expect(201)).body as Defect;

    const taken = await tenant.owner.post('/workflow/defects', { name: ' SCRATCH ' }).expect(409);
    expectDocumented(defectNameTakenResponseSchema, taken.body);
    expect(taken.body).toMatchObject({
      code: 'name_taken',
      defect: { id: scratch.id, key: 'scratch', name: 'Scratch', active: true },
    });

    const crack = (await tenant.owner.post('/workflow/defects', { name: 'Crack' }).expect(201)).body as Defect;
    const renamed = await tenant.owner.patch(`/workflow/defects/${crack.id}`, { name: 'scratch' }).expect(409);
    expectDocumented(defectNameTakenResponseSchema, renamed.body);
    expect(renamed.body).toMatchObject({ code: 'name_taken', defect: { id: scratch.id, name: 'Scratch' } });

    const recased = await tenant.owner.patch(`/workflow/defects/${scratch.id}`, { name: 'scratch' }).expect(200);
    expect(recased.body).toMatchObject({ name: 'scratch' });
  });

  it('keeps defects to staff who may see them, and to the workspace', async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const { id } = (await a.owner.post('/workflow/defects', { key: 'porosity', name: 'Porosity' }).expect(201)).body as Defect;

    await a.member.post('/workflow/defects', { key: 'scratch', name: 'Scratch' }).expect(403);
    await a.member.patch(`/workflow/defects/${id}`, { active: false }).expect(403);
    await a.customer.get('/workflow/defects').expect(403);

    await b.owner.patch(`/workflow/defects/${id}`, { name: 'Taken' }).expect(404);
    expect(((await b.owner.get('/workflow/defects').expect(200)).body as { data: unknown[] }).data).toEqual([]);
  });
});
