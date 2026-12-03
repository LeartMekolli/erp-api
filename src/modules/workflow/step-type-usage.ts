import type { Prisma } from '../../generated/prisma/client';
import type { DefectUsage, StepTypeUsage, WorkflowUse } from './workflow-response';
import type { StepConfig } from './workflow-config';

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
export async function defectUsage(tx: Prisma.TransactionClient): Promise<Map<string, DefectUsage>> {
  const usage = new Map<string, DefectUsage>();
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
