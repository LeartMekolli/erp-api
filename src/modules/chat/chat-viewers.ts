import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { TenantPermission, isTenantPermission } from '../identity/permissions';
import type { ChatViewer } from './chat-viewer';

type Tx = Prisma.TransactionClient;

/**
 * The `ChatViewer` of a person who is not making an HTTP request, such as a socket: read fresh from the database,
 * so a role change or a removed membership applies to the next event.
 */
@Injectable()
export class ChatViewers {
  /** Null when the person is missing or not active. A partner or customer person with no membership has no viewer either. */
  async forUser(tx: Tx, tenantId: string, userId: string): Promise<ChatViewer | null> {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        status: true,
        kind: true,
        roles: { select: { role: { select: { permissions: { select: { permission: true } } } } } },
      },
    });
    if (!user || user.status !== 'active') return null;

    if (user.kind === 'staff') {
      const permissions = new Set<TenantPermission>();
      for (const { role } of user.roles) {
        for (const { permission } of role.permissions) {
          if (isTenantPermission(permission)) permissions.add(permission);
        }
      }
      return { kind: 'staff', tenantId, userId, permissions };
    }

    if (user.kind === 'partner' || user.kind === 'customer') {
      const membership = await tx.organisationMembership.findFirst({
        where: { userId, organisationType: user.kind },
        orderBy: { id: 'asc' },
        select: { organisationId: true },
      });
      if (!membership) return null;
      return user.kind === 'partner'
        ? { kind: 'partner', tenantId, userId, partnerId: membership.organisationId }
        : { kind: 'customer', tenantId, userId, customerId: membership.organisationId };
    }
    return null;
  }
}
