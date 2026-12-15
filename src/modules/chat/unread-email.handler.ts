import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { HandlesJob, JobHandler } from '../../jobs/handles-job';
import { RedisService } from '../../redis/redis.service';
import { ChatAccess } from './chat-access';
import { ChatNotifier } from './chat-notifier';
import { ChatViewers } from './chat-viewers';
import { PresenceService } from './presence.service';
import { ReadStateService } from './read-state.counts';

interface UnreadEmailPayload {
  tenantId: string;
  conversationId: string;
  userId: string;
}

/** At most one unread email per person and conversation in this many seconds. */
export const UNREAD_EMAIL_WINDOW_SECONDS = 3600;

export function unreadEmailKey(tenantId: string, conversationId: string, userId: string): string {
  return `chat:unread-email:${tenantId}:${conversationId}:${userId}`;
}

/**
 * Ten quiet minutes after the latest direct message or thread reply (each new one pushes the job out, up to 30 minutes
 * after the first; see `JobsService.enqueueQuiet`): tells the person by email, as `chat.unread_message`, when
 * all of these hold: they still cannot see the newest message as read, they are not connected now, and they have not
 * had one for this conversation in the last hour. Safe to run again: the hour's key is taken only when the email is
 * about to be raised, and given back when raising fails so the retry can send it.
 */
@Injectable()
@HandlesJob('chat.unread_email')
export class UnreadEmailHandler implements JobHandler<UnreadEmailPayload> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly viewers: ChatViewers,
    private readonly readState: ReadStateService,
    private readonly presence: PresenceService,
    private readonly redis: RedisService,
    private readonly notifier: ChatNotifier,
  ) {}

  async handle({ tenantId, conversationId, userId }: UnreadEmailPayload): Promise<void> {
    const messageId = await this.newestUnread(tenantId, conversationId, userId);
    if (!messageId) return;
    if (await this.presence.isOnline(tenantId, userId)) return;

    const key = unreadEmailKey(tenantId, conversationId, userId);
    const taken = await this.redis.client.set(key, '1', 'EX', UNREAD_EMAIL_WINDOW_SECONDS, 'NX');
    if (taken !== 'OK') return;

    try {
      await this.notifier.raiseUnreadMessage(tenantId, userId, messageId);
    } catch (error) {
      await this.redis.client.del(key);
      throw error;
    }
  }

  /**
   * The newest message the person has not read, or null when there is none (or they can no longer read the
   * conversation, or muted it since). The main timeline first; otherwise the newest reply in a followed thread.
   */
  private async newestUnread(tenantId: string, conversationId: string, userId: string): Promise<string | null> {
    return this.prisma.inTenant(tenantId, async (tx) => {
      const viewer = await this.viewers.forConversation(tx, tenantId, userId, conversationId);
      if (!viewer) return null;
      const readable = await tx.chatConversation.findFirst({
        where: { AND: [{ id: conversationId }, await this.access.readableWhere(tx, viewer)] },
        select: { id: true },
      });
      if (!readable) return null;

      const state = await tx.chatUserState.findUnique({ where: { conversationId_userId: { conversationId, userId } } });
      if (state?.mutedUntil && state.mutedUntil > new Date()) return null;

      const others = { conversationId, kind: 'user', deletedAt: null, authorUserId: { not: userId } };
      const counts = await this.readState.countsFor(tx, viewer, [conversationId]);
      if ((counts.get(conversationId)?.unread ?? 0) > 0) {
        const newest = await tx.chatMessage.findFirst({
          where: { ...others, threadRootId: null, ...(state?.lastReadMessageId ? { id: { gt: state.lastReadMessageId } } : {}) },
          orderBy: { id: 'desc' },
          select: { id: true },
        });
        return newest?.id ?? null;
      }

      const threads = await this.readState.unreadThreads(tx, viewer, [conversationId]);
      if (threads.size === 0) return null;
      const newest = await tx.chatMessage.findFirst({
        where: { ...others, threadRootId: { in: [...threads.keys()] } },
        orderBy: { id: 'desc' },
        select: { id: true },
      });
      return newest?.id ?? null;
    });
  }
}
