import { ConflictException } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import type { OptionRuleResponse } from './option-response';

// Option rules kept consistent with retiring (option rule integrity spec). A value is live when it and
// its group are active. Nothing may leave a live value with a `requires` rule that has no live target:
// such a value could never be picked again.

const valueSelect = { id: true, name: true, active: true, group: { select: { active: true } } } as const;

/** The rules matching `where`, each naming its value and targets; `active` on those refs means live. */
export async function ruleResponses(tx: Prisma.TransactionClient, where: Prisma.OptionRuleWhereInput = {}): Promise<OptionRuleResponse[]> {
  const rows = await tx.optionRule.findMany({
    where,
    include: {
      value: { select: valueSelect },
      // Targets are created in the request's order with time-ordered ids, so this keeps that order.
      targets: { select: { value: { select: valueSelect } }, orderBy: { id: 'asc' } },
    },
    orderBy: { id: 'asc' },
  });
  const ref = (value: { id: string; name: string; active: boolean; group: { active: boolean } }) => ({
    id: value.id,
    name: value.name,
    active: value.active && value.group.active,
  });
  return rows.map((row) => {
    const targets = row.targets.map((target) => ref(target.value));
    return {
      id: row.id,
      kind: row.kind as OptionRuleResponse['kind'],
      value_id: row.value.id,
      target_value_ids: targets.map((target) => target.id),
      value: ref(row.value),
      targets,
    };
  });
}

/** A new rule's values must all be live: 409 `option_value_retired` with the path of the first that isn't. */
export async function assertRuleValuesLive(
  tx: Prisma.TransactionClient,
  input: { value_id: string; target_value_ids: string[] },
): Promise<void> {
  const ids = [input.value_id, ...input.target_value_ids];
  const live = new Set(
    (await tx.optionValue.findMany({ where: { id: { in: ids }, active: true, group: { active: true } }, select: { id: true } })).map(
      (row) => row.id,
    ),
  );
  const paths = ['value_id', ...input.target_value_ids.map((_, index) => `target_value_ids.${index}`)];
  const first = ids.findIndex((id) => !live.has(id));
  if (first >= 0) {
    throw new ConflictException({
      code: 'option_value_retired',
      message: "The option value is retired, so it can't be used",
      path: paths[first],
    });
  }
}

/**
 * A rule may not repeat one on the same value (same kind and targets, in any order: 409 `rule_exists`) or
 * contradict one (the other kind, sharing a target: 409 `rule_conflict`). `rule` is the existing rule.
 */
export async function assertRuleIsNew(
  tx: Prisma.TransactionClient,
  input: { kind: 'excludes' | 'requires'; value_id: string; target_value_ids: string[] },
): Promise<void> {
  const existing = await ruleResponses(tx, { valueId: input.value_id });
  const wanted = new Set(input.target_value_ids);
  const same = existing.find(
    (rule) =>
      rule.kind === input.kind && rule.target_value_ids.length === wanted.size && rule.target_value_ids.every((id) => wanted.has(id)),
  );
  if (same) {
    throw new ConflictException({ code: 'rule_exists', message: 'The same rule already exists', rule: same });
  }
  const clash = existing.find((rule) => rule.kind !== input.kind && rule.target_value_ids.some((id) => wanted.has(id)));
  if (clash) {
    throw new ConflictException({
      code: 'rule_conflict',
      message: 'A value cannot both require and exclude the same value',
      rule: clash,
    });
  }
}

/**
 * The `requires` rules that would have no live target once the `leaving` values stop being live: rules
 * naming one of them as a target, whose own value stays live and that have no other live target.
 */
export async function rulesLosingLastTarget(tx: Prisma.TransactionClient, leaving: string[]): Promise<OptionRuleResponse[]> {
  if (leaving.length === 0) return [];
  const gone = new Set(leaving);
  const rules = await ruleResponses(tx, { kind: 'requires', targets: { some: { valueId: { in: leaving } } } });
  return rules.filter(
    (rule) => rule.value.active && !gone.has(rule.value.id) && !rule.targets.some((target) => target.active && !gone.has(target.id)),
  );
}

/**
 * Refuses bringing back the `returning` values (made live together) while one of them has a `requires`
 * rule with no target that is live or returning: 409 `rule_targets_retired` with those rules.
 */
export async function assertRulesKeepTargets(tx: Prisma.TransactionClient, returning: string[]): Promise<void> {
  if (returning.length === 0) return;
  const back = new Set(returning);
  const rules = (await ruleResponses(tx, { kind: 'requires', valueId: { in: returning } })).filter(
    (rule) => !rule.targets.some((target) => target.active || back.has(target.id)),
  );
  if (rules.length > 0) {
    throw new ConflictException({
      code: 'rule_targets_retired',
      message: 'A rule this brings back needs a value that is retired',
      rules,
    });
  }
}
