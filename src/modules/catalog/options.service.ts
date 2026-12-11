import { Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { OptionValue } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { assertNameFree, catalogKeyFor, keyTaken } from './names';
import type { OptionGroupResponse, OptionRuleResponse, OptionValueResponse } from './option-response';
import { assertRuleCrossesGroups, assertRuleIsNew, assertRuleValuesLive, assertRulesKeepTargets, ruleResponses } from './option-rules';
import { assertCanRetire, assertNotRetired } from './retire';
import type { PickedItem } from './retire';
import { emptyOptionGroupUsage, emptyOptionValueUsage, optionGroupUsage, optionValueUsage } from './usage';
import type { OptionValueUsage } from './usage-response';

const keySchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'lowercase letters, digits and _, starting with a letter');
const nameSchema = z.string().trim().min(1).max(200);

/** A `key` left out is made from the name, numbered when taken (`polished`, `polished_2`). */
export const createGroupSchema = z.object({ key: keySchema.optional(), name: nameSchema });
/** `active: false` retires the group, `true` brings it back. */
export const updateGroupSchema = z.object({ name: nameSchema.optional(), active: z.boolean().optional() }).strict();
export const createValueSchema = z.object({ key: keySchema.optional(), name: nameSchema, material_id: z.uuid().optional() });
/** `active: false` retires the value, `true` brings it back. */
export const updateValueSchema = z.object({
  name: nameSchema.optional(),
  material_id: z.uuid().nullable().optional(),
  active: z.boolean().optional(),
});
export const createRuleSchema = z
  .object({
    kind: z.enum(['excludes', 'requires']),
    value_id: z.uuid(),
    target_value_ids: z
      .array(z.uuid())
      .min(1)
      .max(20)
      .refine((ids) => new Set(ids).size === ids.length, 'target_value_ids must not repeat'),
  })
  .refine((rule) => !rule.target_value_ids.includes(rule.value_id), {
    path: ['target_value_ids'],
    message: 'A rule cannot target its own value',
  });

/** A rule as the configuration check reads it. */
export interface Rule {
  id: string;
  kind: 'excludes' | 'requires';
  valueId: string;
  targetValueIds: string[];
}

function toValue(row: OptionValue, usage: OptionValueUsage): OptionValueResponse {
  return {
    id: row.id,
    group_id: row.groupId,
    key: row.key,
    name: row.name,
    material_id: row.materialId,
    active: row.active,
    used_by: usage,
  };
}

/** One value as clients see it, with its usage read on its own (lists read it once for all their rows). */
async function valueResponse(tx: Prisma.TransactionClient, row: OptionValue): Promise<OptionValueResponse> {
  return toValue(row, (await optionValueUsage(tx, [row.id])).get(row.id) ?? emptyOptionValueUsage());
}

/** A unique violation is the key (names are checked before), so it is a 409 `key_taken`. */
function conflict(error: unknown, kind: 'option_group' | 'option_value', key: string | undefined): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && key !== undefined) {
    throw keyTaken(kind, key);
  }
  throw error;
}

/** Option groups, values and the rules between values (Catalog spec C4, B9). */
@Injectable()
export class OptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async createGroup(tenantId: string, input: z.infer<typeof createGroupSchema>): Promise<OptionGroupResponse> {
    try {
      const row = await this.prisma.inTenant(tenantId, async (tx) => {
        await assertNameFree(tx, tenantId, 'option_group', input.name, {}, async (id) => (await this.groupsWithValues(tx, [id]))[0]);
        const key = input.key ?? (await catalogKeyFor(tx, tenantId, 'option_group', input.name, {}));
        return tx.optionGroup.create({ data: { key, name: input.name } });
      });
      return { id: row.id, key: row.key, name: row.name, active: row.active, used_by: emptyOptionGroupUsage(), values: [] };
    } catch (error) {
      conflict(error, 'option_group', input.key);
    }
  }

  /** Renames an option group; its key stays. */
  async updateGroup(auth: TenantAuth, id: string, patch: z.infer<typeof updateGroupSchema>): Promise<OptionGroupResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const current = await tx.optionGroup.findUnique({ where: { id } });
      if (!current) {
        throw new NotFoundException('Option group not found');
      }
      if (patch.name !== undefined) {
        await assertNameFree(tx, auth.tenantId, 'option_group', patch.name, {}, async (otherId) => (await this.groupsWithValues(tx, [otherId]))[0], id);
      }
      // Retiring is refused while an active product offers the group or a rule needs its values. Restoring
      // brings back its active values, so their `requires` rules need a live target.
      if (patch.active === false && current.active) {
        await assertCanRetire(tx, 'option_group', id);
      }
      if (patch.active === true && !current.active) {
        const values = await tx.optionValue.findMany({ where: { groupId: id, active: true }, select: { id: true } });
        await assertRulesKeepTargets(
          tx,
          values.map((value) => value.id),
        );
      }
      const name = patch.name ?? current.name;
      const active = patch.active ?? current.active;
      if (name !== current.name || active !== current.active) {
        await tx.optionGroup.update({ where: { id }, data: { name, active } });
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'option_group.changed',
          subject: { type: 'option_group', id },
          before: { name: current.name, active: current.active },
          after: { name, active },
        });
      }
      return (await this.groupsWithValues(tx, [id]))[0];
    });
  }

  /** Retired groups, and retired values inside the others, are left out unless `includeRetired`. */
  async listGroups(tenantId: string, includeRetired: boolean): Promise<OptionGroupResponse[]> {
    return this.prisma.inTenant(tenantId, (tx) => this.groupsWithValues(tx, undefined, includeRetired));
  }

  /** The groups with their values. By ids (a group's own response) retired values are included, as `GET …/:id` shows retired items. */
  async groupsWithValues(tx: Prisma.TransactionClient, groupIds?: string[], includeRetired = true): Promise<OptionGroupResponse[]> {
    const groups = await tx.optionGroup.findMany({
      where: { ...(groupIds ? { id: { in: groupIds } } : {}), ...(includeRetired ? {} : { active: true }) },
      include: { values: { where: includeRetired ? {} : { active: true }, orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });
    const groupUsage = await optionGroupUsage(
      tx,
      groups.map((group) => group.id),
    );
    const valueUsage = await optionValueUsage(
      tx,
      groups.flatMap((group) => group.values.map((value) => value.id)),
    );
    return groups.map((group) => ({
      id: group.id,
      key: group.key,
      name: group.name,
      active: group.active,
      used_by: groupUsage.get(group.id) ?? emptyOptionGroupUsage(),
      values: group.values.map((value) => toValue(value, valueUsage.get(value.id) ?? emptyOptionValueUsage())),
    }));
  }

  /** Every value's id, key, group and material, without the usage `groupsWithValues` reads: for the configuration check. */
  async values(tx: Prisma.TransactionClient): Promise<{ id: string; key: string; groupId: string; materialId: string | null }[]> {
    return tx.optionValue.findMany({
      select: { id: true, key: true, groupId: true, materialId: true },
      orderBy: { id: 'asc' },
    });
  }

  async createValue(tenantId: string, groupId: string, input: z.infer<typeof createValueSchema>): Promise<OptionValueResponse> {
    try {
      return await this.prisma.inTenant(tenantId, async (tx) => {
        if (!(await tx.optionGroup.findUnique({ where: { id: groupId } }))) {
          throw new NotFoundException('Option group not found');
        }
        await this.checkMaterial(tx, input.material_id);
        if (input.material_id) {
          await assertNotRetired(tx, [{ kind: 'material', id: input.material_id, path: 'material_id' }]);
        }
        await this.assertValueNameFree(tx, tenantId, groupId, input.name);
        const key = input.key ?? (await catalogKeyFor(tx, tenantId, 'option_value', input.name, { groupId }));
        return valueResponse(
          tx,
          await tx.optionValue.create({
            data: { groupId, key, name: input.name, materialId: input.material_id ?? null },
          }),
        );
      });
    } catch (error) {
      conflict(error, 'option_value', input.key);
    }
  }

  async updateValue(auth: TenantAuth, id: string, patch: z.infer<typeof updateValueSchema>): Promise<OptionValueResponse> {
    const tenantId = auth.tenantId;
    return this.prisma.inTenant(tenantId, async (tx) => {
      const current = await tx.optionValue.findUnique({ where: { id } });
      if (!current) {
        throw new NotFoundException('Option value not found');
      }
      if (patch.name !== undefined) {
        await this.assertValueNameFree(tx, tenantId, current.groupId, patch.name, id);
      }
      await this.checkMaterial(tx, patch.material_id ?? undefined);
      const restoring = patch.active === true && !current.active;
      const materialId = patch.material_id !== undefined ? patch.material_id : current.materialId;
      const picks: PickedItem[] = [];
      // A value can't come back onto a retired group or material, and can't newly select a retired material.
      if (restoring) picks.push({ kind: 'option_group', id: current.groupId, path: 'group_id' });
      if (materialId && (restoring || materialId !== current.materialId)) {
        picks.push({ kind: 'material', id: materialId, path: 'material_id' });
      }
      await assertNotRetired(tx, picks);
      // Coming back must not bring a `requires` rule with no live target; going must not leave one.
      if (restoring) {
        await assertRulesKeepTargets(tx, [id]);
      }
      if (patch.active === false && current.active) {
        await assertCanRetire(tx, 'option_value', id);
      }
      const row = await tx.optionValue.update({
        where: { id },
        data: { name: patch.name, materialId: patch.material_id, active: patch.active },
      });
      if (row.name !== current.name || row.active !== current.active) {
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'option_value.changed',
          subject: { type: 'option_value', id },
          before: { name: current.name, active: current.active },
          after: { name: row.name, active: row.active },
        });
      }
      return valueResponse(tx, row);
    });
  }

  /**
   * Refuses a target in the value's own group (400), retired values (`option_value_retired`), a repeated
   * rule (`rule_exists`) and one leaving a value that can never be picked (`rule_conflict`).
   */
  async createRule(auth: TenantAuth, input: z.infer<typeof createRuleSchema>): Promise<OptionRuleResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const ids = [input.value_id, ...input.target_value_ids];
      // Row-level security hides other tenants' values, so a foreign id is simply not found.
      if ((await tx.optionValue.count({ where: { id: { in: ids } } })) !== ids.length) {
        throw new NotFoundException('Option value not found');
      }
      await assertRuleCrossesGroups(tx, input);
      await assertRuleValuesLive(tx, input);
      await assertRuleIsNew(tx, input);
      const rule = await tx.optionRule.create({
        data: {
          kind: input.kind,
          valueId: input.value_id,
          targets: { create: input.target_value_ids.map((valueId) => ({ valueId })) },
        },
      });
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'option_rule.created',
        subject: { type: 'option_rule', id: rule.id },
        after: { kind: input.kind, value_id: input.value_id, target_value_ids: input.target_value_ids },
      });
      return (await ruleResponses(tx, { id: rule.id }))[0];
    });
  }

  async listRules(tenantId: string): Promise<OptionRuleResponse[]> {
    return this.prisma.inTenant(tenantId, (tx) => ruleResponses(tx));
  }

  async deleteRule(auth: TenantAuth, id: string): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const [rule] = await ruleResponses(tx, { id });
      if (!rule) {
        throw new NotFoundException('Option rule not found');
      }
      await tx.optionRule.delete({ where: { id } });
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'option_rule.deleted',
        subject: { type: 'option_rule', id },
        before: { kind: rule.kind, value_id: rule.value_id, target_value_ids: rule.target_value_ids },
      });
    });
  }

  async rules(tx: Prisma.TransactionClient): Promise<Rule[]> {
    const rows = await tx.optionRule.findMany({ include: { targets: true }, orderBy: { id: 'asc' } });
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind as Rule['kind'],
      valueId: row.valueId,
      targetValueIds: row.targets.map((target) => target.valueId),
    }));
  }

  private async assertValueNameFree(
    tx: Prisma.TransactionClient,
    tenantId: string,
    groupId: string,
    name: string,
    exceptId?: string,
  ): Promise<void> {
    await assertNameFree(
      tx,
      tenantId,
      'option_value',
      name,
      { groupId },
      async (id) => valueResponse(tx, await tx.optionValue.findUniqueOrThrow({ where: { id } })),
      exceptId,
    );
  }

  private async checkMaterial(tx: Prisma.TransactionClient, materialId: string | undefined): Promise<void> {
    if (materialId && !(await tx.material.findUnique({ where: { id: materialId } }))) {
      throw new NotFoundException('Material not found');
    }
  }
}
