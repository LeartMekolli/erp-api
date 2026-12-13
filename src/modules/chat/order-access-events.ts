import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { ChatAccess, heldJob } from './chat-access';
import { ChatPublisher } from './chat-publisher.service';
import type { ChatDelivery } from './chat-publisher.service';
import { ConversationsService } from './conversations.service';

/**
 * Tells partner people, live, when a job hand-over changes what they can do in their order conversation. Partners
 * call it after the hand-over commits; it lives here so Partners need not know how chat views are built.
 */
@Injectable()
export class OrderAccessEvents {
  private readonly logger = new Logger(OrderAccessEvents.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly conversations: ConversationsService,
    private readonly publisher: ChatPublisher,
  ) {}

  /**
   * After a job (`groupId`) was handed over, committed. The partner that holds it now gets `conversation.created`
   * (it may have had no conversation open before), and each partner that held it before gets `conversation.updated`
   * with its new `read_only`. Each person gets the conversation as a partner sees it: no order, jobs instead.
   * Never throws: the hand-over is already committed, so a failure is logged.
   */
  async partnerAccessChanged(tenantId: string, groupId: string): Promise<void> {
    try {
      const deliveries = await this.prisma.inTenant(tenantId, (tx) => this.build(tenantId, groupId, tx));
      await this.publisher.publish(tenantId, deliveries);
    } catch (error) {
      this.logger.warn(
        `Could not tell partners of a hand-over of job ${groupId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * After an order was placed, committed. The trigger made its customer room; the customer's active people get
   * `conversation.created`, each with their own view, so a portal that is open shows it without a reload. Staff get
   * nothing: the team room is not listed until followed. Never throws: the order is already committed.
   */
  async orderPlaced(tenantId: string, orderId: string): Promise<void> {
    try {
      const deliveries = await this.prisma.inTenant(tenantId, async (tx) => {
        const room = await tx.chatConversation.findFirst({ where: { kind: 'order_customer', orderId }, select: { id: true } });
        if (!room) return [];
        const readers = await this.access.readers(tx, room.id);
        const people = readers.outsiders.filter((reader) => reader.kind === 'customer').map((reader) => reader.userId);
        return this.conversations.viewDeliveries(tx, tenantId, room.id, people, 'conversation.created');
      });
      await this.publisher.publish(tenantId, deliveries);
    } catch (error) {
      this.logger.warn(
        `Could not tell the customer of the new conversation of order ${orderId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async build(tenantId: string, groupId: string, tx: Prisma.TransactionClient): Promise<ChatDelivery[]> {
    const line = await tx.orderLine.findFirst({
      where: { OR: [{ group: { is: { id: groupId } } }, { parts: { some: { group: { is: { id: groupId } } } } }] },
      select: { orderId: true },
    });
    if (!line) return [];

    // `cancelled` and `withdrawn` are partners that lost the job outright (a cancelled line, a suspended workshop). Like
    // a replaced partner they keep reading, so they get `conversation.updated` with `read_only: true`.
    const assignments = await tx.jobAssignment.findMany({
      where: { groupId, status: { in: ['accepted', 'replaced', 'cancelled', 'withdrawn'] } },
      select: { partnerId: true, status: true },
    });
    const holding = new Set(assignments.filter((row) => row.status === 'accepted').map((row) => row.partnerId));
    const hadBefore = await this.hadAccessBefore(tx, line.orderId, groupId, [...holding]);
    const deliveries: ChatDelivery[] = [];
    for (const partnerId of new Set(assignments.map((row) => row.partnerId))) {
      const conversation = await tx.chatConversation.findFirst({
        where: { kind: 'order_partner', orderId: line.orderId, partnerId },
        select: { id: true },
      });
      if (!conversation) continue;
      const readers = await this.access.readers(tx, conversation.id);
      const people = readers.outsiders.filter((reader) => reader.kind === 'partner').map((reader) => reader.userId);
      if (people.length === 0) {
        // Nobody of the partner can read the conversation (it never held a job of the order that counts), so it goes.
        const gone = await this.access.people(tx, 'partner', partnerId);
        deliveries.push({ userIds: gone, event: { type: 'conversation.removed', conversation_id: conversation.id, data: {} } });
        continue;
      }
      deliveries.push(
        ...(await this.conversations.viewDeliveries(
          tx,
          tenantId,
          conversation.id,
          people,
          holding.has(partnerId) && !hadBefore.has(partnerId) ? 'conversation.created' : 'conversation.updated',
        )),
      );
    }
    return deliveries;
  }

  /**
   * Of the partners holding the job now, those that could already read the order's conversation before this change:
   * they have another assignment on the order that counts for reading (`heldJob`, the wave A read rule), either on
   * another job of the order (a second line, an assembly part) or an earlier row of this same job (replaced, then
   * handed back). Their room is already open on their screen, so they get `conversation.updated`; only the others
   * gained access with this change and get `conversation.created`. It is decided from data, so a later hand-over
   * never repeats a `created`.
   */
  private async hadAccessBefore(tx: Prisma.TransactionClient, orderId: string, groupId: string, partnerIds: string[]): Promise<Set<string>> {
    if (partnerIds.length === 0) return new Set();
    const lines = await tx.orderLine.findMany({ where: { orderId }, select: { groupId: true, parts: { select: { groupId: true } } } });
    const groupIds = lines.flatMap((line) => [line.groupId, ...line.parts.map((part) => part.groupId)]).filter((id): id is string => id !== null);
    const earlier = await tx.jobAssignment.findMany({
      where: {
        groupId: { in: groupIds },
        // The row that just took effect (accepted on this job) is the change itself, not an earlier access.
        NOT: { groupId, status: 'accepted' },
        OR: partnerIds.map((partnerId) => heldJob(partnerId)),
      },
      select: { partnerId: true },
    });
    return new Set(earlier.map((row) => row.partnerId));
  }
}
