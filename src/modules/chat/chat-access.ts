import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { ChatConversation, Prisma } from '../../generated/prisma/client';
import type { ChatViewer } from './chat-viewer';

type Tx = Prisma.TransactionClient;

/** Staff who can read orders, so the order conversations: active, holding `order.read` through a role. */
export const orderReadersStaffWhere = {
  kind: 'staff',
  status: 'active',
  roles: { some: { role: { permissions: { some: { permission: 'order.read' } } } } },
} satisfies Prisma.UserWhereInput;

const ORDER_KINDS = ['order_team', 'order_partner', 'order_customer'];
const PERSON_KINDS = ['direct', 'group'];
/** Matches nothing: what a viewer who lost their membership reads. */
const NOTHING: Prisma.ChatConversationWhereInput = { id: { in: [] } };

export type ReadOnlyReason = 'job_ended' | 'left_group' | 'group_closed' | 'person_inactive';
export interface WriteState {
  read_only: boolean;
  reason: ReadOnlyReason | null;
}

/** The orders a partner holds a job of: a line's own group, or an assembly part's, in one of `statuses`. */
function heldBy(partnerId: string, statuses: string[]): Prisma.OrderWhereInput {
  const group = { is: { assignments: { some: { partnerId, status: { in: statuses } } } } };
  return { lines: { some: { OR: [{ group }, { parts: { some: { group } } }] } } };
}

/**
 * Who reads and writes each conversation (chat spec, "Who sees what"). Everything is a Prisma `where`, so lists,
 * search and counts reuse the same rule. Order conversations have no member rows: access follows the order.
 */
@Injectable()
export class ChatAccess {
  isOutsider(viewer: ChatViewer): boolean {
    return viewer.kind !== 'staff';
  }

  /** Every conversation the viewer can read now, groups they left included (cut at `leftAt` by `historyCutoff`). */
  async readableWhere(tx: Tx, viewer: ChatViewer): Promise<Prisma.ChatConversationWhereInput> {
    const member: Prisma.ChatConversationWhereInput = { members: { some: { userId: viewer.userId } } };
    if (viewer.kind === 'staff') {
      const rules: Prisma.ChatConversationWhereInput[] = [{ kind: { in: PERSON_KINDS }, ...member }];
      if (viewer.permissions.has('order.read')) rules.push({ kind: { in: ORDER_KINDS } });
      return { OR: rules };
    }
    if (viewer.kind === 'partner') {
      if (!(await this.isMember(tx, viewer.userId, 'partner', viewer.partnerId))) return NOTHING;
      return {
        OR: [
          { kind: 'direct', ...member },
          { kind: 'order_partner', partnerId: viewer.partnerId, order: { is: heldBy(viewer.partnerId, ['accepted', 'replaced']) } },
        ],
      };
    }
    if (!(await this.isMember(tx, viewer.userId, 'customer', viewer.customerId))) return NOTHING;
    return {
      kind: 'order_customer',
      order: { is: { customerId: viewer.customerId, customer: { is: { status: 'active' } } } },
    };
  }

  /** The member's `leftAt` for a group they left, otherwise null. Every message query applies it. */
  async historyCutoff(tx: Tx, viewer: ChatViewer, conversationId: string): Promise<Date | null> {
    const member = await tx.chatMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: viewer.userId } },
      select: { leftAt: true },
    });
    return member?.leftAt ?? null;
  }

  /** What the inbox lists: for staff, their direct and group conversations, and the order ones they follow. */
  async listedWhere(tx: Tx, viewer: ChatViewer): Promise<Prisma.ChatConversationWhereInput> {
    const readable = await this.readableWhere(tx, viewer);
    if (viewer.kind !== 'staff') return readable;
    return {
      AND: [
        readable,
        {
          OR: [
            { kind: { in: PERSON_KINDS }, members: { some: { userId: viewer.userId, leftAt: null } } },
            { kind: { in: ORDER_KINDS }, userStates: { some: { userId: viewer.userId, following: true } } },
          ],
        },
      ],
    };
  }

  async requireReadable(tx: Tx, viewer: ChatViewer, conversationId: string): Promise<ChatConversation> {
    const where = await this.readableWhere(tx, viewer);
    const found = await tx.chatConversation.findFirst({ where: { AND: [{ id: conversationId }, where] } });
    if (!found) throw new NotFoundException('Conversation not found');
    return found;
  }

  async requireWritable(tx: Tx, viewer: ChatViewer, conversationId: string): Promise<ChatConversation> {
    const conversation = await this.requireReadable(tx, viewer, conversationId);
    const state = await this.writeState(tx, viewer, conversation);
    if (state.read_only) {
      throw new ConflictException({ code: 'conversation_read_only', message: 'This conversation is read-only', reason: state.reason });
    }
    return conversation;
  }

  /** Whether the viewer, who can read `conversation`, may also write in it, and why not. */
  async writeState(tx: Tx, viewer: ChatViewer, conversation: ChatConversation): Promise<WriteState> {
    const writable: WriteState = { read_only: false, reason: null };
    const readOnly = (reason: ReadOnlyReason): WriteState => ({ read_only: true, reason });

    if (conversation.kind === 'group') {
      if (conversation.closedAt) return readOnly('group_closed');
      const member = await tx.chatMember.findUnique({
        where: { conversationId_userId: { conversationId: conversation.id, userId: viewer.userId } },
        select: { leftAt: true },
      });
      return !member || member.leftAt ? readOnly('left_group') : writable;
    }
    if (conversation.kind === 'direct') {
      const other = await tx.chatMember.findFirst({
        where: { conversationId: conversation.id, userId: { not: viewer.userId } },
        select: { user: { select: { status: true } } },
      });
      return other?.user.status === 'active' ? writable : readOnly('person_inactive');
    }
    if (conversation.kind === 'order_partner' && viewer.kind === 'partner' && conversation.orderId) {
      const holds = await tx.order.count({ where: { id: conversation.orderId, ...heldBy(viewer.partnerId, ['accepted']) } });
      return holds > 0 ? writable : readOnly('job_ended');
    }
    return writable;
  }

  /** Active users who can read the conversation now, staff apart from the partner and customer people. */
  async readers(tx: Tx, conversationId: string): Promise<{ staff: string[]; outsiders: { userId: string; kind: 'partner' | 'customer' }[] }> {
    const none = { staff: [], outsiders: [] };
    const conversation = await tx.chatConversation.findUnique({ where: { id: conversationId } });
    if (!conversation) return none;

    if (PERSON_KINDS.includes(conversation.kind)) {
      const members = await tx.chatMember.findMany({
        where: { conversationId, leftAt: null, user: { status: 'active' } },
        select: { userId: true, user: { select: { kind: true } } },
      });
      return {
        staff: members.filter((m) => m.user.kind === 'staff').map((m) => m.userId),
        outsiders: members.flatMap((m) =>
          m.user.kind === 'partner' || m.user.kind === 'customer' ? [{ userId: m.userId, kind: m.user.kind }] : [],
        ),
      };
    }

    const staff = (await tx.user.findMany({ where: orderReadersStaffWhere, select: { id: true } })).map((user) => user.id);
    if (!conversation.orderId) return { staff, outsiders: [] };

    if (conversation.kind === 'order_partner' && conversation.partnerId) {
      const holds = await tx.order.count({ where: { id: conversation.orderId, ...heldBy(conversation.partnerId, ['accepted', 'replaced']) } });
      if (holds === 0) return { staff, outsiders: [] };
      const people = await this.people(tx, 'partner', conversation.partnerId);
      return { staff, outsiders: people.map((userId) => ({ userId, kind: 'partner' as const })) };
    }
    if (conversation.kind === 'order_customer') {
      const order = await tx.order.findFirst({
        where: { id: conversation.orderId, customer: { is: { status: 'active' } } },
        select: { customerId: true },
      });
      if (!order) return { staff, outsiders: [] };
      const people = await this.people(tx, 'customer', order.customerId);
      return { staff, outsiders: people.map((userId) => ({ userId, kind: 'customer' as const })) };
    }
    return { staff, outsiders: [] };
  }

  /**
   * The numbers of the orders among `ids` that `viewer` may see. Staff see every order when they hold `order.read`; a
   * customer person, the orders of their customer; a partner person none, because partners never receive an order number.
   */
  async visibleOrders(tx: Tx, viewer: ChatViewer, ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0 || viewer.kind === 'partner') return new Map();
    if (viewer.kind === 'staff' && !viewer.permissions.has('order.read')) return new Map();
    const orders = await tx.order.findMany({
      where: { id: { in: ids }, ...(viewer.kind === 'customer' ? { customerId: viewer.customerId } : {}) },
      select: { id: true, number: true },
    });
    return new Map(orders.map((order) => [order.id, order.number]));
  }

  /** Users the viewer may start a direct conversation with. */
  async contacts(tx: Tx, viewer: ChatViewer): Promise<string[]> {
    if (viewer.kind === 'customer') return [];
    if (viewer.kind === 'staff') {
      const people = await tx.user.findMany({
        where: { id: { not: viewer.userId }, status: 'active', kind: { in: ['staff', 'partner'] } },
        select: { id: true },
      });
      return people.map((user) => user.id);
    }
    const where = await this.readableWhere(tx, viewer);
    const authors = await tx.chatMessage.findMany({
      where: {
        kind: 'user',
        conversation: { is: where },
        author: { is: { kind: 'staff', status: 'active' } },
      },
      distinct: ['authorUserId'],
      select: { authorUserId: true },
    });
    return authors.flatMap((message) => (message.authorUserId ? [message.authorUserId] : []));
  }

  private async isMember(tx: Tx, userId: string, organisationType: 'partner' | 'customer', organisationId: string): Promise<boolean> {
    return (await tx.organisationMembership.count({ where: { userId, organisationType, organisationId } })) > 0;
  }

  /** The active people of one partner or customer. */
  private async people(tx: Tx, organisationType: 'partner' | 'customer', organisationId: string): Promise<string[]> {
    const users = await tx.user.findMany({
      where: { kind: organisationType, status: 'active', memberships: { some: { organisationType, organisationId } } },
      select: { id: true },
    });
    return users.map((user) => user.id);
  }
}
