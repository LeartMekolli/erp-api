import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import type { Defect, Prisma } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { conflictOnDuplicate, keySchema } from '../pricing/decimals';
import { freeKeyFromName, lockKeys } from '../pricing/key-from-name';
import { defectUsage } from './step-type-usage';
import type { DefectListItem, DefectResponse } from './workflow-response';

const nameSchema = z.string().trim().min(1).max(200);

export const createDefectSchema = z.object({ key: keySchema.optional(), name: nameSchema });
export const updateDefectSchema = z.object({ name: nameSchema.optional(), active: z.boolean().optional() });

function toDefect(row: Defect): DefectResponse {
  return { id: row.id, key: row.key, name: row.name, active: row.active };
}

/** The workspace's defect catalogue (D38). */
@Injectable()
export class DefectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The key comes from the name unless one is sent. A name another defect has, in any case, is a 409 `name_taken` naming it. */
  async create(auth: TenantAuth, input: z.infer<typeof createDefectSchema>): Promise<DefectResponse> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        // Take the lock before the name check, also when a key is sent, so two creates of one name can't both pass it.
        await lockKeys(tx, { tenantId: auth.tenantId, table: 'defect' });
        await this.refuseTakenName(tx, input.name);
        const key =
          input.key ??
          (await freeKeyFromName(tx, { tenantId: auth.tenantId, table: 'defect' }, input.name, 'defect', async (base) =>
            (await tx.defect.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key),
          ));
        const created = toDefect(await tx.defect.create({ data: { key, name: input.name } }));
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
      const rows = await tx.defect.findMany({ orderBy: { key: 'asc' } });
      const usage = await defectUsage(tx);
      return rows.map((row) => ({ ...toDefect(row), used_by: usage.get(row.id) ?? { workflows: [] } }));
    });
  }

  async update(auth: TenantAuth, id: string, patch: z.infer<typeof updateDefectSchema>): Promise<DefectResponse> {
    try {
      return await this.prisma.inTenant(auth.tenantId, async (tx) => {
        const current = await tx.defect.findUnique({ where: { id } });
        if (!current) {
          throw new NotFoundException('Defect not found');
        }
        if (patch.name !== undefined) {
          await this.refuseTakenName(tx, patch.name, id);
        }
        const updated = toDefect(await tx.defect.update({ where: { id }, data: { name: patch.name, active: patch.active } }));
        await this.record(tx, auth, id, toDefect(current), updated);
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
    before: DefectResponse | undefined,
    after: DefectResponse,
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
