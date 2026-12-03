import { applicableSteps, chargedStepTypes, pathFor, pricingChanges, toRunRule, toRunsColumn, type RunnableStep } from './applicable-steps';

const gold = 'value_gold';
const silver = 'value_silver';
const raw = 'value_raw';

function step(id: string, position: number, over: Partial<RunnableStep>): RunnableStep {
  return { id, key: id, stepTypeId: 'T1', priced: true, position, doneBy: 'partner', runs: { when: 'always' }, ...over };
}

const v: RunnableStep[] = [
  step('a', 0, { stepTypeId: 'T1' }),
  step('b', 1, { stepTypeId: 'T2', runs: { when: 'chosen', optionValueIds: [gold] } }),
  step('c', 2, { stepTypeId: 'T3', runs: { when: 'not_chosen', optionValueIds: [raw] } }),
  step('d', 3, { stepTypeId: 'T4', priced: false }),
  step('e', 4, { stepTypeId: 'T3', runs: { when: 'chosen', optionValueIds: [gold, silver] } }),
];

function replace(id: string, over: Partial<RunnableStep>): RunnableStep[] {
  return v.map((s) => (s.id === id ? { ...s, ...over } : s));
}

describe('applicableSteps', () => {
  it('runs always steps and not_chosen steps when nothing is chosen', () => {
    expect(applicableSteps(v, [])).toEqual(['a', 'c', 'd']);
  });

  it('adds chosen steps for a chosen value', () => {
    expect(applicableSteps(v, [gold])).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('matches any of several values, and not_chosen drops a step', () => {
    expect(applicableSteps(v, [silver, raw])).toEqual(['a', 'd', 'e']);
  });

  it('keeps position order for shuffled input', () => {
    const shuffled = [v[4], v[1], v[3], v[0], v[2]];
    expect(applicableSteps(shuffled, [gold])).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('chargedStepTypes', () => {
  it('lists each priced type once', () => {
    expect(chargedStepTypes(v, ['a', 'b', 'c', 'd', 'e'])).toEqual(['T1', 'T2', 'T3']);
  });

  it('only counts applicable steps', () => {
    expect(chargedStepTypes(v, ['a', 'd', 'e'])).toEqual(['T1', 'T3']);
  });

  it('ignores unpriced steps', () => {
    expect(chargedStepTypes(v, ['d'])).toEqual([]);
  });
});

describe('pathFor', () => {
  it('runs every always step without a step list', () => {
    expect(pathFor(v, null)).toEqual(['a', 'd']);
  });

  it('follows position order for a given step list', () => {
    expect(pathFor(v, ['e', 'a'])).toEqual(['a', 'e']);
  });
});

describe('pricingChanges', () => {
  it('is empty for the same version', () => {
    expect(pricingChanges(v, v)).toEqual([]);
  });

  it('ignores a move to another position', () => {
    expect(pricingChanges(v, replace('a', { position: 9 }))).toEqual([]);
  });

  it('ignores a rule change on an unpriced step', () => {
    expect(pricingChanges(v, replace('d', { runs: { when: 'chosen', optionValueIds: [gold] } }))).toEqual([]);
  });

  it('reports a changed rule', () => {
    expect(pricingChanges(v, replace('b', { runs: { when: 'chosen', optionValueIds: [silver] } }))).toEqual(['b']);
  });

  it('ignores the order of option value ids', () => {
    expect(pricingChanges(v, replace('e', { runs: { when: 'chosen', optionValueIds: [silver, gold] } }))).toEqual([]);
  });

  it('reports a changed doneBy', () => {
    expect(pricingChanges(v, replace('c', { doneBy: 'workspace' }))).toEqual(['c']);
  });

  it('reports a removed step', () => {
    expect(pricingChanges(v, v.filter((s) => s.id !== 'e'))).toEqual(['e']);
  });

  it('reports every priced step when the before list is empty', () => {
    expect(pricingChanges([], v)).toEqual(['a', 'b', 'c', 'e']);
  });
});

describe('run rule conversion', () => {
  it('maps unless_chosen to not_chosen', () => {
    expect(toRunRule('unless_chosen', ['x'])).toEqual({ when: 'not_chosen', optionValueIds: ['x'] });
  });

  it('round-trips all three columns', () => {
    for (const column of ['always', 'when_chosen', 'unless_chosen'] as const) {
      expect(toRunsColumn(toRunRule(column, ['x']))).toBe(column);
    }
  });
});
