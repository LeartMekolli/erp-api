import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { newId } from '../src/common/ids/uuid';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { defectDetailSchema, defectListItemSchema } from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

describe('workflow: defect defaults', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

  const http = () => request(app.getHttpServer());
  const idOf = (response: request.Response) => (response.body as { id: string }).id;

  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const reader = await createTestUser(prisma, tenant.id, { roles: ['member'] });
    const as = (token: string) => ({
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    });
    const owned = as((await tokens.issueForUser(tenant.id, owner.id)).accessToken);
    return {
      id: tenant.id,
      owner: owned,
      reader: as((await tokens.issueForUser(tenant.id, reader.id)).accessToken),
      casting: idOf(await owned.post('/workflow/step-types', { name: 'Casting' }).expect(201)),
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

  it('creates a defect with every default', async () => {
    const tenant = await freshTenant();
    const created = await tenant.owner
      .post('/workflow/defects', {
        name: 'Porosity',
        description: 'Small holes in a cast surface.',
        outcome: 'rework',
        rework_to_step_type_id: tenant.casting,
      })
      .expect(201);
    expectDocumented(defectDetailSchema, created.body);
    const expected = {
      name: 'Porosity',
      description: 'Small holes in a cast surface.',
      outcome: 'rework',
      rework_to_step_type: { id: tenant.casting, key: expect.any(String), name: 'Casting', active: true },
    };
    expect(created.body).toMatchObject(expected);

    const read = await tenant.reader.get(`/workflow/defects/${idOf(created)}`).expect(200);
    expectDocumented(defectDetailSchema, read.body);
    expect(read.body).toEqual(created.body);
  });

  it('a name only is a rework at the same step', async () => {
    const tenant = await freshTenant();
    const created = await tenant.owner.post('/workflow/defects', { name: 'Scratch' }).expect(201);
    expect(created.body).toMatchObject({ outcome: 'rework', rework_to_step_type: null, description: null });
  });

  it('replaces the defaults, leaves active alone and audits it', async () => {
    const tenant = await freshTenant();
    const created = await tenant.owner
      .post('/workflow/defects', { name: 'Crack', description: 'A line in the part.', rework_to_step_type_id: tenant.casting })
      .expect(201);
    const id = idOf(created);

    const replaced = await tenant.owner.put(`/workflow/defects/${id}`, { name: 'Crack', outcome: 'scrap' }).expect(200);
    expectDocumented(defectDetailSchema, replaced.body);
    expect(replaced.body).toMatchObject({ id, key: 'crack', active: true, description: null, outcome: 'scrap', rework_to_step_type: null });

    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectType: 'defect', subjectId: id }, orderBy: { id: 'asc' } }),
    );
    expect(entries.at(-1)).toMatchObject({
      before: { outcome: 'rework', description: 'A line in the part.', rework_to_step_type: { id: tenant.casting } },
      after: { outcome: 'scrap', description: null, rework_to_step_type: null },
    });
  });

  it('refuses a rework step on a scrap', async () => {
    const tenant = await freshTenant();
    for (const outcome of ['scrap', 'continue']) {
      const response = await tenant.owner
        .post('/workflow/defects', { name: `Bad ${outcome}`, outcome, rework_to_step_type_id: tenant.casting })
        .expect(400);
      expect((response.body as { errors: { path: string }[] }).errors.map((error) => error.path)).toEqual(['rework_to_step_type_id']);
    }
    const id = idOf(await tenant.owner.post('/workflow/defects', { name: 'Crack' }).expect(201));
    await tenant.owner.put(`/workflow/defects/${id}`, { name: 'Crack', outcome: 'scrap', rework_to_step_type_id: tenant.casting }).expect(400);
  });

  it('refuses a turned-off rework step type unless the defect already names it', async () => {
    const tenant = await freshTenant();
    const kept = idOf(await tenant.owner.post('/workflow/defects', { name: 'Porosity', rework_to_step_type_id: tenant.casting }).expect(201));
    await prisma.inTenant(tenant.id, (tx) => tx.stepType.update({ where: { id: tenant.casting }, data: { active: false } }));

    const refused = await tenant.owner.post('/workflow/defects', { name: 'Pit', rework_to_step_type_id: tenant.casting }).expect(400);
    expect(refused.body).toMatchObject({ errors: [{ path: 'rework_to_step_type_id', message: 'Casting is turned off' }] });

    const other = idOf(await tenant.owner.post('/workflow/defects', { name: 'Scratch' }).expect(201));
    await tenant.owner.put(`/workflow/defects/${other}`, { name: 'Scratch', rework_to_step_type_id: tenant.casting }).expect(400);

    const put = await tenant.owner
      .put(`/workflow/defects/${kept}`, { name: 'Porosity', description: 'Still allowed.', rework_to_step_type_id: tenant.casting })
      .expect(200);
    expect(put.body).toMatchObject({ description: 'Still allowed.', rework_to_step_type: { id: tenant.casting, active: false } });
  });

  it('answers 404 for an unknown rework step type, an unknown defect and another workspace', async () => {
    const tenant = await freshTenant();
    const other = await freshTenant();
    await tenant.owner.post('/workflow/defects', { name: 'Pit', rework_to_step_type_id: newId() }).expect(404);
    await tenant.owner.post('/workflow/defects', { name: 'Pit', rework_to_step_type_id: other.casting }).expect(404);

    const id = idOf(await tenant.owner.post('/workflow/defects', { name: 'Crack' }).expect(201));
    await tenant.owner.put(`/workflow/defects/${id}`, { name: 'Crack', rework_to_step_type_id: newId() }).expect(404);
    await tenant.owner.get(`/workflow/defects/${newId()}`).expect(404);
    await tenant.owner.put(`/workflow/defects/${newId()}`, { name: 'Nothing' }).expect(404);
    await other.owner.get(`/workflow/defects/${id}`).expect(404);
    await other.owner.put(`/workflow/defects/${id}`, { name: 'Taken' }).expect(404);
  });

  it('lets read-only users read but not change', async () => {
    const tenant = await freshTenant();
    const id = idOf(await tenant.owner.post('/workflow/defects', { name: 'Crack' }).expect(201));
    await tenant.reader.get(`/workflow/defects/${id}`).expect(200);
    await tenant.reader.put(`/workflow/defects/${id}`, { name: 'Crack', outcome: 'scrap' }).expect(403);
  });

  it('lists the defaults and the step types that allow the defect', async () => {
    const tenant = await freshTenant();
    const defect = idOf(await tenant.owner.post('/workflow/defects', { name: 'Porosity', rework_to_step_type_id: tenant.casting }).expect(201));
    const unused = idOf(await tenant.owner.post('/workflow/defects', { name: 'Crack' }).expect(201));
    // Until the step type routes take defaults, the row is written directly.
    const stepType = await prisma.inTenant(tenant.id, async (tx) => {
      const config = {
        checklist: [],
        defects: [{ defect_id: defect, outcome: 'scrap', rework_to_step_type_id: null }],
        pass: { min_photos: 0, comment_required: false },
        fail: { min_photos: 0, comment_required: false },
        customer: { visible: false },
        sampling: null,
      };
      return tx.stepType.update({ where: { id: tenant.casting }, data: { config } });
    });

    const listed = (await tenant.reader.get('/workflow/defects').expect(200)).body as { data: { id: string; used_by: unknown }[] };
    listed.data.forEach((item) => expectDocumented(defectListItemSchema, item));
    const item = listed.data.find((row) => row.id === defect);
    expect(item).toMatchObject({
      description: null,
      outcome: 'rework',
      rework_to_step_type: { id: tenant.casting, name: 'Casting' },
      used_by: { workflows: [], step_types: [{ id: stepType.id, key: stepType.key, name: 'Casting' }] },
    });
    expect(listed.data.find((row) => row.id === unused)?.used_by).toEqual({ workflows: [], step_types: [] });
  });
});
