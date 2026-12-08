import { Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { PrismaService } from '../../database/prisma.service';
import { ApiDoc } from '../../docs/api-doc';
import { MAX_RANGE_DAYS, withinMaxRange } from '../reporting/exports/export-kinds';
import { addDays } from '../reporting/week-metrics';
import { CurrentTenant } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { feedMetalHistoryResponseSchema, feedMetalsResponseSchema, metalName } from './feed-metals-response';
import type { FeedMetalHistoryResponse, FeedMetalsResponse } from './feed-metals-response';
import { FEED_METAL_WINDOW_DAYS } from './feed-metals';
import { SnapshotsService } from './price-feed/snapshots.service';

const DAY_MS = 24 * 60 * 60 * 1000;

const metalSchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);

/** The reporting range (both ends included, up to a year) without its `bucket`, which a price history has no use for. */
const historyQuerySchema = z
  .strictObject({ from: z.iso.date(), to: z.iso.date() })
  .refine((range) => range.to >= range.from, { message: '`to` is before `from`', path: ['to'] })
  .refine(withinMaxRange, { message: `At most ${MAX_RANGE_DAYS} days`, path: ['to'] });

/** The metals the price feed knows and their history, for choosing a material's `feed_metal`. */
@Controller('catalog/feed-metals')
export class FeedMetalsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: SnapshotsService,
  ) {}

  @ApiDoc({
    summary: 'The metals the price feed knows, each with its latest price per gram in the workspace currency.',
    description:
      `Lists the metals with a snapshot in the last ${FEED_METAL_WINDOW_DAYS} days, in any currency. ` +
      '`price_per_gram`, `currency` and `as_of` are null when no snapshot is in the workspace currency.',
    response: feedMetalsResponseSchema,
  })
  @RequirePermission('catalog.read')
  @Get()
  async list(@CurrentTenant() tenantId: string): Promise<FeedMetalsResponse> {
    const currency = await this.currencyOf(tenantId);
    const metals = await this.snapshots.knownMetals(new Date(Date.now() - FEED_METAL_WINDOW_DAYS * DAY_MS));
    const data: FeedMetalsResponse['data'] = [];
    for (const metal of metals) {
      const latest = await this.snapshots.latest(metal, currency);
      data.push({
        metal,
        name: metalName(metal),
        price_per_gram: latest?.pricePerGram.toFixed() ?? null,
        currency: latest?.currency ?? null,
        as_of: latest?.fetchedAt.toISOString() ?? null,
      });
    }
    return { data };
  }

  @ApiDoc({
    summary: "One metal's price per gram for each day of a date range, in the workspace currency.",
    description:
      'Both `from` and `to` are included, up to a year. Each point is the last snapshot of that UTC day; ' +
      'days without a snapshot have no point. A metal the feed does not know is a 404.',
    query: historyQuerySchema,
    response: feedMetalHistoryResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('catalog.read')
  @Get(':metal/history')
  async history(
    @CurrentTenant() tenantId: string,
    @Param('metal', new ZodValidationPipe(metalSchema)) metal: string,
    @Query(new ZodValidationPipe(historyQuerySchema)) query: z.infer<typeof historyQuerySchema>,
  ): Promise<FeedMetalHistoryResponse> {
    const known = await this.snapshots.knownMetals(new Date(Date.now() - FEED_METAL_WINDOW_DAYS * DAY_MS));
    if (!known.includes(metal)) throw new NotFoundException('The price feed does not know this metal');
    const currency = await this.currencyOf(tenantId);
    const rows = await this.snapshots.dailyHistory(
      metal,
      currency,
      new Date(`${query.from}T00:00:00Z`),
      new Date(`${addDays(query.to, 1)}T00:00:00Z`),
    );
    return { metal, currency, points: rows.map((row) => ({ day: row.day, price_per_gram: row.pricePerGram.toFixed() })) };
  }

  private async currencyOf(tenantId: string): Promise<string> {
    return this.prisma.inTenant(
      tenantId,
      async (tx) =>
        (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { defaultCurrency: true } })).defaultCurrency,
    );
  }
}
