import {
  defectDefaultsSchema,
  EMPTY_STEP_TYPE_CONFIG,
  stepTypeDefaultsSchema,
  workflowStepsSchema,
  type StepTypeDefaults,
} from './workflow-config';

const STEP_TYPE = '0190a6a0-0000-7000-8000-000000000001';
const POROSITY = '0190a6a0-0000-7000-8000-000000000002';

const step = (key: string, extra: object = {}) => ({ key, name: key, step_type_id: STEP_TYPE, ...extra });

describe('workflow step configuration', () => {
  it('accepts a casting workflow and fills in the defaults', () => {
    const parsed = workflowStepsSchema.parse({
      steps: [
        step('casting'),
        step('polishing', {
          checklist: [
            {
              key: 'surface',
              label: 'Surface',
              required: true,
              kind: 'choice',
              options: [
                { key: 'ok', label: 'Smooth', passing: true },
                { key: 'pitted', label: 'Pitted', passing: false },
              ],
            },
            { key: 'weight', label: 'Weight', required: false, kind: 'number', unit: 'g', min: '4.8', max: '5.2' },
          ],
          defects: [{ defect_id: POROSITY, outcome: 'rework', rework_to: 'casting' }],
          rework_targets: ['casting'],
          fail: { min_photos: 1, comment_required: true },
          customer: { visible: true, name: 'Finishing' },
        }),
      ],
    });

    expect(parsed.steps[0]).toEqual({
      key: 'casting',
      name: 'casting',
      step_type_id: STEP_TYPE,
      checklist: [],
      defects: [],
      rework_targets: [],
      pass: { min_photos: 0, comment_required: false },
      fail: { min_photos: 0, comment_required: false },
      sop_file_version_id: null,
      expected_minutes: null,
      customer: { visible: false },
      required_skill_id: null,
      sampling: null,
    });
    // Left out, `done_by` and `runs` are decided against the current version when the steps are saved.
    expect(parsed.steps[0].done_by).toBeUndefined();
    expect(parsed.steps[0].runs).toBeUndefined();
    expect(parsed.payout_step).toBeUndefined();
    expect(parsed.steps[1]).toMatchObject({ customer: { visible: true, name: 'Finishing' }, rework_targets: ['casting'] });
  });

  it('refuses a rework outcome without a target, or with one the step does not allow', () => {
    for (const defects of [
      [{ defect_id: POROSITY, outcome: 'rework' }],
      [{ defect_id: POROSITY, outcome: 'rework', rework_to: 'printing' }],
    ]) {
      const result = workflowStepsSchema.safeParse({
        steps: [step('printing'), step('casting'), step('polishing', { defects, rework_targets: ['casting'] })],
      });
      expect({ defects, success: result.success }).toEqual({ defects, success: false });
    }
  });

  it('allows rework at the step itself or an earlier one, never a later one', () => {
    const allowed = workflowStepsSchema.safeParse({
      steps: [step('casting'), step('polishing', { rework_targets: ['casting', 'polishing'] }), step('packing')],
    });
    expect(allowed.success).toBe(true);

    for (const rework_targets of [['packing'], ['nowhere'], ['casting', 'casting']]) {
      const result = workflowStepsSchema.safeParse({
        steps: [step('casting'), step('polishing', { rework_targets }), step('packing')],
      });
      expect({ rework_targets, success: result.success }).toEqual({ rework_targets, success: false });
    }
  });

  it('refuses repeated keys and malformed checklist items', () => {
    const items = [
      // A choice needs at least two options.
      { key: 'surface', label: 'Surface', required: true, kind: 'choice', options: [{ key: 'ok', label: 'Ok', passing: true }] },
      { key: 'weight', label: 'Weight', required: true, kind: 'number', unit: 'g', min: '5.2', max: '4.8' },
      { key: 'Weight', label: 'Weight', required: true, kind: 'text' },
      { key: 'tone', label: 'Tone', required: true, kind: 'colour' },
    ];
    for (const item of items) {
      const result = workflowStepsSchema.safeParse({ steps: [step('polishing', { checklist: [item] })] });
      expect({ item, success: result.success }).toEqual({ item, success: false });
    }

    const twice = { key: 'surface', label: 'Surface', required: true, kind: 'text' };
    expect(workflowStepsSchema.safeParse({ steps: [step('polishing', { checklist: [twice, twice] })] }).success).toBe(false);
    expect(workflowStepsSchema.safeParse({ steps: [step('casting'), step('casting')] }).success).toBe(false);
    expect(workflowStepsSchema.safeParse({ steps: [] }).success).toBe(false);
  });

  it('says who does each step, and pays out only at a partner step', () => {
    const steps = [step('casting'), step('final_qc'), step('packing', { done_by: 'workspace' })];

    const named = workflowStepsSchema.parse({ steps, payout_step: 'casting' });
    expect(named.payout_step).toBe('casting');
    expect(named.steps.map((one) => one.done_by)).toEqual([undefined, undefined, 'workspace']);

    for (const payout_step of ['packing', 'nowhere', 'Casting']) {
      const result = workflowStepsSchema.safeParse({ steps, payout_step });
      expect({ payout_step, success: result.success }).toEqual({ payout_step, success: false });
    }
    expect(workflowStepsSchema.safeParse({ steps: [step('casting', { done_by: 'customer' })] }).success).toBe(false);
  });

  it('takes expected minutes above 0, or none', () => {
    for (const expected_minutes of ['0.5', '45', null]) {
      const result = workflowStepsSchema.safeParse({ steps: [step('casting', { expected_minutes })] });
      expect({ expected_minutes, success: result.success }).toEqual({ expected_minutes, success: true });
    }
    for (const expected_minutes of ['0', '0.000', '-5', '']) {
      const result = workflowStepsSchema.safeParse({ steps: [step('casting', { expected_minutes })] });
      expect({ expected_minutes, success: result.success }).toEqual({ expected_minutes, success: false });
      if (!result.success) expect(result.error.issues[0].path).toEqual(['steps', 0, 'expected_minutes']);
    }
  });

  it('refuses a customer-visible step without a customer name', () => {
    const result = workflowStepsSchema.safeParse({ steps: [step('casting', { customer: { visible: true } })] });
    expect(result.success).toBe(false);
  });
});

const GRINDING = '0190a6a0-0000-7000-8000-000000000003';
const ELSEWHERE = '0190a6a0-0000-7000-8000-000000000004';
const WARPING = '0190a6a0-0000-7000-8000-000000000005';
const CRACK = '0190a6a0-0000-7000-8000-000000000006';
const SKILL = '0190a6a0-0000-7000-8000-000000000007';

// What the service does when a step type is added to a draft: a rework goes back to the closest earlier
// step of the named step type, and to the step itself when the type is null or isn't in the draft.
function copyIntoDraft(defaults: StepTypeDefaults, stepTypeId: string, key: string, earlierSteps: { key: string; step_type_id: string }[]) {
  const reworkTargets = new Set<string>();
  const defects = defaults.defects.map((defect) => {
    if (defect.outcome !== 'rework') return { defect_id: defect.defect_id, outcome: defect.outcome };
    const earlier = [...earlierSteps].reverse().find((one) => one.step_type_id === defect.rework_to_step_type_id);
    const target = defect.rework_to_step_type_id === null || earlier === undefined ? key : earlier.key;
    reworkTargets.add(target);
    return { defect_id: defect.defect_id, outcome: defect.outcome, rework_to: target };
  });
  return {
    key,
    name: key,
    step_type_id: stepTypeId,
    checklist: defaults.checklist,
    defects,
    rework_targets: [...reworkTargets],
    pass: defaults.pass,
    fail: defaults.fail,
    sop_file_version_id: defaults.sop_file_version_id,
    expected_minutes: defaults.expected_minutes,
    customer: defaults.customer,
    done_by: defaults.done_by,
    required_skill_id: defaults.required_skill_id,
    sampling: defaults.sampling,
  };
}

describe('step type and defect defaults', () => {
  it('fills in an empty step type', () => {
    expect(stepTypeDefaultsSchema.parse({})).toEqual({
      description: null,
      done_by: 'partner',
      required_skill_id: null,
      expected_minutes: null,
      sop_file_version_id: null,
      ...EMPTY_STEP_TYPE_CONFIG,
    });
  });

  it('refuses a scrap that names a step, a repeated defect, a skill on a partner step and a blank description', () => {
    const scrap = stepTypeDefaultsSchema.safeParse({ defects: [{ defect_id: CRACK, outcome: 'scrap', rework_to_step_type_id: GRINDING }] });
    expect(scrap.success).toBe(false);
    if (!scrap.success) expect(scrap.error.issues[0].path).toEqual(['defects', 0, 'rework_to_step_type_id']);

    const twice = { defect_id: CRACK, outcome: 'scrap' };
    expect(stepTypeDefaultsSchema.safeParse({ defects: [twice, twice] }).success).toBe(false);

    const skill = stepTypeDefaultsSchema.safeParse({ done_by: 'partner', required_skill_id: SKILL });
    expect(skill.success).toBe(false);
    if (!skill.success) expect(skill.error.issues[0].path).toEqual(['required_skill_id']);
    expect(stepTypeDefaultsSchema.safeParse({ done_by: 'workspace', required_skill_id: SKILL }).success).toBe(true);

    expect(stepTypeDefaultsSchema.safeParse({ description: '  ' }).success).toBe(false);
  });

  it('copies a full set of defaults into a draft that passes the workflow rules', () => {
    const defaults = stepTypeDefaultsSchema.parse({
      description: 'Grind the casting',
      done_by: 'workspace',
      required_skill_id: SKILL,
      expected_minutes: '12.5',
      checklist: [
        {
          key: 'surface',
          label: 'Surface',
          required: true,
          kind: 'choice',
          options: [
            { key: 'ok', label: 'Smooth', passing: true },
            { key: 'pitted', label: 'Pitted', passing: false },
          ],
        },
        { key: 'burrs', label: 'No burrs', required: true, kind: 'yes_no', passing_answer: true },
        { key: 'weight', label: 'Weight', required: false, kind: 'number', unit: 'g', min: '4.8', max: '5.2' },
        { key: 'note', label: 'Note', required: false, kind: 'text' },
      ],
      defects: [
        { defect_id: CRACK, outcome: 'rework' },
        { defect_id: POROSITY, outcome: 'rework', rework_to_step_type_id: STEP_TYPE },
        { defect_id: WARPING, outcome: 'rework', rework_to_step_type_id: ELSEWHERE },
        { defect_id: '0190a6a0-0000-7000-8000-000000000008', outcome: 'scrap' },
      ],
      pass: { min_photos: 1, comment_required: false },
      fail: { min_photos: 2, comment_required: true },
      customer: { visible: true, name: 'Grinding', email: true },
      sampling: { inspect: 1, of_every: 5 },
    });

    const earlier = [
      { key: 'casting', step_type_id: STEP_TYPE },
      { key: 'printing', step_type_id: STEP_TYPE },
    ];
    const copied = copyIntoDraft(defaults, GRINDING, 'grinding', earlier);
    expect(copied.defects.map((defect) => ('rework_to' in defect ? defect.rework_to : undefined))).toEqual([
      'grinding',
      'printing',
      'grinding',
      undefined,
    ]);

    const parsed = workflowStepsSchema.parse({
      steps: [...earlier.map((one) => step(one.key, { step_type_id: one.step_type_id })), copied],
    });
    expect(parsed.steps[2].rework_targets).toEqual(['grinding', 'printing']);
  });

  it('fills in an empty defect as a rework at the same step', () => {
    expect(defectDefaultsSchema.parse({})).toEqual({ description: null, outcome: 'rework', rework_to_step_type_id: null });
    expect(defectDefaultsSchema.safeParse({ outcome: 'continue', rework_to_step_type_id: STEP_TYPE }).success).toBe(false);
  });
});
