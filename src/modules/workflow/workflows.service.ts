import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import type { File as FileRow, FileVersion, Prisma, Workflow, WorkflowVersion } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import { FilesService } from '../files/files.service';
import type { TenantAuth } from '../identity/auth-context';
import { conflictOnDuplicate, keySchema } from '../pricing/decimals';
import { freeKeyFromName } from '../pricing/key-from-name';
import { stepTypeKeyFor } from '../pricing/step-types.service';
import { runnable } from './coverage';
import type { WorkflowStepRow } from './coverage';
import { pricingChanges, toRunRule, toRunsColumn } from './applicable-steps';
import type { RunnableStep, RunRule } from './applicable-steps';
import { payoutStepId } from './partner-steps';
import type { DoneBy } from './partner-steps';
import { assertStepTypeNameFree, toWorkflowStepType } from './step-type-names';
import { inactiveStepTypes, stepTypeUsage } from './step-type-usage';
import { runRuleOf } from './workflow-config';
import type { StepConfig, WorkflowStepsInput } from './workflow-config';
import type {
  CategoryWorkflowResponse,
  ProductWorkflowResponse,
  WorkflowResponse,
  WorkflowSkill,
  WorkflowStepResponse,
  WorkflowStepType,
  WorkflowStepTypeListItem,
  WorkflowSummaryResponse,
  WorkflowUsage,
  WorkflowVersionResponse,
} from './workflow-response';

const nameSchema = z.string().trim().min(1).max(200);
/** A finished upload: completing queues file.measure, which moves even a PDF on to measuring, then measured. */
const FINISHED = ['uploaded', 'measuring', 'measured'];

export const createWorkflowSchema = z.object({
  /** Left out: made from the name, numbered when taken (`cast_rings`, `cast_rings_2`). */
  key: keySchema.optional(),
  name: nameSchema,
});
export const renameWorkflowSchema = z.object({ name: nameSchema });
export const assignWorkflowSchema = z.object({ workflow_id: z.uuid() });
export const createWorkflowStepTypeSchema = z.object({ name: nameSchema });
export const updateWorkflowStepTypeSchema = z
  .object({ name: nameSchema.optional(), active: z.boolean().optional() })
  .refine((input) => input.name !== undefined || input.active !== undefined, { message: 'Send a name or active' });

/** A step with its instructions file, as `versionInclude` reads it. */
type StepOptionRow = Prisma.WorkflowStepOptionGetPayload<{ include: { optionValue: { include: { group: true } } } }>;
type StepWithSop = WorkflowStepRow & { sopFileVersion: (FileVersion & { file: FileRow }) | null; options: StepOptionRow[] };
type VersionRow = WorkflowVersion & { steps: StepWithSop[] };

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

/** Step types go after the last one in position order, within what the pricing routes accept. */
const STEP_POSITION_GAP = 10;
const MAX_STEP_POSITION = 10_000;

/** Workflows, their immutable versions, and which categories and products use them (D33, D34). */
@Injectable()
export class WorkflowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
  ) {}

  /** Audits a finished instructions upload for a workflow. */
  async recordSopUpload(auth: TenantAuth, id: string, fileId: string, fileVersionId: string): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, (tx) =>
      this.record(tx, auth, { type: 'workflow', id }, undefined, { sop_file_id: fileId, sop_file_version_id: fileVersionId }),
    );
  }

  /** A short-lived link to the instructions of one step of the workflow's current version. */
  async sop(tenantId: string, id: string, stepKey: string): Promise<{ url: string; expires_at: string }> {
    const sop = await this.prisma.inTenant(tenantId, async (tx) => {
      await this.find(tx, id);
      const latest = await tx.workflowVersion.findFirst({
        where: { workflowId: id },
        orderBy: { number: 'desc' },
        select: { steps: { where: { key: stepKey }, select: { sopFileVersion: { select: { id: true, fileId: true } } } } },
      });
      return latest?.steps[0]?.sopFileVersion ?? null;
    });
    if (!sop) {
      throw new NotFoundException('Step instructions not found');
    }
    return this.files.downloadUrl(tenantId, sop.fileId, sop.id);
  }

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

  /** Every step type by name, for picking a workflow step's type, with where each is used; no position, summary group or prices. */
  async stepTypes(tenantId: string, includeInactive = false): Promise<WorkflowStepTypeListItem[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.stepType.findMany({
        where: includeInactive ? {} : { active: true },
        orderBy: [{ name: 'asc' }, { key: 'asc' }],
      });
      const usage = await stepTypeUsage(
        tx,
        rows.map((row) => row.id),
      );
      return rows.map((row) => ({ ...toWorkflowStepType(row), used_by: usage.get(row.id)! }));
    });
  }

  /** Every skill by name, archived ones too, for picking or showing a step's required skill. */
  async skills(tenantId: string): Promise<WorkflowSkill[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.skill.findMany({
        select: { id: true, name: true, archivedAt: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      return rows.map((row) => ({ id: row.id, name: row.name, archived: row.archivedAt !== null }));
    });
  }

  /**
   * A step type made from inside a workflow: its key from the name, after the last step type in position
   * order, and not priced, so Pricing gives it a summary group and a price later. A name a step type
   * already has, in any case, is a 409 `name_taken` naming that step type.
   */
  async createStepType(auth: TenantAuth, input: z.infer<typeof createWorkflowStepTypeSchema>): Promise<WorkflowStepType> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        // Takes the step type key lock first, so two creates of the same name can't both pass the name check.
        const key = await stepTypeKeyFor(tx, auth.tenantId, input.name);
        await assertStepTypeNameFree(tx, input.name);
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
    } catch (error) {
      conflictOnDuplicate(error, 'Another step type took that name meanwhile');
    }
  }

  /** Renames a step type, or turns it on or off. A workflow keeps the name it gave its step; only the list's name changes. */
  async updateStepType(auth: TenantAuth, id: string, input: z.infer<typeof updateWorkflowStepTypeSchema>): Promise<WorkflowStepType> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        // Locked first: adding paths take it FOR SHARE, so none can add this step type while its use is read.
        await tx.$queryRaw`SELECT id FROM step_type WHERE id = ${id}::uuid FOR UPDATE`;
        const current = await tx.stepType.findUnique({ where: { id } });
        if (!current) {
          throw new NotFoundException('Step type not found');
        }
        if (input.name !== undefined) {
          await assertStepTypeNameFree(tx, input.name, id);
        }
        if (input.active === false && current.active) {
          const used = (await stepTypeUsage(tx, [id])).get(id)!;
          if (Object.values(used).some((uses) => uses.length > 0)) {
            throw new ConflictException({
              code: 'in_use',
              message: `${current.name} is used by a workflow, so it can't be turned off`,
              used_by: used,
            });
          }
        }
        const row = await tx.stepType.update({ where: { id }, data: { name: input.name, active: input.active } });
        const before = toWorkflowStepType(current);
        const after = toWorkflowStepType(row);
        if (before.name !== after.name || before.active !== after.active) {
          await this.record(tx, auth, { type: 'step_type', id }, before, after);
        }
        return after;
      });
    } catch (error) {
      conflictOnDuplicate(error, 'Another step type took that name meanwhile');
    }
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
        include: {
          steps: {
            select: {
              key: true,
              doneBy: true,
              config: true,
              stepTypeId: true,
              sopFileVersionId: true,
              runs: true,
              options: { select: { optionValueId: true } },
            },
          },
        },
      });
      const currentSteps = new Map((latest?.steps ?? []).map((step) => [step.key, step.config as StepConfig]));
      await this.checkReferences(tx, id, input, {
        steps: currentSteps,
        sops: new Map((latest?.steps ?? []).map((step) => [step.key, step.sopFileVersionId])),
      });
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

      // Likewise a step sent without `runs` keeps its rule; a new one runs always.
      const rulesBefore = new Map(
        (latest?.steps ?? []).map((step) => [step.key, toRunRule(step.runs, step.options.map((option) => option.optionValueId))]),
      );
      const runs = new Map<string, RunRule>(
        input.steps.map((step) => [step.key, runRuleOf(step.runs) ?? rulesBefore.get(step.key) ?? { when: 'always' }]),
      );

      // What customers are charged follows the priced steps, so changing them needs pricing.write; checked before anything is saved.
      this.requirePricingWrite(
        auth,
        await this.runnableSteps(tx, id),
        input.steps.map((step, position) => ({
          id: step.key,
          key: step.key,
          stepTypeId: step.step_type_id,
          priced: priced.has(step.step_type_id),
          position,
          doneBy: doneBy.get(step.key)!,
          runs: runs.get(step.key)!,
        })),
      );

      const version = await tx.workflowVersion.create({
        data: { workflowId: id, number: (latest?.number ?? 0) + 1, createdByUserId: auth.userId },
      });
      const stepRows = await tx.workflowStep.createManyAndReturn({
        select: { id: true, key: true },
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
            runs: toRunsColumn(runs.get(step.key)!),
            doneBy: doneBy.get(step.key)!,
            config: config as Prisma.InputJsonValue,
            sopFileVersionId: step.sop_file_version_id,
            expectedMinutes: step.expected_minutes,
          };
        }),
      });
      const stepIds = new Map(stepRows.map((row) => [row.key, row.id]));
      await tx.workflowStepOption.createMany({
        data: input.steps.flatMap((step) => {
          const rule = runs.get(step.key)!;
          return rule.when === 'always' ? [] : rule.optionValueIds.map((optionValueId) => ({ stepId: stepIds.get(step.key)!, optionValueId }));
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
      // Locked so the workflow it moves off is still the one checked, whoever assigns at the same time.
      await tx.$queryRaw`SELECT id FROM category WHERE id = ${categoryId}::uuid FOR UPDATE`;
      const category = await tx.category.findUnique({ where: { id: categoryId }, select: { workflowId: true } });
      if (!category) {
        throw new NotFoundException('Category not found');
      }
      await this.find(tx, workflowId);
      await this.lockWorkflows(tx, [category.workflowId, workflowId]);
      this.requirePricingWrite(auth, await this.runnableSteps(tx, category.workflowId), await this.runnableSteps(tx, workflowId));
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
      await this.lockProduct(tx, productId);
      const before = await this.productView(tx, productId);
      await this.find(tx, workflowId);
      await this.lockWorkflows(tx, [before.workflow?.id ?? null, workflowId]);
      this.requirePricingWrite(auth, await this.runnableSteps(tx, before.workflow?.id ?? null), await this.runnableSteps(tx, workflowId));
      await tx.product.update({ where: { id: productId }, data: { workflowId } });
      const after = await this.productView(tx, productId);
      await this.record(tx, auth, { type: 'product_workflow', id: productId }, before, after);
      return after;
    });
  }

  /** The product goes back to its category's workflow. */
  async clearProduct(auth: TenantAuth, productId: string): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, async (tx) => {
      await this.lockProduct(tx, productId);
      const before = await this.productView(tx, productId);
      const owner = await tx.product.findUnique({ where: { id: productId }, select: { category: { select: { workflowId: true } } } });
      await this.lockWorkflows(tx, [before.workflow?.id ?? null, owner?.category.workflowId ?? null]);
      this.requirePricingWrite(
        auth,
        await this.runnableSteps(tx, before.workflow?.id ?? null),
        await this.runnableSteps(tx, owner?.category.workflowId ?? null),
      );
      await tx.product.update({ where: { id: productId }, data: { workflowId: null } });
      await this.record(tx, auth, { type: 'product_workflow', id: productId }, before, await this.productView(tx, productId));
    });
  }

  /**
   * Locks a product, then its category, so its effective workflow (own, else the category's) can't
   * change under an assignment's pricing check. Always product before category, as every caller does.
   */
  private async lockProduct(tx: Prisma.TransactionClient, productId: string): Promise<void> {
    const rows = await tx.$queryRaw<{ category_id: string }[]>`SELECT category_id FROM product WHERE id = ${productId}::uuid FOR UPDATE`;
    if (rows.length > 0) {
      await tx.$queryRaw`SELECT id FROM category WHERE id = ${rows[0].category_id}::uuid FOR SHARE`;
    }
  }

  /**
   * Holds off new versions of the workflows an assignment compares until it commits: a step save
   * takes the workflow FOR UPDATE (setSteps). Locked in id order so two assignments can't deadlock.
   */
  private async lockWorkflows(tx: Prisma.TransactionClient, workflowIds: (string | null)[]): Promise<void> {
    const ids = [...new Set(workflowIds.filter((id): id is string => id !== null))].sort();
    for (const id of ids) {
      await tx.$queryRaw`SELECT id FROM workflow WHERE id = ${id}::uuid FOR SHARE`;
    }
  }

  /** The steps of a workflow's latest version as the run rules read them; none for no workflow or no version. */
  private async runnableSteps(tx: Prisma.TransactionClient, workflowId: string | null): Promise<RunnableStep[]> {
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

  /** A change to the priced steps changes what customers are charged: only for people who may change prices. */
  private requirePricingWrite(auth: TenantAuth, before: RunnableStep[], after: RunnableStep[]): void {
    const steps = pricingChanges(before, after);
    if (steps.length > 0 && !auth.permissions.has('pricing.write')) {
      throw new ForbiddenException({
        code: 'pricing_permission_required',
        message: 'Changing what customers are charged needs pricing.write',
        steps,
      });
    }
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
   * defect off must not make a workflow impossible to save. `current` is what the current version has: its
   * steps' config by key, its step types, and its steps' instructions by key. A step's instructions must be a
   * finished upload of this workflow, unless the step already has them in the current version.
   */
  private async checkReferences(
    tx: Prisma.TransactionClient,
    workflowId: string,
    input: WorkflowStepsInput,
    { steps: current, sops: currentSops }: { steps: Map<string, StepConfig>; sops: Map<string, string | null> },
  ): Promise<void> {
    const stepTypeIds = [...new Set(input.steps.map((step) => step.step_type_id))];
    if ((await tx.stepType.count({ where: { id: { in: stepTypeIds } } })) !== stepTypeIds.length) {
      throw new NotFoundException('Step type not found');
    }
    // A step type can only be turned off once no current version has it, so a turned-off one is never kept.
    const inactive = await inactiveStepTypes(tx, stepTypeIds);
    const turnedOff = input.steps.flatMap((step, stepAt) => {
      const off = inactive.get(step.step_type_id);
      if (!off) return [];
      return [{ path: `steps.${stepAt}.step_type_id`, message: `${step.name} can't use ${off.name}: it is turned off` }];
    });
    if (turnedOff.length > 0) {
      throw new BadRequestException({ message: turnedOff.map((error) => error.message).join('; '), errors: turnedOff });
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
    const sops = new Map(
      (
        await tx.fileVersion.findMany({
          where: { id: { in: sopIds } },
          select: { id: true, status: true, file: { select: { kind: true, ownerType: true, ownerId: true } } },
        })
      ).map((version) => [version.id, version]),
    );
    if (sops.size !== sopIds.length) {
      throw new NotFoundException('SOP file version not found');
    }
    const unfit = input.steps.flatMap((step, stepAt) => {
      const sop = step.sop_file_version_id ? sops.get(step.sop_file_version_id)! : null;
      if (!sop || currentSops.get(step.key) === step.sop_file_version_id) return [];
      const { kind, ownerType, ownerId } = sop.file;
      if (FINISHED.includes(sop.status) && kind === 'document' && ownerType === 'workflow' && ownerId === workflowId) return [];
      return [{ path: `steps.${stepAt}.sop_file_version_id`, message: `${step.name}'s instructions must be a finished upload for this workflow` }];
    });
    if (unfit.length > 0) {
      throw new BadRequestException({ message: unfit.map((error) => error.message).join('; '), errors: unfit });
    }
    // Only rules sent now: a rule kept from the current version names option values, which can't be deleted.
    const sentValueIds = (step: WorkflowStepsInput['steps'][number]) =>
      step.runs === undefined || step.runs.when === 'always' ? [] : step.runs.option_value_ids;
    const optionValueIds = [...new Set(input.steps.flatMap(sentValueIds))];
    const found = new Set(
      (await tx.optionValue.findMany({ where: { id: { in: optionValueIds } }, select: { id: true } })).map((value) => value.id),
    );
    const unknown = input.steps.flatMap((step, stepAt) =>
      sentValueIds(step).flatMap((valueId, valueAt) =>
        found.has(valueId)
          ? []
          : [{ path: `steps.${stepAt}.runs.option_value_ids.${valueAt}`, message: `${step.name} runs on an option value that doesn't exist` }],
      ),
    );
    if (unknown.length > 0) {
      throw new BadRequestException({ message: unknown.map((error) => error.message).join('; '), errors: unknown });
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

const versionInclude = {
  steps: {
    include: {
      stepType: true,
      sopFileVersion: { include: { file: true } },
      options: { include: { optionValue: { include: { group: true } } } },
    },
    orderBy: { position: 'asc' },
  },
} as const;

function toRuns(step: StepWithSop): WorkflowStepResponse['runs'] {
  const rule = toRunRule(
    step.runs,
    step.options.map((option) => option.optionValueId),
  );
  if (rule.when === 'always') return { when: 'always' };
  const values = step.options
    .map((option) => option.optionValue)
    .sort((a, b) => a.group.name.localeCompare(b.group.name) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    when: rule.when,
    option_values: values.map((value) => ({
      id: value.id,
      key: value.key,
      name: value.name,
      option: { id: value.group.id, key: value.group.key, name: value.group.name },
    })),
  };
}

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

function toStep(
  step: StepWithSop,
  config: StepConfig,
  defects: Map<string, { key: string; name: string }>,
): WorkflowStepResponse {
  return {
    id: step.id,
    position: step.position,
    key: step.key,
    name: step.name,
    step_type: { id: step.stepType.id, key: step.stepType.key, name: step.stepType.name, priced: step.priced },
    runs: toRuns(step),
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
    sop: step.sopFileVersion
      ? { file_id: step.sopFileVersion.fileId, file_version_id: step.sopFileVersion.id, name: step.sopFileVersion.file.name }
      : null,
    expected_minutes: step.expectedMinutes?.toFixed() ?? null,
    customer: config.customer.visible ? { ...config.customer, email: config.customer.email ?? false } : config.customer,
    done_by: step.doneBy as DoneBy,
    required_skill_id: config.required_skill_id ?? null,
    sampling: config.sampling ?? null,
  };
}
