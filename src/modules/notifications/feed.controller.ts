import { Controller, Get, HttpCode, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor } from '../../common/pagination/cursor';
import { pageSchema, paginationQuerySchema, toPage } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { ApiDoc } from '../../docs/api-doc';
import { CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { Authenticated } from '../identity/route-markers';

const listSchema = paginationQuerySchema.extend({
  unread: z.enum(['true', 'false']).optional(),
});

const idSchema = z.uuid();

export const feedEntrySchema = z.strictObject({
  id: z.uuid(),
  event_key: z.string(),
  subject: z.strictObject({ type: z.string(), id: z.string() }),
  /** The job a notice about a hand-over is for, with its partner, so the app can open it; null for any other notice. */
  job: z.strictObject({ id: z.uuid(), partner_id: z.uuid() }).nullable(),
  /** The payout a notice is about, with the partner it was paid to, so the app can open that partner's earnings; null for any other notice. */
  payout: z.strictObject({ id: z.uuid(), partner_id: z.uuid() }).nullable(),
  /**
   * The conversation and message a chat notice is about, so the app can open it; null for any other notice.
   * `thread_root_id` is the thread a reply sits in (it is not on the conversation's timeline), null outside a thread.
   * `partner_id` is the workshop a partner person reads it as, like `job.partner_id`; null for staff and customers.
   */
  chat: z
    .strictObject({ conversation_id: z.uuid(), message_id: z.uuid(), thread_root_id: z.uuid().nullable(), partner_id: z.uuid().nullable() })
    .nullable(),
  title: z.string(),
  body: z.string(),
  created_at: z.string(),
  read_at: z.string().nullable(),
});
export type FeedEntry = z.infer<typeof feedEntrySchema>;

/** The conversation and message a `chat.*` notice kept in its payload; null for any other notice. */
function chatOf(eventKey: string, payload: unknown): FeedEntry['chat'] {
  if (!eventKey.startsWith('chat.')) return null;
  const idOrEmpty = z.union([z.uuid(), z.literal('')]).optional();
  const kept = z
    .object({ conversation_id: z.uuid(), message_id: z.uuid(), thread_root_id: idOrEmpty, partner_id: idOrEmpty })
    .safeParse(payload);
  if (!kept.success) return null;
  // Notices raised before these were kept have no `thread_root_id` or `partner_id`.
  const { conversation_id, message_id, thread_root_id, partner_id } = kept.data;
  return { conversation_id, message_id, thread_root_id: thread_root_id || null, partner_id: partner_id || null };
}

/** How many of your entries are unread, for the bell. */
export const unreadCountSchema = z.strictObject({ count: z.number().int().min(0) });
export type UnreadCount = z.infer<typeof unreadCountSchema>;

/**
 * The in-app feed (spec 6.5). Everyone reads their own, so the routes need a
 * signed-in tenant user and no permission; scope comes from the token, never
 * from an id the caller supplies (ADR 0004.5). An entry is the recipient row
 * dispatch wrote, with its title and body already rendered.
 */
@Controller('notifications')
export class FeedController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  @ApiDoc({
    summary: 'Your in-app notifications, newest first.',
    description: '`unread=true` lists only the unread ones. Pass `next_cursor` back as `cursor` for the next page.',
    query: listSchema,
    response: pageSchema(feedEntrySchema),
    errors: [400, 401],
  })
  @Authenticated()
  @Get()
  async list(
    @CurrentUser() auth: TenantAuth,
    @Query(new ZodValidationPipe(listSchema)) query: z.infer<typeof listSchema>,
  ): Promise<Page<FeedEntry>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;

    const { rows, jobs, payouts } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const rows = await tx.notificationRecipient.findMany({
        where: {
          userId: auth.userId,
          ...(query.unread === 'true' ? { readAt: null } : {}),
          ...(after ? { id: { lt: after.id } } : {}),
        },
        include: { notification: { select: { eventKey: true, subjectType: true, subjectId: true, payload: true } } },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
      });
      // A notice about a hand-over opens its job: one query for the page.
      const handOverIds = rows.flatMap((row) => (row.notification.subjectType === 'job_assignment' ? [row.notification.subjectId] : []));
      const handOvers =
        handOverIds.length > 0
          ? await tx.jobAssignment.findMany({ where: { id: { in: handOverIds } }, select: { id: true, groupId: true, partnerId: true } })
          : [];
      // A notice about a payout opens its partner's earnings: one query for the page.
      const payoutIds = rows.flatMap((row) => (row.notification.subjectType === 'payout' ? [row.notification.subjectId] : []));
      const payoutRows =
        payoutIds.length > 0 ? await tx.payout.findMany({ where: { id: { in: payoutIds } }, select: { id: true, partnerId: true } }) : [];
      return {
        rows,
        jobs: new Map(handOvers.map((row) => [row.id, { id: row.groupId, partner_id: row.partnerId }])),
        payouts: new Map(payoutRows.map((row) => [row.id, { id: row.id, partner_id: row.partnerId }])),
      };
    });

    const page = toPage(rows, query.limit, secret);
    return {
      data: page.data.map((row) => ({
        id: row.id,
        event_key: row.notification.eventKey,
        subject: { type: row.notification.subjectType, id: row.notification.subjectId },
        job: row.notification.subjectType === 'job_assignment' ? (jobs.get(row.notification.subjectId) ?? null) : null,
        payout: row.notification.subjectType === 'payout' ? (payouts.get(row.notification.subjectId) ?? null) : null,
        chat: chatOf(row.notification.eventKey, row.notification.payload),
        title: row.title,
        body: row.body,
        created_at: row.createdAt.toISOString(),
        read_at: row.readAt?.toISOString() ?? null,
      })),
      next_cursor: page.next_cursor,
    };
  }

  @ApiDoc({
    summary: 'How many of your in-app notifications are unread.',
    response: unreadCountSchema,
    errors: [401],
  })
  @Authenticated()
  @Get('unread-count')
  async unreadCount(@CurrentUser() auth: TenantAuth): Promise<UnreadCount> {
    const count = await this.prisma.inTenant(auth.tenantId, (tx) => tx.notificationRecipient.count({ where: { userId: auth.userId, readAt: null } }));
    return { count };
  }

  /** Idempotent: entries already read keep their first read time. */
  @ApiDoc({
    summary: 'Mark all your notifications as read.',
    description: 'Notifications read before keep their first read time.',
    errors: [401],
  })
  @Authenticated()
  @Post('read-all')
  @HttpCode(204)
  async markAllRead(@CurrentUser() auth: TenantAuth): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, (tx) =>
      tx.notificationRecipient.updateMany({ where: { userId: auth.userId, readAt: null }, data: { readAt: new Date() } }),
    );
  }

  /** Idempotent: an entry already read keeps its first read time. */
  @ApiDoc({
    summary: 'Mark one of your notifications as read.',
    description: 'Marking it again keeps the first read time.',
    errors: [400, 401, 404],
  })
  @Authenticated()
  @Post(':id/read')
  @HttpCode(204)
  async markRead(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
  ): Promise<void> {
    await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const entry = await tx.notificationRecipient.findFirst({ where: { id, userId: auth.userId } });
      if (!entry) {
        // Another user's entry looks exactly like one that does not exist.
        throw new NotFoundException('Notification not found');
      }
      await tx.notificationRecipient.updateMany({
        where: { id, userId: auth.userId, readAt: null },
        data: { readAt: new Date() },
      });
    });
  }
}
