import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ChatAccess } from './chat-access';
import { ChatEvent, chatEventSchema } from './chat-events';

/** The Redis channel every API process publishes chat events to, and every gateway reads from. */
export const CHAT_EVENTS_CHANNEL = 'chat:events';

/** What travels on the channel: the event and the people whose sockets get it. */
export const chatEnvelopeSchema = z.strictObject({
  tenant_id: z.uuid(),
  user_ids: z.array(z.uuid()),
  event: chatEventSchema,
});
export type ChatEnvelope = z.infer<typeof chatEnvelopeSchema>;

export interface ChatDelivery {
  userIds: string[];
  event: ChatEvent;
}

/** Sends chat events to the sockets of the people who may see them. Call it only after the transaction that caused them commits. */
@Injectable()
export class ChatPublisher {
  private readonly logger = new Logger(ChatPublisher.name);

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
  ) {}

  /** Throws for an event that does not match its schema (a bug). A Redis failure is logged: the write it follows is already committed. */
  async publish(tenantId: string, deliveries: ChatDelivery[]): Promise<void> {
    for (const { userIds, event } of deliveries) {
      const recipients = [...new Set(userIds)];
      if (recipients.length === 0) continue;
      const envelope: ChatEnvelope = { tenant_id: tenantId, user_ids: recipients, event: chatEventSchema.parse(event) };
      try {
        await this.redis.client.publish(CHAT_EVENTS_CHANNEL, JSON.stringify(envelope));
      } catch (error) {
        this.logger.warn(`Could not publish a ${event.type} chat event: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * Sends the event to everyone who can read the conversation now. `build` is called once per audience, with
   * `staff` for the staff readers and `outsider` for the partner and customer people, whose view of a message
   * differs. Return null to send nothing to that audience. `except` leaves one person out, such as a typist.
   */
  async toReaders(
    tenantId: string,
    conversationId: string,
    build: (audience: 'staff' | 'outsider') => ChatEvent | null,
    options: { except?: string } = {},
  ): Promise<void> {
    const readers = await this.prisma.inTenant(tenantId, (tx) => this.access.readers(tx, conversationId));
    const without = (ids: string[]) => ids.filter((id) => id !== options.except);
    const deliveries: ChatDelivery[] = [];

    const staffEvent = readers.staff.length > 0 ? build('staff') : null;
    if (staffEvent) deliveries.push({ userIds: without(readers.staff), event: staffEvent });
    const outsiderEvent = readers.outsiders.length > 0 ? build('outsider') : null;
    if (outsiderEvent) deliveries.push({ userIds: without(readers.outsiders.map((reader) => reader.userId)), event: outsiderEvent });

    await this.publish(tenantId, deliveries);
  }
}
