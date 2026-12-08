import { randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

/** Every metal this test file registered, so a missing explicit cleanup is still caught at the end (setup-feed-metals.ts). */
const registered = new Map<string, string>();

// The registry's own client, made on first use. The root afterAll in setup-feed-metals.ts runs after each
// spec's `app.close()`, so it can't borrow the spec's PrismaService. The table has no row-level security,
// so no tenant is needed.
let client: PrismaClient | undefined;

function db(): PrismaClient {
  client ??= new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  return client;
}

/**
 * Makes `metal` known to the price feed, so a material can name it as `feed_metal`.
 *
 * One snapshot in 'XTS', the ISO 4217 code reserved for testing: the feed-metals list knows the
 * metal, but no workspace's currency is XTS, so no price comes of it and feed materials on this
 * metal keep their fallback price exactly as before. Registering the same metal twice is a no-op.
 * The provider is unique to the call, so the cleanup deletes only these rows, never another suite's.
 */
export async function registerMetal(metal: string): Promise<() => Promise<void>> {
  if (registered.has(metal)) return () => unregisterMetal(metal);
  const provider = `test-${randomBytes(4).toString('hex')}`;
  await db().metalPriceSnapshot.create({
    data: { provider, metal, currency: 'XTS', pricePerGram: '1', fetchedAt: new Date() },
  });
  registered.set(metal, provider);
  return () => unregisterMetal(metal);
}

async function unregisterMetal(metal: string): Promise<void> {
  const provider = registered.get(metal);
  if (!provider) return;
  registered.delete(metal);
  await db().metalPriceSnapshot.deleteMany({ where: { provider, metal } });
}

/** Deletes the rows of every metal still registered, then closes the registry's client. */
export async function unregisterAllMetals(): Promise<void> {
  try {
    for (const metal of [...registered.keys()]) await unregisterMetal(metal);
  } finally {
    const open = client;
    client = undefined;
    await open?.$disconnect();
  }
}
