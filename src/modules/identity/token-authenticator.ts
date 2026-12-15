import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AccessClaims, AccessTokenService } from './access-token.service';
import { AuthContext, PlatformAuth, TenantAuth } from './auth-context';
import { PLATFORM_PERMISSIONS, TenantPermission, isTenantPermission } from './permissions';

/**
 * Turns an access token into who is calling, for the HTTP guard and the chat socket alike. The caller's status
 * and permissions are read from the database each time rather than trusted from the token, so a deactivation,
 * suspension or role change applies at once.
 */
@Injectable()
export class TokenAuthenticator {
  constructor(
    private readonly tokens: AccessTokenService,
    private readonly prisma: PrismaService,
  ) {}

  /** Throws `UnauthorizedException` for a bad, denied or stale token and `ForbiddenException` for a suspended tenant. */
  async authenticate(token: string): Promise<AuthContext> {
    const claims = await this.tokens.verify(token);
    if (await this.tokens.isDenied(claims.jti)) {
      throw new UnauthorizedException();
    }
    return claims.tid ? this.tenantAuth(claims, claims.tid) : this.platformAuth(claims);
  }

  private async tenantAuth(claims: AccessClaims, tenantId: string): Promise<TenantAuth> {
    const user = await this.prisma.inTenant(tenantId, (tx) =>
      tx.user.findUnique({
        where: { id: claims.sub },
        select: {
          status: true,
          kind: true,
          tenant: { select: { status: true } },
          roles: { select: { role: { select: { permissions: { select: { permission: true } } } } } },
        },
      }),
    );

    if (!user || user.status !== 'active') {
      throw new UnauthorizedException();
    }
    if (user.tenant.status !== 'active') {
      throw new ForbiddenException('Tenant is suspended');
    }

    const permissions = new Set<TenantPermission>();
    // Customer and partner people hold no workspace permissions, whatever roles a row may claim.
    for (const { role } of user.kind === 'staff' ? user.roles : []) {
      for (const { permission } of role.permissions) {
        // A key removed from the code constant stops granting anything.
        if (isTenantPermission(permission)) permissions.add(permission);
      }
    }

    return {
      scope: 'tenant',
      tenantId,
      userId: claims.sub,
      jti: claims.jti,
      expiresAt: new Date(claims.exp * 1000),
      permissions,
    };
  }

  private async platformAuth(claims: AccessClaims): Promise<PlatformAuth> {
    const admin = await this.prisma.platformAdmin.findUnique({
      where: { id: claims.sub },
      select: { status: true },
    });

    if (!admin || admin.status !== 'active') {
      throw new UnauthorizedException();
    }

    return {
      scope: 'platform',
      platformAdminId: claims.sub,
      jti: claims.jti,
      expiresAt: new Date(claims.exp * 1000),
      permissions: new Set(PLATFORM_PERMISSIONS),
    };
  }
}
