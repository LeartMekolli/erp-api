import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import { ChatAccess } from '../src/modules/chat/chat-access';
import type { ChatViewer } from '../src/modules/chat/chat-viewer';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import type { TenantPermission } from '../src/modules/identity/permissions';
import { createTestUser, deleteTestTenants } from './factories';
import { orderWorkspace } from './order-fixtures';
import type { Order, OrderWorkspace } from './order-fixtures';

/** Who reads and writes each chat conversation, decided by the order, the partner's jobs and the customer. */
describe('chat: access', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  let access: ChatAccess;
  const createdTenants: string[] = [];
  const runMetal = `testmetal_${randomBytes(4).toString('hex')}`;

  const http = () => request(app.getHttpServer());
  const as = (token: string) => ({
    post: (path: string, body: object = {}) => http().post(path).set('Authorization', `Bearer ${token}`).send(body),
    put: (path: string, body: object) => http().put(path).set('Authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body),
    get: (path: string) => http().get(path).set('Authorization', `Bearer ${token}`),
  });

  const workspace = () => orderWorkspace(prisma, tokens, as, { runMetal, createdTenants });

  const staffViewer = (w: OrderWorkspace, userId: string, permissions: TenantPermission[]): ChatViewer => ({
    kind: 'staff',
    tenantId: w.id,
    userId,
    permissions: new Set(permissions),
  });
  const personOf = async (w: OrderWorkspace, organisationType: 'partner' | 'customer', organisationId: string) =>
    (
      await prisma.inTenant(w.id, (tx) =>
        tx.organisationMembership.findFirstOrThrow({ where: { organisationType, organisationId }, select: { userId: true } }),
      )
    ).userId;
  const partnerViewer = async (w: OrderWorkspace, partnerId: string): Promise<ChatViewer> => ({
    kind: 'partner',
    tenantId: w.id,
    userId: await personOf(w, 'partner', partnerId),
    partnerId,
  });
  const customerViewer = async (w: OrderWorkspace): Promise<ChatViewer> => ({
    kind: 'customer',
    tenantId: w.id,
    userId: await personOf(w, 'customer', w.luna),
    customerId: w.luna,
  });

  /** The kinds of an order's conversations the viewer can read now, with the partner each is tied to. */
  const readable = (w: OrderWorkspace, viewer: ChatViewer, orderId: string) =>
    prisma.inTenant(w.id, async (tx) => {
      const where = await access.readableWhere(tx, viewer);
      const rooms = await tx.chatConversation.findMany({ where: { AND: [{ orderId }, where] }, orderBy: [{ kind: 'asc' }, { partnerId: 'asc' }] });
      return rooms.map((room) => (room.partnerId ? `${room.kind}:${room.partnerId}` : room.kind));
    });
  const roomOf = (w: OrderWorkspace, orderId: string, kind: string, partnerId?: string) =>
    prisma.inTenant(w.id, (tx) => tx.chatConversation.findFirstOrThrow({ where: { orderId, kind, ...(partnerId ? { partnerId } : {}) } }));
  const writable = (w: OrderWorkspace, viewer: ChatViewer, conversationId: string) =>
    prisma.inTenant(w.id, (tx) => access.requireWritable(tx, viewer, conversationId));

  /** A staff member with only `permissions`, through a role of its own. */
  const staffHolding = async (w: OrderWorkspace, permissions: string[]) => {
    const user = await createTestUser(prisma, w.id, { roles: [] });
    await prisma.inTenant(w.id, async (tx) => {
      const role = await tx.role.create({ data: { name: `only ${permissions.join(' ')}`, isSystem: false } });
      await tx.rolePermission.createMany({ data: permissions.map((permission) => ({ roleId: role.id, permission })) });
      await tx.userRole.create({ data: { userId: user.id, roleId: role.id } });
    });
    return user.id;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    prisma = moduleRef.get(PrismaService);
    tokens = moduleRef.get(AccessTokenService);
    access = moduleRef.get(ChatAccess);
  });

  afterAll(async () => {
    await deleteTestTenants(prisma, createdTenants);
    await app.close();
  });

  it('staff with order.read read all three kinds, and staff without it read none', async () => {
    const w = await workspace();
    const order = await w.placed();

    expect(await readable(w, staffViewer(w, w.ownerId, ['order.read']), order.id)).toEqual([
      'order_customer',
      `order_partner:${w.castco.id}`,
      'order_team',
    ]);
    const without = await staffHolding(w, ['partner.read']);
    expect(await readable(w, staffViewer(w, without, ['partner.read']), order.id)).toEqual([]);
  });

  it('a partner reads only its own conversation, and only once it has accepted a job', async () => {
    const w = await workspace();
    const order = await w.placed();
    // MetalWorks holds no job of this order.
    expect(await readable(w, await partnerViewer(w, w.castco.id), order.id)).toEqual([`order_partner:${w.castco.id}`]);
    expect(await readable(w, await partnerViewer(w, w.metalworks.id), order.id)).toEqual([]);
  });

  it('a partner whose offer is not accepted reads nothing', async () => {
    const w = await workspace();
    const order = await w.placed({ unpaid: true });
    await w.pay(order);
    await w.staff.post(`/partners/jobs/${order.lines[0].group_id}/offer`, { partner_id: w.metalworks.id }).expect(201);
    expect(await readable(w, await partnerViewer(w, w.metalworks.id), order.id)).toEqual([]);
  });

  it('after a reassignment the first partner still reads but can no longer write, and the new one writes', async () => {
    const w = await workspace();
    const order = await w.placed();
    const castco = await partnerViewer(w, w.castco.id);
    const castcoRoom = await roomOf(w, order.id, 'order_partner', w.castco.id);
    await expect(writable(w, castco, castcoRoom.id)).resolves.toMatchObject({ id: castcoRoom.id });

    await w.staff.post(`/partners/jobs/${order.lines[0].group_id}/reassign`, { partner_id: w.metalworks.id }).expect(201);

    expect(await readable(w, castco, order.id)).toEqual([`order_partner:${w.castco.id}`]);
    await expect(writable(w, castco, castcoRoom.id)).rejects.toMatchObject({ status: 409, response: { code: 'conversation_read_only' } });
    await prisma.inTenant(w.id, async (tx) => {
      const state = await access.writeState(tx, castco, castcoRoom);
      expect(state).toEqual({ read_only: true, reason: 'job_ended' });
    });

    const metalworks = await partnerViewer(w, w.metalworks.id);
    const metalworksRoom = await roomOf(w, order.id, 'order_partner', w.metalworks.id);
    await expect(writable(w, metalworks, metalworksRoom.id)).resolves.toMatchObject({ id: metalworksRoom.id });
    // A conversation of another partner is a 404, not a 409.
    await expect(writable(w, metalworks, castcoRoom.id)).rejects.toMatchObject({ status: 404 });
  });

  it('a partner whose accepted job was cancelled or withdrawn keeps reading but cannot write; a never-held withdrawn offer reads nothing', async () => {
    const w = await workspace();
    const order = await w.placed();
    const castco = await partnerViewer(w, w.castco.id);
    const room = await roomOf(w, order.id, 'order_partner', w.castco.id);
    const setAssignment = (data: { status?: string; respondedAt?: Date | null }) =>
      prisma.inTenant(w.id, (tx) => tx.jobAssignment.updateMany({ where: { partnerId: w.castco.id, groupId: order.lines[0].group_id }, data }));

    // Cancelled with its order line: held once.
    await setAssignment({ status: 'cancelled' });
    expect(await readable(w, castco, order.id)).toEqual([`order_partner:${w.castco.id}`]);
    await expect(writable(w, castco, room.id)).rejects.toMatchObject({ status: 409, response: { code: 'conversation_read_only', reason: 'job_ended' } });

    // Withdrawn from an accepted offer (it was answered, so it has `respondedAt`): held once.
    await setAssignment({ status: 'withdrawn' });
    expect(await readable(w, castco, order.id)).toEqual([`order_partner:${w.castco.id}`]);

    // Withdrawn while still an unanswered offer: never held.
    await setAssignment({ status: 'withdrawn', respondedAt: null });
    expect(await readable(w, castco, order.id)).toEqual([]);
  });

  it("a customer's buyer reads only the customer conversation, and nothing once the customer is disabled", async () => {
    const w = await workspace();
    const order = await w.placed();
    const buyer = await customerViewer(w);
    expect(await readable(w, buyer, order.id)).toEqual(['order_customer']);

    await prisma.inTenant(w.id, (tx) => tx.customer.update({ where: { id: w.luna }, data: { status: 'disabled' } }));
    expect(await readable(w, buyer, order.id)).toEqual([]);
  });

  it('a buyer who is no longer a member of the customer reads nothing', async () => {
    const w = await workspace();
    const order = await w.placed();
    const buyer = await customerViewer(w);
    await prisma.inTenant(w.id, (tx) => tx.organisationMembership.deleteMany({ where: { userId: buyer.userId } }));
    expect(await readable(w, buyer, order.id)).toEqual([]);
  });

  it('readers of the partner conversation are staff with order.read and its partner people, never the buyer', async () => {
    const w = await workspace();
    const order = await w.placed();
    const room = await roomOf(w, order.id, 'order_partner', w.castco.id);
    const without = await staffHolding(w, ['partner.read']);
    const castcoPerson = await personOf(w, 'partner', w.castco.id);
    const metalworksPerson = await personOf(w, 'partner', w.metalworks.id);
    const buyer = await personOf(w, 'customer', w.luna);

    const { staff, outsiders } = await prisma.inTenant(w.id, (tx) => access.readers(tx, room.id));
    expect(staff).toContain(w.ownerId);
    expect(staff).not.toContain(without);
    expect(outsiders).toEqual([{ userId: castcoPerson, kind: 'partner' }]);
    expect(outsiders.map((reader) => reader.userId)).not.toContain(metalworksPerson);
    expect(outsiders.map((reader) => reader.userId)).not.toContain(buyer);
  });

  it('listedWhere leaves an order conversation out until the staff member follows it', async () => {
    const w = await workspace();
    const order = await w.placed();
    const viewer = staffViewer(w, w.ownerId, ['order.read']);
    const listed = () =>
      prisma.inTenant(w.id, async (tx) => {
        const where = await access.listedWhere(tx, viewer);
        return (await tx.chatConversation.findMany({ where: { AND: [{ orderId: order.id }, where] } })).map((room) => room.kind);
      });

    expect(await listed()).toEqual([]);

    const team = await roomOf(w, order.id, 'order_team');
    await prisma.inTenant(w.id, (tx) =>
      tx.chatUserState.create({ data: { conversationId: team.id, userId: w.ownerId, following: true, followReason: 'manual' } }),
    );
    expect(await listed()).toEqual(['order_team']);
  });

  it("a partner person's contacts are empty until a staff member writes in their conversation", async () => {
    const w = await workspace();
    const order = await w.placed();
    const viewer = await partnerViewer(w, w.castco.id);
    const contacts = () => prisma.inTenant(w.id, (tx) => access.contacts(tx, viewer));

    expect(await contacts()).toEqual([]);

    const room = await roomOf(w, order.id, 'order_partner', w.castco.id);
    await prisma.inTenant(w.id, (tx) =>
      tx.chatMessage.create({ data: { conversationId: room.id, kind: 'user', authorUserId: w.ownerId, body: 'Hello' } }),
    );
    expect(await contacts()).toEqual([w.ownerId]);

    // Customers have no contacts.
    expect(await prisma.inTenant(w.id, async (tx) => access.contacts(tx, await customerViewer(w)))).toEqual([]);
  });

  it('a group member who left still reads it up to when they left, and cannot write', async () => {
    const w = await workspace();
    const other = await createTestUser(prisma, w.id, { roles: [] });
    const viewer = staffViewer(w, other.id, []);
    const left = new Date('2026-12-01T10:00:00Z');
    const group = await prisma.inTenant(w.id, async (tx) => {
      const created = await tx.chatConversation.create({ data: { kind: 'group', title: 'Ops', createdByUserId: w.ownerId } });
      await tx.chatMember.createMany({
        data: [
          { conversationId: created.id, userId: w.ownerId },
          { conversationId: created.id, userId: other.id, leftAt: left },
        ],
      });
      return created;
    });

    await prisma.inTenant(w.id, async (tx) => {
      expect((await access.requireReadable(tx, viewer, group.id)).id).toBe(group.id);
      expect(await access.historyCutoff(tx, viewer, group.id)).toEqual(left);
      expect(await access.historyCutoff(tx, staffViewer(w, w.ownerId, []), group.id)).toBeNull();
      expect(await access.writeState(tx, viewer, group)).toEqual({ read_only: true, reason: 'left_group' });
      expect(await access.writeState(tx, staffViewer(w, w.ownerId, []), group)).toEqual({ read_only: false, reason: null });
    });
    await expect(writable(w, viewer, group.id)).rejects.toMatchObject({ status: 409, response: { code: 'conversation_read_only' } });
  });

  it('a direct conversation is read-only once the other person is inactive', async () => {
    const w = await workspace();
    const other = await createTestUser(prisma, w.id, { roles: [] });
    const viewer = staffViewer(w, w.ownerId, []);
    const direct = await prisma.inTenant(w.id, async (tx) => {
      const created = await tx.chatConversation.create({
        data: { kind: 'direct', directKey: [w.ownerId, other.id].sort().join(':'), createdByUserId: w.ownerId },
      });
      await tx.chatMember.createMany({
        data: [
          { conversationId: created.id, userId: w.ownerId },
          { conversationId: created.id, userId: other.id },
        ],
      });
      return created;
    });
    await expect(writable(w, viewer, direct.id)).resolves.toMatchObject({ id: direct.id });

    await prisma.inTenant(w.id, (tx) => tx.user.update({ where: { id: other.id }, data: { status: 'disabled' } }));
    await prisma.inTenant(w.id, async (tx) => {
      expect(await access.writeState(tx, viewer, direct)).toEqual({ read_only: true, reason: 'person_inactive' });
    });
    await expect(writable(w, viewer, direct.id)).rejects.toMatchObject({ status: 409 });
  });

  it('a closed group is read-only for its members', async () => {
    const w = await workspace();
    const viewer = staffViewer(w, w.ownerId, []);
    const group = await prisma.inTenant(w.id, async (tx) => {
      const created = await tx.chatConversation.create({ data: { kind: 'group', title: 'Done', createdByUserId: w.ownerId, closedAt: new Date() } });
      await tx.chatMember.create({ data: { conversationId: created.id, userId: w.ownerId } });
      return created;
    });
    await prisma.inTenant(w.id, async (tx) => {
      expect(await access.writeState(tx, viewer, group)).toEqual({ read_only: true, reason: 'group_closed' });
    });
  });

  it('a conversation the caller cannot read is a 404', async () => {
    const w = await workspace();
    const order: Order = await w.placed();
    const team = await roomOf(w, order.id, 'order_team');
    await expect(
      prisma.inTenant(w.id, async (tx) => access.requireReadable(tx, await customerViewer(w), team.id)),
    ).rejects.toMatchObject({ status: 404 });
  });
});
