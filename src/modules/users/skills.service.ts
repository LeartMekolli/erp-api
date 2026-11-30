import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { TenantAuth } from '../identity/auth-context';
import { assertNotOwnSkills } from '../identity/grants';
import { localDate } from '../orders/dates';
import { SkillResponse, SkillUsage, UserSkillResponse, toSkillResponse } from './skill-response';

/**
 * Whether the user may count on the skill on `today` (the workspace's calendar date): held, not archived,
 * and not past its last day (Workflow 2 spec, goal 10). Used by the move check (Task 2).
 */
export async function holdsSkill(
  tx: Prisma.TransactionClient,
  userId: string,
  skillId: string,
  today: string,
): Promise<boolean> {
  return (await heldSkillIds(tx, userId, today)).has(skillId);
}

/** Every skill the user may count on `today`, as `holdsSkill` decides it. */
export async function heldSkillIds(tx: Prisma.TransactionClient, userId: string, today: string): Promise<Set<string>> {
  const held = await tx.userSkill.findMany({
    where: { userId, skill: { archivedAt: null }, OR: [{ expiresOn: null }, { expiresOn: { gte: dateOf(today) } }] },
    select: { skillId: true },
  });
  return new Set(held.map((row) => row.skillId));
}

/** Whether the user holds the system owner role, who may always move pieces (goal 12). */
export async function isOwner(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
  const owners = await tx.userRole.count({ where: { userId, role: { name: 'owner', isSystem: true } } });
  return owners > 0;
}

const dateOf = (day: string) => new Date(`${day}T00:00:00Z`);
const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** The same refusal roles give: a name another skill has, in any case. */
const nameTaken = (name: string) =>
  new ConflictException({ code: 'name_taken', message: `A skill named ${name} already exists` });

const emptyUsage = (): SkillUsage => ({ holders_count: 0, expiring_soon_count: 0, expired_count: 0, required_by: [] });

/**
 * A new or changed last day before the workspace's today is refused, naming each one by its place in the
 * request (`skills.<i>.expires_on`) and the first one's `skill_id`. Days are `YYYY-MM-DD`.
 */
function assertNotInPast(
  skills: { skill_id: string; expires_on: string | null }[],
  isChanged: (held: { skill_id: string; expires_on: string | null }) => boolean,
  today: string,
): void {
  const message = "A skill's last day can't be in the past";
  const past = skills.flatMap((held, index) =>
    held.expires_on !== null && held.expires_on < today && isChanged(held) ? [{ index, skill_id: held.skill_id }] : [],
  );
  if (past.length > 0) {
    throw new BadRequestException({
      code: 'expires_in_past',
      message,
      skill_id: past[0].skill_id,
      errors: past.map(({ index }) => ({ path: `skills.${index}.expires_on`, message })),
    });
  }
}

/**
 * The workspace's skill catalogue and the skills its staff hold (Workflow 2 spec, goals 9–10). Skill
 * names are configuration: unique per workspace regardless of case.
 */
@Injectable()
export class SkillsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** A bounded list, so no cursor (ADR 0004 allows it for small admin lists). */
  async list(tenantId: string, includeArchived: boolean): Promise<{ data: SkillResponse[] }> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const skills = await tx.skill.findMany({
        where: includeArchived ? {} : { archivedAt: null },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      const usage = await this.usageOf(
        tx,
        tenantId,
        skills.map((skill) => skill.id),
      );
      return { data: skills.map((skill) => toSkillResponse(skill, usage.get(skill.id) ?? emptyUsage())) };
    });
  }

  /**
   * Per skill: how many active staff hold it (last day not past), how many of those run out within 30 days,
   * how many hold it past its last day, and the steps of each workflow's current version that require it.
   * "Today" is the workspace's calendar date.
   */
  private async usageOf(tx: Prisma.TransactionClient, tenantId: string, skillIds: string[]): Promise<Map<string, SkillUsage>> {
    const usage = new Map<string, SkillUsage>(
      skillIds.map((id): [string, SkillUsage] => [id, emptyUsage()]),
    );
    if (skillIds.length === 0) {
      return usage;
    }
    const { timezone } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    const today = dateOf(localDate(new Date(), timezone));
    const soon = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000);
    const count = (when: Prisma.UserSkillWhereInput) =>
      tx.userSkill.groupBy({
        by: ['skillId'],
        where: { skillId: { in: skillIds }, user: { status: 'active', kind: 'staff' }, ...when },
        _count: { _all: true },
      });
    const [holders, expiring, expired] = await Promise.all([
      count({ OR: [{ expiresOn: null }, { expiresOn: { gte: today } }] }),
      count({ expiresOn: { gte: today, lte: soon } }),
      count({ expiresOn: { lt: today } }),
    ]);
    for (const row of holders) {
      usage.get(row.skillId)!.holders_count = row._count._all;
    }
    for (const row of expiring) {
      usage.get(row.skillId)!.expiring_soon_count = row._count._all;
    }
    for (const row of expired) {
      usage.get(row.skillId)!.expired_count = row._count._all;
    }

    // Only each workflow's highest-numbered version: older versions stay as they were for running pieces.
    const required = await tx.$queryRaw<
      { skill_id: string; workflow_id: string; workflow_name: string; step_id: string; step_name: string }[]
    >`
      SELECT step.config->>'required_skill_id' AS skill_id,
             workflow.id AS workflow_id, workflow.name AS workflow_name,
             step.id AS step_id, step.name AS step_name
      FROM workflow_step step
      JOIN workflow_version version ON version.id = step.version_id
      JOIN workflow ON workflow.id = version.workflow_id
      WHERE version.number = (SELECT max(latest.number) FROM workflow_version latest WHERE latest.workflow_id = version.workflow_id)
        AND step.config->>'required_skill_id' IN (${Prisma.join(skillIds)})
      ORDER BY workflow.name, workflow.id, step.position`;
    for (const row of required) {
      usage.get(row.skill_id)?.required_by.push({
        workflow: { id: row.workflow_id, name: row.workflow_name },
        step: { id: row.step_id, name: row.step_name },
      });
    }
    return usage;
  }

  async create(auth: TenantAuth, name: string): Promise<SkillResponse> {
    return this.uniqueName(name, () =>
      this.prisma.inTenant(auth.tenantId, async (tx) => {
        await this.assertNameFree(tx, name);
        const skill = await tx.skill.create({ data: { name } });
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'skill.changed',
          subject: { type: 'skill', id: skill.id },
          after: { name },
        });
        return toSkillResponse(skill, emptyUsage());
      }),
    );
  }

  /** Renames, archives or restores a skill. Staff holding an archived skill keep the row; it counts as not held. */
  async update(auth: TenantAuth, id: string, input: { name?: string; archived?: boolean }): Promise<SkillResponse> {
    return this.uniqueName(input.name ?? '', () =>
      this.prisma.inTenant(auth.tenantId, async (tx) => {
        const skill = await tx.skill.findFirst({ where: { id } });
        if (!skill) {
          throw new NotFoundException('Skill not found');
        }
        if (input.name !== undefined && input.name !== skill.name) {
          await this.assertNameFree(tx, input.name, id);
        }
        const archivedAt =
          input.archived === undefined ? skill.archivedAt : input.archived ? (skill.archivedAt ?? new Date()) : null;
        const updated = await tx.skill.update({ where: { id }, data: { name: input.name ?? skill.name, archivedAt } });
        await this.audit.record(tx, {
          actor: { type: 'user', id: auth.userId },
          action: 'skill.changed',
          subject: { type: 'skill', id },
          before: { name: skill.name, archived: skill.archivedAt !== null },
          after: { name: updated.name, archived: updated.archivedAt !== null },
        });
        const usage = await this.usageOf(tx, auth.tenantId, [id]);
        return toSkillResponse(updated, usage.get(id) ?? emptyUsage());
      }),
    );
  }

  async listOfUser(tenantId: string, userId: string): Promise<{ data: UserSkillResponse[] }> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      await this.staffUser(tx, userId);
      return { data: await this.heldBy(tx, tenantId, userId) };
    });
  }

  /**
   * Replaces the user's whole set of skills, as `PUT /users/:id/roles` does. An archived or unknown skill
   * is a 400 and changes nothing. Audited with the skills before and after, in id order.
   */
  async setOfUser(
    auth: TenantAuth,
    userId: string,
    skills: { skill_id: string; expires_on: string | null }[],
  ): Promise<{ data: UserSkillResponse[] }> {
    assertNotOwnSkills(auth, userId);
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      await this.staffUser(tx, userId);
      const before = (await tx.userSkill.findMany({ where: { userId } }))
        .map((held) => ({ skill_id: held.skillId, expires_on: held.expiresOn ? dayOf(held.expiresOn) : null }))
        .sort((a, b) => a.skill_id.localeCompare(b.skill_id));

      // A skill the person already holds, sent unchanged, passes the archived and past-date checks.
      const current = new Map(before.map((held) => [held.skill_id, held.expires_on]));
      const isChanged = (held: { skill_id: string; expires_on: string | null }) =>
        !current.has(held.skill_id) || current.get(held.skill_id) !== held.expires_on;
      const changed = skills.filter(isChanged);
      const usable = await tx.skill.count({ where: { id: { in: changed.map((held) => held.skill_id) }, archivedAt: null } });
      if (usable !== changed.length) {
        throw new BadRequestException('Only skills in the catalogue that are not archived can be given');
      }
      const { timezone } = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const today = localDate(new Date(), timezone);
      assertNotInPast(skills, isChanged, today);
      const after = [...skills].sort((a, b) => a.skill_id.localeCompare(b.skill_id));

      await tx.userSkill.deleteMany({ where: { userId } });
      await tx.userSkill.createMany({
        data: after.map((held) => ({
          userId,
          skillId: held.skill_id,
          expiresOn: held.expires_on ? dateOf(held.expires_on) : null,
          grantedByUserId: auth.userId,
        })),
      });
      await this.audit.record(tx, {
        actor: { type: 'user', id: auth.userId },
        action: 'user.skills_changed',
        subject: { type: 'user', id: userId },
        before: { skills: before },
        after: { skills: after },
      });

      return { data: await this.heldBy(tx, auth.tenantId, userId) };
    });
  }

  /** Staff users only: a customer person never holds workspace skills. */
  private async staffUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    const user = await tx.user.findFirst({ where: { id: userId, kind: 'staff' }, select: { id: true } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
  }

  private async heldBy(tx: Prisma.TransactionClient, tenantId: string, userId: string): Promise<UserSkillResponse[]> {
    const { timezone } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    const today = localDate(new Date(), timezone);
    const held = await tx.userSkill.findMany({
      where: { userId },
      include: { skill: { select: { id: true, name: true, archivedAt: true } } },
      orderBy: [{ skill: { name: 'asc' } }, { skillId: 'asc' }],
    });
    return held.map((row) => {
      const expiresOn = row.expiresOn ? dayOf(row.expiresOn) : null;
      return {
        skill: { id: row.skill.id, name: row.skill.name },
        expires_on: expiresOn,
        expired: expiresOn !== null && expiresOn < today,
        archived: row.skill.archivedAt !== null,
      };
    });
  }

  private async assertNameFree(tx: Prisma.TransactionClient, name: string, exceptId?: string): Promise<void> {
    const taken = await tx.skill.count({
      where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    });
    if (taken > 0) {
      throw nameTaken(name);
    }
  }

  /** Two requests racing for one name: the unique index on lower(name) refuses the second. */
  private async uniqueName<T>(name: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw nameTaken(name);
      }
      throw error;
    }
  }
}
