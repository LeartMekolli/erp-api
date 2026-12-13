import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { TenantPermission, isTenantPermission } from '../identity/permissions';
import type { ChatViewer } from './chat-viewer';

type Tx = Prisma.TransactionClient;

interface Identity {
  kind: 'staff' | 'partner' | 'customer';
  permissions: Set<TenantPermission>;
  /** The partners or customers the person belongs to, oldest membership first. Empty for staff. */
  organisationIds: string[];
}

/**
 * The `ChatViewer` of a person who is not making an HTTP request, such as a socket: read fresh from the database,
 * so a role change or a removed membership applies to the next event.
 *
 * A partner or customer person can belong to several organisations, and each conversation belongs to one of them, so
 * server-side code that judges a conversation for a person asks `forConversation`. `forUser` is for what has no
 * conversation, and takes the person's oldest membership.
 */
@Injectable()
export class ChatViewers {
  /** Null when the person is missing or not active. A partner or customer person with no membership has no viewer either. */
  async forUser(tx: Tx, tenantId: string, userId: string): Promise<ChatViewer | null> {
    const identity = await this.identity(tx, userId);
    if (!identity) return null;
    return this.build(tenantId, userId, identity, identity.organisationIds[0] ?? null);
  }

  /** A viewer for every organisation the person belongs to (one for staff), for what spans all of them. */
  async allForUser(tx: Tx, tenantId: string, userId: string): Promise<ChatViewer[]> {
    const identity = await this.identity(tx, userId);
    if (!identity) return [];
    if (identity.kind === 'staff') return [{ kind: 'staff', tenantId, userId, permissions: identity.permissions }];
    return identity.organisationIds.flatMap((id) => {
      const viewer = this.build(tenantId, userId, identity, id);
      return viewer ? [viewer] : [];
    });
  }

  /**
   * The person as the conversation judges them: for a partner person, the partner that owns an order conversation (the
   * oldest membership when they have none there, or for a direct one, which any of their partners grants); for a customer
   * person, the customer of the order. Null as `forUser` is, and when the conversation does not exist.
   */
  async forConversation(tx: Tx, tenantId: string, userId: string, conversationId: string): Promise<ChatViewer | null> {
    const identity = await this.identity(tx, userId);
    if (!identity) return null;
    if (identity.kind === 'staff') return this.build(tenantId, userId, identity, null);

    const conversation = await tx.chatConversation.findUnique({
      where: { id: conversationId },
      select: { kind: true, partnerId: true, order: { select: { customerId: true } } },
    });
    if (!conversation) return null;
    const owner = identity.kind === 'partner' ? conversation.partnerId : conversation.order?.customerId;
    const organisationId = owner && identity.organisationIds.includes(owner) ? owner : identity.organisationIds[0] ?? null;
    return this.build(tenantId, userId, identity, organisationId);
  }

  /** The person as staff, or null: for the `/chat` routes, which only staff use. */
  async forStaff(tx: Tx, tenantId: string, userId: string): Promise<ChatViewer | null> {
    const viewer = await this.forUser(tx, tenantId, userId);
    return viewer?.kind === 'staff' ? viewer : null;
  }

  private build(tenantId: string, userId: string, identity: Identity, organisationId: string | null): ChatViewer | null {
    if (identity.kind === 'staff') return { kind: 'staff', tenantId, userId, permissions: identity.permissions };
    if (!organisationId) return null;
    return identity.kind === 'partner'
      ? { kind: 'partner', tenantId, userId, partnerId: organisationId }
      : { kind: 'customer', tenantId, userId, customerId: organisationId };
  }

  /**
   * `forConversation` for many people of one conversation, with the same queries as for one: the conversation, the people
   * with their roles and their memberships. A person who has no viewer is left out of the map.
   */
  async forConversationMany(tx: Tx, tenantId: string, userIds: string[], conversationId: string): Promise<Map<string, ChatViewer>> {
    const result = new Map<string, ChatViewer>();
    const identities = await this.identities(tx, userIds);
    if (identities.size === 0) return result;

    const needsConversation = [...identities.values()].some((identity) => identity.kind !== 'staff');
    const conversation = needsConversation
      ? await tx.chatConversation.findUnique({ where: { id: conversationId }, select: { partnerId: true, order: { select: { customerId: true } } } })
      : null;
    for (const [userId, identity] of identities) {
      if (identity.kind === 'staff') {
        const viewer = this.build(tenantId, userId, identity, null);
        if (viewer) result.set(userId, viewer);
        continue;
      }
      if (!conversation) continue;
      const owner = identity.kind === 'partner' ? conversation.partnerId : conversation.order?.customerId;
      const organisationId = owner && identity.organisationIds.includes(owner) ? owner : identity.organisationIds[0] ?? null;
      const viewer = this.build(tenantId, userId, identity, organisationId);
      if (viewer) result.set(userId, viewer);
    }
    return result;
  }

  /** `allForUser` for many people: one viewer per organisation of each (one for staff), a person with none left out. */
  async allForUsers(tx: Tx, tenantId: string, userIds: string[]): Promise<Map<string, ChatViewer[]>> {
    const result = new Map<string, ChatViewer[]>();
    for (const [userId, identity] of await this.identities(tx, userIds)) {
      const viewers =
        identity.kind === 'staff'
          ? [{ kind: 'staff' as const, tenantId, userId, permissions: identity.permissions }]
          : identity.organisationIds.flatMap((id) => {
              const viewer = this.build(tenantId, userId, identity, id);
              return viewer ? [viewer] : [];
            });
      if (viewers.length > 0) result.set(userId, viewers);
    }
    return result;
  }

  /** `forUser` for many people. A person who has no viewer is left out of the map. */
  async forUsers(tx: Tx, tenantId: string, userIds: string[]): Promise<Map<string, ChatViewer>> {
    const result = new Map<string, ChatViewer>();
    for (const [userId, identity] of await this.identities(tx, userIds)) {
      const viewer = this.build(tenantId, userId, identity, identity.organisationIds[0] ?? null);
      if (viewer) result.set(userId, viewer);
    }
    return result;
  }

  private async identity(tx: Tx, userId: string): Promise<Identity | null> {
    return (await this.identities(tx, [userId])).get(userId) ?? null;
  }

  /** Who each active person is, in two queries: the people with their roles, then the memberships of those who are not staff. */
  private async identities(tx: Tx, userIds: string[]): Promise<Map<string, Identity>> {
    const result = new Map<string, Identity>();
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return result;

    const users = await tx.user.findMany({
      where: { id: { in: unique }, status: 'active' },
      select: {
        id: true,
        kind: true,
        roles: { select: { role: { select: { permissions: { select: { permission: true } } } } } },
      },
    });

    const outsiders = users.filter((user) => user.kind === 'partner' || user.kind === 'customer');
    const memberships =
      outsiders.length > 0
        ? await tx.organisationMembership.findMany({
            where: { userId: { in: outsiders.map((user) => user.id) } },
            orderBy: { id: 'asc' },
            select: { userId: true, organisationType: true, organisationId: true },
          })
        : [];

    for (const user of users) {
      if (user.kind === 'staff') {
        const permissions = new Set<TenantPermission>();
        for (const { role } of user.roles) {
          for (const { permission } of role.permissions) {
            if (isTenantPermission(permission)) permissions.add(permission);
          }
        }
        result.set(user.id, { kind: 'staff', permissions, organisationIds: [] });
      } else if (user.kind === 'partner' || user.kind === 'customer') {
        const kind = user.kind;
        const organisationIds = memberships
          .filter((membership) => membership.userId === user.id && membership.organisationType === kind)
          .map((membership) => membership.organisationId);
        if (organisationIds.length > 0) result.set(user.id, { kind, permissions: new Set(), organisationIds });
      }
    }
    return result;
  }
}
