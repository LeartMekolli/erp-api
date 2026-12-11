import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import type { TenantAuth } from '../identity/auth-context';
import { pricingChanges } from './applicable-steps';
import type { RunnableStep } from './applicable-steps';
import { runnable } from './coverage';

/**
 * What customers are charged follows the priced steps of a product's workflow, so anything that changes
 * them needs `pricing.write`: a workflow's steps, a workflow assignment, or a product's category.
 */

/** The steps of a workflow's latest version as the run rules read them; none for no workflow or no version. */
export async function runnableSteps(tx: Prisma.TransactionClient, workflowId: string | null): Promise<RunnableStep[]> {
  if (workflowId === null) {
    return [];
  }
  const latest = await tx.workflowVersion.findFirst({
    where: { workflowId },
    orderBy: { number: 'desc' },
    include: { steps: { include: { stepType: true, options: { select: { optionValueId: true } } }, orderBy: { position: 'asc' } } },
  });
  return (latest?.steps ?? []).map(runnable);
}

/** A change to the priced steps is a 403 `pricing_permission_required` naming them, for anyone without `pricing.write`. */
export function requirePricingWrite(auth: TenantAuth, before: RunnableStep[], after: RunnableStep[]): void {
  const steps = pricingChanges(before, after);
  if (steps.length > 0 && !auth.permissions.has('pricing.write')) {
    throw new ForbiddenException({
      code: 'pricing_permission_required',
      message: 'Changing what customers are charged needs pricing.write',
      steps,
    });
  }
}

/**
 * Holds off new versions of the workflows a check compares until it commits: a step save
 * takes the workflow FOR UPDATE (setSteps). Locked in id order so two checks can't deadlock.
 */
export async function lockWorkflows(tx: Prisma.TransactionClient, workflowIds: (string | null)[]): Promise<void> {
  const ids = [...new Set(workflowIds.filter((id): id is string => id !== null))].sort();
  for (const id of ids) {
    await tx.$queryRaw`SELECT id FROM workflow WHERE id = ${id}::uuid FOR SHARE`;
  }
}
