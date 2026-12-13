import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { ChatAccess } from './chat-access';
import type { Readers } from './chat-access';
import type { ChatEvent } from './chat-events';
import { ChatPublisher } from './chat-publisher.service';
import type { ChatDelivery } from './chat-publisher.service';
import type { UnreadTotals } from './chat-response';
import { ChatViewers } from './chat-viewers';
import { ReadStateService } from './read-state.counts';

const OUTSIDER_ROOMS = ['order_partner', 'order_customer'];

/**
 * Sends `unread.changed` with fresh totals to the people whose totals a change moves. It runs after the commit that
 * caused the change, and only the person's own sockets get it.
 */
@Injectable()
export class ChatUnreadEvents {
  private readonly logger = new Logger(ChatUnreadEvents.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly viewers: ChatViewers,
    private readonly readState: ReadStateService,
    private readonly publisher: ChatPublisher,
  ) {}

  /**
   * A new message (or thread reply) in `conversationId`: everyone who lists the conversation gets their totals, the
   * author left out. In a customer or partner room the author also gets theirs, because a staff reply clears the
   * unanswered mark and so `waiting` and `unanswered`, and the staff with `chat.inbox` get theirs followed or not.
   */
  async afterSend(tenantId: string, conversationId: string, authorUserId: string, known?: Readers): Promise<void> {
    const recipients = await this.prisma.inTenant(tenantId, async (tx) => {
      const conversation = await tx.chatConversation.findUnique({ where: { id: conversationId }, select: { kind: true } });
      if (!conversation) return [];
      const readers = known ?? (await this.access.readers(tx, conversationId));
      const outsiderRoom = OUTSIDER_ROOMS.includes(conversation.kind);
      const ids = [...readers.staff, ...readers.outsiders.map((reader) => reader.userId)];
      const listed = await this.listedFor(tx, conversationId, conversation.kind, ids);
      const inbox = outsiderRoom
        ? new Set(
            (
              await tx.user.findMany({
                where: { id: { in: readers.staff }, roles: { some: { role: { permissions: { some: { permission: 'chat.inbox' } } } } } },
                select: { id: true },
              })
            ).map((user) => user.id),
          )
        : new Set<string>();
      return ids.filter((userId) => (userId !== authorUserId || outsiderRoom) && (listed.has(userId) || inbox.has(userId)));
    });
    await this.sendTo(tenantId, recipients);
  }

  /** Fresh totals to each person's sockets. A person who has no chat access gets nothing. */
  async sendTo(tenantId: string, userIds: string[]): Promise<void> {
    const deliveries = await this.prisma.inTenant(tenantId, async (tx) => {
      // Everyone's viewer and totals in a fixed number of queries, not a few per person.
      // A partner or customer person gets one event per organisation, each counted as that organisation's viewer.
      const viewers = [...(await this.viewers.allForUsers(tx, tenantId, [...new Set(userIds)])).values()].flat();
      const staff = viewers.filter((viewer) => viewer.kind === 'staff');
      const staffTotals = await this.readState.totalsFor(tx, staff);
      const result: ChatDelivery[] = [];
      for (const viewer of viewers) {
        const totals: UnreadTotals | undefined = viewer.kind === 'staff' ? staffTotals.get(viewer.userId) : await this.readState.totals(tx, viewer);
        if (!totals) continue;
        const organisationId = viewer.kind === 'partner' ? viewer.partnerId : viewer.kind === 'customer' ? viewer.customerId : null;
        const event: ChatEvent = { type: 'unread.changed', conversation_id: null, data: { organisation_id: organisationId, totals } };
        result.push({ userIds: [viewer.userId], event });
      }
      return result;
    });
    try {
      await this.publisher.publish(tenantId, deliveries);
    } catch (error) {
      this.logger.warn(`Could not publish unread.changed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The people among `userIds` who list the conversation: members of a direct conversation or group, outsiders, and staff who follow an order conversation. */
  private async listedFor(tx: Prisma.TransactionClient, conversationId: string, kind: string, userIds: string[]): Promise<Set<string>> {
    if (kind === 'direct' || kind === 'group') return new Set(userIds);
    const followers = await tx.chatUserState.findMany({
      where: { conversationId, following: true, userId: { in: userIds } },
      select: { userId: true },
    });
    const following = new Set(followers.map((state) => state.userId));
    const people = await tx.user.findMany({ where: { id: { in: userIds }, kind: { not: 'staff' } }, select: { id: true } });
    return new Set([...following, ...people.map((user) => user.id)]);
  }
}
