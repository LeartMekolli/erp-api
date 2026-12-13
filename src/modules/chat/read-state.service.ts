import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor, encodeCursor } from '../../common/pagination/cursor';
import { paginationQuerySchema, toPage } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { ChatAccess } from './chat-access';
import type { ChatEvent } from './chat-events';
import { ChatPublisher } from './chat-publisher.service';
import { ChatUnreadEvents } from './chat-unread-events';
import type { ChatViewer } from './chat-viewer';
import type { ChatPerson, MentionItem, ThreadItem, UnreadTotals } from './chat-response';
import { ConversationsService } from './conversations.service';
import { MessagesService } from './messages.service';
import { PresenceService } from './presence.service';
import { ReadStateService } from './read-state.counts';

type Tx = Prisma.TransactionClient;

const flag = z.enum(['true', 'false']);

/** A read pointer: the message the person has read up to. */
export const readPointerSchema = z.strictObject({ message_id: z.uuid() });
export type ReadPointer = z.infer<typeof readPointerSchema>;

export const unreadFilterQuerySchema = paginationQuerySchema.extend({ unread: flag.optional() });
export type UnreadFilterQuery = z.infer<typeof unreadFilterQuerySchema>;

const PERSON = { id: true, name: true, status: true, kind: true, lastSeenAt: true } satisfies Prisma.UserSelect;

/**
 * Read pointers and the lists built on them: the caller's place in each conversation and thread, who has seen a
 * message, the unread totals, the threads they follow and the messages that mention them. The counting itself is
 * `ReadStateService`, which messages and conversations use too.
 */
@Injectable()
export class ReadActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly readState: ReadStateService,
    private readonly messages: MessagesService,
    private readonly conversations: ConversationsService,
    private readonly publisher: ChatPublisher,
    private readonly unreadEvents: ChatUnreadEvents,
    private readonly presence: PresenceService,
    private readonly config: ConfigService,
  ) {}

  /** The caller's badge numbers. */
  totals(viewer: ChatViewer): Promise<UnreadTotals> {
    return this.prisma.inTenant(viewer.tenantId, (tx) => this.readState.totals(tx, viewer));
  }

  /** Moves the pointer forward to `messageId`; the same or an older message changes nothing and sends nothing. */
  async markRead(viewer: ChatViewer, conversationId: string, input: ReadPointer): Promise<void> {
    const moved = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const target = await this.mainMessage(tx, viewer, conversationId, input.message_id);
      const state = await tx.chatUserState.findUnique({
        where: { conversationId_userId: { conversationId, userId: viewer.userId } },
        select: { lastReadMessageId: true },
      });
      if (state?.lastReadMessageId && state.lastReadMessageId >= target.id) return false;
      await this.setPointer(tx, viewer, conversationId, target.id);
      return true;
    });
    if (!moved) return;
    await this.announce(viewer, conversationId, input.message_id);
  }

  /** Puts the pointer on the main-timeline message just before `messageId`, or on nothing, so that message and all after it are unread. */
  async markUnread(viewer: ChatViewer, conversationId: string, input: ReadPointer): Promise<void> {
    const before = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const target = await this.mainMessage(tx, viewer, conversationId, input.message_id);
      const cutoff = await this.access.historyCutoff(tx, viewer, conversationId);
      const previous = await tx.chatMessage.findFirst({
        where: { conversationId, threadRootId: null, id: { lt: target.id }, ...(cutoff ? { createdAt: { lte: cutoff } } : {}) },
        orderBy: { id: 'desc' },
        select: { id: true },
      });
      await this.setPointer(tx, viewer, conversationId, previous?.id ?? null);
      return previous?.id ?? null;
    });
    // `read.updated` needs a message id: with nothing before, no one else's "seen by" had this person in it.
    if (before) await this.announce(viewer, conversationId, before);
    else await this.unreadEvents.sendTo(viewer.tenantId, [viewer.userId]);
  }

  /** Moves the caller's pointer in one thread forward to the reply `messageId`. Only the caller hears of it. */
  async markThreadRead(viewer: ChatViewer, rootId: string, input: ReadPointer): Promise<void> {
    const moved = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const root = await this.messages.requireMessage(tx, viewer, rootId);
      if (root.kind !== 'user' || root.threadRootId) throw new NotFoundException('Message not found');
      const cutoff = await this.access.historyCutoff(tx, viewer, root.conversationId);
      const reply = await tx.chatMessage.findFirst({
        where: { id: input.message_id, threadRootId: root.id, ...(cutoff ? { createdAt: { lte: cutoff } } : {}) },
        select: { id: true },
      });
      if (!reply) throw new NotFoundException('Message not found');

      const state = await tx.chatThreadState.findUnique({
        where: { rootMessageId_userId: { rootMessageId: root.id, userId: viewer.userId } },
        select: { lastReadMessageId: true },
      });
      if (state?.lastReadMessageId && state.lastReadMessageId >= reply.id) return false;
      // Reading a thread does not make the caller follow it.
      await tx.chatThreadState.upsert({
        where: { rootMessageId_userId: { rootMessageId: root.id, userId: viewer.userId } },
        create: { rootMessageId: root.id, userId: viewer.userId, lastReadMessageId: reply.id, following: false },
        update: { lastReadMessageId: reply.id },
      });
      return true;
    });
    if (moved) await this.unreadEvents.sendTo(viewer.tenantId, [viewer.userId]);
  }

  /** The people who have read a message, the author left out. A deleted message has none. */
  async seenBy(viewer: ChatViewer, messageId: string): Promise<ChatPerson[]> {
    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.messages.requireMessage(tx, viewer, messageId);
      if (row.kind !== 'user') throw new NotFoundException('Message not found');
      if (row.deletedAt) return [];
      const ids = await this.readState.seenBy(tx, row);
      const users = await tx.user.findMany({ where: { id: { in: ids } }, orderBy: [{ name: 'asc' }, { id: 'asc' }], select: PERSON });
      const online = new Set<string>();
      for (const user of users) if (await this.presence.isOnline(viewer.tenantId, user.id)) online.add(user.id);
      return users.map((user) => ({
        id: user.id,
        kind: user.kind === 'partner' || user.kind === 'customer' ? user.kind : ('staff' as const),
        name: user.name,
        active: user.status === 'active',
        online: online.has(user.id),
        last_seen_at: user.lastSeenAt ? user.lastSeenAt.toISOString() : null,
      }));
    });
  }

  /** The threads the caller follows in the conversations they list, the one with the newest reply first. */
  async threads(viewer: ChatViewer, query: UnreadFilterQuery): Promise<Page<ThreadItem>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    if (after && (after.key === undefined || Number.isNaN(new Date(after.key).getTime()))) throw new BadRequestException('Invalid cursor');

    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const listed = (await tx.chatConversation.findMany({ where: await this.access.listedWhere(tx, viewer), select: { id: true } })).map((row) => row.id);
      const filters: Prisma.ChatMessageWhereInput[] = [
        {
          conversationId: { in: listed },
          kind: 'user',
          threadRootId: null,
          threadReplyCount: { gt: 0 },
          threadStates: { some: { userId: viewer.userId, following: true } },
        },
      ];
      if (query.unread === 'true') filters.push({ id: { in: [...(await this.readState.unreadThreads(tx, viewer, listed)).keys()] } });
      if (after) {
        const at = new Date(after.key as string);
        filters.push({ OR: [{ threadLastReplyAt: { lt: at } }, { threadLastReplyAt: at, id: { lt: after.id } }] });
      }

      const found = await tx.chatMessage.findMany({
        where: { AND: filters },
        orderBy: [{ threadLastReplyAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        take: query.limit + 1,
      });
      const roots = found.slice(0, query.limit);
      const last = roots.at(-1);
      const next_cursor =
        found.length > query.limit && last ? encodeCursor({ id: last.id, key: (last.threadLastReplyAt ?? last.createdAt).toISOString() }, secret) : null;

      const rootIds = roots.map((root) => root.id);
      const unread = await this.readState.threadUnread(tx, viewer, rootIds);
      const latest = await this.latestReplies(tx, viewer, rootIds);
      const views = new Map((await this.messages.view(tx, viewer, roots)).map((view) => [view.id, view]));
      const conversations = await this.conversations.viewsByIds(tx, viewer, [...new Set(roots.map((root) => root.conversationId))]);

      const data = roots.flatMap((root): ThreadItem[] => {
        const rootView = views.get(root.id);
        const conversation = conversations.get(root.conversationId);
        if (!rootView || !conversation) return [];
        return [{ root: rootView, conversation, latest_replies: latest.get(root.id) ?? [], unread_count: unread.get(root.id) ?? 0 }];
      });
      return { data, next_cursor };
    });
  }

  /** Messages that mention the caller, directly or through `@everyone`, newest first. */
  async mentions(viewer: ChatViewer, query: UnreadFilterQuery): Promise<Page<MentionItem>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;

    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const listed = (await tx.chatConversation.findMany({ where: await this.access.listedWhere(tx, viewer), select: { id: true } })).map((row) => row.id);
      const unreadIds = new Set((await this.readState.unreadMentions(tx, viewer, listed)).map((mention) => mention.id));
      const filters: Prisma.ChatMessageWhereInput[] = [
        {
          conversationId: { in: listed },
          kind: 'user',
          deletedAt: null,
          authorUserId: { not: viewer.userId },
          OR: [{ mentions: { some: { userId: viewer.userId } } }, { mentionsEveryone: true }],
        },
      ];
      if (query.unread === 'true') filters.push({ id: { in: [...unreadIds] } });
      if (after) filters.push({ id: { lt: after.id } });

      const found = await tx.chatMessage.findMany({ where: { AND: filters }, orderBy: { id: 'desc' }, take: query.limit + 1 });
      const page = toPage(found, query.limit, secret);
      const views = await this.messages.view(tx, viewer, page.data);
      const conversations = await this.conversations.viewsByIds(tx, viewer, [...new Set(page.data.map((row) => row.conversationId))]);

      const data = views.flatMap((message): MentionItem[] => {
        const conversation = conversations.get(message.conversation_id);
        return conversation ? [{ message, conversation, unread: unreadIds.has(message.id) }] : [];
      });
      return { data, next_cursor: page.next_cursor };
    });
  }

  // Helpers

  /** A main-timeline message of a conversation the caller reads, up to where they left a group; any other is a 404. */
  private async mainMessage(tx: Tx, viewer: ChatViewer, conversationId: string, messageId: string): Promise<{ id: string }> {
    await this.access.requireReadable(tx, viewer, conversationId);
    const cutoff = await this.access.historyCutoff(tx, viewer, conversationId);
    const message = await tx.chatMessage.findFirst({
      where: { id: messageId, conversationId, threadRootId: null, ...(cutoff ? { createdAt: { lte: cutoff } } : {}) },
      select: { id: true },
    });
    if (!message) throw new NotFoundException('Message not found');
    return message;
  }

  private async setPointer(tx: Tx, viewer: ChatViewer, conversationId: string, messageId: string | null): Promise<void> {
    const data = { lastReadMessageId: messageId, lastReadAt: new Date() };
    await tx.chatUserState.upsert({
      where: { conversationId_userId: { conversationId, userId: viewer.userId } },
      create: { conversationId, userId: viewer.userId, ...data },
      update: data,
    });
  }

  /** `read.updated` to everyone who reads the conversation, and fresh totals to the caller. */
  private async announce(viewer: ChatViewer, conversationId: string, messageId: string): Promise<void> {
    const event: ChatEvent = {
      type: 'read.updated',
      conversation_id: conversationId,
      data: { user_id: viewer.userId, last_read_message_id: messageId },
    };
    await this.publisher.toReaders(viewer.tenantId, conversationId, () => event);
    await this.unreadEvents.sendTo(viewer.tenantId, [viewer.userId]);
  }

  /** The two newest live replies of each root, oldest first, as the viewer reads them. One query for all the roots. */
  private async latestReplies(tx: Tx, viewer: ChatViewer, rootIds: string[]) {
    const result = new Map<string, Awaited<ReturnType<MessagesService['view']>>>();
    if (rootIds.length === 0) return result;
    const picked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM (
        SELECT id, row_number() OVER (PARTITION BY thread_root_id ORDER BY id DESC) AS position
        FROM chat_message
        WHERE thread_root_id = ANY(${rootIds}::uuid[]) AND kind = 'user' AND deleted_at IS NULL
      ) replies
      WHERE position <= 2
    `);
    const rows = await tx.chatMessage.findMany({ where: { id: { in: picked.map((row) => row.id) } }, orderBy: { id: 'asc' } });
    const views = await this.messages.view(tx, viewer, rows);
    for (const view of views) {
      if (!view.thread_root_id) continue;
      const list = result.get(view.thread_root_id) ?? [];
      list.push(view);
      result.set(view.thread_root_id, list);
    }
    return result;
  }
}
