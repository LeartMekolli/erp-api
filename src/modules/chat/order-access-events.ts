import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { ChatAccess } from './chat-access';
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

  private async build(tenantId: string, groupId: string, tx: Prisma.TransactionClient): Promise<ChatDelivery[]> {
    const line = await tx.orderLine.findFirst({
      where: { OR: [{ group: { is: { id: groupId } } }, { parts: { some: { group: { is: { id: groupId } } } } }] },
      select: { orderId: true },
    });
    if (!line) return [];

    // `cancelled` and `withdrawn` are partners that lost the job outright (a cancelled line, a suspended workshop).
    const assignments = await tx.jobAssignment.findMany({
      where: { groupId, status: { in: ['accepted', 'replaced', 'cancelled', 'withdrawn'] } },
      select: { partnerId: true, status: true },
    });
    const holding = new Set(assignments.filter((row) => row.status === 'accepted').map((row) => row.partnerId));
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
        // The partner holds no job of the order any more: the conversation is no longer theirs to read, so it goes.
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
          holding.has(partnerId) ? 'conversation.created' : 'conversation.updated',
        )),
      );
    }
    return deliveries;
  }
}
