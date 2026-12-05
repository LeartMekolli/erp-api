import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { newId } from '../src/common/ids/uuid';
import { PrismaService } from '../src/database/prisma.service';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import {
  productWorkflowResponseSchema,
  stepTypeNameTakenResponseSchema,
  versionChangedResponseSchema,
  workflowResponseSchema,
  workflowStepTypeListItemSchema,
  stepTypeDetailSchema,
  workflowSummaryResponseSchema,
  workflowVersionResponseSchema,
} from '../src/modules/workflow/workflow-response';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Version {
  number: number;
  steps: { key: string; position: number; step_type: { key: string; priced: boolean }; checklist: { key: string }[] }[];
}

describe('workflow: workflows, versions and assignment', () => {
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
    const member = await createTestUser(prisma, tenant.id, { roles: ['member'] });
    const customer = await createTestUser(prisma, tenant.id, { roles: [] });
    await prisma.inTenant(tenant.id, (tx) => tx.user.update({ where: { id: customer.id }, data: { kind: 'customer' } }));
    const as = (token: string) => ({
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
      put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
      patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
      delete: (path: string) => http().delete(path).set('Authorization', `Bearer ${token}`),
    });
    return {
      id: tenant.id,
      owner: as((await tokens.issueForUser(tenant.id, owner.id)).accessToken),
      member: as((await tokens.issueForUser(tenant.id, member.id)).accessToken),
      customer: as((await tokens.issueForUser(tenant.id, customer.id)).accessToken),
    };
  }
  type Tenant = Awaited<ReturnType<typeof freshTenant>>;

  /** Step types of a casting line, three defects, a category with a product, and a workflow with no version yet. */
  async function setup(tenant: Tenant) {
    const stepType = async (key: string, position: number, summary_group: string | null) =>
      id(await tenant.owner.post('/pricing/step-types', { key, name: key, position, summary_group }).expect(201));
    const types = {
      printPattern: await stepType('print_pattern', 10, 'making'),
      castingTree: await stepType('casting_tree', 20, 'making'),
      casting: await stepType('casting', 30, 'making'),
      polishing: await stepType('polishing', 40, 'finishing'),
      plating: await stepType('plating', 50, 'finishing'),
      finalQc: await stepType('final_qc', 90, null),
      packing: await stepType('packing', 95, null),
    };
    const defect = async (key: string) => id(await tenant.owner.post('/workflow/defects', { key, name: key }).expect(201));
    const defects = { porosity: await defect('porosity'), scratch: await defect('scratch'), crack: await defect('crack') };
    const categoryId = id(await tenant.owner.post('/catalog/categories', { key: 'cast_metal', name: 'Cast metal parts' }).expect(201));
    const productId = id(
      await tenant.owner.post('/catalog/products', { category_id: categoryId, key: 'ring', name: 'Ring', kind: 'custom' }).expect(201),
    );
    const workflowId = id(await tenant.owner.post('/workflow/workflows', { key: 'cast_rings', name: 'Cast rings' }).expect(201));
    return { types, defects, categoryId, productId, workflowId };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  const surface = {
    key: 'surface',
    label: 'Surface',
    required: true,
    kind: 'choice',
    options: [
      { key: 'ok', label: 'Smooth', passing: true },
      { key: 'pitted', label: 'Pitted', passing: false },
    ],
  };

  /** The seven steps of a cast ring, from the wax pattern to packing. */
  const castSteps = ({ types, defects }: Setup, polishingChecklist: object[] = [surface]) => ({
    steps: [
      { key: 'print_pattern', name: 'Print pattern', step_type_id: types.printPattern },
      { key: 'casting_tree', name: 'Casting tree', step_type_id: types.castingTree },
      {
        key: 'casting',
        name: 'Casting',
        step_type_id: types.casting,
        defects: [{ defect_id: defects.crack, outcome: 'scrap' }],
        customer: { visible: true, name: 'Casting' },
        expected_minutes: '45',
      },
      {
        key: 'polishing',
        name: 'Polishing',
        step_type_id: types.polishing,
        checklist: polishingChecklist,
        defects: [
          { defect_id: defects.porosity, outcome: 'rework', rework_to: 'casting' },
          { defect_id: defects.scratch, outcome: 'rework', rework_to: 'polishing' },
        ],
        rework_targets: ['casting', 'polishing'],
        fail: { min_photos: 1, comment_required: true },
        customer: { visible: true, name: 'Finishing' },
      },
      { key: 'plating', name: 'Plating', step_type_id: types.plating },
      {
        key: 'final_qc',
        name: 'Final QC',
        step_type_id: types.finalQc,
        checklist: [{ key: 'weight', label: 'Weight', required: true, kind: 'number', unit: 'g', min: '4.8', max: '5.2' }],
        pass: { min_photos: 1, comment_required: false },
        customer: { visible: true, name: 'Quality check' },
      },
      { key: 'packing', name: 'Packing', step_type_id: types.packing },
    ],
  });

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

  it('creates a workflow and gives it its first version of steps', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);

    const created = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200);
    expectDocumented(workflowResponseSchema, created.body);
    expect(created.body).toMatchObject({ key: 'cast_rings', name: 'Cast rings', current_version: null });

    const version = await tenant.owner.put(`/workflow/workflows/${ids.workflowId}/steps`, castSteps(ids)).expect(200);
    expectDocumented(workflowVersionResponseSchema, version.body);
    const body = version.body as Version;
    expect(body.number).toBe(1);
    expect(body.steps.map((step) => [step.key, step.position, step.step_type.priced])).toEqual([
      ['print_pattern', 0, true],
      ['casting_tree', 1, true],
      ['casting', 2, true],
      ['polishing', 3, true],
      ['plating', 4, true],
      ['final_qc', 5, false],
      ['packing', 6, false],
    ]);
    expect(body.steps[3]).toMatchObject({
      checklist: [{ key: 'surface' }],
      defects: [
        { key: 'porosity', outcome: 'rework', rework_to: 'casting' },
        { key: 'scratch', outcome: 'rework', rework_to: 'polishing' },
      ],
      rework_targets: ['casting', 'polishing'],
      fail: { min_photos: 1, comment_required: true },
      customer: { visible: true, name: 'Finishing' },
    });
    expect(body.steps[2]).toMatchObject({ expected_minutes: '45', sop_file_version_id: null });

    const read = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200);
    expectDocumented(workflowResponseSchema, read.body);
    expect((read.body as { current_version: Version }).current_version).toEqual(body);

    const listed = await tenant.member.get('/workflow/workflows').expect(200);
    const data = (listed.body as { data: unknown[] }).data;
    data.forEach((row) => expectDocumented(workflowSummaryResponseSchema, row));
    expect(data).toEqual([
      expect.objectContaining({
        key: 'cast_rings',
        version: 1,
        steps_count: 7,
        changed_at: (version.body as { created_at: string }).created_at,
        categories: [],
        own_products_count: 0,
      }),
    ]);
  });

  it('shows the live descriptions of the step type and the defects of its steps', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    await tenant.owner.put(`/workflow/step-types/${ids.types.polishing}`, { name: 'polishing', description: 'Polish to a mirror finish.' }).expect(200);
    await tenant.owner.put(`/workflow/defects/${ids.defects.scratch}`, { name: 'scratch', description: 'A line on the surface.' }).expect(200);
    await tenant.owner.put(`/workflow/workflows/${ids.workflowId}/steps`, castSteps(ids)).expect(200);

    type Described = {
      steps: { key: string; step_type: { description: string | null }; defects: { key: string; description: string | null }[] }[];
    };
    const polishing = (body: unknown) => (body as Described).steps.find((step) => step.key === 'polishing')!;
    const casting = (body: unknown) => (body as Described).steps.find((step) => step.key === 'casting')!;

    const workflow = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200);
    expectDocumented(workflowResponseSchema, workflow.body);
    const current = (workflow.body as { current_version: unknown }).current_version;
    expect(polishing(current).step_type.description).toBe('Polish to a mirror finish.');
    expect(polishing(current).defects).toEqual([
      expect.objectContaining({ key: 'porosity', description: null }),
      expect.objectContaining({ key: 'scratch', description: 'A line on the surface.' }),
    ]);
    expect(casting(current).step_type.description).toBeNull();

    const version = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/1`).expect(200);
    expectDocumented(workflowVersionResponseSchema, version.body);
    expect(polishing(version.body).step_type.description).toBe('Polish to a mirror finish.');
    expect(polishing(version.body).defects[1].description).toBe('A line on the surface.');

    // Read live: a description replaced later shows on version 1, which is not copied.
    await tenant.owner.put(`/workflow/step-types/${ids.types.polishing}`, { name: 'polishing', description: 'Polish by hand.' }).expect(200);
    await tenant.owner.put(`/workflow/defects/${ids.defects.scratch}`, { name: 'scratch', description: 'A scratch you can feel.' }).expect(200);
    const later = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/1`).expect(200);
    expectDocumented(workflowVersionResponseSchema, later.body);
    expect(polishing(later.body).step_type.description).toBe('Polish by hand.');
    expect(polishing(later.body).defects[1].description).toBe('A scratch you can feel.');
  });

  it('says how big each workflow is and what uses it, on the list and on one workflow', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const special = id(await tenant.owner.post('/workflow/workflows', { key: 'special', name: 'Special rings' }).expect(201));
    const earrings = id(await tenant.owner.post('/catalog/categories', { key: 'earrings', name: 'Earrings' }).expect(201));
    await tenant.owner.put(`/workflow/categories/${ids.categoryId}/workflow`, { workflow_id: ids.workflowId }).expect(200);
    await tenant.owner.put(`/workflow/categories/${earrings}/workflow`, { workflow_id: ids.workflowId }).expect(200);
    await tenant.owner.put(`/workflow/products/${ids.productId}/workflow`, { workflow_id: special }).expect(200);
    await tenant.owner.put(`/workflow/workflows/${ids.workflowId}/steps`, castSteps(ids)).expect(200);
    const second = await tenant.owner
      .put(`/workflow/workflows/${ids.workflowId}/steps`, { steps: castSteps(ids).steps.slice(0, 5) })
      .expect(200);

    const data = ((await tenant.owner.get('/workflow/workflows').expect(200)).body as { data: unknown[] }).data;
    expect(data).toEqual([
      expect.objectContaining({
        key: 'cast_rings',
        version: 2,
        steps_count: 5,
        changed_at: (second.body as { created_at: string }).created_at,
        // By name.
        categories: [
          { id: ids.categoryId, name: 'Cast metal parts' },
          { id: earrings, name: 'Earrings' },
        ],
        own_products_count: 0,
      }),
      expect.objectContaining({ key: 'special', version: null, steps_count: 0, changed_at: null, categories: [], own_products_count: 1 }),
    ]);

    const one = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200);
    expectDocumented(workflowResponseSchema, one.body);
    expect(one.body).toMatchObject({ steps_count: 5, categories: [{ name: 'Cast metal parts' }, { name: 'Earrings' }], own_products_count: 0 });
  });

  it('renames a workflow, keeping its key, and audits it', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);

    const renamed = await tenant.owner.patch(`/workflow/workflows/${ids.workflowId}`, { name: '  Cast rings and bands ' }).expect(200);
    expectDocumented(workflowSummaryResponseSchema, renamed.body);
    expect(renamed.body).toMatchObject({ id: ids.workflowId, key: 'cast_rings', name: 'Cast rings and bands' });
    expect((await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200)).body).toMatchObject({ name: 'Cast rings and bands' });

    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectId: ids.workflowId }, orderBy: { id: 'asc' } }),
    );
    expect(entries.at(-1)).toMatchObject({ before: { name: 'Cast rings' }, after: { name: 'Cast rings and bands' } });

    await tenant.owner.patch(`/workflow/workflows/${ids.workflowId}`, { name: ' ' }).expect(400);
    await tenant.owner.patch(`/workflow/workflows/${newId()}`, { name: 'Nothing' }).expect(404);
    await tenant.member.patch(`/workflow/workflows/${ids.workflowId}`, { name: 'Not mine' }).expect(403);
  });

  it('makes a free key from the name when none is sent', async () => {
    const tenant = await freshTenant();
    const create = async (name: string) =>
      ((await tenant.owner.post('/workflow/workflows', { name }).expect(201)).body as { id: string; key: string });

    const first = await create('Cast metal parts');
    expectDocumented(workflowSummaryResponseSchema, first);
    expect(first.key).toBe('cast_metal_parts');
    expect((await create('Cast metal parts')).key).toBe('cast_metal_parts_2');
    expect((await create('3D printed parts')).key).toBe('workflow_3d_printed_parts');
    const together = await Promise.all(['Assemblies', 'Assemblies'].map(create));
    expect(together.map((workflow) => workflow.key).sort()).toEqual(['assemblies', 'assemblies_2']);

    await tenant.owner.post('/workflow/workflows', { key: 'assemblies', name: 'Taken' }).expect(409);
  });

  it('saves nothing when the steps were edited from a version that is no longer current', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;

    // Two people open the workflow before it has any steps; the first save wins.
    await tenant.owner.put(path, { ...castSteps(ids), based_on_version: null }).expect(200);
    const late = await tenant.owner.put(path, { ...castSteps(ids), based_on_version: null }).expect(409);
    expectDocumented(versionChangedResponseSchema, late.body);
    expect(late.body).toMatchObject({ code: 'version_changed', current_version: 1 });

    await tenant.owner.put(path, { ...castSteps(ids), based_on_version: 1 }).expect(200);
    const stale = await tenant.owner.put(path, { ...castSteps(ids), based_on_version: 1 }).expect(409);
    expect(stale.body).toMatchObject({ code: 'version_changed', current_version: 2 });
    expect((await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200)).body).toMatchObject({ current_version: { number: 2 } });

    // Two saves from the same version at once: exactly one is saved.
    const both = await Promise.all([1, 2].map(() => tenant.owner.put(path, { ...castSteps(ids), based_on_version: 2 })));
    expect(both.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 409]);

    // Left out, the save goes through as before.
    expect((await tenant.owner.put(path, castSteps(ids)).expect(200)).body).toMatchObject({ number: 4 });
    await tenant.owner.put(path, { ...castSteps(ids), based_on_version: 0 }).expect(400);
  });

  it('lets someone who edits workflows list and add step types without pricing', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    // Edit workflows, but neither view nor edit pricing.
    const role = id(
      await tenant.owner.post('/roles', { name: 'Workflow editor', permissions: ['workflow.read', 'workflow.write'] }).expect(201),
    );
    const editorUser = await createTestUser(prisma, tenant.id, { roles: [] });
    await tenant.owner.put(`/users/${editorUser.id}/roles`, { role_ids: [role] }).expect(200);
    const token = (await tokens.issueForUser(tenant.id, editorUser.id)).accessToken;
    const editor = {
      get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
      post: (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
    };
    await editor.get('/pricing/step-types').expect(403);

    const listed = await editor.get('/workflow/step-types').expect(200);
    const data = (listed.body as { data: { id: string; name: string; priced: boolean }[] }).data;
    data.forEach((row) => expectDocumented(workflowStepTypeListItemSchema, row));
    // By name, with no pricing.
    expect(data.map((row) => [row.name, row.priced])).toEqual([
      ['casting', true],
      ['casting_tree', true],
      ['final_qc', false],
      ['packing', false],
      ['plating', true],
      ['polishing', true],
      ['print_pattern', true],
    ]);

    const created = await editor.post('/workflow/step-types', { name: 'Engraving' }).expect(201);
    expectDocumented(stepTypeDetailSchema, created.body);
    expect(created.body).toMatchObject({ key: 'engraving', name: 'Engraving', priced: false });
    const engraving = (created.body as { id: string }).id;
    const priced = (await tenant.owner.get('/pricing/step-types').expect(200)).body as { data: { id: string; position: number; summary_group: string | null }[] };
    // After the last step type (packing, at 95), not priced.
    expect(priced.data.find((row) => row.id === engraving)).toMatchObject({ position: 105, summary_group: null });

    // The same name in any case names the step type to use instead.
    const taken = await editor.post('/workflow/step-types', { name: 'POLISHING' }).expect(409);
    expectDocumented(stepTypeNameTakenResponseSchema, taken.body);
    expect(taken.body).toMatchObject({ code: 'name_taken', step_type: { id: ids.types.polishing, name: 'polishing' } });
    const twice = await Promise.all(['Gilding', 'gilding'].map((name) => editor.post('/workflow/step-types', { name })));
    expect(twice.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 409]);

    // The new step can be used in the workflow at once. The workflow's priced steps are set by someone with
    // pricing.write first: adding priced steps to an empty workflow changes what is charged.
    await tenant.owner.put(`/workflow/workflows/${ids.workflowId}/steps`, castSteps(ids)).expect(200);
    const steps = [...castSteps(ids).steps, { key: 'engraving', name: 'Engraving', step_type_id: engraving }];
    await editor.post('/workflow/step-types', { name: '' }).expect(400);
    await http()
      .put(`/workflow/workflows/${ids.workflowId}/steps`)
      .set('Authorization', `Bearer ${token}`)
      .send({ steps })
      .expect(200);

    await tenant.member.get('/workflow/step-types').expect(200);
    await tenant.member.post('/workflow/step-types', { name: 'Not mine' }).expect(403);
    await tenant.customer.get('/workflow/step-types').expect(403);
  });

  it('keeps earlier versions unchanged when the steps are edited', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    await tenant.owner.put(`/workflow/workflows/${ids.workflowId}/steps`, castSteps(ids)).expect(200);

    const lustre = { key: 'lustre', label: 'Lustre', required: true, kind: 'yes_no', passing_answer: true };
    const second = await tenant.owner
      .put(`/workflow/workflows/${ids.workflowId}/steps`, castSteps(ids, [surface, lustre]))
      .expect(200);
    expect((second.body as Version).number).toBe(2);
    expect((second.body as Version).steps[3].checklist.map((item) => item.key)).toEqual(['surface', 'lustre']);

    const first = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/1`).expect(200);
    expectDocumented(workflowVersionResponseSchema, first.body);
    expect((first.body as Version).steps[3].checklist.map((item) => item.key)).toEqual(['surface']);
    await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/3`).expect(404);

    const current = (await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200)).body as {
      current_version: Version;
    };
    expect(current.current_version.number).toBe(2);

    const entries = await prisma.inTenant(tenant.id, (tx) =>
      tx.auditEntry.findMany({ where: { action: 'workflow.changed', subjectType: 'workflow' } }),
    );
    // Created, then two versions.
    expect(entries).toHaveLength(3);
  });

  /** A "Finish" option with raw and gold plated values. */
  async function finishValues(tenant: Tenant) {
    const group = id(await tenant.owner.post('/catalog/option-groups', { key: 'finish', name: 'Finish' }).expect(201));
    const value = async (key: string, name: string) =>
      id(await tenant.owner.post(`/catalog/option-groups/${group}/values`, { key, name }).expect(201));
    return { group, raw: await value('raw', 'Raw'), gold: await value('gold_plated', 'Gold plated') };
  }

  /** The cast ring steps with plating set to run as `runs`. */
  const withPlating = (ids: Setup, runs: object) => ({
    steps: castSteps(ids).steps.map((step) => (step.key === 'plating' ? { ...step, runs } : step)),
  });

  it("saves and shows a step's run rule", async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const finish = await finishValues(tenant);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;

    const saved = await tenant.owner.put(path, withPlating(ids, { when: 'chosen', option_value_ids: [finish.gold] })).expect(200);
    expectDocumented(workflowVersionResponseSchema, saved.body);

    const read = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200);
    expectDocumented(workflowResponseSchema, read.body);
    const steps = (read.body as { current_version: { steps: { key: string; runs: unknown }[] } }).current_version.steps;
    expect(steps.find((step) => step.key === 'plating')!.runs).toEqual({
      when: 'chosen',
      option_values: [
        { id: finish.gold, key: 'gold_plated', name: 'Gold plated', option: { id: finish.group, key: 'finish', name: 'Finish' } },
      ],
    });
    for (const step of steps.filter((row) => row.key !== 'plating')) {
      expect(step.runs).toEqual({ when: 'always' });
    }
  });

  it('a later version keeps its own rules', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const finish = await finishValues(tenant);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;
    await tenant.owner.put(path, withPlating(ids, { when: 'chosen', option_value_ids: [finish.gold] })).expect(200);
    await tenant.owner.put(path, withPlating(ids, { when: 'always' })).expect(200);

    const first = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/1`).expect(200);
    const second = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/2`).expect(200);
    const runsOf = (body: unknown) =>
      (body as { steps: { key: string; runs: { when: string } }[] }).steps.find((step) => step.key === 'plating')!.runs.when;
    expect(runsOf(first.body)).toBe('chosen');
    expect(runsOf(second.body)).toBe('always');
  });

  it('a step sent without its rule keeps the one it has', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const finish = await finishValues(tenant);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;
    await tenant.owner.put(path, withPlating(ids, { when: 'chosen', option_value_ids: [finish.gold] })).expect(200);

    // Sent again with no `runs` at all, as a client that doesn't edit rules would.
    const resaved = await tenant.owner.put(path, castSteps(ids)).expect(200);
    const plating = (resaved.body as { number: number; steps: { key: string; runs: unknown }[] }).steps.find((step) => step.key === 'plating')!;
    expect((resaved.body as { number: number }).number).toBe(2);
    expect(plating.runs).toEqual(
      expect.objectContaining({ when: 'chosen', option_values: [expect.objectContaining({ id: finish.gold })] }),
    );
  });

  it('refuses unknown or foreign option values', async () => {
    const tenant = await freshTenant();
    const other = await freshTenant();
    const ids = await setup(tenant);
    const finish = await finishValues(tenant);
    const foreign = await finishValues(other);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;

    const response = await tenant.owner
      .put(path, withPlating(ids, { when: 'chosen', option_value_ids: [finish.gold, foreign.gold] }))
      .expect(400);
    expect((response.body as { errors: { path: string }[] }).errors).toEqual([
      expect.objectContaining({ path: 'steps.4.runs.option_value_ids.1' }),
    ]);
    const missing = await tenant.owner.put(path, withPlating(ids, { when: 'not_chosen', option_value_ids: [foreign.raw] })).expect(400);
    expect((missing.body as { errors: { path: string }[] }).errors[0].path).toBe('steps.4.runs.option_value_ids.0');

    await tenant.owner.put(path, withPlating(ids, { when: 'chosen', option_value_ids: [finish.gold, finish.gold] })).expect(400);
    await tenant.owner.put(path, withPlating(ids, { when: 'chosen', option_value_ids: [] })).expect(400);
    await tenant.owner.put(path, withPlating(ids, { when: 'always', option_value_ids: [finish.gold] })).expect(400);
    expect((await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200)).body).toMatchObject({ current_version: null });
  });

  it('refuses steps that point at nothing, or at the wrong place', async () => {
    const tenant = await freshTenant();
    const other = await freshTenant();
    const ids = await setup(tenant);
    const otherIds = await setup(other);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;
    const steps = castSteps(ids).steps;
    const withStep = (index: number, change: object) => ({
      steps: steps.map((step, at) => (at === index ? { ...step, ...change } : step)),
    });

    // A rework target after the step itself.
    await tenant.owner.put(path, withStep(3, { rework_targets: ['final_qc'] })).expect(400);

    // A turned-off defect can't be added: a 400 on the field, not a 404.
    await tenant.owner.patch(`/workflow/defects/${ids.defects.crack}`, { active: false }).expect(200);
    const off = await tenant.owner.put(path, castSteps(ids)).expect(400);
    expect((off.body as { errors: { path: string }[] }).errors).toEqual([
      expect.objectContaining({ path: 'steps.2.defects.0.defect_id', message: "Casting can't take crack: it is turned off" }),
    ]);
    await tenant.owner.patch(`/workflow/defects/${ids.defects.crack}`, { active: true }).expect(200);

    for (const body of [
      withStep(0, { step_type_id: newId() }),
      withStep(0, { step_type_id: otherIds.types.printPattern }),
      withStep(2, { defects: [{ defect_id: otherIds.defects.crack, outcome: 'scrap' }] }),
      withStep(2, { sop_file_version_id: newId() }),
    ]) {
      const response = await tenant.owner.put(path, body);
      expect(response.status).toBe(404);
    }
    await tenant.owner.put(`/workflow/workflows/${otherIds.workflowId}/steps`, castSteps(ids)).expect(404);
    expect((await tenant.owner.get(`/workflow/workflows/${ids.workflowId}`).expect(200)).body).toMatchObject({
      current_version: null,
    });

    await tenant.owner.post('/workflow/workflows', { key: 'cast_rings', name: 'Again' }).expect(409);
    await tenant.owner.post('/workflow/workflows', { key: 'Cast Rings', name: 'Bad key' }).expect(400);
  });

  it('keeps a turned-off defect on the steps that had it, but refuses adding it to another', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;
    await tenant.owner.put(path, castSteps(ids)).expect(200);
    await tenant.owner.patch(`/workflow/defects/${ids.defects.crack}`, { active: false }).expect(200);

    // Another step renamed; casting still has crack.
    const steps = castSteps(ids).steps.map((step) => (step.key === 'plating' ? { ...step, name: 'Gold plating' } : step));
    const saved = await tenant.owner.put(path, { steps, based_on_version: 1 }).expect(200);
    expectDocumented(workflowVersionResponseSchema, saved.body);
    expect((saved.body as { number: number; steps: { key: string; defects: { key: string }[] }[] }).steps[2]).toMatchObject({
      key: 'casting',
      defects: [{ key: 'crack' }],
    });

    // Added to plating, which didn't have it.
    const withCrack = steps.map((step) =>
      step.key === 'plating' ? { ...step, defects: [{ defect_id: ids.defects.crack, outcome: 'scrap' }] } : step,
    );
    const refused = await tenant.owner.put(path, { steps: withCrack, based_on_version: 2 }).expect(400);
    expect((refused.body as { errors: { path: string }[] }).errors).toEqual([
      expect.objectContaining({ path: 'steps.4.defects.0.defect_id', message: "Gold plating can't take crack: it is turned off" }),
    ]);

    // Dropped from casting, it can't come back while it's off.
    const withoutCrack = steps.map((step) => (step.key === 'casting' ? { ...step, defects: [] } : step));
    await tenant.owner.put(path, { steps: withoutCrack, based_on_version: 2 }).expect(200);
    await tenant.owner.put(path, { steps, based_on_version: 3 }).expect(400);
  });

  it('says which steps a partner does, and at which step the partner is owed', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const path = `/workflow/workflows/${ids.workflowId}/steps`;
    const doneBy = (version: unknown) =>
      (version as { steps: { key: string; done_by: string }[] }).steps.map((step) => [step.key, step.done_by]);

    // Without `done_by`, as every workflow made before partners: every step is the partner's,
    // and the partner is owed at the last one.
    const plain = await tenant.owner.put(path, castSteps(ids)).expect(200);
    expectDocumented(workflowVersionResponseSchema, plain.body);
    expect(doneBy(plain.body).every(([, by]) => by === 'partner')).toBe(true);
    expect(plain.body).toMatchObject({ payout_step: 'packing' });

    // Packing done in-house: the partner is owed at final QC.
    const steps = castSteps(ids).steps;
    const inHouse = { steps: steps.map((step) => (step.key === 'packing' ? { ...step, done_by: 'workspace' } : step)) };
    const second = await tenant.owner.put(path, inHouse).expect(200);
    expectDocumented(workflowVersionResponseSchema, second.body);
    expect(doneBy(second.body).at(-1)).toEqual(['packing', 'workspace']);
    expect(second.body).toMatchObject({ number: 2, payout_step: 'final_qc' });

    // A payout step the workflow names is kept, also on the version read back.
    const third = await tenant.owner.put(path, { ...inHouse, payout_step: 'polishing' }).expect(200);
    expect(third.body).toMatchObject({ number: 3, payout_step: 'polishing' });
    const read = await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/3`).expect(200);
    expectDocumented(workflowVersionResponseSchema, read.body);
    expect(read.body).toMatchObject({ payout_step: 'polishing' });
    expect((await tenant.owner.get(`/workflow/workflows/${ids.workflowId}/versions/1`).expect(200)).body).toMatchObject({
      payout_step: 'packing',
    });

    // Never a step the workspace does, nor one the workflow doesn't have.
    await tenant.owner.put(path, { ...inHouse, payout_step: 'packing' }).expect(400);
    await tenant.owner.put(path, { ...inHouse, payout_step: 'engraving' }).expect(400);

    // Sent again without `done_by`, packing stays in-house; and a payout step there is still refused.
    const resent = await tenant.owner.put(path, castSteps(ids)).expect(200);
    expect(doneBy(resent.body).at(-1)).toEqual(['packing', 'workspace']);
    expect(doneBy(resent.body).slice(0, -1).every(([, by]) => by === 'partner')).toBe(true);
    expect(resent.body).toMatchObject({ payout_step: 'final_qc' });
    const refused = await tenant.owner.put(path, { ...castSteps(ids), payout_step: 'packing' }).expect(400);
    expect((refused.body as { errors: { path: string }[] }).errors[0].path).toBe('payout_step');
  });

  it("assigns a workflow to a category, and lets a product use its own", async () => {
    const tenant = await freshTenant();
    const other = await freshTenant();
    const ids = await setup(tenant);
    const otherIds = await setup(other);
    const special = id(await tenant.owner.post('/workflow/workflows', { key: 'special', name: 'Special rings' }).expect(201));
    const productPath = `/workflow/products/${ids.productId}/workflow`;

    const none = await tenant.owner.get(productPath).expect(200);
    expectDocumented(productWorkflowResponseSchema, none.body);
    expect(none.body).toEqual({ product_id: ids.productId, workflow: null, own: false });

    await tenant.owner.put(`/workflow/categories/${ids.categoryId}/workflow`, { workflow_id: ids.workflowId }).expect(200);
    expect((await tenant.owner.get(productPath).expect(200)).body).toMatchObject({
      workflow: { id: ids.workflowId, key: 'cast_rings' },
      own: false,
    });

    const own = await tenant.owner.put(productPath, { workflow_id: special }).expect(200);
    expectDocumented(productWorkflowResponseSchema, own.body);
    expect(own.body).toMatchObject({ workflow: { id: special, key: 'special' }, own: true });

    await tenant.owner.delete(productPath).expect(204);
    expect((await tenant.owner.get(productPath).expect(200)).body).toMatchObject({ workflow: { id: ids.workflowId }, own: false });

    await tenant.owner.put(productPath, { workflow_id: otherIds.workflowId }).expect(404);
    await tenant.owner.put(`/workflow/products/${otherIds.productId}/workflow`, { workflow_id: special }).expect(404);
    await tenant.owner.put(`/workflow/categories/${otherIds.categoryId}/workflow`, { workflow_id: special }).expect(404);
  });

  it('keeps workflow setup to staff who may change it', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);

    await tenant.member.get(`/workflow/workflows/${ids.workflowId}`).expect(200);
    await tenant.member.post('/workflow/workflows', { key: 'other', name: 'Other' }).expect(403);
    await tenant.member.put(`/workflow/workflows/${ids.workflowId}/steps`, castSteps(ids)).expect(403);
    await tenant.member.put(`/workflow/categories/${ids.categoryId}/workflow`, { workflow_id: ids.workflowId }).expect(403);
    await tenant.customer.get('/workflow/workflows').expect(403);
  });
});
