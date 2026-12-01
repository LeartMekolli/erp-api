import { ConflictException } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma, StepType } from '../../generated/prisma/client';
import type { WorkflowStepType } from './workflow-response';

/** The query of both step type lists: turned-off step types are left out unless asked for. */
export const listStepTypesQuerySchema = z.object({ include_inactive: z.enum(['true', 'false']).optional() });

/** A step type as workflow editors see it: no position, summary group or prices. */
export function toWorkflowStepType(row: StepType): WorkflowStepType {
  return { id: row.id, key: row.key, name: row.name, priced: row.summaryGroup !== null, active: row.active };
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
