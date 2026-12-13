import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor } from '../../common/pagination/cursor';
import { toPage } from '../../common/pagination/page';
import type { Page, PaginationQuery } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { ChatAccess } from './chat-access';
import type { ChatEvent } from './chat-events';
import { ChatPublisher } from './chat-publisher.service';
import type { ChatViewer } from './chat-viewer';
import { chatPersonSchema } from './chat-response';
import type { ChatMessageView, ChatPerson, ReactionGroupEvent } from './chat-response';
import { MessagesService } from './messages.service';

type Tx = Prisma.TransactionClient;

export const PIN_LIMIT = 50;
const EMOJI_MAX_BYTES = 16;
const EMOJI_SHAPE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** One grapheme (a flag, a family or a skin tone is one), an emoji, at most 16 bytes of UTF-8. */
export const emojiSchema = z
  .string()
  .refine((value) => [...segmenter.segment(value)].length === 1, 'must be a single emoji')
  .refine((value) => EMOJI_SHAPE.test(value), 'must be an emoji')
  .refine((value) => Buffer.byteLength(value, 'utf8') <= EMOJI_MAX_BYTES, `must be at most ${EMOJI_MAX_BYTES} bytes`);

/** Who put one emoji on a message. */
export const reactionPeopleSchema = z.strictObject({ emoji: z.string(), people: z.array(chatPersonSchema) });
export type ReactionPeople = z.infer<typeof reactionPeopleSchema>;

/**
 * Reactions, pins and saved messages. A reaction and a pin are writes: whoever may not write in the conversation gets
 * a 409 `conversation_read_only`. A save is the caller's own note, so reading is enough. A message the caller cannot
 * read, a deleted message and a system line are a 404.
 */
@Injectable()
export class MessageExtrasService {
  private readonly logger = new Logger(MessageExtrasService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly messages: MessagesService,
    private readonly publisher: ChatPublisher,
    private readonly config: ConfigService,
  ) {}

  // Reactions

  /** Idempotent: the same person and emoji twice is one reaction, and the second call sends nothing. */
  async react(viewer: ChatViewer, messageId: string, emoji: string): Promise<void> {
    const outcome = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.actionable(tx, viewer, messageId, true);
      // Two taps at once must not race into a unique violation: the loser writes nothing and sends nothing.
      const written = await tx.chatReaction.createMany({ data: [{ messageId, userId: viewer.userId, emoji }], skipDuplicates: true });
      return written.count > 0 ? row.conversationId : null;
    });
    if (outcome) await this.publishReactions(viewer.tenantId, outcome, messageId);
  }

  async unreact(viewer: ChatViewer, messageId: string, emoji: string): Promise<void> {
    const outcome = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.actionable(tx, viewer, messageId, true);
      const removed = await tx.chatReaction.deleteMany({ where: { messageId, userId: viewer.userId, emoji } });
      return removed.count > 0 ? row.conversationId : null;
    });
    if (outcome) await this.publishReactions(viewer.tenantId, outcome, messageId);
  }

  /** Everyone who reacted, grouped by emoji in the order the emoji first appeared. */
  async reactors(viewer: ChatViewer, messageId: string): Promise<ReactionPeople[]> {
    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      await this.actionable(tx, viewer, messageId, false);
      const rows = await this.reactionRows(tx, messageId);
      const people = await this.messages.people(tx, viewer.tenantId, [...new Set(rows.map((row) => row.userId))]);
      const byId = new Map<string, ChatPerson>(people.map((person) => [person.id, person]));
      const groups = new Map<string, ChatPerson[]>();
      for (const row of rows) {
        const person = byId.get(row.userId);
        if (!person) continue;
        const list = groups.get(row.emoji) ?? [];
        list.push(person);
        groups.set(row.emoji, list);
      }
      return [...groups].map(([emoji, list]) => ({ emoji, people: list }));
    });
  }

  // Pins

  /** Idempotent. The 51st pin of a conversation is a 409 `pin_limit`. */
  async pin(viewer: ChatViewer, messageId: string): Promise<void> {
    const outcome = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.actionable(tx, viewer, messageId, true);
      // Two people pinning at once must not both pass the count.
      await tx.$queryRaw`SELECT id FROM chat_conversation WHERE id = ${row.conversationId}::uuid FOR UPDATE`;
      if (await tx.chatPin.findUnique({ where: { messageId } })) return null;
      if ((await tx.chatPin.count({ where: { conversationId: row.conversationId } })) >= PIN_LIMIT) {
        throw new ConflictException({ code: 'pin_limit', message: `A conversation holds at most ${PIN_LIMIT} pins` });
      }
      await tx.chatPin.create({ data: { conversationId: row.conversationId, messageId, pinnedByUserId: viewer.userId } });
      return row.conversationId;
    });
    if (outcome) await this.publishPin(viewer.tenantId, outcome, messageId, true);
  }

  async unpin(viewer: ChatViewer, messageId: string): Promise<void> {
    const outcome = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.actionable(tx, viewer, messageId, true);
      const removed = await tx.chatPin.deleteMany({ where: { messageId } });
      return removed.count > 0 ? row.conversationId : null;
    });
    if (outcome) await this.publishPin(viewer.tenantId, outcome, messageId, false);
  }

  /** The conversation's pinned messages, newest pin first. Someone who left a group sees only pins of what they could read. */
  async pins(viewer: ChatViewer, conversationId: string, query: PaginationQuery): Promise<Page<ChatMessageView>> {
    const secret = this.config.get('APP_SECRET');
    const cursor = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      await this.access.requireReadable(tx, viewer, conversationId);
      const cutoff = await this.access.historyCutoff(tx, viewer, conversationId);
      const found = await tx.chatPin.findMany({
        where: {
          conversationId,
          ...(cutoff ? { message: { is: { createdAt: { lte: cutoff } } } } : {}),
          ...(cursor ? { id: { lt: cursor.id } } : {}),
        },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        include: { message: true },
      });
      const page = toPage(found, query.limit, secret);
      return { data: await this.messages.view(tx, viewer, page.data.map((pin) => pin.message)), next_cursor: page.next_cursor };
    });
  }

  // Saved

  async save(viewer: ChatViewer, messageId: string): Promise<void> {
    await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      await this.actionable(tx, viewer, messageId, false);
      // An insert that ignores a duplicate, so two taps at once cannot race into a unique violation.
      await tx.chatSaved.createMany({ data: [{ userId: viewer.userId, messageId }], skipDuplicates: true });
    });
  }

  async unsave(viewer: ChatViewer, messageId: string): Promise<void> {
    await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      await this.actionable(tx, viewer, messageId, false);
      await tx.chatSaved.deleteMany({ where: { userId: viewer.userId, messageId } });
    });
  }

  /** The caller's saved messages, newest save first, leaving out any they can no longer read. */
  async saved(viewer: ChatViewer, query: PaginationQuery): Promise<Page<ChatMessageView>> {
    const secret = this.config.get('APP_SECRET');
    const cursor = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const readable = await this.access.readableWhere(tx, viewer);
      const left = await tx.chatMember.findMany({
        where: { userId: viewer.userId, leftAt: { not: null } },
        select: { conversationId: true, leftAt: true },
      });
      // A group the caller left is readable only up to the day they left.
      const afterLeaving: Prisma.ChatMessageWhereInput[] = left.flatMap((member) =>
        member.leftAt ? [{ conversationId: member.conversationId, createdAt: { gt: member.leftAt } }] : [],
      );
      const found = await tx.chatSaved.findMany({
        where: {
          userId: viewer.userId,
          ...(cursor ? { id: { lt: cursor.id } } : {}),
          message: {
            is: {
              deletedAt: null,
              conversation: { is: readable },
              ...(afterLeaving.length > 0 ? { NOT: { OR: afterLeaving } } : {}),
            },
          },
        },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        include: { message: true },
      });
      const page = toPage(found, query.limit, secret);
      return { data: await this.messages.view(tx, viewer, page.data.map((save) => save.message)), next_cursor: page.next_cursor };
    });
  }

  // Checks

  /**
   * A live user message the caller can read, a 404 otherwise. With `write`, the conversation must also be writable
   * for them: a read-only one is a 409 `conversation_read_only`, like sending.
   */
  private async actionable(tx: Tx, viewer: ChatViewer, messageId: string, write: boolean) {
    const row = await this.messages.requireMessage(tx, viewer, messageId);
    if (row.kind !== 'user' || row.deletedAt) throw new NotFoundException('Message not found');
    if (write) {
      const state = await this.access.writeState(tx, viewer, row.conversation);
      if (state.read_only) {
        throw new ConflictException({ code: 'conversation_read_only', message: 'This conversation is read-only', reason: state.reason });
      }
    }
    return row;
  }

  private reactionRows(tx: Tx, messageId: string) {
    return tx.chatReaction.findMany({
      where: { messageId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { userId: true, emoji: true },
    });
  }

  // After commit

  /** Everyone who reads the conversation gets every group with all its people; each client works out its own `mine`. */
  private async publishReactions(tenantId: string, conversationId: string, messageId: string): Promise<void> {
    await this.safely('reaction.changed', async () => {
      const rows = await this.prisma.inTenant(tenantId, (tx) => this.reactionRows(tx, messageId));
      const groups = new Map<string, ReactionGroupEvent>();
      for (const row of rows) {
        const group = groups.get(row.emoji) ?? { emoji: row.emoji, count: 0, user_ids: [] };
        group.count += 1;
        group.user_ids.push(row.userId);
        groups.set(row.emoji, group);
      }
      const event: ChatEvent = {
        type: 'reaction.changed',
        conversation_id: conversationId,
        data: { message_id: messageId, reactions: [...groups.values()] },
      };
      await this.publisher.toReaders(tenantId, conversationId, () => event);
    });
  }

  private async publishPin(tenantId: string, conversationId: string, messageId: string, pinned: boolean): Promise<void> {
    await this.safely('pin.changed', async () => {
      const event: ChatEvent = { type: 'pin.changed', conversation_id: conversationId, data: { message_id: messageId, pinned } };
      await this.publisher.toReaders(tenantId, conversationId, () => event);
    });
  }

  /** The write is committed: a failure here is logged, not sent back as a failed request. */
  private async safely(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(`Chat ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
