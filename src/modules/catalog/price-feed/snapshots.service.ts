import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import type { Prisma } from '../../../generated/prisma/client';
import type { FeedSnapshot } from '../material-price';

/**
 * Feed prices as dated snapshots (D87). Platform data, shared by every
 * tenant: one fetch per currency serves all of them. Quotes and checks read
 * here, never the provider.
 */
@Injectable()
export class SnapshotsService {
  constructor(private readonly prisma: PrismaService) {}

  async latest(metal: string, currency: string): Promise<FeedSnapshot | null> {
    const row = await this.prisma.metalPriceSnapshot.findFirst({
      where: { metal, currency },
      orderBy: { fetchedAt: 'desc' },
    });
    return row ? { pricePerGram: row.pricePerGram, currency: row.currency, fetchedAt: row.fetchedAt } : null;
  }

  /** Distinct metals with a snapshot at or after `since`, in any currency or provider, sorted. */
  async knownMetals(since: Date): Promise<string[]> {
    const rows = await this.prisma.metalPriceSnapshot.findMany({
      where: { fetchedAt: { gte: since } },
      distinct: ['metal'],
      select: { metal: true },
      orderBy: { metal: 'asc' },
    });
    return rows.map((row) => row.metal);
  }

  /** Whether the feed has ever stored a snapshot; a fresh install has none. */
  async anySnapshot(): Promise<boolean> {
    return (await this.prisma.metalPriceSnapshot.findFirst({ select: { id: true } })) !== null;
  }

  /** The last snapshot of each UTC day in `[from, toExclusive)`, oldest first. */
  async dailyHistory(
    metal: string,
    currency: string,
    from: Date,
    toExclusive: Date,
  ): Promise<{ day: string; pricePerGram: Prisma.Decimal; fetchedAt: Date }[]> {
    const rows = await this.prisma.$queryRaw<{ day: string; price_per_gram: Prisma.Decimal; fetched_at: Date }[]>`
      SELECT DISTINCT ON (date_trunc('day', fetched_at))
        to_char(date_trunc('day', fetched_at), 'YYYY-MM-DD') AS day,
        price_per_gram,
        fetched_at
      FROM metal_price_snapshot
      WHERE metal = ${metal} AND currency = ${currency}
        AND fetched_at >= ${from} AND fetched_at < ${toExclusive}
      ORDER BY date_trunc('day', fetched_at), fetched_at DESC`;
    return rows.map((row) => ({ day: row.day, pricePerGram: row.price_per_gram, fetchedAt: row.fetched_at }));
  }

  async store(
    provider: string,
    currency: string,
    prices: { metal: string; pricePerGram: Prisma.Decimal }[],
    fetchedAt: Date,
  ): Promise<void> {
    await this.prisma.metalPriceSnapshot.createMany({
      data: prices.map((price) => ({ provider, metal: price.metal, currency, pricePerGram: price.pricePerGram, fetchedAt })),
    });
  }
}
