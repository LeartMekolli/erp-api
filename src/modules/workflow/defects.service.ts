import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import type { Defect, Prisma } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { conflictOnDuplicate, keySchema } from '../pricing/decimals';
import { freeKeyFromName, lockKeys } from '../pricing/key-from-name';
import { defaultsUsage, defectUsage } from './step-type-usage';
import { defectDefaultsBaseSchema, refineReworkStep } from './workflow-config';
import type { DefectDetail, DefectListItem, DefectResponse } from './workflow-response';

const nameSchema = z.string().trim().min(1).max(200);

// `.extend()` drops the refinement of a refined object, so the base is extended and refined again.
export const createDefectSchema = z
  .strictObject({ key: keySchema.optional(), name: nameSchema })
  .extend(defectDefaultsBaseSchema.shape)
  .superRefine(refineReworkStep);
/** A save replaces every default: what is left out resets, `active` is untouched. */
export const replaceDefectSchema = z
  .strictObject({ name: nameSchema })
  .extend(defectDefaultsBaseSchema.shape)
  .superRefine(refineReworkStep);
export const updateDefectSchema = z.object({ name: nameSchema.optional(), active: z.boolean().optional() });

type DefectRow = Defect & { reworkStepType: { id: string; key: string; name: string; active: boolean } | null };

const WITH_REWORK_STEP = { reworkStepType: { select: { id: true, key: true, name: true, active: true } } } as const;

function toDefect(row: Defect): DefectResponse {
  return { id: row.id, key: row.key, name: row.name, active: row.active };
}

function toDefectDetail(row: DefectRow): DefectDetail {
  return {
    ...toDefect(row),
    description: row.description,
    outcome: row.outcome as DefectDetail['outcome'],
    rework_to_step_type: row.reworkStepType
      ? { id: row.reworkStepType.id, key: row.reworkStepType.key, name: row.reworkStepType.name, active: row.reworkStepType.active }
      : null,
  };
}

/**
 * The step type a defect sends its rework to must exist (404) and be turned on (400 at `path`), unless it
 * is `keptId`, the one the defect already names. Share-locks the row, so it can't be turned off in between.
 */
export async function assertReworkStepType(
  tx: Prisma.TransactionClient,
  stepTypeId: string | null,
  keptId: string | null,
  path: string,
): Promise<void> {
  if (stepTypeId === null) {
    return;
  }
  const [row] = await tx.$queryRaw<{ name: string; active: boolean }[]>`
    SELECT name, active FROM step_type WHERE id = ${stepTypeId}::uuid FOR SHARE`;
  if (!row) {
    throw new NotFoundException('Step type not found');
  }
  if (!row.active && stepTypeId !== keptId) {
    const message = `${row.name} is turned off`;
    throw new BadRequestException({ message, errors: [{ path, message }] });
  }
}

const REWORK_PATH = 'rework_to_step_type_id';

/** The workspace's defect catalogue (D38). */
@Injectable()
export class DefectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The key comes from the name unless one is sent. A name another defect has, in any case, is a 409 `name_taken` naming it. */
  async create(auth: TenantAuth, input: z.infer<typeof createDefectSchema>): Promise<DefectDetail> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        // Take the lock before the name check, also when a key is sent, so two creates of one name can't both pass it.
        await lockKeys(tx, { tenantId: auth.tenantId, table: 'defect' });
        await this.refuseTakenName(tx, input.name);
        await assertReworkStepType(tx, input.rework_to_step_type_id, null, REWORK_PATH);
        const key =
          input.key ??
          (await freeKeyFromName(tx, { tenantId: auth.tenantId, table: 'defect' }, input.name, 'defect', async (base) =>
            (await tx.defect.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key),
          ));
        const created = toDefectDetail(
          await tx.defect.create({
            data: {
              key,
              name: input.name,
              description: input.description,
              outcome: input.outcome,
              reworkStepTypeId: input.rework_to_step_type_id,
            },
            include: WITH_REWORK_STEP,
          }),
        );
        await this.record(tx, auth, created.id, undefined, created);
        return created;
      });
    } catch (error) {
      conflictOnDuplicate(
        error,
        input.key ? `A defect with key ${input.key} already exists` : 'A defect with this key or name already exists',
      );
    }
  }

  async list(tenantId: string): Promise<DefectListItem[]> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const rows = await tx.defect.findMany({ orderBy: { key: 'asc' }, include: WITH_REWORK_STEP });
      const usage = await defectUsage(tx);
      const defaults = await defaultsUsage(tx);
      return rows.map((row) => ({
        ...toDefectDetail(row),
        used_by: {
          workflows: usage.get(row.id)?.workflows ?? [],
          step_types: defaults.defectStepTypes.get(row.id) ?? [],
        },
      }));
    });
  }

  async get(tenantId: string, id: string): Promise<DefectDetail> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const row = await tx.defect.findUnique({ where: { id }, include: WITH_REWORK_STEP });
      if (!row) {
        throw new NotFoundException('Defect not found');
      }
      return toDefectDetail(row);
    });
  }

  /** Replaces the name and every default; `active` and the key stay. Last write wins; the audit keeps before and after. */
  async replace(auth: TenantAuth, id: string, input: z.infer<typeof replaceDefectSchema>): Promise<DefectDetail> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        const current = await tx.defect.findUnique({ where: { id }, include: WITH_REWORK_STEP });
        if (!current) {
          throw new NotFoundException('Defect not found');
        }
        await this.refuseTakenName(tx, input.name, id);
        await assertReworkStepType(tx, input.rework_to_step_type_id, current.reworkStepTypeId, REWORK_PATH);
        const updated = toDefectDetail(
          await tx.defect.update({
            where: { id },
            data: {
              name: input.name,
              description: input.description,
              outcome: input.outcome,
              reworkStepTypeId: input.rework_to_step_type_id,
            },
            include: WITH_REWORK_STEP,
          }),
        );
        await this.record(tx, auth, id, toDefectDetail(current), updated);
        return updated;
      });
    } catch (error) {
      conflictOnDuplicate(error, 'A defect with this name already exists');
    }
  }

  async update(auth: TenantAuth, id: string, patch: z.infer<typeof updateDefectSchema>): Promise<DefectDetail> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        const current = await tx.defect.findUnique({ where: { id }, include: WITH_REWORK_STEP });
        if (!current) {
          throw new NotFoundException('Defect not found');
        }
        if (patch.name !== undefined) {
          await this.refuseTakenName(tx, patch.name, id);
        }
        const updated = toDefectDetail(
          await tx.defect.update({
            where: { id },
            data: { name: patch.name, active: patch.active },
            include: WITH_REWORK_STEP,
          }),
        );
        await this.record(tx, auth, id, toDefectDetail(current), updated);
        return updated;
      });
    } catch (error) {
      conflictOnDuplicate(error, 'A defect with this name already exists');
    }
  }

  /** A 409 `name_taken` with the defect that has `name`, in any case; `selfId` is the defect being renamed. */
  private async refuseTakenName(tx: Prisma.TransactionClient, name: string, selfId?: string): Promise<void> {
    const same = await tx.defect.findFirst({
      where: { name: { equals: name, mode: 'insensitive' }, ...(selfId ? { id: { not: selfId } } : {}) },
      orderBy: { id: 'asc' },
    });
    if (same) {
      throw new ConflictException({
        code: 'name_taken',
        message: 'A defect with this name already exists',
        defect: toDefect(same),
      });
    }
  }

  private async record(
    tx: Prisma.TransactionClient,
    auth: TenantAuth,
    id: string,
    before: DefectDetail | undefined,
    after: DefectDetail,
  ): Promise<void> {
    await this.audit.record(tx, {
      actor: { type: 'user', id: auth.userId },
      action: 'workflow.changed',
      subject: { type: 'defect', id },
      before,
      after,
    });
  }
}
