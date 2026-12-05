import { ConflictException } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma, StepType } from '../../generated/prisma/client';
import type { DoneBy } from './partner-steps';
import type { ReworkStepTypeRef, StepTypeDetail, StepTypeListUsage, WorkflowStepType } from './workflow-response';
import type { StepTypeConfig } from './workflow-config';

/** The query of both step type lists: turned-off step types are left out unless asked for. */
export const listStepTypesQuerySchema = z.object({ include_inactive: z.enum(['true', 'false']).optional() });

/** A step type as workflow editors see it: no position, summary group or prices. */
export function toWorkflowStepType(row: StepType): WorkflowStepType {
  return { id: row.id, key: row.key, name: row.name, priced: row.summaryGroup !== null, active: row.active };
}

/** What a step type's detail reads besides its own columns. */
export const stepTypeDetailInclude = {
  requiredSkill: true,
  sopFileVersion: { include: { file: true } },
} as const satisfies Prisma.StepTypeInclude;
export type StepTypeDetailRow = Prisma.StepTypeGetPayload<{ include: typeof stepTypeDetailInclude }>;

/** The rows a step type's config points at, and where the step type is used. */
export interface StepTypeDetailRefs {
  /** The defects its defaults allow, by id. */
  defects: Map<string, { id: string; key: string; name: string; active: boolean; description: string | null }>;
  /** The step types its defaults send a rework to, by id. */
  stepTypes: Map<string, ReworkStepTypeRef>;
  usedBy: StepTypeListUsage;
}

/** A step type with all its defaults, as the routes answer. */
export function toStepTypeDetail(row: StepTypeDetailRow, refs: StepTypeDetailRefs): StepTypeDetail {
  const config = row.config as unknown as StepTypeConfig;
  return {
    ...toWorkflowStepType(row),
    description: row.description,
    done_by: row.doneBy as DoneBy,
    required_skill: row.requiredSkill
      ? { id: row.requiredSkill.id, name: row.requiredSkill.name, archived: row.requiredSkill.archivedAt !== null }
      : null,
    expected_minutes: row.expectedMinutes?.toFixed() ?? null,
    checklist: config.checklist,
    defects: config.defects.map((entry) => ({
      defect: refs.defects.get(entry.defect_id)!,
      outcome: entry.outcome,
      rework_to_step_type: entry.rework_to_step_type_id ? (refs.stepTypes.get(entry.rework_to_step_type_id) ?? null) : null,
    })),
    pass: config.pass,
    fail: config.fail,
    customer: config.customer.visible ? { ...config.customer, email: config.customer.email ?? false } : config.customer,
    sampling: config.sampling,
    sop_file_version_id: row.sopFileVersionId,
    sop: row.sopFileVersion
      ? { file_id: row.sopFileVersion.fileId, file_version_id: row.sopFileVersion.id, name: row.sopFileVersion.file.name }
      : null,
    used_by: refs.usedBy,
  };
}

/**
 * The one name check for every way a step type gets a name: a name another step type has, in any case, is a
 * 409 `name_taken` with that step type. `exceptId` is the step type being renamed, which may change its own case.
 */
export async function assertStepTypeNameFree(tx: Prisma.TransactionClient, name: string, exceptId?: string): Promise<void> {
  const same = await tx.stepType.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    orderBy: { id: 'asc' },
  });
  if (same) {
    throw new ConflictException({
      code: 'name_taken',
      message: 'A step with this name already exists',
      step_type: toWorkflowStepType(same),
    });
  }
}
