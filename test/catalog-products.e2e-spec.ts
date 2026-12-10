import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { pageSchema } from '../src/common/pagination/page';
import { newId } from '../src/common/ids/uuid';
import { PrismaService } from '../src/database/prisma.service';
import { fileMeasureMissingResponseSchema, fileNotMeasuredResponseSchema } from '../src/modules/catalog/conflict-response';
import { categoryResponseSchema, productResponseSchema } from '../src/modules/catalog/product-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';
import { measuredDesign } from './catalog-fixtures';

interface Product {
  id: string;
  options: { group_id: string; required: boolean; default_value_id: string | null; value_ids: string[] }[];
  design_file: { file_id: string; version_id: string } | null;
  customer_id: string | null;
}

describe('catalog: categories and products', () => {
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
      ownerId: owner.id,
      owner: as((await tokens.issueForUser(tenant.id, owner.id)).accessToken),
      member: as((await tokens.issueForUser(tenant.id, member.id)).accessToken),
    };
  }
  type Tenant = Awaited<ReturnType<typeof freshTenant>>;

  /** A category, a material and a finish group with three values. */
  async function setup(tenant: Tenant) {
    const category = (
      await tenant.owner
        .post('/catalog/categories', { key: 'cast_metal', name: 'Cast metal parts', required_measures: ['volume', 'bounding_box_x'] })
        .expect(201)
    ).body as { id: string };
    const group = (await tenant.owner.post('/catalog/option-groups', { key: 'finish', name: 'Finish' }).expect(201)).body as {
      id: string;
    };
    const value = async (key: string) =>
      ((await tenant.owner.post(`/catalog/option-groups/${group.id}/values`, { key, name: key }).expect(201)).body as {
        id: string;
      }).id;
    return { categoryId: category.id, groupId: group.id, raw: await value('raw'), polished: await value('polished') };
  }

  const customCastPart = (categoryId: string) => ({
    category_id: categoryId,
    key: 'custom_cast_part',
    name: 'Custom cast part',
    kind: 'custom',
    sizing: { mode: 'range', min: '0.5', max: '2' },
  });
  const ringModel = (categoryId: string) => ({
    category_id: categoryId,
    key: 'ring_model_12',
    name: 'Ring model 12',
    kind: 'ready_made',
    sizing: {
      mode: 'named',
      sizes: [
        { key: 'S', name: 'Small', scale: '0.9' },
        { key: 'M', name: 'Medium', scale: '1' },
        { key: 'L', name: 'Large', scale: '1.1' },
      ],
    },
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

  it('creates categories and both kinds of product, and lists them', async () => {
    const tenant = await freshTenant();
    const { categoryId } = await setup(tenant);

    const categories = await tenant.member.get('/catalog/categories').expect(200);
    expect((categories.body as { data: unknown[] }).data).toHaveLength(1);
    expectDocumented(categoryResponseSchema, (categories.body as { data: unknown[] }).data[0]);

    const custom = await tenant.owner.post('/catalog/products', customCastPart(categoryId)).expect(201);
    expectDocumented(productResponseSchema, custom.body);
    // New products are hidden from customers and shared, until staff say otherwise.
    expect(custom.body).toMatchObject({
      kind: 'custom',
      sizing: { mode: 'range', min: '0.5', max: '2' },
      design_file: null,
      published: false,
      customer_id: null,
    });
    await tenant.owner.post('/catalog/products', ringModel(categoryId)).expect(201);

    const listed = await tenant.member.get('/catalog/products').expect(200);
    expectDocumented(pageSchema(productResponseSchema), listed.body);
    expect((listed.body as { data: unknown[] }).data).toHaveLength(2);

    const renamed = await tenant.owner.patch(`/catalog/products/${(custom.body as Product).id}`, { name: 'Cast part' }).expect(200);
    expect(renamed.body).toMatchObject({ name: 'Cast part' });
  });

  it('answers active and no status on a product', async () => {
    const tenant = await freshTenant();
    const { categoryId } = await setup(tenant);

    const created = await tenant.owner.post('/catalog/products', customCastPart(categoryId)).expect(201);
    const body = created.body as Record<string, unknown>;
    expect(body.active).toBe(true);
    expect(body).not.toHaveProperty('status');
  });

  it('refuses bad categories, products and sizing', async () => {
    const tenant = await freshTenant();
    const { categoryId } = await setup(tenant);

    await tenant.owner.post('/catalog/categories', { key: 'x', name: 'x', required_measures: ['weight'] }).expect(400);
    await tenant.owner.post('/catalog/categories', { key: 'cast_metal', name: 'Again', required_measures: [] }).expect(409);

    const bad = [
      { ...customCastPart(categoryId), kind: 'bundle' },
      { ...customCastPart(categoryId), sizing: { mode: 'range', min: '2', max: '0.5' } },
      { ...customCastPart(categoryId), sizing: { mode: 'range', min: '0', max: '2' } },
      { ...customCastPart(categoryId), sizing: { mode: 'range', min: '1e1', max: '2' } },
      { ...customCastPart(categoryId), sizing: { mode: 'named', sizes: [] } },
      { ...customCastPart(categoryId), sizing: { mode: 'named', sizes: [{ key: 'S', name: 'Small', scale: '1' }, { key: 'S', name: 'Big', scale: '2' }] } },
      // A size without a name, a name over 40 characters, and the same name twice in another case.
      { ...customCastPart(categoryId), sizing: { mode: 'named', sizes: [{ key: 'S', scale: '1' }] } },
      { ...customCastPart(categoryId), sizing: { mode: 'named', sizes: [{ key: 'S', name: 'x'.repeat(41), scale: '1' }] } },
      { ...customCastPart(categoryId), sizing: { mode: 'named', sizes: [{ key: 'S', name: 'Ring 52', scale: '1' }, { key: 'M', name: 'ring 52', scale: '2' }] } },
    ];
    for (const body of bad) {
      const response = await tenant.owner.post('/catalog/products', body);
      expect({ body, status: response.status }).toEqual({ body, status: 400 });
    }
    await tenant.owner.post('/catalog/products', { ...customCastPart(categoryId), category_id: newId() }).expect(404);
    await tenant.owner.post('/catalog/products', customCastPart(categoryId)).expect(201);
    await tenant.owner.post('/catalog/products', customCastPart(categoryId)).expect(409);
    await tenant.member.post('/catalog/products', { ...customCastPart(categoryId), key: 'other' }).expect(403);
  });

  it('sets the options a product offers, with defaults', async () => {
    const tenant = await freshTenant();
    const ids = await setup(tenant);
    const product = (await tenant.owner.post('/catalog/products', customCastPart(ids.categoryId)).expect(201)).body as Product;

    const set = await tenant.owner
      .put(`/catalog/products/${product.id}/options`, {
        groups: [{ group_id: ids.groupId, required: true, default_value_id: ids.raw, value_ids: [ids.raw, ids.polished] }],
      })
      .expect(200);
    expectDocumented(productResponseSchema, set.body);
    expect((set.body as Product).options).toEqual([
      expect.objectContaining({ group_id: ids.groupId, required: true, default_value_id: ids.raw }),
    ]);
    expect([...(set.body as Product).options[0].value_ids].sort()).toEqual([ids.raw, ids.polished].sort());

    // A default the product does not offer, and a value from another group, are refused.
    await tenant.owner
      .put(`/catalog/products/${product.id}/options`, {
        groups: [{ group_id: ids.groupId, required: true, default_value_id: ids.polished, value_ids: [ids.raw] }],
      })
      .expect(400);
    const other = (await tenant.owner.post('/catalog/option-groups', { key: 'material', name: 'Material' }).expect(201)).body as {
      id: string;
    };
    await tenant.owner
      .put(`/catalog/products/${product.id}/options`, { groups: [{ group_id: other.id, required: false, value_ids: [ids.raw] }] })
      .expect(400);

    // Replacing with nothing clears the options.
    const cleared = await tenant.owner.put(`/catalog/products/${product.id}/options`, { groups: [] }).expect(200);
    expect((cleared.body as Product).options).toEqual([]);
  });

  it('attaches a measured design file to a ready-made product only', async () => {
    const tenant = await freshTenant();
    const { categoryId } = await setup(tenant);
    const ring = (await tenant.owner.post('/catalog/products', ringModel(categoryId)).expect(201)).body as Product;
    const custom = (await tenant.owner.post('/catalog/products', customCastPart(categoryId)).expect(201)).body as Product;
    const attach = (productId: string, versionId: string) =>
      tenant.owner.put(`/catalog/products/${productId}/design-file`, { file_version_id: versionId });

    const pending = await measuredDesign(prisma, tenant.id, tenant.ownerId, { status: 'uploaded', measures: [] });
    const unmeasured = await attach(ring.id, pending.versionId).expect(409);
    expectDocumented(fileNotMeasuredResponseSchema, unmeasured.body);
    expect(unmeasured.body).toMatchObject({ code: 'file_not_measured', file_status: 'uploaded' });

    const noVolume = await measuredDesign(prisma, tenant.id, tenant.ownerId, { measures: [['bounding_box_x', '10', 'mm']] });
    const refused = await attach(ring.id, noVolume.versionId).expect(409);
    expectDocumented(fileMeasureMissingResponseSchema, refused.body);
    expect(refused.body).toMatchObject({ code: 'file_measure_missing', measures: ['volume'], category: { id: categoryId, name: 'Cast metal parts' } });

    // A file that isn't a design: a workflow's document.
    const workflow = ((await tenant.owner.post('/workflow/workflows', { key: 'casting', name: 'Casting' }).expect(201)).body as { id: string }).id;
    const document = await measuredDesign(prisma, tenant.id, tenant.ownerId, { workflowId: workflow });
    expect((await attach(ring.id, document.versionId).expect(409)).body).toMatchObject({ code: 'file_not_design' });

    const good = await measuredDesign(prisma, tenant.id, tenant.ownerId);
    expect((await attach(custom.id, good.versionId).expect(409)).body).toMatchObject({ code: 'product_not_ready_made' });
    const attached = await attach(ring.id, good.versionId).expect(200);
    expectDocumented(productResponseSchema, attached.body);
    expect((attached.body as Product).design_file).toEqual({ file_id: good.fileId, version_id: good.versionId });
  });

  it("refuses moving a ready-made product to a category its design file can't serve", async () => {
    const tenant = await freshTenant();
    const { categoryId } = await setup(tenant);
    const ring = (await tenant.owner.post('/catalog/products', ringModel(categoryId)).expect(201)).body as Product;
    await tenant.owner.put(`/catalog/products/${ring.id}/design-file`, { file_version_id: (await measuredDesign(prisma, tenant.id, tenant.ownerId)).versionId }).expect(200);
    const printed = (
      await tenant.owner.post('/catalog/categories', { key: 'printed', name: 'Printed parts', required_measures: ['volume', 'page_count'] }).expect(201)
    ).body as { id: string };

    const refused = await tenant.owner.patch(`/catalog/products/${ring.id}`, { category_id: printed.id }).expect(409);
    expectDocumented(fileMeasureMissingResponseSchema, refused.body);
    expect(refused.body).toMatchObject({ code: 'file_measure_missing', measures: ['page_count'], category: { id: printed.id, name: 'Printed parts' } });
  });

  it('keeps every reference inside the tenant', async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const idsA = await setup(a);
    const idsB = await setup(b);
    const ringA = (await a.owner.post('/catalog/products', ringModel(idsA.categoryId)).expect(201)).body as Product;
    const versionB = await measuredDesign(prisma, b.id, b.ownerId);

    await a.owner.post('/catalog/products', customCastPart(idsB.categoryId)).expect(404);
    await a.owner.put(`/catalog/products/${ringA.id}/design-file`, { file_version_id: versionB.versionId }).expect(404);
    await a.owner
      .put(`/catalog/products/${ringA.id}/options`, { groups: [{ group_id: idsB.groupId, required: false, value_ids: [idsB.raw] }] })
      .expect(404);
    await b.owner.get(`/catalog/products/${ringA.id}`).expect(404);
  });

  it('publishes a product to customers, and makes one private to a customer of the workspace only', async () => {
    const a = await freshTenant();
    const b = await freshTenant();
    const { categoryId } = await setup(a);
    const customerOf = async (tenant: Tenant, name: string) =>
      ((await tenant.owner.post('/customers', { name }).expect(201)).body as { id: string }).id;
    const luna = await customerOf(a, 'Luna Jewels');
    const foreign = await customerOf(b, 'Mira Studio');

    const created = await a.owner
      .post('/catalog/products', { ...customCastPart(categoryId), key: 'luna_signet', published: true, customer_id: luna })
      .expect(201);
    expectDocumented(productResponseSchema, created.body);
    expect(created.body).toMatchObject({ published: true, customer_id: luna });
    const id = (created.body as Product).id;

    const shared = await a.owner.patch(`/catalog/products/${id}`, { published: false, customer_id: null }).expect(200);
    expect(shared.body).toMatchObject({ published: false, customer_id: null });

    // Another workspace's customer, or none at all, is not found.
    await a.owner.post('/catalog/products', { ...customCastPart(categoryId), key: 'x', customer_id: foreign }).expect(404);
    await a.owner.patch(`/catalog/products/${id}`, { customer_id: foreign }).expect(404);
    await a.owner.patch(`/catalog/products/${id}`, { customer_id: newId() }).expect(404);
    await a.owner.patch(`/catalog/products/${id}`, { published: 'yes' }).expect(400);

    // The list narrows to what a customer can see; another workspace's customer is not found.
    await a.owner.patch(`/catalog/products/${id}`, { published: true, customer_id: luna }).expect(200);
    const visible = await a.owner.get(`/catalog/products?customer_id=${luna}`).expect(200);
    expectDocumented(pageSchema(productResponseSchema), visible.body);
    expect((visible.body as { data: Product[] }).data.map((product) => product.id)).toEqual([id]);
    await a.owner.get(`/catalog/products?customer_id=${foreign}`).expect(404);
    await a.owner.get('/catalog/products?customer_id=nope').expect(400);
  });

  it("keeps a customer's design file on that customer's own products", async () => {
    const tenant = await freshTenant();
    const { categoryId } = await setup(tenant);
    const customer = async (name: string) => ((await tenant.owner.post('/customers', { name }).expect(201)).body as { id: string }).id;
    const luna = await customer('Luna Jewels');
    const sol = await customer('Sol Rings');
    // Names of their own, so moving one into another customer's scope never meets a `name_taken`.
    const ring = async (key: string, name: string, customerId?: string) =>
      ((await tenant.owner.post('/catalog/products', { ...ringModel(categoryId), key, name, customer_id: customerId }).expect(201)).body as Product).id;
    const shared = await ring('shared_ring', 'Shared ring');
    const solsRing = await ring('sol_ring', "Sol's ring", sol);
    const lunasRing = await ring('luna_ring', "Luna's ring", luna);
    const lunasFile = await measuredDesign(prisma, tenant.id, tenant.ownerId, { customerId: luna });
    const unowned = await measuredDesign(prisma, tenant.id, tenant.ownerId);
    const pin = (productId: string, versionId: string) =>
      tenant.owner.put(`/catalog/products/${productId}/design-file`, { file_version_id: versionId });

    // Pinned, it would reach every order line of the product, so only on Luna's own.
    const onShared = await pin(shared, lunasFile.versionId).expect(409);
    expect(onShared.body).toMatchObject({
      code: 'file_other_customer',
      detail: "A customer's design file can only be pinned on that customer's own product",
    });
    await pin(solsRing, lunasFile.versionId).expect(409);
    await pin(lunasRing, lunasFile.versionId).expect(200);

    // Nor does Luna's product take its file to Sol or to everyone.
    const moved = await tenant.owner.patch(`/catalog/products/${lunasRing}`, { customer_id: sol }).expect(409);
    expect((moved.body as { code: string }).code).toBe('file_other_customer');
    expect((moved.body as { detail: string }).detail).toMatch(/customer's own design file/);
    await tenant.owner.patch(`/catalog/products/${lunasRing}`, { customer_id: null }).expect(409);
    expect(((await tenant.owner.get(`/catalog/products/${lunasRing}`).expect(200)).body as Product).customer_id).toBe(luna);

    // A file that is no customer's moves freely.
    await pin(lunasRing, unowned.versionId).expect(200);
    await tenant.owner.patch(`/catalog/products/${lunasRing}`, { customer_id: sol }).expect(200);
    await pin(shared, unowned.versionId).expect(200);
  });
});
