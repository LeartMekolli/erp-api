import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { newId } from '../src/common/ids/uuid';
import { PrismaService } from '../src/database/prisma.service';
import { downloadUrlResponseSchema, startUploadResponseSchema, versionResponseSchema } from '../src/modules/files/file-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import {
  stepTypeDetailSchema,
  stepTypeNameTakenResponseSchema,
  workflowSkillSchema,
  workflowStepTypeListItemSchema,
} from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';
import { putToSignedUrl } from './storage';

describe('workflow: step type defaults', () => {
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
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    });
    return {
      id: tenant.id,
      owner: as((await tokens.issueForUser(tenant.id, owner.id)).accessToken),
      reader: as((await tokens.issueForUser(tenant.id, reader.id)).accessToken),
    };
  }
  type Tenant = Awaited<ReturnType<typeof freshTenant>>;

  const defect = async (tenant: Tenant, name: string) => idOf(await tenant.owner.post('/workflow/defects', { name }).expect(201));
  const stepType = async (tenant: Tenant, name: string) => idOf(await tenant.owner.post('/workflow/step-types', { name }).expect(201));
  const skill = async (tenant: Tenant, name: string) => idOf(await tenant.owner.post('/skills', { name }).expect(201));
  const paths = (response: request.Response) => (response.body as { errors: { path: string }[] }).errors.map((error) => error.path);

  const checklist = [{ key: 'surface', label: 'Surface is smooth', kind: 'yes_no', required: true, passing_answer: true }];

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

  it('creates a step type with every default', async () => {
    const tenant = await freshTenant();
    const porosity = await defect(tenant, 'Porosity');
    const crack = await defect(tenant, 'Crack');
    const casting = await stepType(tenant, 'Casting');
    const polisher = await skill(tenant, 'Polisher');

    const created = await tenant.owner
      .post('/workflow/step-types', {
        name: 'Polishing',
        description: 'Polish cast parts to a smooth finish.',
        done_by: 'workspace',
        required_skill_id: polisher,
        expected_minutes: '20',
        checklist,
        defects: [
          { defect_id: porosity, outcome: 'rework', rework_to_step_type_id: casting },
          { defect_id: crack, outcome: 'scrap' },
        ],
        pass: { min_photos: 1, comment_required: false },
        fail: { min_photos: 1, comment_required: true },
        customer: { visible: true, name: 'Finishing', email: true },
        sampling: { inspect: 1, of_every: 10 },
      })
      .expect(201);
    expectDocumented(stepTypeDetailSchema, created.body);
    expect(created.body).toMatchObject({
      key: 'polishing',
      name: 'Polishing',
      active: true,
      priced: false,
      description: 'Polish cast parts to a smooth finish.',
      done_by: 'workspace',
      required_skill: { id: polisher, name: 'Polisher', archived: false },
      expected_minutes: '20',
      checklist,
      defects: [
        {
          defect: { id: porosity, key: 'porosity', name: 'Porosity', active: true, description: null },
          outcome: 'rework',
          rework_to_step_type: { id: casting, key: 'casting', name: 'Casting', active: true },
        },
        { defect: { id: crack, name: 'Crack' }, outcome: 'scrap', rework_to_step_type: null },
      ],
      pass: { min_photos: 1, comment_required: false },
      fail: { min_photos: 1, comment_required: true },
      customer: { visible: true, name: 'Finishing', email: true },
      sampling: { inspect: 1, of_every: 10 },
      sop_file_version_id: null,
      sop: null,
      used_by: { workflows: [], step_types: [], defects: [] },
    });

    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'pricing.changed', subjectType: 'step_type', subjectId: idOf(created) } }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].after).toMatchObject({
      name: 'Polishing',
      description: 'Polish cast parts to a smooth finish.',
      done_by: 'workspace',
      required_skill_id: polisher,
      config: { checklist, sampling: { inspect: 1, of_every: 10 } },
    });
  });

  it('a name only gives empty defaults', async () => {
    const tenant = await freshTenant();
    const created = await tenant.owner.post('/workflow/step-types', { name: 'Cure' }).expect(201);
    expectDocumented(stepTypeDetailSchema, created.body);
    expect(created.body).toMatchObject({
      key: 'cure',
      name: 'Cure',
      description: null,
      done_by: 'partner',
      required_skill: null,
      expected_minutes: null,
      checklist: [],
      defects: [],
      pass: { min_photos: 0, comment_required: false },
      fail: { min_photos: 0, comment_required: false },
      customer: { visible: false },
      sampling: null,
      sop_file_version_id: null,
      sop: null,
    });
  });

  it('reads one step type', async () => {
    const tenant = await freshTenant();
    const other = await freshTenant();
    const created = await tenant.owner
      .post('/workflow/step-types', { name: 'Finish', description: 'Clean up printed parts.', customer: { visible: true, name: 'Finishing' } })
      .expect(201);

    const read = await tenant.reader.get(`/workflow/step-types/${idOf(created)}`).expect(200);
    expectDocumented(stepTypeDetailSchema, read.body);
    expect(read.body).toEqual(created.body);
    // A shown customer view always says whether it emails.
    expect(read.body).toMatchObject({ customer: { visible: true, name: 'Finishing', email: false } });

    await tenant.owner.get(`/workflow/step-types/${newId()}`).expect(404);
    await other.owner.get(`/workflow/step-types/${idOf(created)}`).expect(404);
    await tenant.owner.get('/workflow/step-types/not-an-id').expect(400);
  });

  it('replaces name and defaults, leaving active alone', async () => {
    const tenant = await freshTenant();
    const polishing = await stepType(tenant, 'Polishing');
    const plating = await stepType(tenant, 'Plating');
    const id = idOf(
      await tenant.owner
        .post('/workflow/step-types', { name: 'Finish', description: 'Clean up.', expected_minutes: '30', checklist })
        .expect(201),
    );
    await tenant.owner.patch(`/workflow/step-types/${id}`, { active: false }).expect(200);

    const replaced = await tenant.owner
      .put(`/workflow/step-types/${id}`, { name: 'Finishing', fail: { min_photos: 2, comment_required: true } })
      .expect(200);
    expectDocumented(stepTypeDetailSchema, replaced.body);
    // Left out resets to empty; the key and active stay.
    expect(replaced.body).toMatchObject({
      id,
      key: 'finish',
      name: 'Finishing',
      active: false,
      description: null,
      expected_minutes: null,
      checklist: [],
      fail: { min_photos: 2, comment_required: true },
    });
    expect((await tenant.owner.get(`/workflow/step-types/${id}`).expect(200)).body).toEqual(replaced.body);

    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectType: 'step_type', subjectId: id }, orderBy: { id: 'asc' } }),
    );
    expect(entries.at(-1)).toMatchObject({
      before: { name: 'Finish', description: 'Clean up.', expected_minutes: '30' },
      after: { name: 'Finishing', description: null, expected_minutes: null },
    });

    const taken = await tenant.owner.put(`/workflow/step-types/${id}`, { name: 'POLISHING' }).expect(409);
    expectDocumented(stepTypeNameTakenResponseSchema, taken.body);
    expect(taken.body).toMatchObject({ code: 'name_taken', step_type: { id: polishing, name: 'Polishing' } });
    // The same step type may change its own case.
    await tenant.owner.put(`/workflow/step-types/${plating}`, { name: 'PLATING' }).expect(200);

    await tenant.owner.put(`/workflow/step-types/${newId()}`, { name: 'Nothing' }).expect(404);
    await tenant.owner.put(`/workflow/step-types/${id}`, { name: 'Finishing', surprise: true }).expect(400);
  });

  it('refuses a skill on a partner step', async () => {
    const tenant = await freshTenant();
    const polisher = await skill(tenant, 'Polisher');
    const refused = await tenant.owner.post('/workflow/step-types', { name: 'Polishing', required_skill_id: polisher }).expect(400);
    expect(paths(refused)).toEqual(['required_skill_id']);

    const id = await stepType(tenant, 'Plating');
    const replaced = await tenant.owner
      .put(`/workflow/step-types/${id}`, { name: 'Plating', done_by: 'partner', required_skill_id: polisher })
      .expect(400);
    expect(paths(replaced)).toEqual(['required_skill_id']);
    await tenant.owner
      .put(`/workflow/step-types/${id}`, { name: 'Plating', done_by: 'workspace', required_skill_id: polisher })
      .expect(200);
  });

  it('answers 404 for an unknown defect, skill or rework step type', async () => {
    const tenant = await freshTenant();
    const other = await freshTenant();
    const foreign = await defect(other, 'Foreign');
    await tenant.owner
      .post('/workflow/step-types', { name: 'A', defects: [{ defect_id: newId(), outcome: 'scrap' }] })
      .expect(404);
    await tenant.owner.post('/workflow/step-types', { name: 'B', defects: [{ defect_id: foreign, outcome: 'scrap' }] }).expect(404);
    await tenant.owner.post('/workflow/step-types', { name: 'C', done_by: 'workspace', required_skill_id: newId() }).expect(404);
    const known = await defect(tenant, 'Porosity');
    await tenant.owner
      .post('/workflow/step-types', { name: 'D', defects: [{ defect_id: known, outcome: 'rework', rework_to_step_type_id: newId() }] })
      .expect(404);
    // Nothing was created by the refused requests.
    const listed = (await tenant.owner.get('/workflow/step-types').expect(200)).body as { data: unknown[] };
    expect(listed.data).toHaveLength(0);
  });

  it('refuses turned-off and archived references when new, keeps them when already there', async () => {
    const tenant = await freshTenant();
    const porosity = await defect(tenant, 'Porosity');
    const polisher = await skill(tenant, 'Polisher');
    const casting = await stepType(tenant, 'Casting');
    const body = {
      name: 'Polishing',
      done_by: 'workspace',
      required_skill_id: polisher,
      defects: [{ defect_id: porosity, outcome: 'rework', rework_to_step_type_id: casting }],
    };
    const polishing = idOf(await tenant.owner.post('/workflow/step-types', body).expect(201));
    const second = await stepType(tenant, 'Plating');

    await tenant.owner.patch(`/workflow/defects/${porosity}`, { active: false }).expect(200);
    await tenant.owner.patch(`/skills/${polisher}`, { archived: true }).expect(200);
    await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: false }).expect(200);

    // Already there: saves, and the reads mark what is off.
    const kept = await tenant.owner.put(`/workflow/step-types/${polishing}`, { ...body, description: 'Still saves.' }).expect(200);
    expectDocumented(stepTypeDetailSchema, kept.body);
    expect(kept.body).toMatchObject({
      required_skill: { id: polisher, archived: true },
      defects: [{ defect: { id: porosity, active: false }, rework_to_step_type: { id: casting, active: false } }],
    });

    // Newly named: refused on each field.
    const defectRefused = await tenant.owner
      .put(`/workflow/step-types/${second}`, { name: 'Plating', defects: [{ defect_id: porosity, outcome: 'scrap' }] })
      .expect(400);
    expect(paths(defectRefused)).toEqual(['defects.0.defect_id']);
    const skillRefused = await tenant.owner
      .put(`/workflow/step-types/${second}`, { name: 'Plating', done_by: 'workspace', required_skill_id: polisher })
      .expect(400);
    expect(paths(skillRefused)).toEqual(['required_skill_id']);
    const other = await defect(tenant, 'Pit');
    const reworkRefused = await tenant.owner
      .put(`/workflow/step-types/${second}`, {
        name: 'Plating',
        defects: [{ defect_id: other, outcome: 'rework', rework_to_step_type_id: casting }],
      })
      .expect(400);
    expect(paths(reworkRefused)).toEqual(['defects.0.rework_to_step_type_id']);
    await tenant.owner
      .post('/workflow/step-types', { name: 'Brushing', defects: [{ defect_id: porosity, outcome: 'scrap' }] })
      .expect(400);
  });

  it('refuses a rework step on a scrap and a defect named twice', async () => {
    const tenant = await freshTenant();
    const porosity = await defect(tenant, 'Porosity');
    const casting = await stepType(tenant, 'Casting');
    const scrap = await tenant.owner
      .post('/workflow/step-types', {
        name: 'A',
        defects: [{ defect_id: porosity, outcome: 'scrap', rework_to_step_type_id: casting }],
      })
      .expect(400);
    expect(paths(scrap)).toEqual(['defects.0.rework_to_step_type_id']);
    const twice = await tenant.owner
      .post('/workflow/step-types', {
        name: 'B',
        defects: [
          { defect_id: porosity, outcome: 'scrap' },
          { defect_id: porosity, outcome: 'continue' },
        ],
      })
      .expect(400);
    expect(paths(twice)).toEqual(['defects']);
  });

  it('turning off what defaults name is never blocked', async () => {
    const tenant = await freshTenant();
    const porosity = await defect(tenant, 'Porosity');
    const polisher = await skill(tenant, 'Polisher');
    const casting = await stepType(tenant, 'Casting');
    await tenant.owner
      .post('/workflow/step-types', {
        name: 'Polishing',
        done_by: 'workspace',
        required_skill_id: polisher,
        defects: [{ defect_id: porosity, outcome: 'rework', rework_to_step_type_id: casting }],
      })
      .expect(201);

    await tenant.owner.patch(`/workflow/step-types/${casting}`, { active: false }).expect(200);
    await tenant.owner.patch(`/skills/${polisher}`, { archived: true }).expect(200);
    await tenant.owner.patch(`/workflow/defects/${porosity}`, { active: false }).expect(200);
  });

  it('the list carries the defaults summary and where defaults use each', async () => {
    const tenant = await freshTenant();
    const porosity = await defect(tenant, 'Porosity');
    const polisher = await skill(tenant, 'Polisher');
    const casting = await stepType(tenant, 'Casting');
    const polishing = idOf(
      await tenant.owner
        .post('/workflow/step-types', {
          name: 'Polishing',
          description: 'Polish cast parts.',
          done_by: 'workspace',
          required_skill_id: polisher,
          checklist,
          defects: [{ defect_id: porosity, outcome: 'rework', rework_to_step_type_id: casting }],
        })
        .expect(201),
    );
    // A defect whose own default sends its rework to Casting too.
    const pit = idOf(await tenant.owner.post('/workflow/defects', { name: 'Pit', rework_to_step_type_id: casting }).expect(201));

    const listed = (await tenant.reader.get('/workflow/step-types').expect(200)).body as {
      data: { id: string; used_by: unknown }[];
    };
    listed.data.forEach((row) => expectDocumented(workflowStepTypeListItemSchema, row));
    expect(listed.data.find((row) => row.id === polishing)).toMatchObject({
      description: 'Polish cast parts.',
      done_by: 'workspace',
      checks_count: 1,
      defects_count: 1,
      has_sop: false,
      used_by: { workflows: [], step_types: [], defects: [] },
    });
    expect(listed.data.find((row) => row.id === casting)).toMatchObject({
      description: null,
      done_by: 'partner',
      checks_count: 0,
      defects_count: 0,
      has_sop: false,
      used_by: {
        workflows: [],
        step_types: [{ id: polishing, key: 'polishing', name: 'Polishing' }],
        defects: [{ id: pit, key: 'pit', name: 'Pit' }],
      },
    });

    const skills = (await tenant.reader.get('/workflow/skills').expect(200)).body;
    expectDocumented(z.strictObject({ data: z.array(workflowSkillSchema) }), skills);
    expect((skills as { data: unknown[] }).data).toEqual([
      { id: polisher, name: 'Polisher', archived: false, used_by: { step_types: [{ id: polishing, key: 'polishing', name: 'Polishing' }] } },
    ]);
  });

  const pdf = Buffer.from('%PDF-1.4 casting instructions');
  interface Started {
    file: { id: string };
    version: { id: string };
    upload: { url: string; headers: Record<string, string> };
  }

  /** Starts, uploads and completes an instructions document through a step type's routes. */
  async function finishedSop(tenant: Tenant, stepTypeId: string, name = 'Casting SOP.pdf') {
    const started = (
      await tenant.owner
        .post(`/workflow/step-types/${stepTypeId}/sop-uploads`, { name, content_type: 'application/pdf', size: pdf.length })
        .expect(201)
    ).body as Started;
    expectDocumented(startUploadResponseSchema, started);
    const sent = await putToSignedUrl(started.upload.url, pdf, started.upload.headers);
    await sent.arrayBuffer();
    expect(sent.status).toBe(200);
    const path = `/workflow/step-types/${stepTypeId}/sop-uploads/${started.file.id}/versions/${started.version.id}/complete`;
    expectDocumented(versionResponseSchema, (await tenant.owner.post(path, {}).expect(200)).body);
    return { fileId: started.file.id, versionId: started.version.id, completePath: path };
  }

  it("uploads, sets and downloads a step type's SOP", async () => {
    const tenant = await freshTenant();
    const id = await stepType(tenant, 'Casting');
    await tenant.owner.get(`/workflow/step-types/${id}/sop`).expect(404);

    const sop = await finishedSop(tenant, id);
    // Completing again is fine and records nothing more.
    await tenant.owner.post(sop.completePath, {}).expect(200);
    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectType: 'step_type', subjectId: id } }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].after).toMatchObject({ sop_file_version_id: sop.versionId });

    const saved = await tenant.owner.put(`/workflow/step-types/${id}`, { name: 'Casting', sop_file_version_id: sop.versionId }).expect(200);
    expectDocumented(stepTypeDetailSchema, saved.body);
    expect(saved.body).toMatchObject({
      sop_file_version_id: sop.versionId,
      sop: { file_id: sop.fileId, file_version_id: sop.versionId, name: 'Casting SOP.pdf' },
    });
    const listed = (await tenant.reader.get('/workflow/step-types').expect(200)).body as { data: { id: string; has_sop: boolean }[] };
    expect(listed.data.find((row) => row.id === id)?.has_sop).toBe(true);

    const link = await tenant.reader.get(`/workflow/step-types/${id}/sop`).expect(200);
    expectDocumented(downloadUrlResponseSchema, link.body);
    expect((link.body as { url: string }).url).toEqual(expect.any(String));

    // Naming the one it has again is fine; a save that leaves it out clears it, like every other default.
    await tenant.owner.put(`/workflow/step-types/${id}`, { name: 'Casting', sop_file_version_id: sop.versionId }).expect(200);
    const cleared = await tenant.owner.put(`/workflow/step-types/${id}`, { name: 'Casting' }).expect(200);
    expect(cleared.body).toMatchObject({ sop_file_version_id: null, sop: null });
  });

  it('refuses another step type\'s SOP, a workflow\'s and an unfinished one', async () => {
    const tenant = await freshTenant();
    const casting = await stepType(tenant, 'Casting');
    const polishing = await stepType(tenant, 'Polishing');
    const refuse = async (version: string) => {
      const response = await tenant.owner.put(`/workflow/step-types/${casting}`, { name: 'Casting', sop_file_version_id: version }).expect(400);
      expect(paths(response)).toEqual(['sop_file_version_id']);
      expect((response.body as { errors: { message: string }[] }).errors[0].message).toBe(
        "Casting's instructions must be a finished upload for this step type",
      );
    };

    await refuse((await finishedSop(tenant, polishing)).versionId);

    const workflow = idOf(await tenant.owner.post('/workflow/workflows', { name: 'Cast rings' }).expect(201));
    const started = (
      await tenant.owner
        .post(`/workflow/workflows/${workflow}/sop-uploads`, { name: 'Flow.pdf', content_type: 'application/pdf', size: pdf.length })
        .expect(201)
    ).body as Started;
    const sent = await putToSignedUrl(started.upload.url, pdf, started.upload.headers);
    await sent.arrayBuffer();
    await tenant.owner.post(`/workflow/workflows/${workflow}/sop-uploads/${started.file.id}/versions/${started.version.id}/complete`, {}).expect(200);
    await refuse(started.version.id);

    // Started for this step type, never completed.
    const pending = (
      await tenant.owner
        .post(`/workflow/step-types/${casting}/sop-uploads`, { name: 'Pending.pdf', content_type: 'application/pdf', size: pdf.length })
        .expect(201)
    ).body as Started;
    await refuse(pending.version.id);

    const unknown = await tenant.owner.put(`/workflow/step-types/${casting}`, { name: 'Casting', sop_file_version_id: newId() }).expect(404);
    expect((unknown.body as { detail: string }).detail).toBe('SOP file version not found');
    await tenant.owner.put(`/workflow/step-types/${casting}`, { name: 'Casting', sop_file_version_id: null }).expect(200);
  });

  it('keeps the SOP routes to workflow editors and step types of the workspace', async () => {
    const tenant = await freshTenant();
    const other = await freshTenant();
    const id = await stepType(tenant, 'Casting');
    const sop = await finishedSop(tenant, id);
    const body = { name: 'Casting SOP.pdf', content_type: 'application/pdf', size: pdf.length };
    await tenant.reader.post(`/workflow/step-types/${id}/sop-uploads`, body).expect(403);
    await tenant.reader.post(sop.completePath, {}).expect(403);
    await tenant.owner.put(`/workflow/step-types/${id}`, { name: 'Casting', sop_file_version_id: sop.versionId }).expect(200);
    await tenant.reader.get(`/workflow/step-types/${id}/sop`).expect(200);
    await tenant.owner.post(`/workflow/step-types/${newId()}/sop-uploads`, body).expect(404);
    await tenant.owner.post(`/workflow/step-types/${newId()}/sop-uploads/${sop.fileId}/versions/${sop.versionId}/complete`, {}).expect(404);
    await other.owner.post(`/workflow/step-types/${id}/sop-uploads`, body).expect(404);
    await other.owner.get(`/workflow/step-types/${id}/sop`).expect(404);
  });

  it('lets read-only users read but not change', async () => {
    const tenant = await freshTenant();
    const id = await stepType(tenant, 'Casting');
    await tenant.reader.get('/workflow/step-types').expect(200);
    await tenant.reader.get(`/workflow/step-types/${id}`).expect(200);
    await tenant.reader.post('/workflow/step-types', { name: 'Polishing' }).expect(403);
    await tenant.reader.put(`/workflow/step-types/${id}`, { name: 'Casting' }).expect(403);
    await tenant.reader.patch(`/workflow/step-types/${id}`, { active: false }).expect(403);
  });
});
