import { ConflictException } from '@nestjs/common';
import type { InvitationAcceptService } from '../modules/auth/invitation-accept.service';
import type { CreateTenantInput } from '../platform/tenant-input';
import type { TenantService } from '../platform/tenant.service';

/**
 * Refuses to seed a production database unless the operator opted in on purpose
 * (staging runs with NODE_ENV=production and holds a demo).
 */
export function seedGuard(env: { NODE_ENV: string; ALLOW_DEMO_SEED: boolean }): void {
  if (env.NODE_ENV === 'production' && !env.ALLOW_DEMO_SEED) {
    throw new Error('Seeding is for development and test databases only. Set ALLOW_DEMO_SEED=true to seed a demo on purpose.');
  }
}

/**
 * Creates a workspace whose owner can sign in with `password` at once: the tenant is provisioned without
 * emailing the owner, and the invitation is accepted right away. 'exists' when the slug is taken, which
 * leaves the workspace and its owner as they are. If `accept` fails after `provision` has committed, the
 * tenant exists without an owner and a rerun reports 'exists'; a database reset fixes it.
 */
export async function seedDemoOwner(
  deps: { tenants: TenantService; invitations: InvitationAcceptService },
  input: CreateTenantInput,
  password: string,
): Promise<'created' | 'exists'> {
  let ownerToken: string | undefined;
  try {
    ({ ownerToken } = await deps.tenants.provision(input, { type: 'system' }, { notifyOwner: false }));
  } catch (error) {
    if (error instanceof ConflictException) {
      return 'exists';
    }
    throw error;
  }
  if (!ownerToken) {
    throw new Error('Provisioning returned no owner token');
  }
  await deps.invitations.accept(ownerToken, 'Demo owner', password);
  return 'created';
}

/**
 * The password fragment of a seed output line. Without DEMO_PASSWORD the generated password is printed
 * (`password`); with it the line names the variable and never the value. Empty when no account was created.
 * `label` is the word before the list, as the line always read: 'for ' for the staff line, '' for the others.
 */
export function describeAccounts(emails: string[], password: string | null, demoPassword: string | undefined, label = ''): string {
  if (password === null) {
    return '';
  }
  const who = `(${label}${emails.join(', ')})`;
  return demoPassword === undefined ? ` with password ${password} ${who}` : ` ${who}, signing in with DEMO_PASSWORD`;
}
