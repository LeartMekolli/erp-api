import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { ChatAccess } from './chat-access';
import type { UnreadTotals } from './chat-response';
import type { ChatViewer } from './chat-viewer';

type Tx = Prisma.TransactionClient;

const OUTSIDER_ROOMS: string[] = ['order_partner', 'order_customer'];
const ORDER_ROOM_KINDS: string[] = ['order_team', 'order_partner', 'order_customer'];

export interface ConversationCounts {
  unread: number;
  mentions: number;
}

/** An unread message that mentions the caller, on the main timeline (`threadRootId` null) or in a thread. */
export interface UnreadMention {
  id: string;
  conversationId: string;
  threadRootId: string | null;
}

/**
 * What is unread for one person. Only counting lives here, so `MessagesService` and `ConversationsService` can use it
 * without a cycle; moving pointers and the lists built on them are `ReadActionsService` (read-state.service.ts).
 *
 * The main timeline is the messages with no thread root. A message is unread when it is a user message, not deleted,
 * not the viewer's own and after the viewer's read pointer; a group the viewer left counts only what came before `left_at`.
 * Message ids are v7, so comparing them compares the order the messages were written in.
 */
@Injectable()
export class ReadStateService {
  constructor(private readonly access: ChatAccess) {}

  /** The unread and mention counts of each conversation among `conversationIds`, main timeline only; one query. Conversations with neither are in the map with zeros. */
  async countsFor(tx: Tx, viewer: ChatViewer, conversationIds: string[]): Promise<Map<string, ConversationCounts>> {
    const result = new Map<string, ConversationCounts>(conversationIds.map((id) => [id, { unread: 0, mentions: 0 }]));
    if (conversationIds.length === 0) return result;

    const rows = await tx.$queryRaw<{ conversation_id: string; unread: number; mentions: number }[]>(Prisma.sql`
      SELECT m.conversation_id,
             count(*)::int AS unread,
             (count(*) FILTER (WHERE m.mentions_everyone OR EXISTS (
               SELECT 1 FROM chat_mention x WHERE x.message_id = m.id AND x.user_id = ${viewer.userId}::uuid
             )))::int AS mentions
      FROM chat_message m
      LEFT JOIN chat_user_state s ON s.conversation_id = m.conversation_id AND s.user_id = ${viewer.userId}::uuid
      LEFT JOIN chat_member c ON c.conversation_id = m.conversation_id AND c.user_id = ${viewer.userId}::uuid
      WHERE m.conversation_id = ANY(${conversationIds}::uuid[])
        AND m.thread_root_id IS NULL
        AND m.kind = 'user'
        AND m.deleted_at IS NULL
        AND m.author_user_id IS DISTINCT FROM ${viewer.userId}::uuid
        AND (s.last_read_message_id IS NULL OR m.id > s.last_read_message_id)
        AND (c.left_at IS NULL OR m.created_at <= c.left_at)
      GROUP BY m.conversation_id
    `);
    for (const row of rows) result.set(row.conversation_id, { unread: row.unread, mentions: row.mentions });
    return result;
  }

  /** The conversations among `conversationIds` with an unread message, and those with an unread main-timeline mention. */
  async withUnread(tx: Tx, viewer: ChatViewer, conversationIds: string[]): Promise<{ unread: string[]; mentioned: string[] }> {
    const counts = await this.countsFor(tx, viewer, conversationIds);
    const entries = [...counts.entries()];
    return {
      unread: entries.filter(([, value]) => value.unread > 0).map(([id]) => id),
      mentioned: entries.filter(([, value]) => value.mentions > 0).map(([id]) => id),
    };
  }

  /** Unread replies of each thread the viewer follows, for the roots given (a root the viewer does not follow is 0). */
  async threadUnread(tx: Tx, viewer: ChatViewer, rootIds: string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>(rootIds.map((id) => [id, 0]));
    if (rootIds.length === 0) return result;
    const rows = await tx.$queryRaw<{ root_id: string; unread: number }[]>(Prisma.sql`
      SELECT r.thread_root_id AS root_id, count(*)::int AS unread
      FROM chat_message r
      JOIN chat_thread_state t ON t.root_message_id = r.thread_root_id AND t.user_id = ${viewer.userId}::uuid AND t.following
      LEFT JOIN chat_member c ON c.conversation_id = r.conversation_id AND c.user_id = ${viewer.userId}::uuid
      WHERE r.thread_root_id = ANY(${rootIds}::uuid[])
        AND r.kind = 'user'
        AND r.deleted_at IS NULL
        AND r.author_user_id IS DISTINCT FROM ${viewer.userId}::uuid
        AND (t.last_read_message_id IS NULL OR r.id > t.last_read_message_id)
        AND (c.left_at IS NULL OR r.created_at <= c.left_at)
      GROUP BY r.thread_root_id
    `);
    for (const row of rows) result.set(row.root_id, row.unread);
    return result;
  }

  /** Every followed thread of the viewer in `conversationIds` with unread replies, as root id to count. */
  async unreadThreads(tx: Tx, viewer: ChatViewer, conversationIds: string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (conversationIds.length === 0) return result;
    const rows = await tx.$queryRaw<{ root_id: string; unread: number }[]>(Prisma.sql`
      SELECT r.thread_root_id AS root_id, count(*)::int AS unread
      FROM chat_message r
      JOIN chat_thread_state t ON t.root_message_id = r.thread_root_id AND t.user_id = ${viewer.userId}::uuid AND t.following
      LEFT JOIN chat_member c ON c.conversation_id = r.conversation_id AND c.user_id = ${viewer.userId}::uuid
      WHERE r.conversation_id = ANY(${conversationIds}::uuid[])
        AND r.thread_root_id IS NOT NULL
        AND r.kind = 'user'
        AND r.deleted_at IS NULL
        AND r.author_user_id IS DISTINCT FROM ${viewer.userId}::uuid
        AND (t.last_read_message_id IS NULL OR r.id > t.last_read_message_id)
        AND (c.left_at IS NULL OR r.created_at <= c.left_at)
      GROUP BY r.thread_root_id
    `);
    for (const row of rows) result.set(row.root_id, row.unread);
    return result;
  }

  /** Messages that mention the viewer, directly or through `@everyone`, and are after their pointer for their timeline (main or thread). */
  async unreadMentions(tx: Tx, viewer: ChatViewer, conversationIds: string[]): Promise<UnreadMention[]> {
    if (conversationIds.length === 0) return [];
    const rows = await tx.$queryRaw<{ id: string; conversation_id: string; thread_root_id: string | null }[]>(Prisma.sql`
      SELECT m.id, m.conversation_id, m.thread_root_id
      FROM chat_message m
      LEFT JOIN chat_user_state s ON s.conversation_id = m.conversation_id AND s.user_id = ${viewer.userId}::uuid
      LEFT JOIN chat_thread_state t ON t.root_message_id = m.thread_root_id AND t.user_id = ${viewer.userId}::uuid
      LEFT JOIN chat_member c ON c.conversation_id = m.conversation_id AND c.user_id = ${viewer.userId}::uuid
      WHERE m.conversation_id = ANY(${conversationIds}::uuid[])
        AND m.kind = 'user'
        AND m.deleted_at IS NULL
        AND m.author_user_id IS DISTINCT FROM ${viewer.userId}::uuid
        AND (m.mentions_everyone OR EXISTS (
          SELECT 1 FROM chat_mention x WHERE x.message_id = m.id AND x.user_id = ${viewer.userId}::uuid
        ))
        AND (
          (m.thread_root_id IS NULL AND (s.last_read_message_id IS NULL OR m.id > s.last_read_message_id))
          OR (m.thread_root_id IS NOT NULL AND (t.last_read_message_id IS NULL OR m.id > t.last_read_message_id))
        )
        AND (c.left_at IS NULL OR m.created_at <= c.left_at)
    `);
    return rows.map((row) => ({ id: row.id, conversationId: row.conversation_id, threadRootId: row.thread_root_id }));
  }

  /**
   * The badge numbers of one person, over the conversations they list. A muted or archived conversation adds nothing
   * except its mentions. `unanswered` is the inbox (every readable customer or partner room waiting for staff, followed
   * or not) and only for `chat.inbox` holders; `waiting` is the listed ones among them, for staff.
   */
  async totals(tx: Tx, viewer: ChatViewer): Promise<UnreadTotals> {
    const listed = await tx.chatConversation.findMany({
      where: await this.access.listedWhere(tx, viewer),
      select: {
        id: true,
        kind: true,
        unansweredSince: true,
        userStates: { where: { userId: viewer.userId }, select: { mutedUntil: true, archivedAt: true } },
      },
    });
    const ids = listed.map((row) => row.id);
    const now = new Date();
    const quiet = new Set(
      listed
        .filter((row) => {
          const state = row.userStates[0];
          return Boolean(state?.archivedAt) || Boolean(state?.mutedUntil && state.mutedUntil > now);
        })
        .map((row) => row.id),
    );

    const counts = await this.countsFor(tx, viewer, ids);
    let conversations = 0;
    let messages = 0;
    for (const [id, value] of counts) {
      if (quiet.has(id) || value.unread === 0) continue;
      conversations += 1;
      messages += value.unread;
    }

    const mentions = (await this.unreadMentions(tx, viewer, ids)).length;
    const threads = [...(await this.unreadThreads(tx, viewer, ids.filter((id) => !quiet.has(id)))).values()].reduce((sum, count) => sum + count, 0);

    const waiting = viewer.kind === 'staff' ? listed.filter((row) => OUTSIDER_ROOMS.includes(row.kind) && row.unansweredSince !== null).length : 0;
    const unanswered =
      viewer.kind === 'staff' && viewer.permissions.has('chat.inbox')
        ? await tx.chatConversation.count({
            where: { AND: [await this.access.readableWhere(tx, viewer), { kind: { in: OUTSIDER_ROOMS }, unansweredSince: { not: null } }] },
          })
        : 0;

    return { conversations, messages, mentions, threads, unanswered, waiting };
  }

  /**
   * `totals` for many people at once, with the same result for each. Staff are counted together, grouped by person, in
   * six queries however many there are (the lists they follow, their pointers, then one count each for unread
   * messages, mentions and threads, and the inbox); a partner or customer person, of whom there are few in any
   * conversation, is counted one by one.
   */
  async totalsFor(tx: Tx, viewers: ChatViewer[]): Promise<Map<string, UnreadTotals>> {
    const result = new Map<string, UnreadTotals>();
    const staff = viewers.filter((viewer) => viewer.kind === 'staff');
    for (const viewer of viewers) if (viewer.kind !== 'staff') result.set(viewer.userId, await this.totals(tx, viewer));
    if (staff.length === 0) return result;

    const userIds = staff.map((viewer) => viewer.userId);
    const readsOrders = new Set(staff.filter((viewer) => viewer.permissions.has('order.read')).map((viewer) => viewer.userId));

    // What each person lists (`ChatAccess.listedWhere` for staff): their direct and group conversations, and the order ones they follow.
    interface Listed {
      kind: string;
      unansweredSince: Date | null;
      quiet: boolean;
    }
    const members = await tx.chatMember.findMany({
      where: { userId: { in: userIds }, leftAt: null, conversation: { is: { kind: { in: ['direct', 'group'] } } } },
      select: { userId: true, conversationId: true, conversation: { select: { kind: true, unansweredSince: true } } },
    });
    const states = await tx.chatUserState.findMany({
      where: {
        userId: { in: userIds },
        OR: [{ following: true, conversation: { is: { kind: { in: ORDER_ROOM_KINDS } } } }, { conversationId: { in: members.map((member) => member.conversationId) } }],
      },
      select: {
        userId: true,
        conversationId: true,
        following: true,
        mutedUntil: true,
        archivedAt: true,
        conversation: { select: { kind: true, unansweredSince: true } },
      },
    });
    const now = new Date();
    const quietOf = (state: { mutedUntil: Date | null; archivedAt: Date | null } | undefined) =>
      Boolean(state?.archivedAt) || Boolean(state?.mutedUntil && state.mutedUntil > now);
    const stateOf = new Map(states.map((state) => [`${state.userId}:${state.conversationId}`, state]));

    const listed = new Map<string, Map<string, Listed>>(userIds.map((id) => [id, new Map()]));
    for (const member of members) {
      listed.get(member.userId)?.set(member.conversationId, {
        kind: member.conversation.kind,
        unansweredSince: member.conversation.unansweredSince,
        quiet: quietOf(stateOf.get(`${member.userId}:${member.conversationId}`)),
      });
    }
    for (const state of states) {
      if (!state.following || !ORDER_ROOM_KINDS.includes(state.conversation.kind) || !readsOrders.has(state.userId)) continue;
      listed.get(state.userId)?.set(state.conversationId, { kind: state.conversation.kind, unansweredSince: state.conversation.unansweredSince, quiet: quietOf(state) });
    }

    const pairUsers: string[] = [];
    const pairConversations: string[] = [];
    // The pairs that are not muted or archived: only they add messages and threads to the totals.
    const activePairUsers: string[] = [];
    const activePairConversations: string[] = [];
    for (const [userId, rows] of listed) {
      for (const [conversationId, row] of rows) {
        pairUsers.push(userId);
        pairConversations.push(conversationId);
        if (!row.quiet) {
          activePairUsers.push(userId);
          activePairConversations.push(conversationId);
        }
      }
    }

    const messages = new Map<string, { conversations: number; messages: number }>();
    const mentions = new Map<string, number>();
    const threads = new Map<string, number>();
    if (pairUsers.length > 0) {
      const unreadRows = await tx.$queryRaw<{ user_id: string; conversation_id: string; unread: number }[]>(Prisma.sql`
        SELECT p.user_id, m.conversation_id, count(*)::int AS unread
        FROM unnest(${pairUsers}::uuid[], ${pairConversations}::uuid[]) AS p(user_id, conversation_id)
        JOIN chat_message m ON m.conversation_id = p.conversation_id
        LEFT JOIN chat_user_state s ON s.conversation_id = p.conversation_id AND s.user_id = p.user_id
        LEFT JOIN chat_member c ON c.conversation_id = p.conversation_id AND c.user_id = p.user_id
        WHERE m.thread_root_id IS NULL
          AND m.kind = 'user'
          AND m.deleted_at IS NULL
          AND m.author_user_id IS DISTINCT FROM p.user_id
          AND (s.last_read_message_id IS NULL OR m.id > s.last_read_message_id)
          AND (c.left_at IS NULL OR m.created_at <= c.left_at)
        GROUP BY p.user_id, m.conversation_id
      `);
      const active = new Set(activePairUsers.map((userId, index) => `${userId}:${activePairConversations[index]}`));
      for (const row of unreadRows) {
        if (!active.has(`${row.user_id}:${row.conversation_id}`) || row.unread === 0) continue;
        const entry = messages.get(row.user_id) ?? { conversations: 0, messages: 0 };
        entry.conversations += 1;
        entry.messages += row.unread;
        messages.set(row.user_id, entry);
      }

      const mentionRows = await tx.$queryRaw<{ user_id: string; mentions: number }[]>(Prisma.sql`
        SELECT p.user_id, count(*)::int AS mentions
        FROM unnest(${pairUsers}::uuid[], ${pairConversations}::uuid[]) AS p(user_id, conversation_id)
        JOIN chat_message m ON m.conversation_id = p.conversation_id
        LEFT JOIN chat_user_state s ON s.conversation_id = p.conversation_id AND s.user_id = p.user_id
        LEFT JOIN chat_thread_state t ON t.root_message_id = m.thread_root_id AND t.user_id = p.user_id
        LEFT JOIN chat_member c ON c.conversation_id = p.conversation_id AND c.user_id = p.user_id
        WHERE m.kind = 'user'
          AND m.deleted_at IS NULL
          AND m.author_user_id IS DISTINCT FROM p.user_id
          AND (m.mentions_everyone OR EXISTS (
            SELECT 1 FROM chat_mention x WHERE x.message_id = m.id AND x.user_id = p.user_id
          ))
          AND (
            (m.thread_root_id IS NULL AND (s.last_read_message_id IS NULL OR m.id > s.last_read_message_id))
            OR (m.thread_root_id IS NOT NULL AND (t.last_read_message_id IS NULL OR m.id > t.last_read_message_id))
          )
          AND (c.left_at IS NULL OR m.created_at <= c.left_at)
        GROUP BY p.user_id
      `);
      for (const row of mentionRows) mentions.set(row.user_id, row.mentions);
    }
    if (activePairUsers.length > 0) {
      const threadRows = await tx.$queryRaw<{ user_id: string; unread: number }[]>(Prisma.sql`
        SELECT p.user_id, count(*)::int AS unread
        FROM unnest(${activePairUsers}::uuid[], ${activePairConversations}::uuid[]) AS p(user_id, conversation_id)
        JOIN chat_message r ON r.conversation_id = p.conversation_id
        JOIN chat_thread_state t ON t.root_message_id = r.thread_root_id AND t.user_id = p.user_id AND t.following
        LEFT JOIN chat_member c ON c.conversation_id = p.conversation_id AND c.user_id = p.user_id
        WHERE r.thread_root_id IS NOT NULL
          AND r.kind = 'user'
          AND r.deleted_at IS NULL
          AND r.author_user_id IS DISTINCT FROM p.user_id
          AND (t.last_read_message_id IS NULL OR r.id > t.last_read_message_id)
          AND (c.left_at IS NULL OR r.created_at <= c.left_at)
        GROUP BY p.user_id
      `);
      for (const row of threadRows) threads.set(row.user_id, row.unread);
    }

    // The inbox is the same for everyone who may read orders: every customer or partner room waiting for staff.
    const inboxHolders = staff.filter((viewer) => viewer.permissions.has('chat.inbox') && viewer.permissions.has('order.read'));
    const unanswered =
      inboxHolders.length > 0 ? await tx.chatConversation.count({ where: { kind: { in: OUTSIDER_ROOMS }, unansweredSince: { not: null } } }) : 0;
    const inbox = new Set(inboxHolders.map((viewer) => viewer.userId));

    for (const viewer of staff) {
      const rows = [...(listed.get(viewer.userId)?.values() ?? [])];
      result.set(viewer.userId, {
        conversations: messages.get(viewer.userId)?.conversations ?? 0,
        messages: messages.get(viewer.userId)?.messages ?? 0,
        mentions: mentions.get(viewer.userId) ?? 0,
        threads: threads.get(viewer.userId) ?? 0,
        unanswered: inbox.has(viewer.userId) ? unanswered : 0,
        waiting: rows.filter((row) => OUTSIDER_ROOMS.includes(row.kind) && row.unansweredSince !== null).length,
      });
    }
    return result;
  }

  /**
   * How many current readers have read each message, the author left out: a main-timeline message by the readers'
   * conversation pointer, a thread reply by their thread pointer. Messages with no live user text count 0.
   */
  async seenCounts(
    tx: Tx,
    rows: { id: string; conversationId: string; kind: string; authorUserId: string | null; deletedAt: Date | null; threadRootId: string | null }[],
    known?: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const live = rows.filter((row) => row.kind === 'user' && !row.deletedAt);
    if (live.length === 0) return result;

    // Readers the caller already has are not looked up again.
    const readers = new Map<string, ReadonlySet<string>>();
    for (const conversationId of new Set(live.map((row) => row.conversationId))) {
      const given = known?.get(conversationId);
      if (given) {
        readers.set(conversationId, given);
        continue;
      }
      const list = await this.access.readers(tx, conversationId);
      readers.set(conversationId, new Set([...list.staff, ...list.outsiders.map((reader) => reader.userId)]));
    }

    const main = live.filter((row) => !row.threadRootId);
    if (main.length > 0) {
      const states = await tx.chatUserState.findMany({
        where: { conversationId: { in: [...new Set(main.map((row) => row.conversationId))] }, lastReadMessageId: { not: null } },
        select: { conversationId: true, userId: true, lastReadMessageId: true },
      });
      for (const row of main) {
        const count = states.filter(
          (state) =>
            state.conversationId === row.conversationId &&
            state.userId !== row.authorUserId &&
            readers.get(row.conversationId)?.has(state.userId) &&
            (state.lastReadMessageId ?? '') >= row.id,
        ).length;
        result.set(row.id, count);
      }
    }

    const replies = live.filter((row) => row.threadRootId);
    if (replies.length > 0) {
      const states = await tx.chatThreadState.findMany({
        where: { rootMessageId: { in: [...new Set(replies.map((row) => row.threadRootId as string))] }, lastReadMessageId: { not: null } },
        select: { rootMessageId: true, userId: true, lastReadMessageId: true },
      });
      for (const row of replies) {
        const count = states.filter(
          (state) =>
            state.rootMessageId === row.threadRootId &&
            state.userId !== row.authorUserId &&
            readers.get(row.conversationId)?.has(state.userId) &&
            (state.lastReadMessageId ?? '') >= row.id,
        ).length;
        result.set(row.id, count);
      }
    }
    return result;
  }

  /** The people who have read one message, the author left out; `seenCounts` as a list. */
  async seenBy(
    tx: Tx,
    message: { id: string; conversationId: string; authorUserId: string | null; threadRootId: string | null },
  ): Promise<string[]> {
    const list = await this.access.readers(tx, message.conversationId);
    const readers = new Set([...list.staff, ...list.outsiders.map((reader) => reader.userId)]);
    const pointers = message.threadRootId
      ? await tx.chatThreadState.findMany({
          where: { rootMessageId: message.threadRootId, lastReadMessageId: { not: null } },
          select: { userId: true, lastReadMessageId: true },
        })
      : await tx.chatUserState.findMany({
          where: { conversationId: message.conversationId, lastReadMessageId: { not: null } },
          select: { userId: true, lastReadMessageId: true },
        });
    return pointers
      .filter((pointer) => pointer.userId !== message.authorUserId && readers.has(pointer.userId) && (pointer.lastReadMessageId ?? '') >= message.id)
      .map((pointer) => pointer.userId);
  }
}
