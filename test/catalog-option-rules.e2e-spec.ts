import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PrismaService } from '../src/database/prisma.service';
import {
  optionGroupInUseResponseSchema,
  optionValueInUseResponseSchema,
  ruleTakenResponseSchema,
  ruleTargetsRetiredResponseSchema,
} from '../src/modules/catalog/conflict-response';
import { optionRuleResponseSchema } from '../src/modules/catalog/option-response';
import { AccessTokenService } from '../src/modules/identity/access-token.service';
import { expectDocumented } from './documented';
import { createTestTenant, createTestUser, deleteTestTenants } from './factories';

interface Item {
  id: string;
  name: string;
}
interface Ref {
  id: string;
  name: string;
  active: boolean;
}
interface Rule {
  id: string;
  value: Ref;
  targets: Ref[];
  target_value_ids: string[];
}

describe('catalog: option rules stay consistent with retiring', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: AccessTokenService;
  const createdTenants: string[] = [];

  const http = () => request(app.getHttpServer());

  /** A workspace with a Metal group (Gold) and a Finish group (Polished, Raw). */
  async function freshTenant() {
    const tenant = await createTestTenant(prisma);
    createdTenants.push(tenant.id);
    const owner = await createTestUser(prisma, tenant.id, { roles: ['owner'] });
    const token = (await tokens.issueForUser(tenant.id, owner.id)).accessToken;
    const post = (path: string, body: object) => http().post(path).set('Authorization', `Bearer ${token}`).send(body);
    const patch = (path: string, body: object) => http().patch(path).set('Authorization', `Bearer ${token}`).send(body);
    const get = (path: string) => http().get(path).set('Authorization', `Bearer ${token}`);
    const del = (path: string) => http().delete(path).set('Authorization', `Bearer ${token}`);
    const create = async (path: string, body: object): Promise<Item> => (await post(path, body).expect(201)).body as Item;
    const group = (name: string) => create('/catalog/option-groups', { name });
    const value = (groupId: string, name: string) => create(`/catalog/option-groups/${groupId}/values`, { name });
    const rule = (kind: 'requires' | 'excludes', valueId: string, targetIds: string[]) =>
      post('/catalog/option-rules', { kind, value_id: valueId, target_value_ids: targetIds });
    const retireValue = (id: string, active = false) => patch(`/catalog/option-values/${id}`, { active });
    const retireGroup = (id: string, active = false) => patch(`/catalog/option-groups/${id}`, { active });

    const metal = await group('Metal');
    const finish = await group('Finish');
    const gold = await value(metal.id, 'Gold');
    const polished = await value(finish.id, 'Polished');
    const raw = await value(finish.id, 'Raw');
    return { tenantId: tenant.id, get, patch, del, group, value, rule, retireValue, retireGroup, metal, finish, gold, polished, raw };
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

  it("names each rule's values and marks a retired target", async () => {
    const { get, rule, retireValue, gold, polished, raw } = await freshTenant();
    const created = await rule('requires', gold.id, [polished.id, raw.id]).expect(201);
    expectDocumented(optionRuleResponseSchema, created.body);
    expect((created.body as Rule).targets[0].name).toBe('Polished');

    // Polished stays live, so Raw may go.
    await retireValue(raw.id).expect(200);

    const listed = await get('/catalog/option-rules').expect(200);
    expectDocumented(z.strictObject({ data: z.array(optionRuleResponseSchema) }), listed.body);
    const [only] = (listed.body as { data: Rule[] }).data;
    expect(only.value).toEqual({ id: gold.id, name: 'Gold', active: true });
    expect(only.targets).toEqual([
      { id: polished.id, name: 'Polished', active: true },
      { id: raw.id, name: 'Raw', active: false },
    ]);
  });

  it('refuses a rule on or towards a retired value', async () => {
    const { group, value, rule, retireValue, retireGroup, gold, polished, raw } = await freshTenant();
    await retireValue(raw.id).expect(200);

    const bySource = await rule('requires', raw.id, [gold.id]).expect(409);
    expect(bySource.body).toMatchObject({ code: 'option_value_retired', path: 'value_id' });
    const byTarget = await rule('requires', gold.id, [polished.id, raw.id]).expect(409);
    expect(byTarget.body).toMatchObject({ code: 'option_value_retired', path: 'target_value_ids.1' });

    // A value that is itself active but sits in a retired group is not live either.
    const size = await group('Size');
    const small = await value(size.id, 'Small');
    await retireGroup(size.id).expect(200);
    const byGroup = await rule('excludes', gold.id, [small.id]).expect(409);
    expect(byGroup.body).toMatchObject({ code: 'option_value_retired', path: 'target_value_ids.0' });
  });

  it('refuses a repeated or contradicting rule', async () => {
    const { rule, gold, polished, raw } = await freshTenant();
    const first = (await rule('requires', gold.id, [polished.id, raw.id]).expect(201)).body as Rule;

    const repeated = await rule('requires', gold.id, [raw.id, polished.id]).expect(409);
    expectDocumented(ruleTakenResponseSchema, repeated.body);
    expect(repeated.body).toMatchObject({ code: 'rule_exists', rule: { id: first.id } });

    // Another target set of the same kind is a separate rule, both apply.
    await rule('requires', gold.id, [polished.id]).expect(201);

    // Excluding Raw still leaves Polished, so Gold can be picked; excluding Polished as well can't.
    await rule('excludes', gold.id, [raw.id]).expect(201);
    const contradicting = await rule('excludes', gold.id, [polished.id]).expect(409);
    expectDocumented(ruleTakenResponseSchema, contradicting.body);
    expect(contradicting.body).toMatchObject({ code: 'rule_conflict', rule: { id: first.id } });
  });

  it("refuses a rule that contradicts another value's rule", async () => {
    const { rule, gold, polished } = await freshTenant();
    // Polished excludes Gold, so choosing Gold and Polished together always fails.
    const excludes = (await rule('excludes', polished.id, [gold.id]).expect(201)).body as Rule;

    const refused = await rule('requires', gold.id, [polished.id]).expect(409);
    expect(refused.body).toMatchObject({ code: 'rule_conflict', rule: { id: excludes.id } });
  });

  it('refuses a rule between two values of one group', async () => {
    const { rule, gold, polished, raw } = await freshTenant();
    const refused = await rule('requires', raw.id, [gold.id, polished.id]).expect(400);
    expect(refused.body).toMatchObject({ errors: [{ path: 'target_value_ids.1' }] });
    await rule('excludes', raw.id, [polished.id]).expect(400);
  });

  it('audits creating and deleting a rule, and renaming a value', async () => {
    const { tenantId, patch, del, rule, gold, polished } = await freshTenant();
    const created = (await rule('requires', gold.id, [polished.id]).expect(201)).body as Rule;
    await del(`/catalog/option-rules/${created.id}`).expect(204);
    await patch(`/catalog/option-values/${polished.id}`, { name: 'Mirror polished' }).expect(200);

    const audited = await prisma.inTenant(tenantId, (tx) =>
      tx.auditEntry.findMany({
        where: { action: { in: ['option_rule.created', 'option_rule.deleted', 'option_value.changed'] } },
        orderBy: { id: 'asc' },
      }),
    );
    expect(audited.map((entry) => entry.action)).toEqual(['option_rule.created', 'option_rule.deleted', 'option_value.changed']);
    expect(audited[0]).toMatchObject({ subjectType: 'option_rule', subjectId: created.id, after: { kind: 'requires', value_id: gold.id } });
    expect(audited[1]).toMatchObject({ subjectId: created.id, before: { target_value_ids: [polished.id] } });
    expect(audited[2]).toMatchObject({ subjectId: polished.id, before: { name: 'Polished' }, after: { name: 'Mirror polished' } });
  });

  it('refuses to retire a value a requires rule still needs', async () => {
    const { rule, retireValue, gold, polished, raw } = await freshTenant();
    const created = (await rule('requires', gold.id, [polished.id, raw.id]).expect(201)).body as Rule;

    await retireValue(raw.id).expect(200);
    const refused = await retireValue(polished.id).expect(409);
    expectDocumented(optionValueInUseResponseSchema, refused.body);
    expect(refused.body).toMatchObject({ code: 'in_use', rules: [{ id: created.id }], used_by: { products: [] } });

    // A rule whose own value is retired no longer needs anything.
    await retireValue(gold.id).expect(200);
    await retireValue(polished.id).expect(200);
  });

  it("refuses to retire a group holding a rule's last target", async () => {
    const { rule, retireGroup, finish, gold, polished } = await freshTenant();
    const created = (await rule('requires', gold.id, [polished.id]).expect(201)).body as Rule;

    const refused = await retireGroup(finish.id).expect(409);
    expectDocumented(optionGroupInUseResponseSchema, refused.body);
    expect(refused.body).toMatchObject({ code: 'in_use', rules: [{ id: created.id }] });
  });

  it("retires and restores the group of a rule's own value", async () => {
    const { rule, retireGroup, metal, gold, polished } = await freshTenant();
    await rule('requires', gold.id, [polished.id]).expect(201);

    await retireGroup(metal.id).expect(200);
    await retireGroup(metal.id, true).expect(200);
  });

  it('refuses to restore a value or group whose required targets are retired', async () => {
    const { rule, retireValue, retireGroup, metal, gold, polished } = await freshTenant();
    const created = (await rule('requires', gold.id, [polished.id]).expect(201)).body as Rule;
    await retireValue(gold.id).expect(200);
    await retireValue(polished.id).expect(200);

    const byValue = await retireValue(gold.id, true).expect(409);
    expectDocumented(ruleTargetsRetiredResponseSchema, byValue.body);
    expect(byValue.body).toMatchObject({ code: 'rule_targets_retired', rules: [{ id: created.id }] });

    await retireValue(polished.id, true).expect(200);
    await retireValue(gold.id, true).expect(200);

    // Gold comes back with its group while Polished is retired again.
    await retireGroup(metal.id).expect(200);
    await retireValue(polished.id).expect(200);
    const byGroup = await retireGroup(metal.id, true).expect(409);
    expect(byGroup.body).toMatchObject({ code: 'rule_targets_retired', rules: [{ id: created.id }] });
  });
});
