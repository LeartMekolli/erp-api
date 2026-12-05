import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import { FilesService } from '../files/files.service';
import type { TenantAuth } from '../identity/auth-context';
import { conflictOnDuplicate } from '../pricing/decimals';
import { stepTypeKeyFor } from '../pricing/step-types.service';
import { assertReworkStepType } from './defects.service';
import { assertStepTypeNameFree, stepTypeDetailInclude, toStepTypeDetail, toWorkflowStepType } from './step-type-names';
import type { StepTypeDetailRow } from './step-type-names';
import { defaultsUsage, reworkUsage, stepTypeUsage } from './step-type-usage';
import { refineStepTypeDefaults, stepTypeDefaultsBaseSchema } from './workflow-config';
import type { StepTypeConfig, StepTypeDefaults } from './workflow-config';
import { isFinishedSop } from './sop-files';
import type { StepTypeDetail, WorkflowStepTypeListItem } from './workflow-response';

const nameSchema = z.string().trim().min(1).max(200);

// `.extend()` drops the refinement of a refined object, so the base is extended and refined again.
/** No `sop_file_version_id`: a step type has no instructions until one is uploaded to it. */
export const createStepTypeSchema = z
  .strictObject({ name: nameSchema })
  .extend(stepTypeDefaultsBaseSchema.omit({ sop_file_version_id: true }).shape)
  .superRefine(refineStepTypeDefaults);
/** A save replaces every default: what is left out resets, `active` and the key stay. */
export const replaceStepTypeSchema = z
  .strictObject({ name: nameSchema })
  .extend(stepTypeDefaultsBaseSchema.shape)
  .superRefine(refineStepTypeDefaults);
export const updateWorkflowStepTypeSchema = z
  .object({ name: nameSchema.optional(), active: z.boolean().optional() })
  .refine((input) => input.name !== undefined || input.active !== undefined, { message: 'Send a name or active' });

/** Step types go after the last one in position order, within what the pricing routes accept. */
const STEP_POSITION_GAP = 10;
const MAX_STEP_POSITION = 10_000;

/** The defaults `checkDefaults` checks; the SOP is checked apart (`checkSop`). */
type DefaultsInput = Omit<StepTypeDefaults, 'sop_file_version_id'>;

/** What the config column holds, from the defaults sent. */
function configOf(input: DefaultsInput): StepTypeConfig {
  return {
    checklist: input.checklist,
    defects: input.defects,
    pass: input.pass,
    fail: input.fail,
    customer: input.customer,
    sampling: input.sampling,
  };
}

/** A stored step type as the defaults it was saved with. */
function defaultsOf(row: StepTypeDetailRow): StepTypeDefaults {
  return {
    description: row.description,
    done_by: row.doneBy as StepTypeDefaults['done_by'],
    required_skill_id: row.requiredSkillId,
    expected_minutes: row.expectedMinutes?.toFixed() ?? null,
    sop_file_version_id: row.sopFileVersionId,
    ...(row.config as unknown as StepTypeConfig),
  };
}

function refuse(errors: { path: string; message: string }[]): never {
  throw new BadRequestException({ message: errors.map((error) => error.message).join('; '), errors });
}

/**
 * Step types as workflow editors manage them: a name and every default a workflow step is filled in
 * with. Defaults are copied into a workflow by the client when a step type is added, never inherited.
 */
@Injectable()
export class WorkflowStepTypesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
  ) {}

  /** Every step type by name, for picking a workflow step's type, with where each is used; no position, summary group or prices. */
  async list(tenantId: string, includeInactive = false): Promise<WorkflowStepTypeListItem[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.stepType.findMany({
        where: includeInactive ? {} : { active: true },
        orderBy: [{ name: 'asc' }, { key: 'asc' }],
      });
      const usage = await stepTypeUsage(
        tx,
        rows.map((row) => row.id),
      );
      const defaults = await defaultsUsage(tx);
      return rows.map((row) => {
        const config = row.config as unknown as StepTypeConfig;
        return {
          ...toWorkflowStepType(row),
          description: row.description,
          done_by: row.doneBy as WorkflowStepTypeListItem['done_by'],
          checks_count: config.checklist.length,
          defects_count: config.defects.length,
          has_sop: row.sopFileVersionId !== null,
          used_by: {
            workflows: usage.get(row.id)!.workflows,
            step_types: defaults.reworkStepTypes.get(row.id) ?? [],
            defects: defaults.reworkDefects.get(row.id) ?? [],
          },
        };
      });
    });
  }

  async get(tenantId: string, id: string): Promise<StepTypeDetail> {
    return this.prisma.inTenant(tenantId, async (tx) => this.detail(tx, await this.find(tx, id)));
  }

  /**
   * A step type made from inside a workflow, or from the Steps page: its key from the name, after the last step
   * type in position order, and not priced, so Pricing gives it a summary group and a price later. A name a
   * step type already has, in any case, is a 409 `name_taken` naming that step type. A name only gives empty
   * defaults.
   */
  async create(auth: TenantAuth, input: z.infer<typeof createStepTypeSchema>): Promise<StepTypeDetail> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        // Takes the step type key lock first, so two creates of the same name can't both pass the name check.
        const key = await stepTypeKeyFor(tx, auth.tenantId, input.name);
        await assertStepTypeNameFree(tx, input.name);
        await this.checkDefaults(tx, input, null);
        const last = await tx.stepType.aggregate({ _max: { position: true } });
        const position = Math.min((last._max.position ?? 0) + STEP_POSITION_GAP, MAX_STEP_POSITION);
        const config = configOf(input);
        const row = await tx.stepType.create({
          data: {
            key,
            name: input.name,
            position,
            summaryGroup: null,
            description: input.description,
            doneBy: input.done_by,
            requiredSkillId: input.required_skill_id,
            expectedMinutes: input.expected_minutes,
            config: config as unknown as Prisma.InputJsonValue,
          },
          include: stepTypeDetailInclude,
        });
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'pricing.changed',
          subject: { type: 'step_type', id: row.id },
          after: {
            id: row.id,
            key: row.key,
            name: row.name,
            position: row.position,
            summary_group: null,
            priced: false,
            description: input.description,
            done_by: input.done_by,
            required_skill_id: input.required_skill_id,
            expected_minutes: input.expected_minutes,
            config,
          } as unknown as Prisma.InputJsonValue,
        });
        return this.detail(tx, row);
      });
    } catch (error) {
      conflictOnDuplicate(error, 'Another step type took that name meanwhile');
    }
  }

  /**
   * Replaces the name and every default; what is left out resets. `active`, the key, the position and the
   * summary group stay. Last write wins; the audit trail keeps the values before and after.
   */
  async replace(auth: TenantAuth, id: string, input: z.infer<typeof replaceStepTypeSchema>): Promise<StepTypeDetail> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        // Locked like `update`: adding paths take it FOR SHARE, so none adds this step type mid-save. The rework
        // step types it names are locked in the same statement, in id order, so two saves naming each other wait
        // for one another instead of deadlocking; the share lock `assertReworkStepType` takes then holds already.
        const reworkIds = input.defects.flatMap((entry) => (entry.rework_to_step_type_id ? [entry.rework_to_step_type_id] : []));
        const lockIds = [...new Set([id, ...reworkIds])];
        await tx.$queryRaw`SELECT id FROM step_type WHERE id = ANY(${lockIds}::uuid[]) ORDER BY id FOR UPDATE`;
        const current = await this.find(tx, id);
        await assertStepTypeNameFree(tx, input.name, id);
        await this.checkDefaults(tx, input, defaultsOf(current));
        await this.checkSop(tx, id, input.name, input.sop_file_version_id, current.sopFileVersionId);
        const before = await this.detail(tx, current);
        const row = await tx.stepType.update({
          where: { id },
          data: {
            name: input.name,
            description: input.description,
            doneBy: input.done_by,
            requiredSkillId: input.required_skill_id,
            expectedMinutes: input.expected_minutes,
            sopFileVersionId: input.sop_file_version_id,
            config: configOf(input) as unknown as Prisma.InputJsonValue,
          },
          include: stepTypeDetailInclude,
        });
        const after = await this.detail(tx, row);
        await this.record(tx, auth, id, before, after);
        return after;
      });
    } catch (error) {
      conflictOnDuplicate(error, 'Another step type took that name meanwhile');
    }
  }

  /** Renames a step type, or turns it on or off. A workflow keeps the name it gave its step; only the list's name changes. */
  async update(auth: TenantAuth, id: string, input: z.infer<typeof updateWorkflowStepTypeSchema>): Promise<StepTypeDetail> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        // Locked first: adding paths take it FOR SHARE, so none can add this step type while its use is read.
        await tx.$queryRaw`SELECT id FROM step_type WHERE id = ${id}::uuid FOR UPDATE`;
        const current = await this.find(tx, id);
        if (input.name !== undefined) {
          await assertStepTypeNameFree(tx, input.name, id);
        }
        if (input.active === false && current.active) {
          // Workflows only: defaults that name this step type never block turning it off.
          const used = (await stepTypeUsage(tx, [id])).get(id)!;
          if (Object.values(used).some((uses) => uses.length > 0)) {
            throw new ConflictException({
              code: 'in_use',
              message: `${current.name} is used by a workflow, so it can't be turned off`,
              used_by: used,
            });
          }
        }
        const row = await tx.stepType.update({
          where: { id },
          data: { name: input.name, active: input.active },
          include: stepTypeDetailInclude,
        });
        const before = toWorkflowStepType(current);
        const after = toWorkflowStepType(row);
        if (before.name !== after.name || before.active !== after.active) {
          await this.record(tx, auth, id, before, after);
        }
        return this.detail(tx, row);
      });
    } catch (error) {
      conflictOnDuplicate(error, 'Another step type took that name meanwhile');
    }
  }

  /**
   * Row-level security hides other workspaces' rows, so a foreign id is simply not found. A turned-off
   * defect or rework step type, or an archived skill, can't be newly named; one `current` already has
   * stays, so turning one off never makes a step type impossible to save.
   */
  async checkDefaults(tx: Prisma.TransactionClient, input: DefaultsInput, current: StepTypeDefaults | null): Promise<void> {
    const defectIds = [...new Set(input.defects.map((entry) => entry.defect_id))];
    const defects = new Map(
      (await tx.defect.findMany({ where: { id: { in: defectIds } }, select: { id: true, name: true, active: true } })).map((defect) => [
        defect.id,
        defect,
      ]),
    );
    if (defects.size !== defectIds.length) {
      throw new NotFoundException('Defect not found');
    }
    const had = new Map((current?.defects ?? []).map((entry) => [entry.defect_id, entry]));
    const turnedOff = input.defects.flatMap((entry, at) => {
      const defect = defects.get(entry.defect_id)!;
      if (defect.active || had.has(entry.defect_id)) return [];
      return [{ path: `defects.${at}.defect_id`, message: `${defect.name} is turned off` }];
    });
    if (turnedOff.length > 0) {
      refuse(turnedOff);
    }
    for (const [at, entry] of input.defects.entries()) {
      const kept = had.get(entry.defect_id)?.rework_to_step_type_id ?? null;
      await assertReworkStepType(tx, entry.rework_to_step_type_id, kept, `defects.${at}.rework_to_step_type_id`);
    }
    if (input.required_skill_id !== null) {
      const skill = await tx.skill.findUnique({ where: { id: input.required_skill_id }, select: { name: true, archivedAt: true } });
      if (!skill) {
        throw new NotFoundException('Skill not found');
      }
      if (skill.archivedAt !== null && current?.required_skill_id !== input.required_skill_id) {
        refuse([{ path: 'required_skill_id', message: `${skill.name} is archived` }]);
      }
    }
  }

  /**
   * Instructions on a step type: none, the ones it already has, or a finished document upload owned by this
   * step type. An unknown version is a 404; one that is not fit is a 400 on `sop_file_version_id`.
   */
  private async checkSop(
    tx: Prisma.TransactionClient,
    stepTypeId: string,
    name: string,
    sopFileVersionId: string | null,
    currentId: string | null,
  ): Promise<void> {
    if (sopFileVersionId === null || sopFileVersionId === currentId) {
      return;
    }
    const version = await tx.fileVersion.findUnique({
      where: { id: sopFileVersionId },
      select: { status: true, file: { select: { kind: true, ownerType: true, ownerId: true } } },
    });
    if (!version) {
      throw new NotFoundException('SOP file version not found');
    }
    if (isFinishedSop(version, [{ type: 'step_type', id: stepTypeId }])) {
      return;
    }
    refuse([{ path: 'sop_file_version_id', message: `${name}'s instructions must be a finished upload for this step type` }]);
  }

  /** 404 unless the step type exists in the workspace. */
  async assertExists(tenantId: string, id: string): Promise<void> {
    await this.prisma.inTenant(tenantId, async (tx) => {
      await this.find(tx, id);
    });
  }

  /** Audits a finished instructions upload for a step type. */
  async recordSopUpload(auth: TenantAuth, id: string, fileId: string, fileVersionId: string): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, (tx) =>
      this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'workflow.changed',
        subject: { type: 'step_type', id },
        after: { sop_file_id: fileId, sop_file_version_id: fileVersionId },
      }),
    );
  }

  /** A short-lived link to the step type's instructions. A step type without any is a 404. */
  async sop(tenantId: string, id: string): Promise<{ url: string; expires_at: string }> {
    const sop = await this.prisma.inTenant(tenantId, async (tx) => (await this.find(tx, id)).sopFileVersion);
    if (!sop) {
      throw new NotFoundException('Step type instructions not found');
    }
    return this.files.downloadUrl(tenantId, sop.fileId, sop.id);
  }

  private async find(tx: Prisma.TransactionClient, id: string): Promise<StepTypeDetailRow> {
    const row = await tx.stepType.findUnique({ where: { id }, include: stepTypeDetailInclude });
    if (!row) {
      throw new NotFoundException('Step type not found');
    }
    return row;
  }

  /** The row with the defects and rework step types its config names, and where it is used. */
  private async detail(tx: Prisma.TransactionClient, row: StepTypeDetailRow): Promise<StepTypeDetail> {
    const config = row.config as unknown as StepTypeConfig;
    const defectIds = config.defects.map((entry) => entry.defect_id);
    const reworkIds = config.defects.flatMap((entry) => (entry.rework_to_step_type_id ? [entry.rework_to_step_type_id] : []));
    const defects = await tx.defect.findMany({
      where: { id: { in: defectIds } },
      select: { id: true, key: true, name: true, active: true, description: true },
    });
    const stepTypes = await tx.stepType.findMany({
      where: { id: { in: reworkIds } },
      select: { id: true, key: true, name: true, active: true },
    });
    const usage = await stepTypeUsage(tx, [row.id]);
    const rework = await reworkUsage(tx, row.id);
    return toStepTypeDetail(row, {
      defects: new Map(defects.map((defect) => [defect.id, defect])),
      stepTypes: new Map(stepTypes.map((stepType) => [stepType.id, stepType])),
      usedBy: { workflows: usage.get(row.id)!.workflows, ...rework },
    });
  }

  private async record(tx: Prisma.TransactionClient, auth: TenantAuth, id: string, before: unknown, after: unknown): Promise<void> {
    await this.audit.record(tx, {
      actor: { type: 'user', id: auth.userId },
      action: 'workflow.changed',
      subject: { type: 'step_type', id },
      before: before as Prisma.InputJsonValue,
      after: after as Prisma.InputJsonValue,
    });
  }
}
