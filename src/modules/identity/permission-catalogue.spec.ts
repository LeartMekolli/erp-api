import { PERMISSION_AREAS, PERMISSION_CATALOGUE, permissionList, permissionListResponseSchema } from './permission-catalogue';
import { TENANT_PERMISSIONS } from './permissions';

describe('permission catalogue', () => {
  const entries = Object.entries(PERMISSION_CATALOGUE) as [string, { requires: readonly string[]; sensitive: boolean }][];

  it('describes every tenant permission and nothing else', () => {
    expect(Object.keys(PERMISSION_CATALOGUE).sort()).toEqual([...TENANT_PERMISSIONS].sort());
  });

  it('only requires keys that exist, and never itself', () => {
    for (const [key, info] of entries) {
      expect(info.requires).not.toContain(key);
      for (const required of info.requires) expect(TENANT_PERMISSIONS as readonly string[]).toContain(required);
    }
  });

  it('requires payment.read for the plan and credit actions', () => {
    expect(PERMISSION_CATALOGUE['plan.write'].requires).toEqual(['payment.read']);
    expect(PERMISSION_CATALOGUE['credit.grant'].requires).toEqual(['payment.read']);
  });

  it('requires seeing roles to invite, since an invitation names a role', () => {
    expect(PERMISSION_CATALOGUE['user.invite'].requires).toEqual(['user.read', 'role.read']);
  });

  it('requires the catalog to see pricing, since step prices name materials and units', () => {
    expect(PERMISSION_CATALOGUE['pricing.read'].requires).toEqual(['catalog.read']);
  });

  it('requires seeing workflows to edit pricing, since a newly priced step reaches quotes through workflow versions', () => {
    expect(PERMISSION_CATALOGUE['pricing.write'].requires).toEqual(['pricing.read', 'workflow.read']);
  });

  it('requires the catalog to edit workflows, since a run rule names option values', () => {
    expect(PERMISSION_CATALOGUE['workflow.write'].requires).toEqual(['workflow.read', 'catalog.read']);
  });

  it('marks exactly the sensitive permissions', () => {
    const sensitive = entries.filter(([, info]) => info.sensitive).map(([key]) => key);
    expect(sensitive.sort()).toEqual(
      [
        'role.write',
        'role.assign',
        'user.deactivate',
        'material.price.override',
        'payment.setup',
        'payment.write',
        'payment.refund',
        'payment.payout',
        'credit.grant',
        'report.export',
        'plan.write',
        'chat.moderate',
      ].sort(),
    );
  });

  it('lists 42 permissions by area order, then in TENANT_PERMISSIONS order', () => {
    const list = permissionList();
    expect(list).toHaveLength(42);
    expect(permissionListResponseSchema.safeParse({ data: list }).success).toBe(true);

    const areaOrder = PERMISSION_AREAS.map((area) => area.key as string);
    const areaIndexes = list.map((row) => areaOrder.indexOf(row.area.key));
    expect(areaIndexes).toEqual([...areaIndexes].sort((a, b) => a - b));
    expect(new Set(list.map((row) => row.area.key))).toEqual(new Set(areaOrder));

    for (const area of areaOrder) {
      const keys = list.filter((row) => row.area.key === area).map((row) => row.key);
      const expected = TENANT_PERMISSIONS.filter((key) => keys.includes(key));
      expect(keys).toEqual(expected);
    }
  });
});
