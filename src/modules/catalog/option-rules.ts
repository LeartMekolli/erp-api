import { BadRequestException, ConflictException } from '@nestjs/common';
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
 * A configuration holds one value per group, so a target in the value's own group could never be chosen
 * beside it: a 400 on the first such `target_value_ids.N`.
 */
export async function assertRuleCrossesGroups(
  tx: Prisma.TransactionClient,
  input: { value_id: string; target_value_ids: string[] },
): Promise<void> {
  const rows = await tx.optionValue.findMany({
    where: { id: { in: [input.value_id, ...input.target_value_ids] } },
    select: { id: true, groupId: true },
  });
  const groupOf = new Map(rows.map((row) => [row.id, row.groupId]));
  const index = input.target_value_ids.findIndex((id) => groupOf.get(id) === groupOf.get(input.value_id));
  if (index >= 0) {
    throw new BadRequestException({
      message: 'A rule cannot target a value of its own group: a configuration holds one value per group',
      errors: [{ path: `target_value_ids.${index}`, message: 'must be a value of another group' }],
    });
  }
}

/** A rule as the contradiction check reads it: a `requires` rule's targets are its live ones only. */
interface RuleShape {
  id: string;
  kind: 'excludes' | 'requires';
  valueId: string;
  targets: string[];
}

const shapeOf = (rule: OptionRuleResponse): RuleShape => ({
  id: rule.id,
  kind: rule.kind,
  valueId: rule.value_id,
  targets: rule.kind === 'requires' ? rule.targets.filter((target) => target.active).map((target) => target.id) : rule.target_value_ids,
});

/**
 * The `requires` rules whose value can never be picked: every live target is ruled out for it. An
 * `excludes` rule works both ways, since choosing both values fails whichever one carries the rule.
 */
function unpickable(rules: RuleShape[]): RuleShape[] {
  const excluded = new Map<string, Set<string>>();
  const exclude = (a: string, b: string): void => {
    const set = excluded.get(a);
    if (set) set.add(b);
    else excluded.set(a, new Set([b]));
  };
  for (const rule of rules) {
    if (rule.kind !== 'excludes') continue;
    for (const target of rule.targets) {
      exclude(rule.valueId, target);
      exclude(target, rule.valueId);
    }
  }
  return rules.filter(
    (rule) => rule.kind === 'requires' && rule.targets.length > 0 && rule.targets.every((target) => excluded.get(rule.valueId)?.has(target)),
  );
}

/**
 * A rule may not repeat one on the same value (same kind and targets, in any order: 409 `rule_exists`),
 * nor leave a value that can never be picked (409 `rule_conflict`): a `requires` rule whose every live
 * target the value's own or other values' `excludes` rules rule out. `rule` is the existing rule involved.
 * Contradictions already in place before this rule don't refuse it.
 */
export async function assertRuleIsNew(
  tx: Prisma.TransactionClient,
  input: { kind: 'excludes' | 'requires'; value_id: string; target_value_ids: string[] },
): Promise<void> {
  const ids = [input.value_id, ...input.target_value_ids];
  // Every rule on or towards these values: the only ones the new rule can combine with.
  const existing = await ruleResponses(tx, {
    OR: [{ valueId: { in: ids } }, { targets: { some: { valueId: { in: ids } } } }],
  });
  const wanted = new Set(input.target_value_ids);
  const same = existing.find(
    (rule) =>
      rule.value_id === input.value_id &&
      rule.kind === input.kind &&
      rule.target_value_ids.length === wanted.size &&
      rule.target_value_ids.every((id) => wanted.has(id)),
  );
  if (same) {
    throw new ConflictException({ code: 'rule_exists', message: 'The same rule already exists', rule: same });
  }

  const NEW = 'new';
  const shapes = existing.map(shapeOf);
  const before = new Set(unpickable(shapes).map((rule) => rule.id));
  const broken = unpickable([...shapes, { id: NEW, kind: input.kind, valueId: input.value_id, targets: input.target_value_ids }]).find(
    (rule) => !before.has(rule.id),
  );
  if (!broken) return;
  // A new `requires` rule is broken by an existing `excludes` between its value and a target; a new
  // `excludes` rule breaks an existing `requires` rule.
  const involved =
    broken.id === NEW
      ? existing.find(
          (rule) =>
            rule.kind === 'excludes' &&
            ((rule.value_id === input.value_id && rule.target_value_ids.some((id) => wanted.has(id))) ||
              (wanted.has(rule.value_id) && rule.target_value_ids.includes(input.value_id))),
        )
      : existing.find((rule) => rule.id === broken.id);
  throw new ConflictException({
    code: 'rule_conflict',
    message: 'This rule would leave a value that can never be picked: every value it requires is excluded',
    rule: involved,
  });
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
