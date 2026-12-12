import type { CustomerAuth, PartnerAuth, TenantAuth } from '../identity/auth-context';
import type { TenantPermission } from '../identity/permissions';

/** Who is looking at chat: a staff member, a person of one partner, or a person of one customer. */
export type ChatViewer =
  | { kind: 'staff'; tenantId: string; userId: string; permissions: ReadonlySet<TenantPermission> }
  | { kind: 'partner'; tenantId: string; userId: string; partnerId: string }
  | { kind: 'customer'; tenantId: string; userId: string; customerId: string };

export function viewerFromTenantAuth(auth: TenantAuth): ChatViewer {
  return { kind: 'staff', tenantId: auth.tenantId, userId: auth.userId, permissions: auth.permissions };
}

export function viewerFromPartner(auth: PartnerAuth): ChatViewer {
  return { kind: 'partner', tenantId: auth.tenantId, userId: auth.userId, partnerId: auth.partnerId };
}

export function viewerFromCustomer(auth: CustomerAuth): ChatViewer {
  return { kind: 'customer', tenantId: auth.tenantId, userId: auth.userId, customerId: auth.customerId };
}
