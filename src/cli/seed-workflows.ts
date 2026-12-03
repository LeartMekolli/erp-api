import type { PrismaService } from '../database/prisma.service';
import type { Prisma } from '../generated/prisma/client';
import { toRunsColumn } from '../modules/workflow/applicable-steps';
import { workflowStepsSchema } from '../modules/workflow/workflow-config';
import type { StepConfig } from '../modules/workflow/workflow-config';

// Demo workflows for the demo catalog and pricing (`seed-catalog.ts`, `seed-pricing.ts`): the checked
// steps printed and cast parts go through, from making to packing. Every step type a demo chain or
// option effect can price has a step, so every demo product can be quoted.

const DEFECTS = [
  { key: 'porosity', name: 'Porosity' },
  { key: 'scratch', name: 'Scratch' },
  { key: 'crack', name: 'Crack' },
];

/** Steps nobody prices: they run in every workflow that has them. */
const NOT_PRICED = [
  { key: 'final_qc', name: 'Final QC', position: 90 },
  { key: 'packing', name: 'Packing', position: 95 },
];

/** A step type that was turned off: nothing uses it, so the demo shows how a turned-off step looks. */
const TURNED_OFF = { key: 'hand_engraving', name: 'Hand engraving', position: 80 };

const surface = {
  key: 'surface',
  label: 'Surface',
  required: true,
  kind: 'choice',
  options: [
    { key: 'ok', label: 'Smooth', passing: true },
    { key: 'pitted', label: 'Pitted', passing: false },
  ],
};

/**
 * The demo's skill list (Workflow 2 spec, goal 9). Only steps done in-house may require one; the prints'
 * final QC and packing are in-house, but none requires one yet, so any staff member can move the demo.
 */
const SKILLS = ['Casting', 'Final QC'];

// Final QC inspects 1 of every 10 pieces of a batch (Workflow 2).
const finalQc = {
  key: 'final_qc',
  name: 'Final QC',
  checklist: [
    { key: 'dimensions', label: 'Dimensions match the order', required: true, kind: 'yes_no', passing_answer: true },
    { key: 'notes', label: 'Notes', required: false, kind: 'text' },
  ],
  defects: [{ defect: 'scratch', outcome: 'rework', rework_to: 'polishing' }],
  pass: { min_photos: 1, comment_required: false },
  customer: { visible: true, name: 'Quality check' },
  sampling: { inspect: 1, of_every: 10 },
};

/** Category key → workflow, its steps by step type key, with defects by key. */
const WORKFLOWS: Record<string, { key: string; name: string; steps: Record<string, unknown>[] }> = {
  cast_metal: {
    key: 'cast_metal',
    name: 'Cast metal parts',
    steps: [
      { key: 'print_pattern', name: 'Print pattern' },
      { key: 'casting_tree', name: 'Casting tree' },
      {
        key: 'casting',
        name: 'Casting',
        defects: [
          { defect: 'porosity', outcome: 'rework', rework_to: 'casting' },
          { defect: 'crack', outcome: 'scrap' },
        ],
        rework_targets: ['casting'],
        expected_minutes: '45',
        // Customers on a plan with progress emails hear once their order is cast.
        customer: { visible: true, name: 'Casting', email: true },
      },
      {
        key: 'polishing',
        name: 'Polishing',
        checklist: [surface],
        defects: [
          { defect: 'scratch', outcome: 'rework', rework_to: 'polishing' },
          { defect: 'porosity', outcome: 'rework', rework_to: 'casting' },
        ],
        rework_targets: ['casting', 'polishing'],
        fail: { min_photos: 1, comment_required: true },
        expected_minutes: '20',
        customer: { visible: true, name: 'Finishing' },
        // Raw parts skip polishing; gold plating adds plating (option values by key, in the finish group).
        runs: { when: 'not_chosen', option_values: ['raw'] },
      },
      {
        key: 'plating',
        name: 'Plating',
        customer: { visible: true, name: 'Finishing' },
        runs: { when: 'chosen', option_values: ['gold_plated'] },
      },
      { ...finalQc, rework_targets: ['polishing'] },
      { key: 'packing', name: 'Packing' },
    ],
  },
  printed_parts: {
    key: 'printed_parts',
    name: 'Printed parts',
    steps: [
      { key: 'print', name: 'Print', customer: { visible: true, name: 'Printing' } },
      { key: 'cure', name: 'Cure' },
      {
        key: 'finish',
        name: 'Finish',
        checklist: [surface],
        defects: [{ defect: 'scratch', outcome: 'rework', rework_to: 'finish' }],
        rework_targets: ['finish'],
        customer: { visible: true, name: 'Finishing' },
      },
      // The workspace checks and packs prints itself: a print partner's part ends at finish, its payout step.
      // Only staff holding the Final QC skill may pass or fail prints there.
      {
        ...finalQc,
        defects: [{ defect: 'scratch', outcome: 'rework', rework_to: 'finish' }],
        rework_targets: ['finish'],
        done_by: 'workspace',
        required_skill: 'Final QC',
      },
      { key: 'packing', name: 'Packing', done_by: 'workspace' },
    ],
  },
  // A set is put together once every part is ready (held by Workflow); a crack scraps the set.
  assemblies: {
    key: 'assemblies',
    name: 'Assemblies',
    steps: [
      {
        key: 'assembly',
        name: 'Assembly',
        defects: [{ defect: 'crack', outcome: 'scrap' }],
        customer: { visible: true, name: 'Assembly' },
      },
      { ...finalQc, defects: [], rework_targets: [] },
      { key: 'packing', name: 'Packing' },
    ],
  },
};

export interface WorkflowSeedOptions {
  /** Uploads the demo SOP file. Without one, no SOP is seeded (a file needs an uploader). */
  uploaderId?: string;
}

export interface WorkflowSeedCounts {
  skills: number;
  defects: number;
  stepTypes: number;
  workflows: number;
}

/**
 * Seeds the demo skills and workflows into one workspace that already has the demo catalog and pricing,
 * each workflow assigned to its category. Idempotent: skills (by name, in any case), defects, step types
 * and workflows (by key) that exist are left as they are, and a category that has a workflow keeps it.
 */
export async function seedWorkflows(
  prisma: PrismaService,
  tenantId: string,
  options: WorkflowSeedOptions = {},
): Promise<WorkflowSeedCounts> {
  const created: WorkflowSeedCounts = { skills: 0, defects: 0, stepTypes: 0, workflows: 0 };

  await prisma.inTenant(tenantId, async (tx) => {
    const skillIds = new Map<string, string>();
    for (const name of SKILLS) {
      const existing = await tx.skill.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
      const row = existing ?? (await tx.skill.create({ data: { name } }));
      if (!existing) created.skills++;
      skillIds.set(name, row.id);
    }

    const defectIds = new Map<string, string>();
    for (const defect of DEFECTS) {
      const existing = await tx.defect.findFirst({ where: { key: defect.key } });
      const row = existing ?? (await tx.defect.create({ data: defect }));
      if (!existing) created.defects++;
      defectIds.set(defect.key, row.id);
    }

    for (const step of NOT_PRICED) {
      if (await tx.stepType.findFirst({ where: { key: step.key } })) continue;
      await tx.stepType.create({ data: { key: step.key, name: step.name, position: step.position, summaryGroup: null } });
      created.stepTypes++;
    }
    if (!(await tx.stepType.findFirst({ where: { key: TURNED_OFF.key } }))) {
      await tx.stepType.create({ data: { ...TURNED_OFF, summaryGroup: null, active: false } });
      created.stepTypes++;
    }
    const stepTypes = await tx.stepType.findMany({ select: { id: true, key: true, summaryGroup: true } });
    const stepTypeIds = new Map(stepTypes.map((row) => [row.key, row.id]));
    const priced = new Set(stepTypes.filter((row) => row.summaryGroup !== null).map((row) => row.id));

    const finishValues = new Map(
      (await tx.optionValue.findMany({ where: { group: { key: 'finish' } }, select: { id: true, key: true } })).map((row) => [row.key, row.id]),
    );

    for (const [categoryKey, workflow] of Object.entries(WORKFLOWS)) {
      const category = await tx.category.findFirst({ where: { key: categoryKey } });
      if (!category || (await tx.workflow.findFirst({ where: { key: workflow.key } }))) continue;

      // Keys and names become ids, then the steps are checked as the API would.
      const { steps } = workflowStepsSchema.parse({
        steps: workflow.steps.map(({ required_skill, runs, ...step }) => ({
          ...step,
          ...(runs
            ? {
                runs: {
                  when: (runs as { when: string }).when,
                  option_value_ids: (runs as { option_values: string[] }).option_values.map((key) => {
                    const id = finishValues.get(key);
                    if (!id) throw new Error(`The demo catalog has no finish value ${key}`);
                    return id;
                  }),
                },
              }
            : {}),
          ...(required_skill ? { required_skill_id: skillIds.get(required_skill as string) } : {}),
          step_type_id: stepTypeIds.get(step.key as string),
          defects: ((step.defects ?? []) as { defect: string }[]).map(({ defect, ...rest }) => ({
            ...rest,
            defect_id: defectIds.get(defect),
          })),
        })),
      });
      const row = await tx.workflow.create({ data: { key: workflow.key, name: workflow.name } });
      const version = await tx.workflowVersion.create({ data: { workflowId: row.id, number: 1, createdByUserId: null } });
      const stepRows = await tx.workflowStep.createManyAndReturn({
        select: { id: true, key: true },
        data: steps.map((step, position) => {
          const config: StepConfig = {
            checklist: step.checklist,
            defects: step.defects,
            rework_targets: step.rework_targets,
            pass: step.pass,
            fail: step.fail,
            customer: step.customer,
            required_skill_id: step.required_skill_id,
            sampling: step.sampling,
          };
          return {
            versionId: version.id,
            position,
            key: step.key,
            name: step.name,
            stepTypeId: step.step_type_id,
            priced: priced.has(step.step_type_id),
            runs: toRunsColumn(step.runs.when === 'always' ? { when: 'always' } : { when: step.runs.when, optionValueIds: step.runs.option_value_ids }),
            doneBy: step.done_by ?? 'partner',
            config: config as Prisma.InputJsonValue,
            expectedMinutes: step.expected_minutes,
          };
        }),
      });
      const stepIds = new Map(stepRows.map((row) => [row.key, row.id]));
      await tx.workflowStepOption.createMany({
        data: steps.flatMap((step) =>
          step.runs.when === 'always'
            ? []
            : step.runs.option_value_ids.map((optionValueId) => ({ stepId: stepIds.get(step.key)!, optionValueId })),
        ),
      });
      // The cast workflow's casting step carries an SOP, created only with the workflow.
      if (options.uploaderId && workflow.key === 'cast_metal') {
        const file = await tx.file.create({
          data: { kind: 'document', name: 'Casting SOP.pdf', ownerType: 'workflow', ownerId: row.id, createdByUserId: options.uploaderId },
        });
        const sop = await tx.fileVersion.create({
          data: {
            fileId: file.id,
            number: 1,
            storageKey: `seed/workflows/${row.id}/casting-sop.pdf`,
            originalName: 'Casting SOP.pdf',
            contentType: 'application/pdf',
            size: 0,
            status: 'uploaded',
            uploadedByUserId: options.uploaderId,
            completedAt: new Date(),
          },
        });
        await tx.workflowStep.updateMany({ where: { versionId: version.id, key: 'casting' }, data: { sopFileVersionId: sop.id } });
      }
      if (!category.workflowId) {
        await tx.category.update({ where: { id: category.id }, data: { workflowId: row.id } });
      }
      created.workflows++;
    }
  });

  return created;
}
