import type { Prisma } from '../../generated/prisma/client';

/** Room left under the 64 characters of `keySchema` for a `_<n>` suffix. */
const BASE_LENGTH = 58;

/**
 * A key made from a name, in `keySchema`'s shape: accents dropped, lowercase, anything else
 * between letters and digits made one `_`, starting with a letter (`fallback` when the name
 * gives none).
 */
export function keyFromName(name: string, fallback: string): string {
  const words = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const key = /^[a-z]/.test(words) ? words : words ? `${fallback}_${words}` : fallback;
  return key.slice(0, BASE_LENGTH).replace(/_+$/, '');
}

/** `base` if it is free, else the first of `base_2`, `base_3`… that is. */
export function firstFreeKey(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

/** Creates in the same workspace and table take turns until the transaction ends (what `freeKeyFromName` takes). */
export async function lockKeys(tx: Prisma.TransactionClient, scope: { tenantId: string; table: string }): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.table}_key:${scope.tenantId}`}, 0))`;
}

/**
 * A free key made from `name` for a table whose keys are unique per workspace. Two creates in the
 * same workspace would otherwise pick the same one, so they take turns on `scope` until the
 * transaction ends. `startingWith` lists the workspace's keys that begin with the base.
 */
export async function freeKeyFromName(
  tx: Prisma.TransactionClient,
  scope: { tenantId: string; table: string },
  name: string,
  fallback: string,
  startingWith: (base: string) => Promise<string[]>,
): Promise<string> {
  await lockKeys(tx, scope);
  const base = keyFromName(name, fallback);
  return firstFreeKey(base, new Set(await startingWith(base)));
}
