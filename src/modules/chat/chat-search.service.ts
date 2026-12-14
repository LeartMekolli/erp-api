import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor } from '../../common/pagination/cursor';
import { paginationQuerySchema, toPage } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { ChatAccess } from './chat-access';
import type { ChatSearchPage } from './chat-response';
import type { ChatViewer } from './chat-viewer';
import { ConversationsService } from './conversations.service';
import { readableBody } from './message-tokens';
import { MessagesService } from './messages.service';

export const searchQuerySchema = paginationQuerySchema.extend({
  q: z.string().trim().min(1).max(200),
  conversation_id: z.uuid().optional(),
  author_id: z.uuid().optional(),
  order_id: z.uuid().optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  has: z.enum(['file', 'mention', 'pin']).optional(),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

const HEADLINE = 'StartSel=<<,StopSel=>>,MaxWords=20,MinWords=8';
/** An order reference in a body. A partner never receives the id, so it is cut out of what they search and read. */
const ORDER_TOKEN = '<#order:[0-9a-fA-F-]{36}>';

/**
 * Full-text search over the messages the caller can read. The conversations come from `ChatAccess.readableWhere`,
 * selected first; the match runs as one raw query on `to_tsvector('simple', body)` (the expression of the GIN index
 * `chat_message_search_idx`), and every hit is built through `MessagesService.view` and `ConversationsService`, so a
 * partner gets the same redacted views as in history.
 */
@Injectable()
export class ChatSearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly messages: MessagesService,
    private readonly conversations: ConversationsService,
    private readonly config: ConfigService,
  ) {}

  async search(viewer: ChatViewer, query: SearchQuery): Promise<ChatSearchPage> {
    const secret = this.config.get('APP_SECRET');
    const cursor = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    const empty: ChatSearchPage = { data: [], next_cursor: null };
    // A partner has no order id to filter by: an empty page, never an error that tells them whether the order exists.
    if (viewer.kind === 'partner' && query.order_id) return empty;

    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      // Staff: the scope is SQL (it can be every order conversation of the workspace, too many to pass as ids). A
      // group the viewer left is readable up to the time they left, so its messages are cut there.
      // Partner and customer people: their conversations are few, so the readable ids are listed first.
      let scope: Prisma.Sql;
      if (viewer.kind === 'staff') {
        const rules: Prisma.Sql[] = [
          Prisma.sql`(c.kind IN ('direct', 'group') AND cm.user_id IS NOT NULL)`,
        ];
        if (viewer.permissions.has('order.read')) rules.push(Prisma.sql`c.kind IN ('order_team', 'order_partner', 'order_customer')`);
        const narrowing: Prisma.Sql[] = [];
        if (query.conversation_id) narrowing.push(Prisma.sql`m.conversation_id = ${query.conversation_id}::uuid`);
        if (query.order_id) narrowing.push(Prisma.sql`c.order_id = ${query.order_id}::uuid`);
        scope = Prisma.join(
          [Prisma.sql`(${Prisma.join(rules, ' OR ')})`, Prisma.sql`(cm.left_at IS NULL OR m.created_at <= cm.left_at)`, ...narrowing],
          ' AND ',
        );
      } else {
        const readable = await this.access.readableWhere(tx, viewer);
        const conversations = await tx.chatConversation.findMany({
          where: {
            AND: [readable, query.conversation_id ? { id: query.conversation_id } : {}, query.order_id ? { orderId: query.order_id } : {}],
          },
          select: { id: true },
        });
        if (conversations.length === 0) return empty;
        const cuts = await tx.chatMember.findMany({
          where: { userId: viewer.userId, leftAt: { not: null }, conversationId: { in: conversations.map((row) => row.id) } },
          select: { conversationId: true, leftAt: true },
        });
        const cutIds = new Set(cuts.map((cut) => cut.conversationId));
        const open = conversations.map((row) => row.id).filter((id) => !cutIds.has(id));
        scope = Prisma.join(
          [
            Prisma.sql`m.conversation_id = ANY(${open}::uuid[])`,
            ...cuts.flatMap((cut) =>
              cut.leftAt ? [Prisma.sql`(m.conversation_id = ${cut.conversationId}::uuid AND m.created_at <= ${cut.leftAt.toISOString()}::timestamp)`] : [],
            ),
          ],
          ' OR ',
        );
      }

      const from =
        viewer.kind === 'staff'
          ? Prisma.sql`JOIN chat_conversation c ON c.id = m.conversation_id
        LEFT JOIN chat_member cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ${viewer.userId}::uuid`
          : Prisma.empty;
      const redact = viewer.kind === 'partner';
      const text = redact ? Prisma.sql`regexp_replace(m.body, ${ORDER_TOKEN}::text, '<#order>', 'g')` : Prisma.sql`m.body`;
      const tsquery = Prisma.sql`plainto_tsquery('simple', ${query.q}::text)`;
      const conditions: Prisma.Sql[] = [
        Prisma.sql`(${scope})`,
        Prisma.sql`m.kind = 'user'`,
        Prisma.sql`m.deleted_at IS NULL`,
        // The raw expression lets the index serve the match; for a partner the redacted text must match too, so
        // the hidden digits of an order id cannot be probed.
        Prisma.sql`to_tsvector('simple', m.body) @@ ${tsquery}`,
      ];
      if (redact) conditions.push(Prisma.sql`to_tsvector('simple', ${text}) @@ ${tsquery}`);
      if (query.author_id) conditions.push(Prisma.sql`m.author_user_id = ${query.author_id}::uuid`);
      if (query.from) conditions.push(Prisma.sql`m.created_at >= ${new Date(query.from).toISOString()}::timestamp`);
      if (query.to) conditions.push(Prisma.sql`m.created_at <= ${new Date(query.to).toISOString()}::timestamp`);
      if (cursor) conditions.push(Prisma.sql`m.id < ${cursor.id}::uuid`);
      if (query.has === 'file') conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM chat_message_attachment a WHERE a.message_id = m.id)`);
      if (query.has === 'pin') conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM chat_pin p WHERE p.message_id = m.id)`);
      if (query.has === 'mention') {
        conditions.push(
          Prisma.sql`(m.mentions_everyone OR EXISTS (SELECT 1 FROM chat_mention n WHERE n.message_id = m.id AND n.user_id = ${viewer.userId}::uuid))`,
        );
      }

      const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT m.id
        FROM chat_message m
        ${from}
        WHERE ${Prisma.join(conditions, ' AND ')}
        ORDER BY m.id DESC
        LIMIT ${query.limit + 1}
      `);
      const page = toPage(found, query.limit, secret);
      if (page.data.length === 0) return empty;

      const rows = await tx.chatMessage.findMany({ where: { id: { in: page.data.map((hit) => hit.id) } } });
      const rowById = new Map(rows.map((row) => [row.id, row]));
      const ordered = page.data.flatMap((hit) => rowById.get(hit.id) ?? []);
      const views = await this.messages.view(tx, viewer, ordered);
      const conversationViews = await this.conversations.viewsByIds(tx, viewer, [...new Set(rows.map((row) => row.conversationId))]);

      const viewById = new Map(views.map((view) => [view.id, view]));
      const hits = ordered.flatMap((row) => {
        const conversation = conversationViews.get(row.conversationId);
        const message = viewById.get(row.id);
        return conversation && message ? [{ message, conversation }] : [];
      });
      // The snippet is cut from the text the reader sees, never from the raw body, so it never stops inside a token.
      const texts = hits.map((hit) => readableBody(hit.message));
      const snippets = await tx.$queryRaw<{ snippet: string }[]>(Prisma.sql`
        SELECT ts_headline('simple', t.text, ${tsquery}, ${HEADLINE}::text) AS snippet
        FROM unnest(${texts}::text[]) WITH ORDINALITY AS t(text, n)
        ORDER BY t.n
      `);
      const data = hits.map((hit, index) => ({ ...hit, snippet: snippets[index]?.snippet ?? '' }));
      return { data, next_cursor: page.next_cursor };
    });
  }
}
