import { isDeepStrictEqual } from 'node:util';
import type { PrismaService } from '../database/prisma.service';
import type { Prisma } from '../generated/prisma/client';
import { toRunsColumn } from '../modules/workflow/applicable-steps';
import {
  defectDefaultsSchema,
  EMPTY_STEP_TYPE_CONFIG,
  runRuleOf,
  stepTypeDefaultsSchema,
  workflowStepsSchema,
} from '../modules/workflow/workflow-config';
import type { StepConfig, StepTypeConfig } from '../modules/workflow/workflow-config';
import type { ObjectStorage } from '../storage/object-storage';

// Demo workflows for the demo catalog and pricing (`seed-catalog.ts`, `seed-pricing.ts`): the checked
// steps printed and cast parts go through, from making to packing. Every step type a demo product
// prices has a step, so every demo product can be quoted.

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

/** A defect's defaults, by defect key. The step type it goes back to is named by key; none is the same step. */
export const DEFECT_DEFAULTS: Record<string, { description: string; outcome: string; rework_to?: string }> = {
  porosity: { description: 'Small holes or voids in a cast surface.', outcome: 'rework', rework_to: 'casting' },
  scratch: { description: 'A visible line or mark on a finished surface.', outcome: 'rework' },
  crack: { description: "A split through the part; it can't be repaired.", outcome: 'scrap' },
};

interface StepTypeSeed {
  description: string;
  checklist?: unknown[];
  defects?: { defect: string; outcome: string; rework_to?: string }[];
  pass?: unknown;
  fail?: unknown;
  customer?: unknown;
  sampling?: unknown;
  expected_minutes?: string;
}

/** A step type's defaults, by step type key: what the seeded workflows use today. All are done by a partner, with no skill. */
export const STEP_TYPE_DEFAULTS: Record<string, StepTypeSeed> = {
  print_pattern: { description: 'Print the wax or resin pattern a part is cast from.' },
  casting_tree: { description: 'Join the patterns into a tree for casting.' },
  casting: {
    description: 'Cast the metal parts from the tree.',
    defects: [
      { defect: 'porosity', outcome: 'rework', rework_to: 'casting' },
      { defect: 'crack', outcome: 'scrap' },
    ],
    expected_minutes: '45',
    customer: { visible: true, name: 'Casting', email: true },
  },
  polishing: {
    description: 'Polish cast parts to a smooth finish.',
    checklist: [surface],
    defects: [
      { defect: 'scratch', outcome: 'rework' },
      { defect: 'porosity', outcome: 'rework', rework_to: 'casting' },
    ],
    fail: { min_photos: 1, comment_required: true },
    expected_minutes: '20',
    customer: { visible: true, name: 'Finishing' },
  },
  plating: { description: 'Plate the part in the chosen finish.', customer: { visible: true, name: 'Finishing' } },
  engraving: { description: 'Engrave text or a pattern into the part.' },
  hand_engraving: { description: 'Engrave by hand.' },
  print: { description: 'Print the part.', customer: { visible: true, name: 'Printing' } },
  cure: { description: 'Cure printed resin parts.' },
  finish: {
    description: 'Clean up and finish printed parts.',
    checklist: [surface],
    defects: [{ defect: 'scratch', outcome: 'rework' }],
    customer: { visible: true, name: 'Finishing' },
  },
  assembly: {
    description: "Put a set's parts together.",
    defects: [{ defect: 'crack', outcome: 'scrap' }],
    customer: { visible: true, name: 'Assembly' },
  },
  final_qc: {
    description: 'Check the finished parts against the order.',
    checklist: finalQc.checklist,
    defects: [{ defect: 'scratch', outcome: 'rework', rework_to: 'polishing' }],
    pass: finalQc.pass,
    customer: finalQc.customer,
    sampling: finalQc.sampling,
  },
  packing: { description: 'Pack the order for shipping.' },
};

/** A small, valid one-page PDF: the demo's Casting SOP, with real bytes behind its file. */
function castingSopPdf(): Buffer {
  const text = 'BT /F1 18 Tf 24 80 Td (Casting SOP) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

export interface WorkflowSeedOptions {
  /** Uploads the demo SOP file. Without one, no SOP is seeded (a file needs an uploader). */
  uploaderId?: string;
  /** Holds the demo SOP's bytes. Without one, no SOP is seeded either. */
  storage?: ObjectStorage;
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
    const stepTypes = await tx.stepType.findMany();
    const stepTypeIds = new Map(stepTypes.map((row) => [row.key, row.id]));
    const priced = new Set(stepTypes.filter((row) => row.summaryGroup !== null).map((row) => row.id));

    // Defaults go only to a row still at every migration default, so a re-run never overwrites an edit.
    for (const defect of await tx.defect.findMany()) {
      const raw = DEFECT_DEFAULTS[defect.key];
      if (!raw || defect.description !== null || defect.outcome !== 'rework' || defect.reworkStepTypeId !== null) continue;
      const defaults = defectDefaultsSchema.parse({
        description: raw.description,
        outcome: raw.outcome,
        rework_to_step_type_id: raw.rework_to ? stepTypeIds.get(raw.rework_to) : null,
      });
      await tx.defect.update({
        where: { id: defect.id },
        data: { description: defaults.description, outcome: defaults.outcome, reworkStepTypeId: defaults.rework_to_step_type_id },
      });
    }
    /** Keys of the step types whose defaults this run wrote: the only ones it may also give an SOP. */
    const defaultsWritten = new Set<string>();
    for (const row of stepTypes) {
      const raw = STEP_TYPE_DEFAULTS[row.key];
      const untouched =
        row.description === null &&
        row.doneBy === 'partner' &&
        row.requiredSkillId === null &&
        row.sopFileVersionId === null &&
        row.expectedMinutes === null &&
        isDeepStrictEqual(row.config, EMPTY_STEP_TYPE_CONFIG);
      if (!raw || !untouched) continue;
      const defaults = stepTypeDefaultsSchema.parse({
        ...raw,
        defects: (raw.defects ?? []).map(({ defect, rework_to, ...rest }) => ({
          ...rest,
          defect_id: defectIds.get(defect),
          rework_to_step_type_id: rework_to ? stepTypeIds.get(rework_to) : null,
        })),
      });
      const config: StepTypeConfig = {
        checklist: defaults.checklist,
        defects: defaults.defects,
        pass: defaults.pass,
        fail: defaults.fail,
        customer: defaults.customer,
        sampling: defaults.sampling,
      };
      await tx.stepType.update({
        where: { id: row.id },
        data: {
          description: defaults.description,
          doneBy: defaults.done_by,
          requiredSkillId: defaults.required_skill_id,
          expectedMinutes: defaults.expected_minutes,
          config: config as unknown as Prisma.InputJsonValue,
        },
      });
      defaultsWritten.add(row.key);
    }

    // Casting's SOP is a real file owned by the step type, seeded with its other defaults: only in the run that
    // wrote them, and only while it has no SOP files at all. A re-run never adds a second file, brings back an
    // SOP someone removed, or adds one to a Casting someone edited.
    const casting = await tx.stepType.findFirst({ where: { key: 'casting' } });
    let castingSopVersionId = casting?.sopFileVersionId ?? null;
    const hasSopFiles = casting ? (await tx.file.count({ where: { ownerType: 'step_type', ownerId: casting.id } })) > 0 : false;
    if (
      casting &&
      defaultsWritten.has('casting') &&
      castingSopVersionId === null &&
      !hasSopFiles &&
      options.uploaderId &&
      options.storage
    ) {
      const bytes = castingSopPdf();
      const storageKey = `seed/step-types/${casting.id}/casting-sop.pdf`;
      await options.storage.put(storageKey, bytes, 'application/pdf');
      const file = await tx.file.create({
        data: { kind: 'document', name: 'Casting SOP.pdf', ownerType: 'step_type', ownerId: casting.id, createdByUserId: options.uploaderId },
      });
      const sop = await tx.fileVersion.create({
        data: {
          fileId: file.id,
          number: 1,
          storageKey,
          originalName: 'Casting SOP.pdf',
          contentType: 'application/pdf',
          size: bytes.length,
          status: 'uploaded',
          uploadedByUserId: options.uploaderId,
          completedAt: new Date(),
        },
      });
      await tx.stepType.update({ where: { id: casting.id }, data: { sopFileVersionId: sop.id } });
      castingSopVersionId = sop.id;
    }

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
            runs: toRunsColumn(runRuleOf(step.runs) ?? { when: 'always' }),
            doneBy: step.done_by ?? 'partner',
            config: config as Prisma.InputJsonValue,
            expectedMinutes: step.expected_minutes,
          };
        }),
      });
      const stepIds = new Map(stepRows.map((row) => [row.key, row.id]));
      await tx.workflowStepOption.createMany({
        data: steps.flatMap((step) =>
          step.runs === undefined || step.runs.when === 'always'
            ? []
            : step.runs.option_value_ids.map((optionValueId) => ({ stepId: stepIds.get(step.key)!, optionValueId })),
        ),
      });
      // The cast workflow's casting step uses the Casting step type's SOP, when it has one.
      if (castingSopVersionId && workflow.key === 'cast_metal') {
        await tx.workflowStep.updateMany({ where: { versionId: version.id, key: 'casting' }, data: { sopFileVersionId: castingSopVersionId } });
      }
      if (!category.workflowId) {
        await tx.category.update({ where: { id: category.id }, data: { workflowId: row.id } });
      }
      created.workflows++;
    }
  });

  return created;
}
