import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { newId } from '../src/common/ids/uuid';
import { PrismaService } from '../src/database/prisma.service';
import { downloadUrlResponseSchema, startUploadResponseSchema, versionResponseSchema } from '../src/modules/files/file-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { workflowResponseSchema } from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';
import { putToSignedUrl } from './storage';

interface Started {
  file: { id: string };
  version: { id: string };
  upload: { url: string; headers: Record<string, string> };
}

describe('workflow: step instructions (SOP)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

  const http = () => request(app.getHttpServer());
  const id = (response: request.Response) => (response.body as { id: string }).id;
  const pdf = Buffer.from('%PDF-1.4 casting instructions');

  function clientFor(token: string) {
    return {
      post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
    };
  }

  /** A workspace with an owner, a workflow editor who may not use the files routes, and two workflows. */
  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const ownerUser = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const owner = clientFor((await tokens.issueForUser(tenant.id, ownerUser.id)).accessToken);

    const userWith = async (name: string, permissions: string[]) => {
      const role = id(await owner.post('/roles', { name, permissions }).expect(201));
      const user = await createTestUser(prisma, tenant.id, { roles: [] });
      await owner.put(`/users/${user.id}/roles`, { role_ids: [role] }).expect(200);
      return clientFor((await tokens.issueForUser(tenant.id, user.id)).accessToken);
    };
    const editor = await userWith('Workflow editor', ['workflow.read', 'workflow.write']);

    const stepType = id(await editor.post('/workflow/step-types', { name: 'Casting' }).expect(201));
    const workflow = id(await editor.post('/workflow/workflows', { name: 'Cast rings' }).expect(201));
    const other = id(await editor.post('/workflow/workflows', { name: 'Cast pendants' }).expect(201));
    const steps = (sop?: string) => ({ steps: [{ key: 'casting', name: 'Casting', step_type_id: stepType, sop_file_version_id: sop ?? null }] });
    return { id: tenant.id, owner, editor, userWith, workflow, other, steps, stepType };
  }
  type Tenant = Awaited<ReturnType<typeof freshTenant>>;

  const upload = (editor: Tenant['editor'], workflow: string, name = 'Casting SOP.pdf') =>
    editor.post(`/workflow/workflows/${workflow}/sop-uploads`, { name, content_type: 'application/pdf', size: pdf.length });

  async function put(started: Started) {
    const sent = await putToSignedUrl(started.upload.url, pdf, started.upload.headers);
    await sent.arrayBuffer();
    expect(sent.status).toBe(200);
  }

  /** Starts, uploads and completes an instructions document through one workflow's routes. */
  async function finishedSop(tenant: Tenant, workflow: string, name?: string) {
    const started = (await upload(tenant.editor, workflow, name).expect(201)).body as Started;
    await put(started);
    const done = await tenant.editor
      .post(`/workflow/workflows/${workflow}/sop-uploads/${started.file.id}/versions/${started.version.id}/complete`)
      .expect(200);
    expectDocumented(versionResponseSchema, done.body);
    return { fileId: started.file.id, versionId: started.version.id };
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

  it('lets a workflow editor upload an SOP, attach it to a step and download it', async () => {
    const tenant = await freshTenant();
    const started = await upload(tenant.editor, tenant.workflow).expect(201);
    expectDocumented(startUploadResponseSchema, started.body);
    expect((started.body as { file: { kind: string } }).file.kind).toBe('document');

    const sop = await finishedSop(tenant, tenant.workflow);
    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectType: 'workflow', subjectId: tenant.workflow } }),
    );
    // The workflow's creation is audited too; the finished upload adds one more.
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ after: { sop_file_id: sop.fileId, sop_file_version_id: sop.versionId } }),
      ]),
    );
    await tenant.editor.put(`/workflow/workflows/${tenant.workflow}/steps`, tenant.steps(sop.versionId)).expect(200);

    const workflow = await tenant.editor.get(`/workflow/workflows/${tenant.workflow}`).expect(200);
    expectDocumented(workflowResponseSchema, workflow.body);
    expect(workflow.body).toMatchObject({
      current_version: {
        steps: [
          {
            sop_file_version_id: sop.versionId,
            sop: { file_id: sop.fileId, file_version_id: sop.versionId, name: 'Casting SOP.pdf' },
          },
        ],
      },
    });

    const link = await tenant.editor.get(`/workflow/workflows/${tenant.workflow}/steps/casting/sop`).expect(200);
    expectDocumented(downloadUrlResponseSchema, link.body);
    expect((link.body as { url: string }).url).toEqual(expect.any(String));

    await tenant.editor.get(`/workflow/workflows/${tenant.workflow}/steps/nothing/sop`).expect(404);
    // The partner's own route for these instructions is covered in partner-work, with a workflow-owned file.
  });

  it.each(['measuring', 'measured'])('accepts an SOP that measuring has moved on to %s', async (status) => {
    const tenant = await freshTenant();
    const sop = await finishedSop(tenant, tenant.workflow);
    // Completing queues file.measure, which moves even a PDF on within seconds; set it here instead of waiting for the job.
    await prisma.inTenant(tenant.id, (tx) => tx.fileVersion.update({ where: { id: sop.versionId }, data: { status } }));

    const saved = await tenant.editor.put(`/workflow/workflows/${tenant.workflow}/steps`, tenant.steps(sop.versionId)).expect(200);
    expect(saved.body).toMatchObject({ steps: [{ sop_file_version_id: sop.versionId }] });
  });

  it('refuses an SOP that is not a finished upload for this workflow', async () => {
    const tenant = await freshTenant();
    const path = `/workflow/workflows/${tenant.workflow}/steps`;
    const refused = async (version: string) => {
      const response = await tenant.editor.put(path, tenant.steps(version)).expect(400);
      expect((response.body as { errors: { path: string; message: string }[] }).errors).toEqual([
        expect.objectContaining({
          path: 'steps.0.sop_file_version_id',
          message: "Casting's instructions must be a finished upload for this workflow or its step type",
        }),
      ]);
    };

    // Started, never completed.
    const pending = (await upload(tenant.editor, tenant.workflow).expect(201)).body as Started;
    await refused(pending.version.id);

    // Finished, but through another workflow's routes.
    await refused((await finishedSop(tenant, tenant.other)).versionId);

    // A document the owner uploaded through the files routes: it belongs to no workflow.
    const viaFiles = (
      await tenant.owner
        .post('/files', { kind: 'document', name: 'Loose.pdf', content_type: 'application/pdf', size: pdf.length })
        .expect(201)
    ).body as Started;
    await put(viaFiles);
    await tenant.owner.post(`/files/${viaFiles.file.id}/versions/${viaFiles.version.id}/complete`).expect(200);
    await refused(viaFiles.version.id);

    // Another workflow's file can not be completed through this workflow's route either.
    const foreign = (await upload(tenant.editor, tenant.other).expect(201)).body as Started;
    await put(foreign);
    await tenant.editor
      .post(`/workflow/workflows/${tenant.workflow}/sop-uploads/${foreign.file.id}/versions/${foreign.version.id}/complete`)
      .expect(404);

    await upload(tenant.editor, newId()).expect(404);
  });

  it('keeps an SOP the current version already has when the steps are saved again', async () => {
    const tenant = await freshTenant();
    const path = `/workflow/workflows/${tenant.workflow}/steps`;
    const sop = await finishedSop(tenant, tenant.workflow);
    await tenant.editor.put(path, tenant.steps(sop.versionId)).expect(200);

    // The file is no longer a finished upload of this workflow, yet the step keeps it.
    await prisma.inTenant(tenant.id, (tx) => tx.file.update({ where: { id: sop.fileId }, data: { ownerType: null, ownerId: null } }));
    const again = await tenant.editor.put(path, tenant.steps(sop.versionId)).expect(200);
    expect(again.body).toMatchObject({ number: 2, steps: [{ sop_file_version_id: sop.versionId }] });
  });

  /** Starts, uploads and completes an instructions document through one step type's routes. */
  async function finishedStepTypeSop(tenant: Tenant, stepType: string) {
    const started = (
      await tenant.editor
        .post(`/workflow/step-types/${stepType}/sop-uploads`, { name: 'Step type SOP.pdf', content_type: 'application/pdf', size: pdf.length })
        .expect(201)
    ).body as Started;
    await put(started);
    await tenant.editor
      .post(`/workflow/step-types/${stepType}/sop-uploads/${started.file.id}/versions/${started.version.id}/complete`)
      .expect(200);
    return { fileId: started.file.id, versionId: started.version.id };
  }

  it("a step takes its own step type's SOP, not another's", async () => {
    const tenant = await freshTenant();
    const polishing = id(await tenant.editor.post('/workflow/step-types', { name: 'Polishing' }).expect(201));
    const sop = await finishedStepTypeSop(tenant, tenant.stepType);

    const saved = await tenant.editor.put(`/workflow/workflows/${tenant.workflow}/steps`, tenant.steps(sop.versionId)).expect(200);
    expect(saved.body).toMatchObject({ steps: [{ sop_file_version_id: sop.versionId }] });
    const link = await tenant.editor.get(`/workflow/workflows/${tenant.workflow}/steps/casting/sop`).expect(200);
    expectDocumented(downloadUrlResponseSchema, link.body);

    const refused = await tenant.editor
      .put(`/workflow/workflows/${tenant.other}/steps`, {
        steps: [{ key: 'polishing', name: 'Polishing', step_type_id: polishing, sop_file_version_id: sop.versionId }],
      })
      .expect(400);
    expect((refused.body as { errors: { path: string; message: string }[] }).errors).toEqual([
      expect.objectContaining({
        path: 'steps.0.sop_file_version_id',
        message: "Polishing's instructions must be a finished upload for this workflow or its step type",
      }),
    ]);
  });

  it('completing a workflow SOP twice records it once', async () => {
    const tenant = await freshTenant();
    const sop = await finishedSop(tenant, tenant.workflow);
    await tenant.editor
      .post(`/workflow/workflows/${tenant.workflow}/sop-uploads/${sop.fileId}/versions/${sop.versionId}/complete`)
      .expect(200);
    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectType: 'workflow', subjectId: tenant.workflow } }),
    );
    expect(entries.filter((entry) => JSON.stringify(entry.after).includes(sop.versionId))).toHaveLength(1);
  });

  it('keeps SOP routes to those who may edit or read workflows', async () => {
    const tenant = await freshTenant();
    const sop = await finishedSop(tenant, tenant.workflow);
    await tenant.editor.put(`/workflow/workflows/${tenant.workflow}/steps`, tenant.steps(sop.versionId)).expect(200);

    const reader = await tenant.userWith('Workflow reader', ['workflow.read']);
    // Editing workflows needs viewing them, so "no workflow.read" is a role with neither.
    const outsider = await tenant.userWith('Files only', ['file.read']);
    await upload(reader, tenant.workflow).expect(403);
    await reader
      .post(`/workflow/workflows/${tenant.workflow}/sop-uploads/${sop.fileId}/versions/${sop.versionId}/complete`)
      .expect(403);
    await reader.get(`/workflow/workflows/${tenant.workflow}/steps/casting/sop`).expect(200);
    await outsider.get(`/workflow/workflows/${tenant.workflow}/steps/casting/sop`).expect(403);
  });
});
