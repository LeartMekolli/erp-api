import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma, StepType, Workflow, WorkflowVersion } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { conflictOnDuplicate, keySchema } from '../pricing/decimals';
import { freeKeyFromName } from '../pricing/key-from-name';
import { stepTypeKeyFor } from '../pricing/step-types.service';
import type { WorkflowStepRow } from './coverage';
import { payoutStepId } from './partner-steps';
import type { DoneBy } from './partner-steps';
import type { StepConfig, WorkflowStepsInput } from './workflow-config';
import type {
  CategoryWorkflowResponse,
  ProductWorkflowResponse,
  WorkflowResponse,
  WorkflowStepResponse,
  WorkflowStepTypeResponse,
  WorkflowSummaryResponse,
  WorkflowUsage,
  WorkflowVersionResponse,
} from './workflow-response';

const nameSchema = z.string().trim().min(1).max(200);

export const createWorkflowSchema = z.object({
  /** Left out: made from the name, numbered when taken (`cast_rings`, `cast_rings_2`). */
  key: keySchema.optional(),
  name: nameSchema,
});
export const renameWorkflowSchema = z.object({ name: nameSchema });
export const assignWorkflowSchema = z.object({ workflow_id: z.uuid() });
export const createWorkflowStepTypeSchema = z.object({ name: nameSchema });

type VersionRow = WorkflowVersion & { steps: WorkflowStepRow[] };

/** What `usageOf` needs of a workflow row. */
const usageInclude = {
  versions: {
    select: { number: true, createdAt: true, _count: { select: { steps: true } } },
    orderBy: { number: 'desc' },
    take: 1,
  },
  categories: { select: { id: true, name: true }, orderBy: { name: 'asc' } },
  _count: { select: { products: true } },
} as const satisfies Prisma.WorkflowInclude;
type UsageRow = Prisma.WorkflowGetPayload<{ include: typeof usageInclude }>;

/** Step types go after the last one in chain order, within what the pricing routes accept. */
const STEP_POSITION_GAP = 10;
const MAX_STEP_POSITION = 10_000;

/** Workflows, their immutable versions, and which categories and products use them (D33, D34). */
@Injectable()
export class WorkflowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async create(auth: TenantAuth, input: z.infer<typeof createWorkflowSchema>): Promise<WorkflowSummaryResponse> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        const key =
          input.key ??
          (await freeKeyFromName(tx, { tenantId: auth.tenantId, table: 'workflow' }, input.name, 'workflow', async (base) =>
            (await tx.workflow.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key),
          ));
        const row = await tx.workflow.create({ data: { key, name: input.name }, include: usageInclude });
        const created = toSummary(row);
        await this.record(tx, auth, { type: 'workflow', id: row.id }, undefined, { key: row.key, name: row.name });
        return created;
      });
    } catch (error) {
      conflictOnDuplicate(error, input.key ? `A workflow with key ${input.key} already exists` : 'Another workflow took that key meanwhile');
    }
  }

  /** Only the name changes; the key stays. */
  async rename(auth: TenantAuth, id: string, input: z.infer<typeof renameWorkflowSchema>): Promise<WorkflowSummaryResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const before = await this.find(tx, id);
      const row = await tx.workflow.update({ where: { id }, data: { name: input.name }, include: usageInclude });
      if (before.name !== row.name) {
        await this.record(tx, auth, { type: 'workflow', id }, { name: before.name }, { name: row.name });
      }
      return toSummary(row);
    });
  }

  async list(tenantId: string): Promise<WorkflowSummaryResponse[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.workflow.findMany({ orderBy: { key: 'asc' }, include: usageInclude });
      return rows.map(toSummary);
    });
  }

  async get(tenantId: string, id: string): Promise<WorkflowResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const workflow = await tx.workflow.findUnique({ where: { id }, include: usageInclude });
      if (!workflow) {
        throw new NotFoundException('Workflow not found');
      }
      const latest = await tx.workflowVersion.findFirst({
        where: { workflowId: id },
        orderBy: { number: 'desc' },
        include: versionInclude,
      });
      return {
        id: workflow.id,
        key: workflow.key,
        name: workflow.name,
        current_version: latest ? await this.toVersion(tx, latest) : null,
        ...usageOf(workflow),
      };
    });
  }

  /** Every step type by name, for picking a workflow step's type; no position, summary group or prices. */
  async stepTypes(tenantId: string): Promise<WorkflowStepTypeResponse[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.stepType.findMany({ orderBy: [{ name: 'asc' }, { key: 'asc' }] });
      return rows.map(toWorkflowStepType);
    });
  }

  /**
   * A step type made from inside a workflow: its key from the name, after the last step type in chain
   * order, and not priced, so Pricing gives it a summary group and a price later. A name a step type
   * already has, in any case, is a 409 `name_taken` naming that step type.
   */
  async createStepType(auth: TenantAuth, input: z.infer<typeof createWorkflowStepTypeSchema>): Promise<WorkflowStepTypeResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      // Takes the step type key lock first, so two creates of the same name can't both pass the name check.
      const key = await stepTypeKeyFor(tx, auth.tenantId, input.name);
      const same = await tx.stepType.findFirst({ where: { name: { equals: input.name, mode: 'insensitive' } }, orderBy: { id: 'asc' } });
      if (same) {
        throw new ConflictException({
          code: 'name_taken',
          message: 'A step with this name already exists',
          step_type: toWorkflowStepType(same),
        });
      }
      const last = await tx.stepType.aggregate({ _max: { position: true } });
      const position = Math.min((last._max.position ?? 0) + STEP_POSITION_GAP, MAX_STEP_POSITION);
      const row = await tx.stepType.create({ data: { key, name: input.name, position, summaryGroup: null } });
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'pricing.changed',
        subject: { type: 'step_type', id: row.id },
        after: { id: row.id, key: row.key, name: row.name, position: row.position, summary_group: null, priced: false },
      });
      return toWorkflowStepType(row);
    });
  }

  async version(tenantId: string, id: string, number: number): Promise<WorkflowVersionResponse> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      await this.find(tx, id);
      const version = await tx.workflowVersion.findFirst({ where: { workflowId: id, number }, include: versionInclude });
      if (!version) {
        throw new NotFoundException('Workflow version not found');
      }
      return this.toVersion(tx, version);
    });
  }

  /** Replaces the steps by adding the next version; pieces already started keep theirs (D34). */
  async setSteps(auth: TenantAuth, id: string, input: WorkflowStepsInput): Promise<WorkflowVersionResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      // Two edits at once would both pick the same next number; the second waits here instead.
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workflow WHERE id = ${id}::uuid FOR UPDATE`;
      if (locked.length === 0) {
        throw new NotFoundException('Workflow not found');
      }
      if (input.based_on_version !== undefined) {
        // Read under the lock: a save that got here first has already added its version.
        const current = await tx.workflowVersion.findFirst({ where: { workflowId: id }, orderBy: { number: 'desc' }, select: { number: true } });
        const currentNumber = current?.number ?? null;
        if (currentNumber !== input.based_on_version) {
          throw new ConflictException({
            code: 'version_changed',
            message: 'Someone else saved this workflow meanwhile',
            current_version: currentNumber,
          });
        }
      }
      const latest = await tx.workflowVersion.findFirst({
        where: { workflowId: id },
        orderBy: { number: 'desc' },
        include: { steps: { select: { key: true, doneBy: true, config: true } } },
      });
      const currentSteps = new Map((latest?.steps ?? []).map((step) => [step.key, step.config as StepConfig]));
      await this.checkReferences(tx, input, currentSteps);
      const stepTypes = await tx.stepType.findMany({
        where: { id: { in: input.steps.map((step) => step.step_type_id) } },
        select: { id: true, summaryGroup: true },
      });
      const priced = new Set(stepTypes.filter((type) => type.summaryGroup !== null).map((type) => type.id));

      // A step sent without `done_by` keeps who does it now; a new one is the partner's.
      const before = new Map((latest?.steps ?? []).map((step) => [step.key, step.doneBy as DoneBy]));
      const doneBy = new Map(input.steps.map((step) => [step.key, step.done_by ?? before.get(step.key) ?? 'partner']));
      if (input.payout_step !== undefined && doneBy.get(input.payout_step) !== 'partner') {
        throw new BadRequestException({
          message: 'The payout step must be a partner step',
          errors: [{ path: 'payout_step', message: `${input.payout_step} is not a partner step of the workflow` }],
        });
      }
      await this.checkSkills(tx, input, doneBy, currentSteps);

      const version = await tx.workflowVersion.create({
        data: { workflowId: id, number: (latest?.number ?? 0) + 1, createdByUserId: auth.userId },
      });
      await tx.workflowStep.createMany({
        data: input.steps.map((step, position) => {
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
            doneBy: doneBy.get(step.key)!,
            config: config as Prisma.InputJsonValue,
            sopFileVersionId: step.sop_file_version_id,
            expectedMinutes: step.expected_minutes,
          };
        }),
      });
      if (input.payout_step !== undefined) {
        // The schema has checked it names a partner step of these steps.
        const payout = await tx.workflowStep.findUniqueOrThrow({
          where: { versionId_key: { versionId: version.id, key: input.payout_step } },
          select: { id: true },
        });
        await tx.workflowVersion.update({ where: { id: version.id }, data: { payoutStepId: payout.id } });
      }

      const created = await this.toVersion(
        tx,
        await tx.workflowVersion.findUniqueOrThrow({ where: { id: version.id }, include: versionInclude }),
      );
      await this.record(tx, auth, { type: 'workflow', id }, undefined, { version: created.number, steps: created.steps });
      return created;
    });
  }

  async setCategory(auth: TenantAuth, categoryId: string, workflowId: string): Promise<CategoryWorkflowResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const category = await tx.category.findUnique({ where: { id: categoryId }, select: { workflowId: true } });
      if (!category) {
        throw new NotFoundException('Category not found');
      }
      await this.find(tx, workflowId);
      await tx.category.update({ where: { id: categoryId }, data: { workflowId } });
      await this.record(tx, auth, { type: 'category_workflow', id: categoryId }, { workflow_id: category.workflowId }, {
        workflow_id: workflowId,
      });
      return { category_id: categoryId, workflow_id: workflowId };
    });
  }

  async productWorkflow(tenantId: string, productId: string): Promise<ProductWorkflowResponse> {
    return this.prisma.inTenant(tenantId, (tx) => this.productView(tx, productId));
  }

  async setProduct(auth: TenantAuth, productId: string, workflowId: string): Promise<ProductWorkflowResponse> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const before = await this.productView(tx, productId);
      await this.find(tx, workflowId);
      await tx.product.update({ where: { id: productId }, data: { workflowId } });
      const after = await this.productView(tx, productId);
      await this.record(tx, auth, { type: 'product_workflow', id: productId }, before, after);
      return after;
    });
  }

  /** The product goes back to its category's workflow. */
  async clearProduct(auth: TenantAuth, productId: string): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const before = await this.productView(tx, productId);
      await tx.product.update({ where: { id: productId }, data: { workflowId: null } });
      await this.record(tx, auth, { type: 'product_workflow', id: productId }, before, await this.productView(tx, productId));
    });
  }

  private async productView(tx: Prisma.TransactionClient, productId: string): Promise<ProductWorkflowResponse> {
    const product = await tx.product.findUnique({
      where: { id: productId },
      select: { workflow: true, category: { select: { workflow: true } } },
    });
    if (!product) {
      throw new NotFoundException('Product not found');
    }
    const workflow = product.workflow ?? product.category.workflow;
    return {
      product_id: productId,
      workflow: workflow ? { id: workflow.id, key: workflow.key, name: workflow.name } : null,
      own: product.workflow !== null,
    };
  }

  /**
   * Row-level security hides other workspaces' rows, so a foreign id is simply not found. An inactive
   * defect can't be added to a step, but a step that has it in the current version keeps it: turning a
   * defect off must not make a workflow impossible to save. `current` is the current version's steps by key.
   */
  private async checkReferences(
    tx: Prisma.TransactionClient,
    input: WorkflowStepsInput,
    current: Map<string, StepConfig>,
  ): Promise<void> {
    const stepTypeIds = [...new Set(input.steps.map((step) => step.step_type_id))];
    if ((await tx.stepType.count({ where: { id: { in: stepTypeIds } } })) !== stepTypeIds.length) {
      throw new NotFoundException('Step type not found');
    }
    const defectIds = [...new Set(input.steps.flatMap((step) => step.defects.map((defect) => defect.defect_id)))];
    const defects = new Map(
      (await tx.defect.findMany({ where: { id: { in: defectIds } }, select: { id: true, name: true, active: true } })).map(
        (defect) => [defect.id, defect],
      ),
    );
    if (defects.size !== defectIds.length) {
      throw new NotFoundException('Defect not found');
    }
    const errors = input.steps.flatMap((step, stepAt) => {
      const had = new Set((current.get(step.key)?.defects ?? []).map((defect) => defect.defect_id));
      return step.defects.flatMap(({ defect_id }, defectAt) => {
        const defect = defects.get(defect_id)!;
        if (defect.active || had.has(defect_id)) return [];
        return [{ path: `steps.${stepAt}.defects.${defectAt}.defect_id`, message: `${step.name} can't take ${defect.name}: it is turned off` }];
      });
    });
    if (errors.length > 0) {
      throw new BadRequestException({ message: errors.map((error) => error.message).join('; '), errors });
    }
    const sopIds = [...new Set(input.steps.flatMap((step) => (step.sop_file_version_id ? [step.sop_file_version_id] : [])))];
    if ((await tx.fileVersion.count({ where: { id: { in: sopIds } } })) !== sopIds.length) {
      throw new NotFoundException('SOP file version not found');
    }
  }

  /**
   * A step may require one skill from the catalogue that isn't archived, and only a step the workspace
   * does in-house: what a partner can do is its capabilities (Workflow 2 spec, goal 11). A step that
   * requires an archived skill in the current version may keep it (only the owner can move pieces there
   * until it changes), so archiving a skill doesn't make the workflow impossible to save.
   */
  private async checkSkills(
    tx: Prisma.TransactionClient,
    input: WorkflowStepsInput,
    doneBy: Map<string, DoneBy>,
    current: Map<string, StepConfig>,
  ): Promise<void> {
    const requiring = input.steps.filter((step) => step.required_skill_id !== null);
    const skillIds = [...new Set(requiring.map((step) => step.required_skill_id!))];
    const skills = new Map(
      (await tx.skill.findMany({ where: { id: { in: skillIds } }, select: { id: true, archivedAt: true } })).map((skill) => [
        skill.id,
        skill,
      ]),
    );
    const errors = requiring.flatMap((step) => {
      const path = `steps.${input.steps.indexOf(step)}.required_skill_id`;
      if (doneBy.get(step.key) !== 'workspace') {
        return [{ path, message: `${step.name} is a partner step; only in-house steps can require a skill` }];
      }
      const skill = skills.get(step.required_skill_id!);
      const kept = current.get(step.key)?.required_skill_id === step.required_skill_id;
      if (!skill || (skill.archivedAt !== null && !kept)) {
        return [{ path, message: `${step.name} requires a skill that is not in the catalogue, or is archived` }];
      }
      return [];
    });
    if (errors.length > 0) {
      throw new BadRequestException({ message: errors.map((error) => error.message).join('; '), errors });
    }
  }

  private async toVersion(tx: Prisma.TransactionClient, version: VersionRow): Promise<WorkflowVersionResponse> {
    const configs = version.steps.map((step) => step.config as StepConfig);
    const defectIds = [...new Set(configs.flatMap((config) => config.defects.map((defect) => defect.defect_id)))];
    const defects = new Map((await tx.defect.findMany({ where: { id: { in: defectIds } } })).map((row) => [row.id, row]));
    const payoutId = payoutStepId(version.steps, version.payoutStepId);
    return {
      workflow_id: version.workflowId,
      number: version.number,
      created_at: version.createdAt.toISOString(),
      steps: version.steps.map((step, index) => toStep(step, configs[index], defects)),
      payout_step: version.steps.find((step) => step.id === payoutId)?.key ?? null,
    };
  }

  private async find(tx: Prisma.TransactionClient, id: string): Promise<Workflow> {
    const workflow = await tx.workflow.findUnique({ where: { id } });
    if (!workflow) {
      throw new NotFoundException('Workflow not found');
    }
    return workflow;
  }

  private async record(
    tx: Prisma.TransactionClient,
    auth: TenantAuth,
    subject: { type: string; id: string },
    before: unknown,
    after: unknown,
  ): Promise<void> {
    await this.audit.record(tx, {
      actor: { type: 'user', id: auth.userId },
      action: 'workflow.changed',
      subject,
      before: before as Prisma.InputJsonValue | undefined,
      after: after as Prisma.InputJsonValue,
    });
  }
}

const versionInclude = { steps: { include: { stepType: true }, orderBy: { position: 'asc' } } } as const;

function toSummary(row: UsageRow): WorkflowSummaryResponse {
  return { id: row.id, key: row.key, name: row.name, version: row.versions[0]?.number ?? null, ...usageOf(row) };
}

function usageOf(row: UsageRow): WorkflowUsage {
  const current = row.versions[0];
  return {
    steps_count: current?._count.steps ?? 0,
    changed_at: current?.createdAt.toISOString() ?? null,
    categories: row.categories.map((category) => ({ id: category.id, name: category.name })),
    own_products_count: row._count.products,
  };
}

function toWorkflowStepType(row: StepType): WorkflowStepTypeResponse {
  return { id: row.id, key: row.key, name: row.name, priced: row.summaryGroup !== null };
}

function toStep(
  step: WorkflowStepRow,
  config: StepConfig,
  defects: Map<string, { key: string; name: string }>,
): WorkflowStepResponse {
  return {
    id: step.id,
    position: step.position,
    key: step.key,
    name: step.name,
    step_type: { id: step.stepType.id, key: step.stepType.key, name: step.stepType.name, priced: step.priced },
    checklist: config.checklist,
    defects: config.defects.map((defect) => ({
      defect_id: defect.defect_id,
      key: defects.get(defect.defect_id)!.key,
      name: defects.get(defect.defect_id)!.name,
      outcome: defect.outcome,
      rework_to: defect.rework_to ?? null,
    })),
    rework_targets: config.rework_targets,
    pass: config.pass,
    fail: config.fail,
    sop_file_version_id: step.sopFileVersionId,
    expected_minutes: step.expectedMinutes?.toFixed() ?? null,
    customer: config.customer.visible ? { ...config.customer, email: config.customer.email ?? false } : config.customer,
    done_by: step.doneBy as DoneBy,
    required_skill_id: config.required_skill_id ?? null,
    sampling: config.sampling ?? null,
  };
}
