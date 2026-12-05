import type { Prisma } from '../../generated/prisma/client';
import type { DefectUsage, NamedRef, StepTypeUsage, WorkflowUse } from './workflow-response';
import type { StepConfig, StepTypeConfig } from './workflow-config';

export type { DefectUsage, StepTypeUsage } from './workflow-response';

export interface CurrentWorkflowStep {
  workflow: { id: string; name: string };
  key: string;
  name: string;
  stepTypeId: string;
  config: StepConfig;
}

const byName = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** The steps of each workflow's current version (its highest number), by workflow name, then step position. */
export async function currentWorkflowSteps(tx: Prisma.TransactionClient): Promise<CurrentWorkflowStep[]> {
  const workflows = await tx.workflow.findMany({
    select: {
      id: true,
      name: true,
      versions: {
        orderBy: { number: 'desc' },
        take: 1,
        select: { steps: { orderBy: { position: 'asc' }, select: { key: true, name: true, stepTypeId: true, config: true } } },
      },
    },
  });
  return [...workflows].sort(byName).flatMap((workflow) =>
    (workflow.versions[0]?.steps ?? []).map((step) => ({
      workflow: { id: workflow.id, name: workflow.name },
      key: step.key,
      name: step.name,
      stepTypeId: step.stepTypeId,
      config: step.config as unknown as StepConfig,
    })),
  );
}

const useOf = (step: CurrentWorkflowStep): WorkflowUse => ({ workflow: step.workflow, step: { key: step.key, name: step.name } });

/**
 * Where each step type (`ids`, or every one) is used: the steps of current workflow versions.
 * A fixed number of queries, however many step types.
 */
export async function stepTypeUsage(tx: Prisma.TransactionClient, ids?: string[]): Promise<Map<string, StepTypeUsage>> {
  const stepTypeIds = ids ?? (await tx.stepType.findMany({ select: { id: true } })).map((row) => row.id);
  const usage = new Map<string, StepTypeUsage>(stepTypeIds.map((id) => [id, { workflows: [] }]));
  for (const step of await currentWorkflowSteps(tx)) {
    usage.get(step.stepTypeId)?.workflows.push(useOf(step));
  }
  return usage;
}

/**
 * The turned-off ones among `ids`, with their names. Takes a share lock on the rows, so turning one off
 * (which locks `FOR UPDATE` and checks use) can't slip in between this check and the add that follows.
 */
export async function inactiveStepTypes(tx: Prisma.TransactionClient, ids: string[]): Promise<Map<string, { name: string }>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await tx.$queryRaw<{ id: string; name: string; active: boolean }[]>`
    SELECT id, name, active FROM step_type WHERE id = ANY(${ids}::uuid[]) FOR SHARE`;
  return new Map(rows.filter((row) => !row.active).map((row) => [row.id, { name: row.name }]));
}

/** Which current workflow steps list each defect (`config.defects`), by workflow name, then step position. */
export async function defectUsage(tx: Prisma.TransactionClient): Promise<Map<string, Pick<DefectUsage, 'workflows'>>> {
  const usage = new Map<string, Pick<DefectUsage, 'workflows'>>();
  for (const step of await currentWorkflowSteps(tx)) {
    const defectIds = new Set((step.config.defects ?? []).map((defect) => defect.defect_id));
    for (const defectId of defectIds) {
      const entry = usage.get(defectId) ?? { workflows: [] };
      entry.workflows.push(useOf(step));
      usage.set(defectId, entry);
    }
  }
  return usage;
}

/** Who points at what through step type and defect defaults; each list by name, then id. */
export interface DefaultsUsage {
  /** By defect id: the step types whose defaults allow it. */
  defectStepTypes: Map<string, NamedRef[]>;
  /** By step type id: the step types whose defaults send a defect's rework there. */
  reworkStepTypes: Map<string, NamedRef[]>;
  /** By step type id: the defects that send their rework there. */
  reworkDefects: Map<string, NamedRef[]>;
  /** By skill id: the step types whose defaults require it. */
  skillStepTypes: Map<string, NamedRef[]>;
}

function addTo(map: Map<string, NamedRef[]>, id: string, ref: NamedRef): void {
  const list = map.get(id);
  if (list) {
    list.push(ref);
  } else {
    map.set(id, [ref]);
  }
}

/**
 * The other step types and the defects whose defaults send rework to one step type: `defaultsUsage`'s
 * `reworkStepTypes` and `reworkDefects` for one id, without reading every row. Sorted by name, then id.
 */
export async function reworkUsage(tx: Prisma.TransactionClient, stepTypeId: string): Promise<{ step_types: NamedRef[]; defects: NamedRef[] }> {
  const stepTypes = await tx.$queryRaw<NamedRef[]>`
    SELECT id, key, name FROM step_type
    WHERE id <> ${stepTypeId}::uuid
      AND config->'defects' @> jsonb_build_array(jsonb_build_object('rework_to_step_type_id', ${stepTypeId}::text))`;
  const defects = await tx.defect.findMany({ where: { reworkStepTypeId: stepTypeId }, select: { id: true, key: true, name: true } });
  return { step_types: [...stepTypes].sort(byName), defects: [...defects].sort(byName) };
}

/** The step type and defect defaults that point at defects, step types and skills. Two queries, however many rows. */
export async function defaultsUsage(tx: Prisma.TransactionClient): Promise<DefaultsUsage> {
  const stepTypes = await tx.stepType.findMany({ select: { id: true, key: true, name: true, requiredSkillId: true, config: true } });
  const defects = await tx.defect.findMany({
    where: { reworkStepTypeId: { not: null } },
    select: { id: true, key: true, name: true, reworkStepTypeId: true },
  });
  const usage: DefaultsUsage = {
    defectStepTypes: new Map(),
    reworkStepTypes: new Map(),
    reworkDefects: new Map(),
    skillStepTypes: new Map(),
  };
  for (const stepType of [...stepTypes].sort(byName)) {
    const ref = { id: stepType.id, key: stepType.key, name: stepType.name };
    const listed = (stepType.config as unknown as StepTypeConfig).defects ?? [];
    // A set each, so a step type naming a defect or a rework step twice shows once.
    const defectIds = new Set(listed.map((defect) => defect.defect_id));
    // A step type sending rework back to itself doesn't list itself as a user.
    const reworkIds = new Set(
      listed.flatMap((defect) =>
        defect.rework_to_step_type_id && defect.rework_to_step_type_id !== stepType.id ? [defect.rework_to_step_type_id] : [],
      ),
    );
    defectIds.forEach((id) => addTo(usage.defectStepTypes, id, ref));
    reworkIds.forEach((id) => addTo(usage.reworkStepTypes, id, ref));
    if (stepType.requiredSkillId) {
      addTo(usage.skillStepTypes, stepType.requiredSkillId, ref);
    }
  }
  for (const defect of [...defects].sort(byName)) {
    if (defect.reworkStepTypeId) {
      addTo(usage.reworkDefects, defect.reworkStepTypeId, { id: defect.id, key: defect.key, name: defect.name });
    }
  }
  return usage;
}
