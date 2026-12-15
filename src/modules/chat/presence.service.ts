import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ChatAccess } from './chat-access';
import { ChatPublisher } from './chat-publisher.service';
import { ChatViewers } from './chat-viewers';

/** A person with no ping for this long counts as gone, even if a disconnect was never seen. */
export const PRESENCE_TTL_SECONDS = 90;

/**
 * Who is connected. A Redis counter of open sockets per person (`chat:presence:<tenant>:<user>`) with a TTL that
 * the client's ping refreshes, so a crashed process cannot leave someone online for ever.
 */
@Injectable()
export class PresenceService {
  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly viewers: ChatViewers,
    private readonly publisher: ChatPublisher,
  ) {}

  /** A socket opened. True when it is the person's first, so they just came online. */
  async online(tenantId: string, userId: string): Promise<boolean> {
    const key = this.key(tenantId, userId);
    const results = await this.redis.client.multi().incr(key).expire(key, PRESENCE_TTL_SECONDS).exec();
    return Number(results?.[0]?.[1] ?? 0) === 1;
  }

  /** A socket closed. Returns the moment they were last seen when it was their last one, otherwise null. */
  async offline(tenantId: string, userId: string): Promise<Date | null> {
    const key = this.key(tenantId, userId);
    const left = await this.redis.client.decr(key);
    if (left > 0) return null;
    await this.redis.client.del(key);
    const lastSeen = new Date();
    await this.prisma.inTenant(tenantId, (tx) => tx.user.updateMany({ where: { id: userId }, data: { lastSeenAt: lastSeen } }));
    return lastSeen;
  }

  /** The client's ping. If the key expired while a socket was still open, the person is online again. */
  async refresh(tenantId: string, userId: string): Promise<void> {
    const key = this.key(tenantId, userId);
    const extended = await this.redis.client.expire(key, PRESENCE_TTL_SECONDS);
    if (extended === 0) await this.redis.client.set(key, '1', 'EX', PRESENCE_TTL_SECONDS);
  }

  async isOnline(tenantId: string, userId: string): Promise<boolean> {
    return Number((await this.redis.client.get(this.key(tenantId, userId))) ?? 0) > 0;
  }

  /**
   * Tells the people who can see this person that they came online or went offline. Staff see staff and partner
   * people, a partner person sees the staff they have talked to, and a customer person is never announced.
   * Only people connected now are told: anyone else has no socket to receive it.
   */
  async announce(tenantId: string, userId: string, online: boolean, lastSeenAt: Date | null): Promise<void> {
    const recipients = await this.audience(tenantId, userId);
    await this.publisher.publish(tenantId, [
      {
        userIds: recipients,
        event: {
          type: 'presence',
          conversation_id: null,
          data: { user_id: userId, online, last_seen_at: lastSeenAt ? lastSeenAt.toISOString() : null },
        },
      },
    ]);
  }

  /** Both directions of `ChatAccess.contacts`: whoever this person may talk to, and whoever may talk to them. */
  private async audience(tenantId: string, userId: string): Promise<string[]> {
    const candidates = await this.prisma.inTenant(tenantId, async (tx) => {
      const viewer = await this.viewers.forUser(tx, tenantId, userId);
      if (!viewer || viewer.kind === 'customer') return [];
      if (viewer.kind === 'partner') {
        // Every active staff member may start a chat with a partner person.
        return (await tx.user.findMany({ where: { kind: 'staff', status: 'active' }, select: { id: true } })).map((user) => user.id);
      }
      return this.access.contacts(tx, viewer);
    });
    const connected = await this.connected(tenantId, candidates.filter((id) => id !== userId));
    if (connected.length === 0) return [];

    // A partner person is told only if this staff member is one of their contacts.
    return this.prisma.inTenant(tenantId, async (tx) => {
      const people = await tx.user.findMany({ where: { id: { in: connected } }, select: { id: true, kind: true } });
      const told: string[] = [];
      for (const person of people) {
        if (person.kind !== 'partner') {
          told.push(person.id);
          continue;
        }
        // A person of several partners has contacts through each; one without a partner any more has none.
        for (const viewer of await this.viewers.allForUser(tx, tenantId, person.id)) {
          if ((await this.access.contacts(tx, viewer)).includes(userId)) {
            told.push(person.id);
            break;
          }
        }
      }
      return told;
    });
  }

  private async connected(tenantId: string, userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const counts = await this.redis.client.mget(userIds.map((id) => this.key(tenantId, id)));
    return userIds.filter((_, index) => Number(counts[index] ?? 0) > 0);
  }

  private key(tenantId: string, userId: string): string {
    return `chat:presence:${tenantId}:${userId}`;
  }
}
