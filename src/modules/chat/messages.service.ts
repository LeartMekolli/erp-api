import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor } from '../../common/pagination/cursor';
import { paginationQuerySchema, toPage } from '../../common/pagination/page';
import type { Page, PaginationQuery } from '../../common/pagination/page';
import { RateLimiter, tooManyAttempts } from '../../common/rate-limit/rate-limiter';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { ChatConversation, ChatMessage } from '../../generated/prisma/client';
import type { TenantAuth } from '../identity/auth-context';
import { FilesService } from '../files/files.service';
import { ChatAccess } from './chat-access';
import type { Readers } from './chat-access';
import type { ChatEvent } from './chat-events';
import { ChatNotifier } from './chat-notifier';
import { ChatPublisher } from './chat-publisher.service';
import type { ChatDelivery } from './chat-publisher.service';
import { ChatUnreadEvents } from './chat-unread-events';
import type { ChatViewer } from './chat-viewer';
import { ChatViewers } from './chat-viewers';
import type { ChatMessageView, ChatPerson, HistoryPage, ReactionGroup } from './chat-response';
import { cutPreview, parseTokens, plainBody } from './message-tokens';
import type { ParsedTokens } from './message-tokens';
import { PresenceService } from './presence.service';
import { ReadStateService } from './read-state.counts';
import { systemMessageView } from './system-messages';
import type { SystemEvent } from './system-messages';

type Tx = Prisma.TransactionClient;

export const MESSAGE_MAX_LENGTH = 4000;
export const MESSAGE_MAX_ATTACHMENTS = 10;
const ORDER_TOKEN = /<#order:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}>/g;
const SEND_LIMIT = 30;
const SEND_WINDOW_SECONDS = 10;
const THREAD_PARTICIPANTS_MAX = 5;
const REACTION_USERS_MAX = 10;
const ORDER_KINDS: string[] = ['order_team', 'order_partner', 'order_customer'];
const OUTSIDER_ROOMS: string[] = ['order_partner', 'order_customer'];

/** A message needs words or a file; the words are counted after trimming. */
export const sendSchema = z
  .strictObject({
    body: z.string().max(MESSAGE_MAX_LENGTH),
    attachments: z.array(z.uuid()).max(MESSAGE_MAX_ATTACHMENTS).optional(),
    reply_to_message_id: z.uuid().optional(),
    thread_root_id: z.uuid().optional(),
    client_message_id: z.uuid().optional(),
  })
  .refine((input) => input.body.trim().length > 0 || (input.attachments?.length ?? 0) > 0, {
    message: 'A message needs text or at least one attachment',
    path: ['body'],
  });
export type SendMessage = z.infer<typeof sendSchema>;

/**
 * A page of the main timeline. Without `before`, `after` or `around`, and with `before`, it runs newest first;
 * `after` runs oldest first; `around` is `limit / 2` messages either side of one, oldest first, and takes no cursor.
 */
export const historyQuerySchema = paginationQuerySchema
  .extend({
    before: z.uuid().optional(),
    after: z.uuid().optional(),
    around: z.uuid().optional(),
    has: z.enum(['file', 'mention', 'pin']).optional(),
  })
  .refine((query) => [query.before, query.after, query.around].filter((id) => id !== undefined).length <= 1, {
    message: 'Use at most one of before, after and around',
    path: ['before'],
  });
export type HistoryQuery = z.infer<typeof historyQuerySchema>;

/** An edit changes the text only, and the text cannot be empty. */
export const editSchema = z.strictObject({ body: z.string().trim().min(1).max(MESSAGE_MAX_LENGTH) });
export type EditMessage = z.infer<typeof editSchema>;

const PERSON = { id: true, name: true, status: true, kind: true, lastSeenAt: true } satisfies Prisma.UserSelect;
type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON }>;

const QUOTED = {
  id: true,
  kind: true,
  body: true,
  deletedAt: true,
  author: { select: { name: true } },
  mentions: { select: { user: { select: { id: true, name: true } } } },
} satisfies Prisma.ChatMessageSelect;

type WithConversation = Prisma.ChatMessageGetPayload<{ include: { conversation: true } }>;
type EventType = 'message.created' | 'message.updated' | 'message.deleted';

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function invalid(path: string, message: string): BadRequestException {
  return new BadRequestException({ message, errors: [{ path, message }] });
}

/** What a conversation may hold of a file's owner, looked up once per send and only when a file needs it. */
class RoomFacts {
  private orderCustomerId: Promise<string | null> | undefined;

  constructor(
    private readonly tx: Tx,
    private readonly conversation: ChatConversation,
    private readonly readers: Readers,
  ) {}

  /** A customer's file stays in rooms of that customer's orders; a partner's where only staff and that partner's people read. */
  async mayHold(ownerType: string | null, ownerId: string | null): Promise<boolean> {
    if (!ownerId) return true;
    if (ownerType === 'customer') return ownerId === (await this.customerOfOrder());
    if (ownerType === 'partner') return this.partnerMayRead(ownerId);
    return true;
  }

  private customerOfOrder(): Promise<string | null> {
    this.orderCustomerId ??= this.conversation.orderId
      ? this.tx.order.findUnique({ where: { id: this.conversation.orderId }, select: { customerId: true } }).then((order) => order?.customerId ?? null)
      : Promise.resolve(null);
    return this.orderCustomerId;
  }

  private async partnerMayRead(partnerId: string): Promise<boolean> {
    const { kind } = this.conversation;
    if (kind === 'order_team') return true;
    if (kind === 'order_partner') return this.conversation.partnerId === partnerId;
    if (kind === 'order_customer') return false;
    // A direct or group conversation: every reader outside staff must be a person of that partner.
    const outsiders = this.readers.outsiders;
    if (outsiders.length === 0) return true;
    if (outsiders.some((reader) => reader.kind !== 'partner')) return false;
    const members = await this.tx.organisationMembership.findMany({
      where: { organisationType: 'partner', organisationId: partnerId, userId: { in: outsiders.map((reader) => reader.userId) } },
      select: { userId: true },
    });
    return new Set(members.map((member) => member.userId)).size === outsiders.length;
  }
}

function messageEvent(type: EventType, conversationId: string, message: ChatMessageView): ChatEvent {
  switch (type) {
    case 'message.created':
      return { type, conversation_id: conversationId, data: { message } };
    case 'message.updated':
      return { type, conversation_id: conversationId, data: { message } };
    case 'message.deleted':
      return { type, conversation_id: conversationId, data: { message } };
  }
}

/** What writing sets on the author's own state row. */
interface StatePatch {
  lastReadMessageId?: string;
  lastReadAt?: Date;
  archivedAt?: null;
  following?: boolean;
  followReason?: string;
}

/** Which tokens of a body an edit already had, and so need no new check. */
interface Known {
  users: ReadonlySet<string>;
  orders: ReadonlySet<string>;
  everyone: boolean;
}
const NOTHING_KNOWN: Known = { users: new Set(), orders: new Set(), everyone: false };

/**
 * Messages: sending, editing, deleting and the one place a stored message becomes what a given reader sees. The write
 * rules (who may write where, tokens, files, threads) are in `send`; `view` serves history, threads, search and the
 * socket too, so every reader gets the same shape whatever the route.
 */
@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly viewers: ChatViewers,
    private readonly publisher: ChatPublisher,
    private readonly presence: PresenceService,
    private readonly files: FilesService,
    private readonly limiter: RateLimiter,
    private readonly notifier: ChatNotifier,
    private readonly unread: ChatUnreadEvents,
    private readonly config: ConfigService,
    private readonly readState: ReadStateService,
  ) {}

  /**
   * The viewer of a `/chat` request, read fresh. These routes are for staff: a partner or customer person is a 403, as
   * on any other staff route, and uses their portal routes instead.
   */
  async viewerOf(auth: TenantAuth): Promise<ChatViewer> {
    const viewer = await this.prisma.inTenant(auth.tenantId, (tx) => this.viewers.forStaff(tx, auth.tenantId, auth.userId));
    if (!viewer) throw new ForbiddenException('This route is for staff');
    return viewer;
  }

  // Reading

  /**
   * A page of a conversation's main timeline (no thread replies). A conversation the viewer cannot read is a 404; a
   * member who left a group reads up to their `leftAt` and nothing after it, whichever way they page. `first_unread_message_id`
   * is the first message after the viewer's read pointer that is not theirs, a deleted one or a system line.
   */
  async history(viewer: ChatViewer, conversationId: string, query: HistoryQuery): Promise<HistoryPage> {
    const secret = this.config.get('APP_SECRET');
    const cursor = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    if (cursor && query.around) throw invalid('cursor', 'cannot be used together with around');

    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      await this.access.requireReadable(tx, viewer, conversationId);
      const cutoff = await this.access.historyCutoff(tx, viewer, conversationId);
      const timeline: Prisma.ChatMessageWhereInput = { conversationId, threadRootId: null, ...(cutoff ? { createdAt: { lte: cutoff } } : {}) };
      const filtered: Prisma.ChatMessageWhereInput = query.has ? { AND: [timeline, this.hasFilter(viewer, query.has)] } : timeline;

      let rows: ChatMessage[];
      let next_cursor: string | null = null;
      if (query.around) {
        const target = await tx.chatMessage.findFirst({ where: { AND: [timeline, { id: query.around }] } });
        if (!target) throw new NotFoundException('Message not found');
        const half = Math.floor(query.limit / 2);
        const older = await tx.chatMessage.findMany({ where: { AND: [filtered, { id: { lt: target.id } }] }, orderBy: { id: 'desc' }, take: half });
        const newer = await tx.chatMessage.findMany({ where: { AND: [filtered, { id: { gt: target.id } }] }, orderBy: { id: 'asc' }, take: half });
        rows = [...older.reverse(), target, ...newer];
      } else if (query.after) {
        const from = cursor?.id ?? query.after;
        const found = await tx.chatMessage.findMany({ where: { AND: [filtered, { id: { gt: from } }] }, orderBy: { id: 'asc' }, take: query.limit + 1 });
        ({ data: rows, next_cursor } = toPage(found, query.limit, secret));
      } else {
        const from = cursor?.id ?? query.before;
        const found = await tx.chatMessage.findMany({
          where: { AND: [filtered, from ? { id: { lt: from } } : {}] },
          orderBy: { id: 'desc' },
          take: query.limit + 1,
        });
        ({ data: rows, next_cursor } = toPage(found, query.limit, secret));
      }

      return { data: await this.view(tx, viewer, rows), next_cursor, first_unread_message_id: await this.firstUnread(tx, viewer, timeline, conversationId) };
    });
  }

  /**
   * A thread: the root, then its replies oldest first. `limit` counts replies and the root comes on the first page only.
   * A message that is not a main-timeline user message is not a thread, and one the viewer cannot read is a 404.
   */
  async thread(viewer: ChatViewer, messageId: string, query: PaginationQuery): Promise<Page<ChatMessageView>> {
    const secret = this.config.get('APP_SECRET');
    const cursor = query.cursor ? decodeCursor(query.cursor, secret) : undefined;

    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const root = await this.requireMessage(tx, viewer, messageId);
      if (root.kind !== 'user' || root.threadRootId) throw new NotFoundException('Message not found');
      const cutoff = await this.access.historyCutoff(tx, viewer, root.conversationId);
      const replies = await tx.chatMessage.findMany({
        where: {
          threadRootId: root.id,
          ...(cutoff ? { createdAt: { lte: cutoff } } : {}),
          ...(cursor ? { id: { gt: cursor.id } } : {}),
        },
        orderBy: { id: 'asc' },
        take: query.limit + 1,
      });
      const page = toPage(replies, query.limit, secret);
      const views = await this.view(tx, viewer, cursor ? page.data : [root, ...page.data]);
      return { data: views, next_cursor: page.next_cursor };
    });
  }

  private hasFilter(viewer: ChatViewer, has: 'file' | 'mention' | 'pin'): Prisma.ChatMessageWhereInput {
    switch (has) {
      case 'file':
        return { attachments: { some: {} } };
      case 'pin':
        return { pins: { some: {} } };
      case 'mention':
        return { OR: [{ mentions: { some: { userId: viewer.userId } } }, { mentionsEveryone: true }] };
    }
  }

  private async firstUnread(tx: Tx, viewer: ChatViewer, timeline: Prisma.ChatMessageWhereInput, conversationId: string): Promise<string | null> {
    const state = await tx.chatUserState.findUnique({
      where: { conversationId_userId: { conversationId, userId: viewer.userId } },
      select: { lastReadMessageId: true },
    });
    const first = await tx.chatMessage.findFirst({
      where: {
        AND: [
          timeline,
          { kind: 'user', deletedAt: null, authorUserId: { not: viewer.userId } },
          state?.lastReadMessageId ? { id: { gt: state.lastReadMessageId } } : {},
        ],
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    return first?.id ?? null;
  }

  // Writing

  /**
   * `created` is false when `client_message_id` was already used by this author: the original message comes back and
   * nothing is sent again. A retry that races the first request waits on the unique index, loses, and lands in the
   * same branch.
   */
  async send(viewer: ChatViewer, conversationId: string, input: SendMessage): Promise<{ message: ChatMessageView; created: boolean }> {
    if (!(await this.limiter.hit('chat.send', viewer.userId, SEND_LIMIT, SEND_WINDOW_SECONDS))) {
      throw tooManyAttempts();
    }

    let sent: { message: ChatMessageView; created: boolean };
    try {
      sent = await this.sendOnce(viewer, conversationId, input);
    } catch (error) {
      if (!input.client_message_id || !isUniqueViolation(error)) throw error;
      const clientMessageId = input.client_message_id;
      const existing = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
        const row = await tx.chatMessage.findFirst({ where: { authorUserId: viewer.userId, clientMessageId } });
        if (!row) return null;
        // As in `sendOnce`: the id was used for a message in another conversation.
        if (row.conversationId !== conversationId) throw invalid('client_message_id', 'already used for a message in another conversation');
        return (await this.view(tx, viewer, [row]))[0];
      });
      if (!existing) throw error;
      return { message: existing, created: false };
    }

    if (sent.created) {
      await this.afterSend(viewer, sent.message);
    }
    return sent;
  }

  private sendOnce(viewer: ChatViewer, conversationId: string, input: SendMessage): Promise<{ message: ChatMessageView; created: boolean }> {
    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const conversation = await this.access.requireWritable(tx, viewer, conversationId);

      if (input.client_message_id) {
        const existing = await tx.chatMessage.findFirst({ where: { authorUserId: viewer.userId, clientMessageId: input.client_message_id } });
        if (existing) {
          if (existing.conversationId !== conversation.id) {
            throw invalid('client_message_id', 'already used for a message in another conversation');
          }
          return { message: (await this.view(tx, viewer, [existing]))[0], created: false };
        }
      }

      const text = input.body.trim();
      const parsed = parseTokens(text);
      const root = await this.requireRoot(tx, conversation.id, input.thread_root_id);
      const quoted = await this.requireQuoted(tx, conversation.id, input.reply_to_message_id, root);
      const readers = await this.access.readers(tx, conversation.id);
      const mentionable = new Set([viewer.userId, ...readers.staff, ...readers.outsiders.map((reader) => reader.userId)]);
      await this.requireTokens(tx, viewer, conversation, parsed, mentionable, NOTHING_KNOWN);
      const fileIds = await this.requireFiles(tx, viewer, conversation, readers, input.attachments ?? []);

      // The message's own time and the conversation's `last_message_at` are one instant: the list's cursor depends on it.
      const at = new Date();
      const message = await tx.chatMessage.create({
        data: {
          conversationId: conversation.id,
          kind: 'user',
          authorUserId: viewer.userId,
          body: text,
          mentionsEveryone: parsed.everyone,
          replyToMessageId: quoted?.id ?? null,
          threadRootId: root?.id ?? null,
          clientMessageId: input.client_message_id ?? null,
          createdAt: at,
          mentions: { create: parsed.users.map((userId) => ({ userId })) },
          attachments: { create: fileIds.map((fileVersionId, position) => ({ fileVersionId, position })) },
        },
      });

      await this.bump(tx, viewer, conversation, message, at, root !== null);
      await this.followMentioned(tx, conversation, parsed.users.filter((id) => id !== viewer.userId && readers.staff.includes(id)));
      if (root) await this.joinThread(tx, root, message, viewer.userId, parsed.users);

      const readerSets = new Map([[conversation.id, new Set([...readers.staff, ...readers.outsiders.map((reader) => reader.userId)])]]);
      return { message: (await this.view(tx, viewer, [message], readerSets))[0], created: true };
    });
  }

  /**
   * Conversation and per-person state for a new message. A thread reply stays out of the main timeline, so it does not
   * move `last_message_*` or anyone's read pointer; it still counts for who is waiting for an answer.
   */
  private async bump(tx: Tx, viewer: ChatViewer, conversation: ChatConversation, message: ChatMessage, at: Date, inThread: boolean): Promise<void> {
    const data: Prisma.ChatConversationUncheckedUpdateInput = {};
    if (!inThread) {
      data.lastMessageId = message.id;
      data.lastMessageAt = at;
    }
    if (OUTSIDER_ROOMS.includes(conversation.kind)) {
      if (viewer.kind === 'staff') {
        data.unansweredSince = null;
        data.inboxNotifiedAt = null;
      } else if (!conversation.unansweredSince) {
        data.unansweredSince = at;
      }
    }
    if (Object.keys(data).length > 0) {
      await tx.chatConversation.update({ where: { id: conversation.id }, data });
    }

    const state = await tx.chatUserState.findUnique({
      where: { conversationId_userId: { conversationId: conversation.id, userId: viewer.userId } },
      select: { following: true },
    });
    const patch: StatePatch = {};
    if (!inThread) {
      patch.lastReadMessageId = message.id;
      patch.lastReadAt = at;
      patch.archivedAt = null;
    }
    if (viewer.kind === 'staff' && ORDER_KINDS.includes(conversation.kind) && !state?.following) {
      patch.following = true;
      patch.followReason = 'wrote';
    }
    if (Object.keys(patch).length > 0) {
      await tx.chatUserState.upsert({
        where: { conversationId_userId: { conversationId: conversation.id, userId: viewer.userId } },
        create: { conversationId: conversation.id, userId: viewer.userId, ...patch },
        update: patch,
      });
    }

    if (!inThread) {
      // A new message brings an archived conversation back for everyone but the muted.
      await tx.chatUserState.updateMany({
        where: {
          conversationId: conversation.id,
          archivedAt: { not: null },
          userId: { not: viewer.userId },
          OR: [{ mutedUntil: null }, { mutedUntil: { lte: at } }],
        },
        data: { archivedAt: null },
      });
    }
  }

  /** Staff mentioned in an order conversation follow it, whatever they did before. */
  private async followMentioned(tx: Tx, conversation: ChatConversation, staffIds: string[]): Promise<void> {
    if (staffIds.length === 0 || !ORDER_KINDS.includes(conversation.kind)) return;
    await tx.chatUserState.createMany({
      data: staffIds.map((userId) => ({ conversationId: conversation.id, userId, following: true, followReason: 'mentioned' })),
      skipDuplicates: true,
    });
    await tx.chatUserState.updateMany({
      where: { conversationId: conversation.id, userId: { in: staffIds }, following: false },
      data: { following: true, followReason: 'mentioned' },
    });
  }

  /** A reply counts on its root, and the author, the root's author and the people mentioned follow the thread. */
  private async joinThread(tx: Tx, root: ChatMessage, reply: ChatMessage, authorUserId: string, mentioned: string[]): Promise<void> {
    await tx.chatMessage.update({
      where: { id: root.id },
      data: { threadReplyCount: { increment: 1 }, threadLastReplyAt: reply.createdAt },
    });
    await tx.chatThreadState.upsert({
      where: { rootMessageId_userId: { rootMessageId: root.id, userId: authorUserId } },
      create: { rootMessageId: root.id, userId: authorUserId, lastReadMessageId: reply.id, following: true },
      update: { lastReadMessageId: reply.id, following: true },
    });
    await this.followThread(tx, root.id, [root.authorUserId, ...mentioned].filter((id): id is string => Boolean(id) && id !== authorUserId));
  }

  private async followThread(tx: Tx, rootId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    await tx.chatThreadState.createMany({
      data: [...new Set(userIds)].map((userId) => ({ rootMessageId: rootId, userId, following: true })),
      skipDuplicates: true,
    });
  }

  /** The author may change the text and its mentions, not the files, while the message is not deleted. */
  async edit(viewer: ChatViewer, messageId: string, input: EditMessage): Promise<ChatMessageView> {
    const outcome = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.requireMessage(tx, viewer, messageId);
      if (row.kind !== 'user') throw new NotFoundException('Message not found');
      if (row.authorUserId !== viewer.userId) throw new ForbiddenException('Only the author can edit a message');
      if (row.deletedAt) throw new ConflictException({ code: 'message_deleted', message: 'This message was deleted' });
      await this.access.requireWritable(tx, viewer, row.conversationId);

      if (input.body === row.body) {
        return { message: (await this.view(tx, viewer, [row]))[0], changed: false, added: [] as string[], personal: false };
      }

      const before = parseTokens(row.body);
      const after = parseTokens(input.body);
      const readers = await this.access.readers(tx, row.conversationId);
      const mentionable = new Set([viewer.userId, ...readers.staff, ...readers.outsiders.map((reader) => reader.userId)]);
      await this.requireTokens(
        tx,
        viewer,
        row.conversation,
        after,
        mentionable,
        { users: new Set(before.users), orders: new Set(before.orders), everyone: before.everyone },
      );

      const updated = await tx.chatMessage.update({
        where: { id: row.id },
        data: { body: input.body, mentionsEveryone: after.everyone, editedAt: new Date() },
      });
      await tx.chatMention.deleteMany({ where: { messageId: row.id, userId: { notIn: after.users } } });
      const added = after.users.filter((id) => !before.users.includes(id));
      if (added.length > 0) {
        await tx.chatMention.createMany({ data: added.map((userId) => ({ messageId: row.id, userId })), skipDuplicates: true });
      }
      const others = added.filter((id) => id !== viewer.userId);
      await this.followMentioned(tx, row.conversation, others.filter((id) => readers.staff.includes(id)));
      if (row.threadRootId) await this.followThread(tx, row.threadRootId, others);

      const personal = (await tx.chatReaction.count({ where: { messageId: row.id } })) + (await tx.chatSaved.count({ where: { messageId: row.id } })) > 0;
      return { message: (await this.view(tx, viewer, [updated]))[0], changed: true, added: others, personal };
    });

    if (outcome.changed) {
      await this.publishMessage(viewer.tenantId, messageId, 'message.updated', outcome.personal);
      await this.safely('afterEdit', () => this.notifier.afterEdit(viewer.tenantId, messageId, outcome.added));
    }
    return outcome.message;
  }

  /**
   * A soft delete, by the author or, in a group or an order conversation, by staff with `chat.moderate`. The row stays
   * so replies and threads keep their place; what it said and what hung on it goes. Deleting twice is a no-op.
   */
  async remove(viewer: ChatViewer, messageId: string): Promise<void> {
    const deleted = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.requireMessage(tx, viewer, messageId);
      if (row.kind !== 'user') throw new NotFoundException('Message not found');
      const moderates = viewer.kind === 'staff' && viewer.permissions.has('chat.moderate') && row.conversation.kind !== 'direct';
      if (row.authorUserId !== viewer.userId && !moderates) {
        throw new ForbiddenException('Only the author or a moderator can delete a message');
      }
      if (row.deletedAt) return false;
      // Deleting is allowed in a read-only room too (a partner whose job ended, a group someone left): people may
      // retract their own words after they can no longer write, so there is no `requireWritable` here.

      await tx.chatMention.deleteMany({ where: { messageId: row.id } });
      await tx.chatMessageAttachment.deleteMany({ where: { messageId: row.id } });
      await tx.chatReaction.deleteMany({ where: { messageId: row.id } });
      await tx.chatPin.deleteMany({ where: { messageId: row.id } });
      await tx.chatSaved.deleteMany({ where: { messageId: row.id } });
      await tx.chatMessage.update({ where: { id: row.id }, data: { body: '', mentionsEveryone: false, deletedAt: new Date() } });
      return true;
    });
    if (deleted) await this.publishMessage(viewer.tenantId, messageId, 'message.deleted', false);
  }

  /** A signed link to an attachment of a message the reader can see; any other is not found. */
  async attachmentUrl(viewer: ChatViewer, messageId: string, fileVersionId: string): Promise<{ url: string; expires_at: string }> {
    const version = await this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const row = await this.requireMessage(tx, viewer, messageId);
      if (row.deletedAt) return undefined;
      const attachment = await tx.chatMessageAttachment.findFirst({
        where: { messageId: row.id, fileVersionId },
        select: { fileVersion: { select: { id: true, fileId: true } } },
      });
      return attachment?.fileVersion;
    });
    if (!version) throw new NotFoundException('Attachment not found');
    return this.files.downloadUrl(viewer.tenantId, version.fileId, version.id);
  }

  // Checks

  /** A message the viewer can read, with its conversation; every other is a 404, a deleted conversation's or one cut off by `leftAt` too. */
  async requireMessage(tx: Tx, viewer: ChatViewer, id: string): Promise<WithConversation> {
    const row = await tx.chatMessage.findUnique({ where: { id }, include: { conversation: true } });
    if (!row) throw new NotFoundException('Message not found');
    try {
      await this.access.requireReadable(tx, viewer, row.conversationId);
    } catch (error) {
      if (error instanceof NotFoundException) throw new NotFoundException('Message not found');
      throw error;
    }
    const cutoff = await this.access.historyCutoff(tx, viewer, row.conversationId);
    if (cutoff && row.createdAt > cutoff) throw new NotFoundException('Message not found');
    return row;
  }

  /** The main-timeline message a thread reply hangs from. */
  private async requireRoot(tx: Tx, conversationId: string, id: string | undefined): Promise<ChatMessage | null> {
    if (!id) return null;
    const root = await tx.chatMessage.findFirst({ where: { id, conversationId, kind: 'user' } });
    if (!root) throw invalid('thread_root_id', 'not a message of this conversation');
    if (root.threadRootId) throw invalid('thread_root_id', 'a thread reply cannot start a thread');
    return root;
  }

  /** A quote-reply quotes a message of its own conversation, and inside a thread one of the same thread. */
  private async requireQuoted(tx: Tx, conversationId: string, id: string | undefined, root: ChatMessage | null): Promise<ChatMessage | null> {
    if (!id) return null;
    const quoted = await tx.chatMessage.findFirst({ where: { id, conversationId, kind: 'user' } });
    if (!quoted) throw invalid('reply_to_message_id', 'not a message of this conversation');
    if (root) {
      if (quoted.id !== root.id && quoted.threadRootId !== root.id) {
        throw invalid('reply_to_message_id', 'a reply in a thread can only quote a message of the same thread');
      }
    } else if (quoted.threadRootId) {
      throw invalid('reply_to_message_id', 'a thread reply cannot be quoted in the main timeline');
    }
    return quoted;
  }

  /** Every token not already in the old body must name someone who reads the conversation, an allowed `@everyone` or an order the author can read. */
  private async requireTokens(
    tx: Tx,
    viewer: ChatViewer,
    conversation: ChatConversation,
    parsed: ParsedTokens,
    mentionable: ReadonlySet<string>,
    known: Known,
  ): Promise<void> {
    const errors: { path: string; message: string }[] = [];
    for (const id of parsed.users) {
      if (!known.users.has(id) && !mentionable.has(id)) {
        errors.push({ path: 'body', message: `<@${id}> cannot read this conversation` });
      }
    }
    if (parsed.everyone && !known.everyone && conversation.kind === 'direct') {
      errors.push({ path: 'body', message: '<!everyone> cannot be used in a direct conversation' });
    }
    const newOrders = parsed.orders.filter((id) => !known.orders.has(id));
    if (newOrders.length > 0) {
      const visible = await this.access.visibleOrders(tx, viewer, newOrders);
      // A customer's room shows the id of every order it names to that customer, so it may name only that customer's orders.
      const ofRoomCustomer = new Set<string>();
      if (conversation.kind === 'order_customer' && conversation.orderId) {
        const room = await tx.order.findUnique({ where: { id: conversation.orderId }, select: { customerId: true } });
        const own = await tx.order.findMany({ where: { id: { in: newOrders }, customerId: room?.customerId }, select: { id: true } });
        for (const order of own) ofRoomCustomer.add(order.id);
      }
      for (const id of newOrders) {
        if (!visible.has(id)) errors.push({ path: 'body', message: `<#order:${id}> is not an order you can read` });
        else if (conversation.kind === 'order_customer' && !ofRoomCustomer.has(id)) {
          errors.push({ path: 'body', message: `<#order:${id}> is not an order of this customer` });
        }
      }
    }
    if (errors.length > 0) throw new BadRequestException({ message: 'The message has a token that cannot be used', errors });
  }

  /**
   * Uploaded versions of the workspace, in order, each once; the first one not allowed is `attachments.N`, the same 404
   * as one that does not exist. A partner or customer person attaches only their own uploads. Staff attach their own
   * uploads, or any other version with `file.read`; and a file owned by a customer goes only into a conversation of an
   * order of that customer, one owned by a partner only where nobody but staff and that partner's people read.
   */
  private async requireFiles(tx: Tx, viewer: ChatViewer, conversation: ChatConversation, readers: Readers, ids: string[]): Promise<string[]> {
    const unique = [...new Set(ids)];
    const versions = await tx.fileVersion.findMany({
      where: { id: { in: unique }, status: { notIn: ['pending', 'completing'] }, file: { status: { not: 'removed' } } },
      select: { id: true, uploadedByUserId: true, file: { select: { ownerType: true, ownerId: true } } },
    });
    const byId = new Map(versions.map((version) => [version.id, version]));
    const canReadFiles = viewer.kind === 'staff' && viewer.permissions.has('file.read');
    const room = new RoomFacts(tx, conversation, readers);

    for (const [index, id] of unique.entries()) {
      const version = byId.get(id);
      let allowed = version !== undefined;
      if (version) {
        const own = version.uploadedByUserId === viewer.userId;
        if (viewer.kind !== 'staff') allowed = own;
        else allowed = (own || canReadFiles) && (await room.mayHold(version.file.ownerType, version.file.ownerId));
      }
      if (!allowed) {
        throw new NotFoundException({ message: 'File not found', errors: [{ path: `attachments.${index}`, message: 'not found' }] });
      }
    }
    return unique;
  }

  // After commit

  private async afterSend(viewer: ChatViewer, message: ChatMessageView): Promise<void> {
    // Who reads the conversation is worked out once and handed to the three steps below.
    let readers: Readers | undefined;
    try {
      readers = await this.prisma.inTenant(viewer.tenantId, (tx) => this.access.readers(tx, message.conversation_id));
    } catch (error) {
      this.logger.warn(`Chat readers failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.publishMessage(viewer.tenantId, message.id, 'message.created', false, readers);
    await this.safely('unread.changed', () => this.unread.afterSend(viewer.tenantId, message.conversation_id, viewer.userId, readers));
    await this.safely('afterSend', () => this.notifier.afterSend(viewer.tenantId, message.id, readers));
  }

  /** The write is committed: a failure here is logged, not sent back as a failed request. */
  private async safely(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(`Chat ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Sends the message to everyone who reads the conversation now, each as they see it: the same view for people with
   * the same kind, `order.read` and relation to the author, or per person when `personal` (reactions and saves).
   */
  private async publishMessage(tenantId: string, messageId: string, type: EventType, personal: boolean, known?: Readers): Promise<void> {
    await this.safely(type, async () => {
      const deliveries = await this.prisma.inTenant(tenantId, async (tx) => {
        const row = await tx.chatMessage.findUniqueOrThrow({ where: { id: messageId } });
        const readers = known ?? (await this.access.readers(tx, row.conversationId));
        const recipients = [...readers.staff, ...readers.outsiders.map((reader) => reader.userId)];
        const readerSets = new Map([[row.conversationId, new Set(recipients)]]);

        // Every recipient's viewer in one batch, judged by the organisation that owns this conversation, for a person
        // who belongs to several. Then one view per audience.
        const viewerOf = await this.viewers.forConversationMany(tx, tenantId, recipients, row.conversationId);
        const groups = new Map<string, { viewer: ChatViewer; userIds: string[] }>();
        for (const userId of recipients) {
          const viewer = viewerOf.get(userId);
          if (!viewer) continue;
          const orderRead = viewer.kind === 'staff' && viewer.permissions.has('order.read');
          const organisation = viewer.kind === 'partner' ? viewer.partnerId : viewer.kind === 'customer' ? viewer.customerId : '';
          const key = [viewer.kind, organisation, orderRead, userId === row.authorUserId, personal ? userId : ''].join(':');
          const group = groups.get(key);
          if (group) group.userIds.push(userId);
          else groups.set(key, { viewer, userIds: [userId] });
        }

        const result: ChatDelivery[] = [];
        for (const { viewer, userIds } of groups.values()) {
          const [message] = await this.view(tx, viewer, [row], readerSets);
          result.push({ userIds, event: messageEvent(type, row.conversationId, message) });
        }
        return result;
      });
      await this.publisher.publish(tenantId, deliveries);
    });
  }

  // Views

  /**
   * Stored messages as `viewer` sees them, in the order given. It does not check access: callers pass rows from
   * conversations the viewer may read, cut at `leftAt` where that applies. Reactions, pins, saves, `seen_count` and a
   * thread's `unread_count` (the viewer's own, 0 when they do not follow it) are filled in here.
   */
  async view(tx: Tx, viewer: ChatViewer, rows: ChatMessage[], readerSets?: ReadonlyMap<string, ReadonlySet<string>>): Promise<ChatMessageView[]> {
    if (rows.length === 0) return [];
    const live = rows.filter((row) => row.kind === 'user' && !row.deletedAt);
    const liveIds = live.map((row) => row.id);

    const userIds = new Set<string>();
    for (const row of rows) {
      for (const id of [row.authorUserId, row.systemActorUserId, row.systemSubjectUserId]) if (id) userIds.add(id);
    }
    const users = await tx.user.findMany({ where: { id: { in: [...userIds] } }, select: PERSON });
    const userById = new Map(users.map((user) => [user.id, user]));
    const online = await this.onlineOf(viewer.tenantId, rows.flatMap((row) => (row.kind === 'user' && row.authorUserId ? [row.authorUserId] : [])));

    const mentionRows = await tx.chatMention.findMany({ where: { messageId: { in: liveIds } }, select: { messageId: true, user: { select: { id: true, name: true } } } });
    const attachmentRows = await tx.chatMessageAttachment.findMany({
      where: { messageId: { in: liveIds } },
      orderBy: { position: 'asc' },
      select: { messageId: true, fileVersionId: true, fileVersion: { select: { originalName: true, contentType: true, size: true } } },
    });
    const quotedIds = [...new Set(rows.flatMap((row) => (row.replyToMessageId ? [row.replyToMessageId] : [])))];
    const quotedRows = quotedIds.length > 0 ? await tx.chatMessage.findMany({ where: { id: { in: quotedIds } }, select: QUOTED }) : [];
    const reactionRows = await tx.chatReaction.findMany({
      where: { messageId: { in: liveIds } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { messageId: true, userId: true, emoji: true },
    });
    const pinned = new Set((await tx.chatPin.findMany({ where: { messageId: { in: liveIds } }, select: { messageId: true } })).map((pin) => pin.messageId));
    const saved = new Set(
      (await tx.chatSaved.findMany({ where: { messageId: { in: liveIds }, userId: viewer.userId }, select: { messageId: true } })).map((save) => save.messageId),
    );
    const visibleOrders = await this.access.visibleOrders(tx, viewer, [...new Set(live.flatMap((row) => parseTokens(row.body).orders))]);
    const participants = await this.threadParticipants(tx, rows);
    const seen = await this.readState.seenCounts(tx, rows, readerSets);
    const threadUnread = await this.readState.threadUnread(
      tx,
      viewer,
      rows.filter((row) => row.kind === 'user' && !row.threadRootId && row.threadReplyCount > 0).map((row) => row.id),
    );

    const mentionsOf = groupBy(mentionRows, (mention) => mention.messageId);
    const attachmentsOf = groupBy(attachmentRows, (attachment) => attachment.messageId);
    const reactionsOf = groupBy(reactionRows, (reaction) => reaction.messageId);
    const quotedById = new Map(quotedRows.map((quote) => [quote.id, quote]));

    return rows.map((row): ChatMessageView => {
      if (row.kind === 'system') {
        const event = row.systemEvent as SystemEvent;
        return systemMessageView(row, event, {
          actor: userById.get(row.systemActorUserId ?? '')?.name ?? null,
          subject: userById.get(row.systemSubjectUserId ?? '')?.name ?? null,
          oldTitle: row.systemOldTitle,
          newTitle: row.systemNewTitle,
        });
      }

      const deleted = row.deletedAt !== null;
      const parsed = deleted ? null : parseTokens(row.body);
      const names = new Map((mentionsOf.get(row.id) ?? []).map((mention) => [mention.user.id, mention.user.name]));
      const author = row.authorUserId ? userById.get(row.authorUserId) : undefined;
      const quote = row.replyToMessageId ? quotedById.get(row.replyToMessageId) : undefined;

      return {
        id: row.id,
        conversation_id: row.conversationId,
        kind: 'user',
        author: author ? this.person(author, online) : null,
        // Partners never receive an order id: the token loses it and there are no references.
        body: deleted ? '' : viewer.kind === 'partner' ? row.body.replace(ORDER_TOKEN, '<#order>') : row.body,
        mentions: (parsed?.users ?? []).flatMap((id) => (names.has(id) ? [{ user_id: id, name: names.get(id) as string }] : [])),
        mentions_everyone: !deleted && row.mentionsEveryone,
        references: (viewer.kind === 'partner' ? [] : (parsed?.orders ?? [])).map((id) => ({ type: 'order' as const, id, number: visibleOrders.get(id) ?? null })),
        attachments: (attachmentsOf.get(row.id) ?? []).map((attachment) => ({
          file_version_id: attachment.fileVersionId,
          name: attachment.fileVersion.originalName,
          content_type: attachment.fileVersion.contentType,
          size: Number(attachment.fileVersion.size),
        })),
        reply_to: quote
          ? {
              id: quote.id,
              author_name: quote.author?.name ?? null,
              preview: quote.deletedAt ? '' : cutPreview(plainBody(quote.body, new Map(quote.mentions.map((mention) => [mention.user.id, mention.user.name])))),
              deleted: quote.deletedAt !== null,
            }
          : null,
        thread_root_id: row.threadRootId,
        thread:
          !row.threadRootId && row.threadReplyCount > 0
            ? {
                reply_count: row.threadReplyCount,
                last_reply_at: row.threadLastReplyAt ? row.threadLastReplyAt.toISOString() : null,
                participant_ids: participants.get(row.id) ?? [],
                unread_count: threadUnread.get(row.id) ?? 0,
              }
            : null,
        reactions: this.reactionGroups(reactionsOf.get(row.id) ?? [], viewer.userId),
        pinned: pinned.has(row.id),
        saved: saved.has(row.id),
        seen_count: seen.get(row.id) ?? 0,
        system: null,
        client_message_id: row.authorUserId === viewer.userId ? row.clientMessageId : null,
        edited_at: row.editedAt ? row.editedAt.toISOString() : null,
        deleted_at: row.deletedAt ? row.deletedAt.toISOString() : null,
        created_at: row.createdAt.toISOString(),
      };
    });
  }

  private reactionGroups(rows: { userId: string; emoji: string }[], viewerId: string): ReactionGroup[] {
    const groups = new Map<string, ReactionGroup>();
    for (const reaction of rows) {
      const group = groups.get(reaction.emoji) ?? { emoji: reaction.emoji, count: 0, mine: false, user_ids: [] };
      group.count += 1;
      if (reaction.userId === viewerId) group.mine = true;
      if (group.user_ids.length < REACTION_USERS_MAX) group.user_ids.push(reaction.userId);
      groups.set(reaction.emoji, group);
    }
    return [...groups.values()];
  }

  /** Up to five people who replied in each thread, the latest writer first. */
  private async threadParticipants(tx: Tx, rows: ChatMessage[]): Promise<Map<string, string[]>> {
    const rootIds = rows.filter((row) => row.kind === 'user' && !row.threadRootId && row.threadReplyCount > 0).map((row) => row.id);
    const result = new Map<string, string[]>();
    if (rootIds.length === 0) return result;
    const groups = await tx.chatMessage.groupBy({
      by: ['threadRootId', 'authorUserId'],
      where: { threadRootId: { in: rootIds }, kind: 'user', deletedAt: null },
      // Postgres has no max() for uuid, so the latest reply is found by its time.
      _max: { createdAt: true },
    });
    const byRoot = groupBy(groups, (group) => group.threadRootId ?? '');
    for (const [rootId, list] of byRoot) {
      const latest = list
        .filter((group): group is typeof group & { authorUserId: string } => group.authorUserId !== null)
        .sort((a, b) => (b._max.createdAt?.getTime() ?? 0) - (a._max.createdAt?.getTime() ?? 0));
      result.set(rootId, latest.slice(0, THREAD_PARTICIPANTS_MAX).map((group) => group.authorUserId));
    }
    return result;
  }

  /** The people with these ids as chat shows them, in the order given; an unknown id is left out. */
  async people(tx: Tx, tenantId: string, ids: string[]): Promise<ChatPerson[]> {
    const users = await tx.user.findMany({ where: { id: { in: ids } }, select: PERSON });
    const byId = new Map(users.map((user) => [user.id, user]));
    const online = await this.onlineOf(tenantId, ids);
    return ids.flatMap((id) => {
      const user = byId.get(id);
      return user ? [this.person(user, online)] : [];
    });
  }

  private async onlineOf(tenantId: string, ids: string[]): Promise<Set<string>> {
    const unique = [...new Set(ids)];
    const flags = await Promise.all(unique.map((id) => this.presence.isOnline(tenantId, id)));
    return new Set(unique.filter((_, index) => flags[index]));
  }

  private person(user: PersonRow, online: Set<string>): ChatPerson {
    return {
      id: user.id,
      kind: user.kind === 'partner' || user.kind === 'customer' ? user.kind : 'staff',
      name: user.name,
      active: user.status === 'active',
      online: online.has(user.id),
      last_seen_at: user.lastSeenAt ? user.lastSeenAt.toISOString() : null,
    };
  }
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const list = groups.get(key(item));
    if (list) list.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}
