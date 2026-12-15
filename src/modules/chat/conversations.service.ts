import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor, encodeCursor } from '../../common/pagination/cursor';
import { paginationQuerySchema, toPage } from '../../common/pagination/page';
import type { Page } from '../../common/pagination/page';
import { ConfigService } from '../../config/config.service';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import type { ChatMessage } from '../../generated/prisma/client';
import type { TenantAuth } from '../identity/auth-context';
import { ChatAccess, heldJob } from './chat-access';
import type { WriteState } from './chat-access';
import type { ChatEvent } from './chat-events';
import { ChatPublisher } from './chat-publisher.service';
import type { ChatDelivery } from './chat-publisher.service';
import type { ChatViewer } from './chat-viewer';
import { ChatViewers } from './chat-viewers';
import { CONVERSATION_KINDS } from './chat-response';
import type { ChatConversationView, ChatMessageView, ChatPerson } from './chat-response';
import { plainBody } from './message-tokens';
import { PresenceService } from './presence.service';
import { ReadStateService } from './read-state.counts';
import { systemMessageView, systemText } from './system-messages';
import type { SystemEvent, SystemFields, SystemNames } from './system-messages';

type Tx = Prisma.TransactionClient;
type ConversationKind = (typeof CONVERSATION_KINDS)[number];

const ORDER_KINDS: string[] = ['order_team', 'order_partner', 'order_customer'];
const OUTSIDER_ROOMS: string[] = ['order_partner', 'order_customer'];
const PREVIEW_LENGTH = 140;
const PARTICIPANTS_MAX = 10;
const TITLE_MAX = 80;
const MEMBERS_MAX = 100;

const flag = z.enum(['true', 'false']);
const search = z.string().trim().min(1).max(100);

export const conversationListQuerySchema = paginationQuerySchema.extend({
  kind: z.enum(['direct', 'group', 'order']).optional(),
  order_id: z.uuid().optional(),
  unread: flag.optional(),
  archived: flag.default('false'),
  unanswered: flag.optional(),
  need_you: flag.optional(),
  q: search.optional(),
});
export type ConversationListQuery = z.infer<typeof conversationListQuerySchema>;

export const peopleQuerySchema = paginationQuerySchema.extend({ q: search.optional() });
export type PeopleQuery = z.infer<typeof peopleQuerySchema>;

const title = z.string().trim().min(1).max(TITLE_MAX);
export const directInputSchema = z.strictObject({ user_id: z.uuid() });
export type DirectInput = z.infer<typeof directInputSchema>;
export const createGroupSchema = z.strictObject({ title, member_ids: z.array(z.uuid()).min(1).max(MEMBERS_MAX) });
export type CreateGroup = z.infer<typeof createGroupSchema>;
export const renameGroupSchema = z.strictObject({ title });
export type RenameGroup = z.infer<typeof renameGroupSchema>;
export const addMembersSchema = z.strictObject({ user_ids: z.array(z.uuid()).min(1).max(MEMBERS_MAX) });
export type AddMembers = z.infer<typeof addMembersSchema>;
/** `until: null` clears the mute; a far date mutes for good. */
export const muteSchema = z.strictObject({ until: z.iso.datetime({ offset: true }).nullable() });
export type Mute = z.infer<typeof muteSchema>;

const PERSON = { id: true, name: true, status: true, kind: true, lastSeenAt: true } satisfies Prisma.UserSelect;
type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON }>;

const WITH = {
  members: { include: { user: { select: PERSON } } },
  order: { select: { id: true, number: true, customer: { select: { id: true, name: true } } } },
  partner: { select: { id: true, name: true } },
} satisfies Prisma.ChatConversationInclude;
type Row = Prisma.ChatConversationGetPayload<{ include: typeof WITH }>;

const LAST = {
  id: true,
  kind: true,
  body: true,
  deletedAt: true,
  createdAt: true,
  systemEvent: true,
  systemNewTitle: true,
  author: { select: { name: true } },
  systemActor: { select: { name: true } },
  systemSubject: { select: { name: true } },
  mentions: { select: { user: { select: { id: true, name: true } } } },
  _count: { select: { attachments: true } },
} satisfies Prisma.ChatMessageSelect;
type Last = Prisma.ChatMessageGetPayload<{ select: typeof LAST }>;

/** What one person sets on one conversation; a key left out is left as it is. */
interface StatePatch {
  following?: boolean;
  followReason?: string | null;
  mutedUntil?: Date | null;
  archivedAt?: Date | null;
}

interface Job {
  group_id: string;
  product: { name: string } | null;
  quantity: number;
}

/** Who asks: a staff token, whose viewer is read fresh, or the viewer a portal guard resolved. */
type Caller = TenantAuth | ChatViewer;

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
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

function personKind(kind: string): ChatPerson['kind'] {
  return kind === 'partner' || kind === 'customer' ? kind : 'staff';
}

/** A message body as one plain line: tokens become names, a run of spaces one space, cut to 140 characters. */
function previewOf(last: Last): string {
  if (last.deletedAt) return '';
  if (last.kind === 'system') {
    const event = last.systemEvent as SystemEvent | null;
    if (!event) return '';
    return cut(systemText(event, { actor: last.systemActor?.name ?? null, subject: last.systemSubject?.name ?? null, oldTitle: null, newTitle: last.systemNewTitle }));
  }
  const names = new Map(last.mentions.map((mention) => [mention.user.id, mention.user.name]));
  return cut(plainBody(last.body, names));
}

function cut(text: string): string {
  const characters = Array.from(text);
  return characters.length > PREVIEW_LENGTH ? characters.slice(0, PREVIEW_LENGTH).join('') : text;
}

/**
 * Conversations: the list a person sees, direct conversations, groups and following. Every view is built for
 * one viewer, so what a partner or a customer sees of an order conversation never carries what staff see.
 */
@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ChatAccess,
    private readonly viewers: ChatViewers,
    private readonly publisher: ChatPublisher,
    private readonly presence: PresenceService,
    private readonly config: ConfigService,
    private readonly readState: ReadStateService,
  ) {}

  // Reading

  async list(auth: Caller, query: ConversationListQuery): Promise<Page<ChatConversationView>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    if (after && (after.key === undefined || (after.key !== 'none' && Number.isNaN(new Date(after.key).getTime())))) {
      throw new BadRequestException('Invalid cursor');
    }

    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      const inbox = viewer.kind === 'staff' && viewer.permissions.has('chat.inbox');
      if (query.unanswered === 'true' && !inbox) throw new ForbiddenException('The unanswered inbox needs chat.inbox');

      // The inbox lists every unanswered customer and partner room, followed or not; the list, what the person follows.
      const base: Prisma.ChatConversationWhereInput =
        query.unanswered === 'true'
          ? { AND: [await this.access.readableWhere(tx, viewer), { kind: { in: OUTSIDER_ROOMS }, unansweredSince: { not: null } }] }
          : await this.access.listedWhere(tx, viewer);

      const filters: Prisma.ChatConversationWhereInput[] = [base];
      if (query.kind === 'order') filters.push({ kind: { in: ORDER_KINDS } });
      else if (query.kind) filters.push({ kind: query.kind });
      if (query.order_id) filters.push({ orderId: query.order_id });
      const archived = { userStates: { some: { userId: viewer.userId, archivedAt: { not: null } } } };
      filters.push(query.archived === 'true' ? archived : { NOT: archived });
      if (query.q) filters.push(this.searchWhere(viewer, query.q));
      if (query.unread === 'true' || query.need_you === 'true') {
        // One grouped count over the conversations the filters so far allow, not one query per conversation.
        const scope = (await tx.chatConversation.findMany({ where: { AND: filters }, select: { id: true } })).map((row) => row.id);
        const { unread, mentioned } = await this.readState.withUnread(tx, viewer, scope);
        if (query.unread === 'true') filters.push({ id: { in: unread } });
        if (query.need_you === 'true') {
          filters.push({
            OR: [{ id: { in: mentioned } }, ...(viewer.kind === 'staff' ? [{ kind: { in: OUTSIDER_ROOMS }, unansweredSince: { not: null } }] : [])],
          });
        }
      }
      if (after) {
        const at = after.key === 'none' ? null : new Date(after.key as string);
        filters.push(
          at
            ? { OR: [{ lastMessageAt: { lt: at } }, { lastMessageAt: at, id: { lt: after.id } }, { lastMessageAt: null }] }
            : { lastMessageAt: null, id: { lt: after.id } },
        );
      }

      const rows = await tx.chatConversation.findMany({
        where: { AND: filters },
        orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        take: query.limit + 1,
        include: WITH,
      });
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      const next_cursor =
        rows.length > query.limit && last ? encodeCursor({ id: last.id, key: last.lastMessageAt?.toISOString() ?? 'none' }, secret) : null;
      return { data: await this.views(tx, viewer, page), next_cursor };
    });
  }

  async get(auth: Caller, id: string): Promise<ChatConversationView> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      await this.access.requireReadable(tx, viewer, id);
      return this.viewOf(tx, viewer, id);
    });
  }

  /**
   * The `order_partner` conversation of the order a job belongs to, for the partner that has held the job (accepted, or
   * ended since). A job it was only offered, or another partner's, is a 404, like a group that does not exist.
   */
  async forPartnerJob(viewer: ChatViewer, groupId: string): Promise<ChatConversationView> {
    if (viewer.kind !== 'partner') throw new NotFoundException('Job not found');
    return this.prisma.inTenant(viewer.tenantId, async (tx) => {
      const held = { some: heldJob(viewer.partnerId) };
      const line = await tx.orderLine.findFirst({
        where: {
          OR: [
            { group: { is: { id: groupId, assignments: held } } },
            { parts: { some: { group: { is: { id: groupId, assignments: held } } } } },
          ],
        },
        select: { orderId: true },
      });
      const conversation = line
        ? await tx.chatConversation.findFirst({ where: { kind: 'order_partner', orderId: line.orderId, partnerId: viewer.partnerId }, select: { id: true } })
        : null;
      if (!conversation) throw new NotFoundException('Conversation not found');
      await this.access.requireReadable(tx, viewer, conversation.id);
      return this.viewOf(tx, viewer, conversation.id);
    });
  }

  /** The caller's contacts, a page of people. */
  async people(auth: Caller, query: PeopleQuery): Promise<Page<ChatPerson>> {
    const secret = this.config.get('APP_SECRET');
    const after = query.cursor ? decodeCursor(query.cursor, secret) : undefined;
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      const ids = await this.access.contacts(tx, viewer);
      const users = await tx.user.findMany({
        where: {
          AND: [
            { id: { in: ids } },
            after ? { id: { lt: after.id } } : {},
            query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {},
          ],
        },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        select: PERSON,
      });
      const page = toPage(users, query.limit, secret);
      const online = await this.onlineOf(viewer.tenantId, page.data.map((user) => user.id));
      return { data: page.data.map((user) => this.person(user, online)), next_cursor: page.next_cursor };
    });
  }

  /** An order's conversations as the caller reads them: team, customer, then the partners by name. */
  async forOrder(auth: TenantAuth, orderId: string): Promise<ChatConversationView[]> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      if (!(await tx.order.findUnique({ where: { id: orderId }, select: { id: true } }))) throw new NotFoundException('Order not found');
      const readable = await this.access.readableWhere(tx, viewer);
      const rows = await tx.chatConversation.findMany({ where: { AND: [{ orderId }, readable] }, include: WITH });
      const rank = (row: Row) => (row.kind === 'order_team' ? 0 : row.kind === 'order_customer' ? 1 : 2);
      rows.sort((a, b) => rank(a) - rank(b) || (a.partner?.name ?? '').localeCompare(b.partner?.name ?? '') || a.id.localeCompare(b.id));
      return this.views(tx, viewer, rows);
    });
  }

  // Direct conversations

  /** One conversation per pair, whoever asks first. `created` tells a 201 from a 200. */
  async direct(auth: Caller, input: DirectInput): Promise<{ conversation: ChatConversationView; created: boolean }> {
    try {
      return await this.directOnce(auth, input);
    } catch (error) {
      // Two people opening the same pair at once: the loser finds the winner's row.
      if (isUniqueViolation(error)) return this.directOnce(auth, input);
      throw error;
    }
  }

  private async directOnce(auth: Caller, input: DirectInput): Promise<{ conversation: ChatConversationView; created: boolean }> {
    const { result, deliveries } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      if (!(await this.access.contacts(tx, viewer)).includes(input.user_id)) throw new NotFoundException('Person not found');

      const key = [viewer.userId, input.user_id].sort().join(':');
      const existing = await tx.chatConversation.findFirst({ where: { kind: 'direct', directKey: key }, select: { id: true } });
      if (existing) {
        return { result: { conversation: await this.viewOf(tx, viewer, existing.id), created: false }, deliveries: [] as ChatDelivery[] };
      }

      const made = await tx.chatConversation.create({ data: { kind: 'direct', directKey: key, createdByUserId: viewer.userId } });
      await tx.chatMember.createMany({
        data: [
          { conversationId: made.id, userId: viewer.userId },
          { conversationId: made.id, userId: input.user_id, addedByUserId: viewer.userId },
        ],
      });
      const deliveries = await this.viewDeliveries(tx, viewer.tenantId, made.id, [viewer.userId, input.user_id], 'conversation.created');
      return { result: { conversation: await this.viewOf(tx, viewer, made.id), created: true }, deliveries };
    });
    await this.publisher.publish(auth.tenantId, deliveries);
    return result;
  }

  // Groups

  async createGroup(auth: TenantAuth, input: CreateGroup): Promise<ChatConversationView> {
    const { result, deliveries } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      if (viewer.kind !== 'staff') throw new ForbiddenException('Only staff create groups');
      const others = [...new Set(input.member_ids)].filter((id) => id !== viewer.userId);
      await this.requireStaff(tx, others, 'member_ids');

      const made = await tx.chatConversation.create({ data: { kind: 'group', title: input.title, createdByUserId: viewer.userId } });
      await tx.chatMember.createMany({
        data: [{ conversationId: made.id, userId: viewer.userId }, ...others.map((userId) => ({ conversationId: made.id, userId, addedByUserId: viewer.userId }))],
      });
      const line = await this.writeLine(tx, made.id, 'group_created', { actorUserId: viewer.userId });

      const everyone = [viewer.userId, ...others];
      const deliveries = [
        ...(await this.viewDeliveries(tx, viewer.tenantId, made.id, everyone, 'conversation.created')),
        this.lineDelivery(everyone, made.id, line.view),
      ];
      return { result: await this.viewOf(tx, viewer, made.id), deliveries };
    });
    await this.publisher.publish(auth.tenantId, deliveries);
    return result;
  }

  async rename(auth: TenantAuth, id: string, input: RenameGroup): Promise<ChatConversationView> {
    const { result, deliveries } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      const group = await this.requireGroup(tx, viewer, id, true);
      if (group.title === input.title) return { result: await this.viewOf(tx, viewer, id), deliveries: [] as ChatDelivery[] };

      await tx.chatConversation.update({ where: { id }, data: { title: input.title } });
      const line = await this.writeLine(tx, id, 'renamed', { actorUserId: viewer.userId, oldTitle: group.title ?? '', newTitle: input.title });
      const members = (await this.access.readers(tx, id)).staff;
      const deliveries = [...(await this.viewDeliveries(tx, viewer.tenantId, id, members, 'conversation.updated')), this.lineDelivery(members, id, line.view)];
      return { result: await this.viewOf(tx, viewer, id), deliveries };
    });
    await this.publisher.publish(auth.tenantId, deliveries);
    return result;
  }

  async addMembers(auth: TenantAuth, id: string, input: AddMembers): Promise<ChatConversationView> {
    const { result, deliveries } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      await this.requireGroup(tx, viewer, id, true);
      const wanted = [...new Set(input.user_ids)];
      await this.requireStaff(tx, wanted, 'user_ids');

      const rows = await tx.chatMember.findMany({ where: { conversationId: id, userId: { in: wanted } } });
      const rowOf = new Map(rows.map((row) => [row.userId, row]));
      const added = wanted.filter((userId) => !rowOf.has(userId) || rowOf.get(userId)?.leftAt);
      if (added.length === 0) return { result: await this.viewOf(tx, viewer, id), deliveries: [] as ChatDelivery[] };

      const lines: { view: ChatMessageView }[] = [];
      for (const userId of added) {
        if (rowOf.has(userId)) {
          await tx.chatMember.update({ where: { conversationId_userId: { conversationId: id, userId } }, data: { leftAt: null, joinedAt: new Date(), addedByUserId: viewer.userId } });
        } else {
          await tx.chatMember.create({ data: { conversationId: id, userId, addedByUserId: viewer.userId } });
        }
        lines.push(await this.writeLine(tx, id, 'member_added', { actorUserId: viewer.userId, subjectUserId: userId }));
      }

      const members = (await this.access.readers(tx, id)).staff;
      const deliveries = [
        ...(await this.viewDeliveries(tx, viewer.tenantId, id, added, 'conversation.created')),
        ...(await this.viewDeliveries(tx, viewer.tenantId, id, members.filter((userId) => !added.includes(userId)), 'conversation.updated')),
        ...lines.map((line) => this.lineDelivery(members, id, line.view)),
      ];
      return { result: await this.viewOf(tx, viewer, id), deliveries };
    });
    await this.publisher.publish(auth.tenantId, deliveries);
    return result;
  }

  /** The creator, or anyone with `chat.moderate` (member or not), takes a member out. They lose the group altogether. */
  async removeMember(auth: TenantAuth, id: string, userId: string): Promise<ChatConversationView> {
    const { result, deliveries } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      const moderator = viewer.kind === 'staff' && viewer.permissions.has('chat.moderate');
      const group = await tx.chatConversation.findFirst({ where: { id, kind: 'group' } });
      const readable = group ? await tx.chatConversation.count({ where: { AND: [{ id }, await this.access.readableWhere(tx, viewer)] } }) : 0;
      if (!group || (readable === 0 && !moderator)) throw new NotFoundException('Conversation not found');
      if (group.createdByUserId !== viewer.userId && !moderator) throw new ForbiddenException('Only the creator or a moderator removes members');

      const member = await tx.chatMember.findUnique({ where: { conversationId_userId: { conversationId: id, userId } } });
      if (!member || member.leftAt) throw new NotFoundException('Member not found');

      await tx.chatMember.delete({ where: { conversationId_userId: { conversationId: id, userId } } });
      const line = await this.writeLine(tx, id, 'member_removed', { actorUserId: viewer.userId, subjectUserId: userId });
      const remaining = (await this.access.readers(tx, id)).staff;
      await this.closeIfEmpty(tx, id);

      const removed: ChatEvent = { type: 'conversation.removed', conversation_id: id, data: {} };
      const deliveries = [
        { userIds: [userId], event: removed },
        ...(await this.viewDeliveries(tx, viewer.tenantId, id, remaining, 'conversation.updated')),
        this.lineDelivery(remaining, id, line.view),
      ];
      return { result: await this.viewOf(tx, viewer, id), deliveries };
    });
    await this.publisher.publish(auth.tenantId, deliveries);
    return result;
  }

  /** The caller stays able to read the group up to now. The last member to leave closes it. */
  async leave(auth: TenantAuth, id: string): Promise<ChatConversationView> {
    const { result, deliveries } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      await this.requireGroup(tx, viewer, id, true);

      await tx.chatMember.update({ where: { conversationId_userId: { conversationId: id, userId: viewer.userId } }, data: { leftAt: new Date() } });
      const line = await this.writeLine(tx, id, 'member_left', { actorUserId: viewer.userId, subjectUserId: viewer.userId });
      const remaining = (await this.access.readers(tx, id)).staff;
      await this.closeIfEmpty(tx, id);

      const deliveries = [
        ...(await this.viewDeliveries(tx, viewer.tenantId, id, [...remaining, viewer.userId], 'conversation.updated')),
        this.lineDelivery(remaining, id, line.view),
      ];
      return { result: await this.viewOf(tx, viewer, id), deliveries };
    });
    await this.publisher.publish(auth.tenantId, deliveries);
    return result;
  }

  // What one person sets on a conversation

  async follow(auth: TenantAuth, id: string, following: boolean): Promise<ChatConversationView> {
    return this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      const conversation = await this.access.requireReadable(tx, viewer, id);
      if (viewer.kind !== 'staff' || !ORDER_KINDS.includes(conversation.kind)) {
        throw new BadRequestException({ message: 'Only staff follow an order conversation', errors: [{ path: 'id', message: 'not an order conversation you can follow' }] });
      }
      await this.setState(tx, viewer, id, { following, followReason: following ? 'manual' : null });
      return this.viewOf(tx, viewer, id);
    });
  }

  async mute(auth: Caller, id: string, input: Mute): Promise<ChatConversationView> {
    return this.ownState(auth, id, { mutedUntil: input.until ? new Date(input.until) : null });
  }

  async archive(auth: Caller, id: string, archived: boolean): Promise<ChatConversationView> {
    return this.ownState(auth, id, { archivedAt: archived ? new Date() : null });
  }

  /** Mute and archive are the caller's own: only their other devices hear of it. */
  private async ownState(auth: Caller, id: string, state: StatePatch): Promise<ChatConversationView> {
    const { result, deliveries } = await this.prisma.inTenant(auth.tenantId, async (tx) => {
      const viewer = await this.viewerOf(tx, auth);
      await this.access.requireReadable(tx, viewer, id);
      await this.setState(tx, viewer, id, state);
      const deliveries = await this.viewDeliveries(tx, viewer.tenantId, id, [viewer.userId], 'conversation.updated');
      return { result: await this.viewOf(tx, viewer, id), deliveries };
    });
    await this.publisher.publish(auth.tenantId, deliveries);
    return result;
  }

  // System lines

  /** Writes a system line and makes it the conversation's last message. Call it inside the transaction that caused it. */
  async writeSystem(tx: Tx, conversationId: string, event: SystemEvent, fields: SystemFields): Promise<ChatMessage> {
    // The time comes from here, not the database, so `last_message_at` and the message's own `created_at` are the same instant.
    const at = new Date();
    const message = await tx.chatMessage.create({
      data: {
        conversationId,
        kind: 'system',
        body: '',
        systemEvent: event,
        systemActorUserId: fields.actorUserId ?? null,
        systemSubjectUserId: fields.subjectUserId ?? null,
        systemOldTitle: fields.oldTitle ?? null,
        systemNewTitle: fields.newTitle ?? null,
        createdAt: at,
      },
    });
    await tx.chatConversation.update({ where: { id: conversationId }, data: { lastMessageId: message.id, lastMessageAt: at } });
    return message;
  }

  /** `writeSystem` and the message as clients get it. */
  private async writeLine(tx: Tx, conversationId: string, event: SystemEvent, fields: SystemFields): Promise<{ view: ChatMessageView }> {
    const message = await this.writeSystem(tx, conversationId, event, fields);
    const ids = [fields.actorUserId, fields.subjectUserId].filter((id): id is string => Boolean(id));
    const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    const nameOf = (id?: string) => users.find((user) => user.id === id)?.name ?? null;
    const names: SystemNames = {
      actor: nameOf(fields.actorUserId),
      subject: nameOf(fields.subjectUserId),
      oldTitle: fields.oldTitle ?? null,
      newTitle: fields.newTitle ?? null,
    };
    return { view: systemMessageView(message, event, names) };
  }

  private lineDelivery(userIds: string[], conversationId: string, message: ChatMessageView): ChatDelivery {
    return { userIds, event: { type: 'message.created', conversation_id: conversationId, data: { message } } };
  }

  // Helpers

  private async viewerOf(tx: Tx, auth: Caller): Promise<ChatViewer> {
    // A viewer the route's guard already resolved (a partner or customer person acting for one organisation).
    if ('kind' in auth) return auth;
    // A token reaching here without one is on a `/chat` route, which is for staff: partner and customer people use their portals.
    const viewer = await this.viewers.forStaff(tx, auth.tenantId, auth.userId);
    if (!viewer) throw new ForbiddenException('This route is for staff');
    return viewer;
  }

  /** A group the caller can read, and with `writable` can write in. A conversation of another kind is a 404 here. */
  private async requireGroup(tx: Tx, viewer: ChatViewer, id: string, writable: boolean) {
    const group = await this.access.requireReadable(tx, viewer, id);
    if (group.kind !== 'group') throw new NotFoundException('Conversation not found');
    if (writable) await this.access.requireWritable(tx, viewer, id);
    return group;
  }

  /** Every id is an active staff member, or the request is a 400 on `path`. */
  private async requireStaff(tx: Tx, ids: string[], path: string): Promise<void> {
    if (ids.length === 0) return;
    const found = await tx.user.count({ where: { id: { in: ids }, kind: 'staff', status: 'active' } });
    if (found !== ids.length) {
      throw new BadRequestException({ message: 'Every member must be an active staff member', errors: [{ path, message: 'not an active staff member' }] });
    }
  }

  private async closeIfEmpty(tx: Tx, id: string): Promise<void> {
    const left = await tx.chatMember.count({ where: { conversationId: id, leftAt: null } });
    if (left === 0) await tx.chatConversation.update({ where: { id }, data: { closedAt: new Date() } });
  }

  private async setState(tx: Tx, viewer: ChatViewer, conversationId: string, state: StatePatch): Promise<void> {
    await tx.chatUserState.upsert({
      where: { conversationId_userId: { conversationId, userId: viewer.userId } },
      create: { conversationId, userId: viewer.userId, ...state },
      update: state,
    });
  }

  private searchWhere(viewer: ChatViewer, q: string): Prisma.ChatConversationWhereInput {
    const like = { contains: q, mode: 'insensitive' as const };
    const rules: Prisma.ChatConversationWhereInput[] = [
      { title: like },
      { members: { some: { userId: { not: viewer.userId }, user: { is: { name: like } } } } },
    ];
    if (viewer.kind === 'staff') {
      rules.push({ order: { is: { customer: { is: { name: like } } } } });
      const number = /^#?(\d{1,9})$/.exec(q)?.[1];
      if (number) rules.push({ order: { is: { number: Number(number) } } });
    } else if (viewer.kind === 'partner') {
      // Only the products of the jobs this partner holds: the other lines of the order are not its business.
      const group = { is: { assignments: { some: heldJob(viewer.partnerId) } } };
      const product = { is: { name: like } };
      rules.push({
        order: { is: { lines: { some: { OR: [{ product, group }, { parts: { some: { product, group } } }] } } } },
      });
    } else {
      rules.push({ order: { is: { lines: { some: { OR: [{ product: { is: { name: like } } }, { parts: { some: { product: { is: { name: like } } } } }] } } } } });
    }
    return { OR: rules };
  }

  // Views

  /** The views of the conversations among `ids` the viewer may read, by id. For the lists built on conversations (threads, mentions). */
  async viewsByIds(tx: Tx, viewer: ChatViewer, ids: string[]): Promise<Map<string, ChatConversationView>> {
    const rows = await tx.chatConversation.findMany({ where: { id: { in: ids } }, include: WITH });
    return new Map((await this.views(tx, viewer, rows)).map((view) => [view.id, view]));
  }

  private async row(tx: Tx, id: string): Promise<Row> {
    return tx.chatConversation.findUniqueOrThrow({ where: { id }, include: WITH });
  }

  private async viewOf(tx: Tx, viewer: ChatViewer, id: string): Promise<ChatConversationView> {
    const [view] = await this.views(tx, viewer, [await this.row(tx, id)]);
    return view;
  }

  /** One conversation, as each person in `userIds` sees it, for a `conversation.created` or `.updated` event. */
  async viewDeliveries(
    tx: Tx,
    tenantId: string,
    conversationId: string,
    userIds: string[],
    type: 'conversation.created' | 'conversation.updated',
  ): Promise<ChatDelivery[]> {
    const row = await this.row(tx, conversationId);
    const deliveries: ChatDelivery[] = [];
    for (const userId of new Set(userIds)) {
      const viewer = await this.viewers.forConversation(tx, tenantId, userId, conversationId);
      if (!viewer) continue;
      const [conversation] = await this.views(tx, viewer, [row]);
      const event: ChatEvent =
        type === 'conversation.created'
          ? { type, conversation_id: conversationId, data: { conversation } }
          : { type, conversation_id: conversationId, data: { conversation } };
      deliveries.push({ userIds: [userId], event });
    }
    return deliveries;
  }

  private async views(tx: Tx, viewer: ChatViewer, rows: Row[]): Promise<ChatConversationView[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const states = await tx.chatUserState.findMany({ where: { conversationId: { in: ids }, userId: viewer.userId } });
    const stateOf = new Map(states.map((state) => [state.conversationId, state]));
    const lasts = await this.lastMessages(tx, viewer, rows);
    const participants = await this.participants(tx, viewer, rows);
    const jobs = await this.jobs(tx, rows);
    const counts = await this.readState.countsFor(tx, viewer, ids);
    const writes = await this.access.writeStates(tx, viewer, rows);

    const people = new Map<string, PersonRow>();
    for (const row of rows) for (const member of row.members) people.set(member.userId, member.user);
    for (const list of participants.values()) for (const user of list) people.set(user.id, user);
    const online = await this.onlineOf(viewer.tenantId, [...people.keys()]);
    const personOf = (id: string) => {
      const user = people.get(id);
      return user ? this.person(user, online) : null;
    };

    const now = new Date();
    const staff = viewer.kind === 'staff';
    const moderator = viewer.kind === 'staff' && viewer.permissions.has('chat.moderate');
    const views: ChatConversationView[] = [];
    for (const row of rows) {
      const kind = row.kind as ConversationKind;
      const state = stateOf.get(row.id);
      const last = lasts.get(row.id) ?? null;
      const write = writes.get(row.id) as WriteState;
      const present = row.members.filter((member) => !member.leftAt);
      const person = kind === 'direct' || kind === 'group';

      views.push({
        id: row.id,
        kind,
        title: kind === 'group' ? row.title : null,
        order: row.order && viewer.kind !== 'partner' && ORDER_KINDS.includes(kind) ? { id: row.order.id, number: row.order.number } : null,
        partner: staff && kind === 'order_partner' && row.partner ? { id: row.partner.id, name: row.partner.name } : null,
        customer: staff && ORDER_KINDS.includes(kind) && row.order ? { id: row.order.customer.id, name: row.order.customer.name } : null,
        jobs: kind === 'order_partner' ? (jobs.get(row.id) ?? []) : null,
        participants: ORDER_KINDS.includes(kind) ? (participants.get(row.id) ?? []).flatMap((user) => personOf(user.id) ?? []) : [],
        other_person: kind === 'direct' ? (row.members.filter((member) => member.userId !== viewer.userId).flatMap((member) => personOf(member.userId) ?? [])[0] ?? null) : null,
        members: person ? present.flatMap((member) => personOf(member.userId) ?? []) : [],
        // The same rule `removeMember` applies.
        can_remove_members: kind === 'group' && (row.createdByUserId === viewer.userId || moderator),
        last_message: last
          ? {
              id: last.id,
              author_name: last.kind === 'user' ? (last.author?.name ?? null) : null,
              preview: previewOf(last),
              deleted: last.deletedAt !== null,
              has_attachments: last._count.attachments > 0,
              created_at: last.createdAt.toISOString(),
            }
          : null,
        unread_count: counts.get(row.id)?.unread ?? 0,
        mention_count: counts.get(row.id)?.mentions ?? 0,
        following: staff && ORDER_KINDS.includes(kind) ? (state?.following ?? false) : null,
        muted_until: state?.mutedUntil && state.mutedUntil > now ? state.mutedUntil.toISOString() : null,
        archived: Boolean(state?.archivedAt),
        read_only: write.read_only,
        read_only_reason: write.reason,
        unanswered: staff && OUTSIDER_ROOMS.includes(kind) && row.unansweredSince !== null,
        last_activity_at: (last?.createdAt ?? row.createdAt).toISOString(),
      });
    }
    return views;
  }

  /** The last message of each, cut at `leftAt` for a group the viewer left. */
  private async lastMessages(tx: Tx, viewer: ChatViewer, rows: Row[]): Promise<Map<string, Last | null>> {
    const cutoffs = new Map<string, Date>();
    for (const row of rows) {
      const mine = row.members.find((member) => member.userId === viewer.userId);
      if (row.kind === 'group' && mine?.leftAt) cutoffs.set(row.id, mine.leftAt);
    }
    const wanted = rows.filter((row) => row.lastMessageId && !cutoffs.has(row.id)).map((row) => row.lastMessageId as string);
    const found = wanted.length > 0 ? await tx.chatMessage.findMany({ where: { id: { in: wanted } }, select: LAST }) : [];
    const byId = new Map(found.map((message) => [message.id, message]));

    const result = new Map<string, Last | null>();
    for (const row of rows) {
      const cutoff = cutoffs.get(row.id);
      result.set(
        row.id,
        cutoff
          ? await tx.chatMessage.findFirst({
              where: { conversationId: row.id, createdAt: { lte: cutoff } },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              select: LAST,
            })
          : (byId.get(row.lastMessageId ?? '') ?? null),
      );
    }
    return result;
  }

  /** Who has written in each order conversation, most recent first, without the people the viewer may not see. */
  private async participants(tx: Tx, viewer: ChatViewer, rows: Row[]): Promise<Map<string, PersonRow[]>> {
    const result = new Map<string, PersonRow[]>();
    const orderRows = rows.filter((row) => ORDER_KINDS.includes(row.kind));
    if (orderRows.length === 0) return result;

    // A partner never sees a customer person, and the reverse.
    const kinds = viewer.kind === 'partner' ? ['staff', 'partner'] : viewer.kind === 'customer' ? ['staff', 'customer'] : ['staff', 'partner', 'customer'];
    const writers = await tx.chatMessage.groupBy({
      by: ['conversationId', 'authorUserId'],
      where: {
        conversationId: { in: orderRows.map((row) => row.id) },
        kind: 'user',
        deletedAt: null,
        authorUserId: { not: null },
        author: { is: { kind: { in: kinds } } },
      },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: 'desc' } },
    });
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(writers.flatMap((writer) => (writer.authorUserId ? [writer.authorUserId] : [])))] } },
      select: PERSON,
    });
    const userOf = new Map(users.map((user) => [user.id, user]));
    for (const writer of writers) {
      const user = writer.authorUserId ? userOf.get(writer.authorUserId) : undefined;
      const list = result.get(writer.conversationId) ?? [];
      if (user && list.length < PARTICIPANTS_MAX) list.push(user);
      result.set(writer.conversationId, list);
    }
    return result;
  }

  /** The jobs of the order its partner holds or held, by line position: a line's own group, or each part of an assembly. */
  private async jobs(tx: Tx, rows: Row[]): Promise<Map<string, Job[]>> {
    const result = new Map<string, Job[]>();
    const wanted = rows.filter((row) => row.kind === 'order_partner' && row.orderId && row.partnerId);
    if (wanted.length === 0) return result;

    // One query for the whole page: the lines of every order, with the assignments any of the page's partners holds
    // (or held) on each group; each row then keeps the ones of its own partner.
    const held = { OR: [...new Set(wanted.map((row) => row.partnerId as string))].map((partnerId) => heldJob(partnerId)) };
    const group = { select: { assignments: { where: held, select: { partnerId: true } } } };
    const lines = await tx.orderLine.findMany({
      where: {
        orderId: { in: [...new Set(wanted.map((row) => row.orderId as string))] },
        OR: [{ group: { is: { assignments: { some: held } } } }, { parts: { some: { group: { is: { assignments: { some: held } } } } } }],
      },
      orderBy: { position: 'asc' },
      select: {
        orderId: true,
        groupId: true,
        quantity: true,
        product: { select: { name: true } },
        group,
        parts: { orderBy: { position: 'asc' }, select: { groupId: true, quantity: true, product: { select: { name: true } }, group } },
      },
    });
    const linesOf = groupBy(lines, (line) => line.orderId);

    for (const row of wanted) {
      const mine = (assignments: { partnerId: string }[] | undefined) => (assignments ?? []).some((assignment) => assignment.partnerId === row.partnerId);
      const jobs: Job[] = [];
      for (const line of linesOf.get(row.orderId as string) ?? []) {
        if (line.groupId && mine(line.group?.assignments)) {
          jobs.push({ group_id: line.groupId, product: { name: line.product.name }, quantity: line.quantity });
        }
        for (const part of line.parts) {
          if (part.groupId && mine(part.group?.assignments)) {
            jobs.push({ group_id: part.groupId, product: { name: part.product.name }, quantity: part.quantity });
          }
        }
      }
      result.set(row.id, jobs);
    }
    return result;
  }

  private async onlineOf(tenantId: string, ids: string[]): Promise<Set<string>> {
    const unique = [...new Set(ids)];
    const flags = await Promise.all(unique.map((id) => this.presence.isOnline(tenantId, id)));
    return new Set(unique.filter((_, index) => flags[index]));
  }

  private person(user: PersonRow, online: Set<string>): ChatPerson {
    return {
      id: user.id,
      kind: personKind(user.kind),
      name: user.name,
      active: user.status === 'active',
      online: online.has(user.id),
      last_seen_at: user.lastSeenAt ? user.lastSeenAt.toISOString() : null,
    };
  }
}
