import { z } from 'zod';
import { DONE_BY } from './partner-steps';
import { OUTCOMES, checklistItemSchema } from './workflow-config';

// What clients receive for workflow configuration; checked against real responses in the e2e tests.

export const defectResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** An inactive defect stays on past transitions but can't be added to a workflow step. */
  active: z.boolean(),
});
export type DefectResponse = z.infer<typeof defectResponseSchema>;

const evidenceResponseSchema = z.strictObject({ min_photos: z.number().int(), comment_required: z.boolean() });

export const workflowStepResponseSchema = z.strictObject({
  id: z.uuid(),
  /** From 0, in the order pieces go through the steps. */
  position: z.number().int(),
  key: z.string(),
  name: z.string(),
  /** `priced` is as it was when this version was made: it decides the paths of pieces on this version. */
  step_type: z.strictObject({ id: z.uuid(), key: z.string(), name: z.string(), priced: z.boolean() }),
  /** When the step runs: always, or only when (`chosen`) or unless (`not_chosen`) one of the option values is picked; by option name, then value name. */
  runs: z.union([
    z.strictObject({ when: z.literal('always') }),
    z.strictObject({
      when: z.enum(['chosen', 'not_chosen']),
      option_values: z.array(
        z.strictObject({
          id: z.uuid(),
          key: z.string(),
          name: z.string(),
          option: z.strictObject({ id: z.uuid(), key: z.string(), name: z.string() }),
        }),
      ),
    }),
  ]),
  checklist: z.array(checklistItemSchema),
  defects: z.array(
    z.strictObject({
      defect_id: z.uuid(),
      key: z.string(),
      name: z.string(),
      outcome: z.enum(OUTCOMES),
      rework_to: z.string().nullable(),
    }),
  ),
  rework_targets: z.array(z.string()),
  pass: evidenceResponseSchema,
  fail: evidenceResponseSchema,
  sop_file_version_id: z.uuid().nullable(),
  /** The step's instructions file, by its name; null when the step has none. */
  sop: z.strictObject({ file_id: z.uuid(), file_version_id: z.uuid(), name: z.string() }).nullable(),
  expected_minutes: z.string().nullable(),
  customer: z.union([
    z.strictObject({ visible: z.literal(false) }),
    /** `email`: customers on a plan with progress emails hear once the order's pieces are done here. */
    z.strictObject({ visible: z.literal(true), name: z.string(), email: z.boolean() }),
  ]),
  /** A partner's step, or one the workspace does in-house. */
  done_by: z.enum(DONE_BY),
  /** The skill staff need to pass or fail pieces here; null when anyone who may move pieces may. */
  required_skill_id: z.uuid().nullable(),
  /** Inspect only `inspect` of every `of_every` pieces of a group; null when every piece is inspected. */
  sampling: z.strictObject({ inspect: z.number().int(), of_every: z.number().int() }).nullable(),
});
export type WorkflowStepResponse = z.infer<typeof workflowStepResponseSchema>;

export const workflowVersionResponseSchema = z.strictObject({
  workflow_id: z.uuid(),
  number: z.number().int(),
  created_at: z.iso.datetime(),
  steps: z.array(workflowStepResponseSchema),
  /** The key of the step whose pass makes the partner owed: the one named, else the last partner step; null when there is none. */
  payout_step: z.string().nullable(),
});
export type WorkflowVersionResponse = z.infer<typeof workflowVersionResponseSchema>;

/** How big a workflow is and what uses it, on the list and on one workflow. */
const workflowUsageShape = {
  /** Steps of the current version; 0 until steps are first set. */
  steps_count: z.number().int(),
  /** When the current version was made; null until steps are first set. */
  changed_at: z.iso.datetime().nullable(),
  /** Categories whose products go through it, unless a product has its own; by name. */
  categories: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
  /** Products that have it as their own workflow, in place of their category's. */
  own_products_count: z.number().int(),
};
export type WorkflowUsage = z.infer<z.ZodObject<typeof workflowUsageShape>>;

export const workflowSummaryResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** The current version's number; null until steps are first set. */
  version: z.number().int().nullable(),
  ...workflowUsageShape,
});
export type WorkflowSummaryResponse = z.infer<typeof workflowSummaryResponseSchema>;

export const workflowResponseSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** The latest version, which new work orders start on; null until steps are first set. */
  current_version: workflowVersionResponseSchema.nullable(),
  ...workflowUsageShape,
});
export type WorkflowResponse = z.infer<typeof workflowResponseSchema>;

/** Saving steps edited from a version that is no longer the current one: nothing is saved. */
export const versionChangedResponseSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.literal(409),
  detail: z.string(),
  code: z.literal('version_changed'),
  /** The version someone else saved meanwhile; null if the workflow has none. */
  current_version: z.number().int().nullable(),
});
export type VersionChangedResponse = z.infer<typeof versionChangedResponseSchema>;

/** A workflow or assignment change that changes what customers are charged, by someone without `pricing.write`. */
export const pricingPermissionRequiredResponseSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.literal(403),
  detail: z.string(),
  code: z.literal('pricing_permission_required'),
  /** Keys of the priced steps whose pricing differs. */
  steps: z.array(z.string()),
});

/** A step type as workflow editors see it: no position, summary group or prices. */
export const workflowStepTypeSchema = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  /** False until Pricing gives it a summary group; a step nobody prices runs in every workflow that has it. */
  priced: z.boolean(),
  /**
   * A step type that is turned off can't be in workflow steps. A step can only be turned off once no current
   * workflow version, chain or option effect has it; partner capabilities may keep it.
   */
  active: z.boolean(),
});
export type WorkflowStepType = z.infer<typeof workflowStepTypeSchema>;

const namedSchema = z.strictObject({ id: z.uuid(), name: z.string() });

/** A workflow step: the workflow it is in and the step's key and name there. */
export const workflowUseSchema = z.strictObject({
  workflow: namedSchema,
  step: z.strictObject({ key: z.string(), name: z.string() }),
});
export type WorkflowUse = z.infer<typeof workflowUseSchema>;

/** Where a step type is used. Workflows count by their current version only; one entry per workflow step. */
export const stepTypeUsageSchema = z.strictObject({
  workflows: z.array(workflowUseSchema),
  /** Products with their own chain that has the step type. */
  products: z.array(namedSchema),
  /** Categories whose chain has the step type. */
  categories: z.array(namedSchema),
  /** Option values whose step effect adds or removes the step type; `option` is the value's option group. */
  option_values: z.array(z.strictObject({ id: z.uuid(), name: z.string(), option: namedSchema })),
});
export type StepTypeUsage = z.infer<typeof stepTypeUsageSchema>;

/** Where a defect is used: the steps of current workflow versions that list it. */
export const defectUsageSchema = z.strictObject({ workflows: z.array(workflowUseSchema) });
export type DefectUsage = z.infer<typeof defectUsageSchema>;

/** A skill a workflow step may require; archived ones are listed so a step that keeps one can show its name. */
export const workflowSkillSchema = z.strictObject({ id: z.uuid(), name: z.string(), archived: z.boolean() });
export type WorkflowSkill = z.infer<typeof workflowSkillSchema>;

/** A step type in the list, with where it is used. */
export const workflowStepTypeListItemSchema = workflowStepTypeSchema.extend({ used_by: stepTypeUsageSchema });
export type WorkflowStepTypeListItem = z.infer<typeof workflowStepTypeListItemSchema>;

/** A step type's name is already another step type's, in any case: `step_type` is that one. */
export const stepTypeNameTakenResponseSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.literal(409),
  detail: z.string(),
  code: z.literal('name_taken'),
  step_type: workflowStepTypeSchema,
});
export type StepTypeNameTakenResponse = z.infer<typeof stepTypeNameTakenResponseSchema>;

/** A step type can't be turned off while something current uses it: `used_by` says what. */
export const stepTypeInUseResponseSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.literal(409),
  detail: z.string(),
  code: z.literal('in_use'),
  used_by: stepTypeUsageSchema,
});
export type StepTypeInUseResponse = z.infer<typeof stepTypeInUseResponseSchema>;

/** A defect's name is already another defect's, in any case: `defect` is that one. */
export const defectNameTakenResponseSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.literal(409),
  detail: z.string(),
  code: z.literal('name_taken'),
  defect: defectResponseSchema,
});
export type DefectNameTakenResponse = z.infer<typeof defectNameTakenResponseSchema>;

/** A defect in the list, with where it is used. */
export const defectListItemSchema = defectResponseSchema.extend({ used_by: defectUsageSchema });
export type DefectListItem = z.infer<typeof defectListItemSchema>;

export const categoryWorkflowResponseSchema = z.strictObject({
  category_id: z.uuid(),
  workflow_id: z.uuid(),
});
export type CategoryWorkflowResponse = z.infer<typeof categoryWorkflowResponseSchema>;

export const productWorkflowResponseSchema = z.strictObject({
  product_id: z.uuid(),
  /** The product's own workflow, else its category's; null when neither has one. */
  workflow: z.strictObject({ id: z.uuid(), key: z.string(), name: z.string() }).nullable(),
  /** True when the product replaces its category's workflow. */
  own: z.boolean(),
});
export type ProductWorkflowResponse = z.infer<typeof productWorkflowResponseSchema>;
