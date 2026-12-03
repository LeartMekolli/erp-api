export type RunRule = { when: 'always' } | { when: 'chosen' | 'not_chosen'; optionValueIds: string[] };

export interface RunnableStep {
  id: string;
  key: string;
  stepTypeId: string;
  priced: boolean;
  position: number;
  doneBy: 'partner' | 'workspace';
  runs: RunRule;
}

function byPosition<T extends { position: number }>(steps: T[]): T[] {
  return [...steps].sort((a, b) => a.position - b.position);
}

/** Step ids that run for these chosen values, in position order. */
export function applicableSteps(steps: RunnableStep[], chosenValueIds: string[]): string[] {
  const chosen = new Set(chosenValueIds);
  return byPosition(steps)
    .filter((step) => {
      if (step.runs.when === 'always') return true;
      const anyChosen = step.runs.optionValueIds.some((id) => chosen.has(id));
      return step.runs.when === 'chosen' ? anyChosen : !anyChosen;
    })
    .map((step) => step.id);
}

/** Step type ids of the applicable priced steps, each once, in order of first appearance. */
export function chargedStepTypes(steps: RunnableStep[], applicableIds: string[]): string[] {
  const applicable = new Set(applicableIds);
  const types: string[] = [];
  for (const step of byPosition(steps)) {
    if (step.priced && applicable.has(step.id) && !types.includes(step.stepTypeId)) types.push(step.stepTypeId);
  }
  return types;
}

/** Step ids a group runs: `stepIds` in position order, or every `always` step when null. */
export function pathFor(steps: Pick<RunnableStep, 'id' | 'position' | 'runs'>[], stepIds: string[] | null): string[] {
  const wanted = stepIds ? new Set(stepIds) : null;
  return byPosition(steps)
    .filter((step) => (wanted ? wanted.has(step.id) : step.runs.when === 'always'))
    .map((step) => step.id);
}

function pricingSignature(step: RunnableStep): string {
  const ids = step.runs.when === 'always' ? [] : [...step.runs.optionValueIds].sort();
  return `${step.stepTypeId}|${step.runs.when}|${ids.join(',')}|${step.doneBy}`;
}

/** Keys of priced steps whose (stepTypeId, runs with sorted ids, doneBy) has no match in the other list, as a multiset; sorted, unique. Empty: same pricing. */
export function pricingChanges(before: RunnableStep[], after: RunnableStep[]): string[] {
  const entries = (steps: RunnableStep[]) => steps.filter((s) => s.priced).map((s) => ({ key: s.key, sig: pricingSignature(s) }));
  const unmatched = (from: ReturnType<typeof entries>, other: ReturnType<typeof entries>) => {
    const remaining = new Map<string, number>();
    for (const entry of other) remaining.set(entry.sig, (remaining.get(entry.sig) ?? 0) + 1);
    const result: string[] = [];
    for (const entry of from) {
      const count = remaining.get(entry.sig) ?? 0;
      if (count > 0) remaining.set(entry.sig, count - 1);
      else result.push(entry.key);
    }
    return result;
  };
  const b = entries(before);
  const a = entries(after);
  return [...new Set([...unmatched(b, a), ...unmatched(a, b)])].sort();
}

/** DB `runs` text plus option value ids → RunRule. */
export function toRunRule(runs: string, optionValueIds: string[]): RunRule {
  if (runs === 'when_chosen') return { when: 'chosen', optionValueIds };
  if (runs === 'unless_chosen') return { when: 'not_chosen', optionValueIds };
  return { when: 'always' };
}

export function toRunsColumn(rule: RunRule): 'always' | 'when_chosen' | 'unless_chosen' {
  if (rule.when === 'chosen') return 'when_chosen';
  if (rule.when === 'not_chosen') return 'unless_chosen';
  return 'always';
}
