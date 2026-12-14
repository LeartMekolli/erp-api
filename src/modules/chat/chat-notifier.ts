import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import type { ChatConversation, Prisma } from '../../generated/prisma/client';
import { JobsService } from '../../jobs/jobs.service';
import type { EventVariables } from '../notifications/catalogue';
import { NotificationsService } from '../notifications/notifications.service';
import { chatLink } from '../notifications/web-links';
import { ChatAccess } from './chat-access';
import type { Readers } from './chat-access';
import type { ChatConversationView } from './chat-response';
import type { ChatViewer } from './chat-viewer';
import { ChatViewers } from './chat-viewers';
import { ConversationsService } from './conversations.service';
import { cutPreview, plainBody } from './message-tokens';

type Tx = Prisma.TransactionClient;

type ChatEventKey = 'chat.mentioned' | 'chat.unanswered' | 'chat.unread_message';
type Variables = EventVariables<'chat.mentioned'>;

/** The quiet period: the unread email is considered this long after the latest unread message. */
export const UNREAD_EMAIL_DELAY_MS = 600_000;
/** A busy conversation still emails: never later than this after the first unread message. */
export const UNREAD_EMAIL_MAX_WAIT_MS = 1_800_000;

const OUTSIDER_ROOMS = ['order_partner', 'order_customer'];
const ORDER_ROOMS = ['order_team', 'order_partner', 'order_customer'];

interface Notice {
  event: ChatEventKey;
  recipientId: string;
  variables: Variables;
}

/** What every notice about one message shares. */
interface Context {
  tenantId: string;
  messageId: string;
  authorId: string;
  authorName: string;
  /** Already plain: tokens are names, an order is "an order" (never a number or an id), cut to 140. */
  excerpt: string;
  conversation: ChatConversation;
  mentionedIds: string[];
  mentionsEveryone: boolean;
  threadRootId: string | null;
  tenant: { slug: string; customerSiteOrigin: string | null };
}

/** One line naming a conversation for the person it is shown to, from the view they have of it. Never an order number for a partner: their view has no order. */
export function conversationLabel(view: ChatConversationView): string {
  if (view.kind === 'group') return view.title ?? 'Group';
  if (view.kind === 'direct') return view.other_person?.name ?? 'Direct message';
  if (view.order) {
    const base = `Order ${view.order.number}`;
    return view.kind === 'order_partner' && view.partner ? `${base} with ${view.partner.name}` : base;
  }
  const products = [...new Set((view.jobs ?? []).flatMap((job) => (job.product ? [job.product.name] : [])))];
  return products.length > 0 ? `Job: ${products.join(', ')}` : 'Production job';
}

/**
 * What happens after a message is stored and its events are published: mention notices, the inbox notice for an
 * outsider's message, and the delayed unread email for direct messages and thread replies.
 *
 * Both methods run after the transaction commits and must not fail the request: `MessagesService` logs what they throw.
 */
@Injectable()
export class ChatNotifier {
  private readonly logger = new Logger(ChatNotifier.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly access: ChatAccess,
    private readonly viewers: ChatViewers,
    private readonly conversations: ConversationsService,
    private readonly notifications: NotificationsService,
    private readonly jobs: JobsService,
  ) {}

  /**
   * A message was just created (by a user, never a system line).
   * - A direct mention notifies the person, muted or not, unless they wrote it.
   * - `@everyone` notifies the followers and the outside people who have not muted the conversation. In a direct or
   *   group conversation every member counts as a follower; in an order conversation staff must follow it.
   * - An outsider's message in an order conversation that no staff member follows, and whose inbox has not been told,
   *   notifies the staff who read it and hold `chat.inbox`, makes them follow it (reason `inbox`) and marks the inbox told.
   * - A direct message, and a thread reply for the people following the thread, queue the unread email.
   */
  async afterSend(tenantId: string, messageId: string, known?: Readers): Promise<void> {
    const plan = await this.prisma.inTenant(tenantId, async (tx) => {
      const context = await this.context(tx, tenantId, messageId);
      if (!context) return null;
      const { conversation, authorId } = context;

      const readers = known ?? (await this.access.readers(tx, conversation.id));
      const outsiderIds = new Set(readers.outsiders.map((reader) => reader.userId));
      const readerIds = new Set([...readers.staff, ...outsiderIds]);
      const states = new Map((await tx.chatUserState.findMany({ where: { conversationId: conversation.id } })).map((state) => [state.userId, state]));
      const now = new Date();
      const muted = (userId: string) => {
        const until = states.get(userId)?.mutedUntil;
        return Boolean(until && until > now);
      };

      const wanted: { event: ChatEventKey; recipientId: string }[] = [];

      // Direct mentions: a mute does not stop them.
      const direct = new Set(context.mentionedIds.filter((id) => id !== authorId && readerIds.has(id)));
      for (const recipientId of direct) wanted.push({ event: 'chat.mentioned', recipientId });

      if (context.mentionsEveryone) {
        const orderRoom = ORDER_ROOMS.includes(conversation.kind);
        for (const recipientId of readerIds) {
          if (recipientId === authorId || direct.has(recipientId) || muted(recipientId)) continue;
          const follows = outsiderIds.has(recipientId) || !orderRoom || states.get(recipientId)?.following === true;
          if (follows) wanted.push({ event: 'chat.mentioned', recipientId });
        }
      }

      // An outsider's message that nobody on staff follows: the inbox holders are told once, and follow.
      if (OUTSIDER_ROOMS.includes(conversation.kind) && outsiderIds.has(authorId) && conversation.inboxNotifiedAt === null) {
        const staffFollows = readers.staff.some((id) => states.get(id)?.following === true);
        if (!staffFollows) {
          const claimed = await tx.chatConversation.updateMany({ where: { id: conversation.id, inboxNotifiedAt: null }, data: { inboxNotifiedAt: now } });
          if (claimed.count === 1) {
            const holders = await tx.user.findMany({
              where: {
                id: { in: readers.staff },
                status: 'active',
                roles: { some: { role: { permissions: { some: { permission: 'chat.inbox' } } } } },
              },
              select: { id: true },
              orderBy: { id: 'asc' },
            });
            for (const holder of holders) {
              await tx.chatUserState.upsert({
                where: { conversationId_userId: { conversationId: conversation.id, userId: holder.id } },
                create: { conversationId: conversation.id, userId: holder.id, following: true, followReason: 'inbox' },
                update: { following: true, followReason: 'inbox' },
              });
              wanted.push({ event: 'chat.unanswered', recipientId: holder.id });
            }
          }
        }
      }

      const notices = await this.notices(tx, context, wanted);

      // The unread email: everyone in a direct conversation, and whoever follows the thread of a reply.
      const emailTo = new Set<string>();
      if (conversation.kind === 'direct') for (const id of readerIds) emailTo.add(id);
      if (context.threadRootId) {
        const followers = await tx.chatThreadState.findMany({
          where: { rootMessageId: context.threadRootId, following: true },
          select: { userId: true },
        });
        for (const follower of followers) if (readerIds.has(follower.userId)) emailTo.add(follower.userId);
      }
      const unreadEmails = [...emailTo].filter((id) => id !== authorId && !muted(id));

      return { notices, unreadEmails, conversationId: conversation.id };
    });
    if (!plan) return;

    await this.raiseAll(tenantId, plan.notices);
    for (const userId of plan.unreadEmails) {
      try {
        await this.jobs.enqueueQuiet(
          'chat.unread_email',
          { tenantId, conversationId: plan.conversationId, userId },
          { quietMs: UNREAD_EMAIL_DELAY_MS, maxWaitMs: UNREAD_EMAIL_MAX_WAIT_MS },
        );
      } catch (error) {
        this.logger.warn(`Could not queue the unread email for ${userId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** A message was edited. `addedUserIds` are the users its new body mentions that the old one did not: only they are notified. */
  async afterEdit(tenantId: string, messageId: string, addedUserIds: string[]): Promise<void> {
    if (addedUserIds.length === 0) return;
    const notices = await this.prisma.inTenant(tenantId, async (tx) => {
      const context = await this.context(tx, tenantId, messageId);
      if (!context) return [];
      const readers = await this.access.readers(tx, context.conversation.id);
      const readerIds = new Set([...readers.staff, ...readers.outsiders.map((reader) => reader.userId)]);
      const wanted = addedUserIds
        .filter((id) => id !== context.authorId && readerIds.has(id))
        .map((recipientId) => ({ event: 'chat.mentioned' as const, recipientId }));
      return this.notices(tx, context, wanted);
    });
    await this.raiseAll(tenantId, notices);
  }

  /**
   * The unread email for one person about one message, raised as `chat.unread_message`. The handler has decided it is
   * due; this only builds the person's own label, excerpt and link. Nothing is raised when the person has no link
   * (a customer of a workspace without a customer site) or cannot read the conversation any more.
   */
  async raiseUnreadMessage(tenantId: string, userId: string, messageId: string): Promise<void> {
    const notices = await this.prisma.inTenant(tenantId, async (tx) => {
      const context = await this.context(tx, tenantId, messageId);
      if (!context) return [];
      return this.notices(tx, context, [{ event: 'chat.unread_message', recipientId: userId }]);
    });
    await this.raiseAll(tenantId, notices, true);
  }

  private async context(tx: Tx, tenantId: string, messageId: string): Promise<Context | null> {
    const message = await tx.chatMessage.findUnique({
      where: { id: messageId },
      include: { author: { select: { id: true, name: true } }, mentions: { select: { userId: true } }, conversation: true },
    });
    if (!message || message.kind !== 'user' || message.deletedAt || !message.author) return null;

    const tokenIds = [...message.body.matchAll(/<@([0-9a-fA-F-]{36})>/g)].map((match) => match[1].toLowerCase());
    const people = tokenIds.length > 0 ? await tx.user.findMany({ where: { id: { in: tokenIds } }, select: { id: true, name: true } }) : [];
    const names = new Map(people.map((person) => [person.id, person.name]));
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true, customerSiteOrigin: true } });

    return {
      tenantId,
      messageId,
      authorId: message.author.id,
      authorName: message.author.name,
      excerpt: cutPreview(plainBody(message.body, names)) || 'Sent an attachment',
      conversation: message.conversation,
      mentionedIds: message.mentions.map((mention) => mention.userId),
      mentionsEveryone: message.mentionsEveryone,
      threadRootId: message.threadRootId,
      tenant,
    };
  }

  /** Each wanted notice with the recipient's own label and link. A person who cannot read the conversation, or has no link, gets none. */
  private async notices(tx: Tx, context: Context, wanted: { event: ChatEventKey; recipientId: string }[]): Promise<Notice[]> {
    const notices: Notice[] = [];
    const viewerOf = await this.viewers.forConversationMany(
      tx,
      context.tenantId,
      wanted.map((notice) => notice.recipientId),
      context.conversation.id,
    );
    for (const { event, recipientId } of wanted) {
      const viewer = viewerOf.get(recipientId);
      if (!viewer) continue;
      const view = (await this.conversations.viewsByIds(tx, viewer, [context.conversation.id])).get(context.conversation.id);
      if (!view) continue;
      const link = this.linkFor(context, viewer);
      if (!link) {
        this.logger.warn(`Workspace ${context.tenant.slug} has no customer site, so ${event} for user ${recipientId} was not raised`);
        continue;
      }
      notices.push({
        event,
        recipientId,
        variables: {
          author_name: context.authorName,
          conversation_label: conversationLabel(view),
          excerpt: context.excerpt,
          link,
          conversation_id: context.conversation.id,
          message_id: context.messageId,
          // Empty outside a thread: variables are strings. The feed turns it into null.
          thread_root_id: context.threadRootId ?? '',
          // The workshop the recipient reads it as, so a person of two workshops lands in the right one; empty otherwise.
          partner_id: viewer.kind === 'partner' ? viewer.partnerId : '',
        },
      });
    }
    return notices;
  }

  private linkFor(context: Context, viewer: ChatViewer): string | null {
    const target = { webTemplate: this.config.get('WEB_URL_TEMPLATE'), slug: context.tenant.slug, customerSiteOrigin: context.tenant.customerSiteOrigin };
    const audience = viewer.kind === 'staff' ? 'staff' : viewer.kind === 'customer' ? 'customer' : { partnerId: viewer.partnerId };
    return chatLink(target, audience, context.conversation.id);
  }

  /** Raises each notice after the transaction. One that fails is logged and the rest go on, unless `rethrow` (the unread email job retries it). */
  private async raiseAll(tenantId: string, notices: Notice[], rethrow = false): Promise<void> {
    for (const notice of notices) {
      try {
        await this.notifications.raise(tenantId, notice.event, { type: 'user', id: notice.recipientId }, notice.variables);
      } catch (error) {
        if (rethrow) throw error;
        this.logger.warn(`Could not raise ${notice.event} for ${notice.recipientId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
