import { BadRequestException } from '@nestjs/common';
import type { SnapshotsService } from './price-feed/snapshots.service';

/** A metal is "known" to the feed when it has a snapshot this recent. */
export const FEED_METAL_WINDOW_DAYS = 30;

/**
 * Throws 400 `feed_metal_unknown` at `feed_metal` unless the feed knows the metal. Skipped when the
 * feed has never stored a snapshot (a fresh install), so a workspace can be set up before the first fetch.
 */
export async function assertFeedMetalKnown(snapshots: SnapshotsService, metal: string): Promise<void> {
  if (!(await feedMetalKnown(snapshots, metal))) throw feedMetalUnknown(metal);
}

/**
 * Whether `metal` may be picked: true when the feed knows it, or when the feed has never stored a snapshot.
 * Snapshots are platform data, read outside any tenant transaction, so callers ask before opening one.
 */
export async function feedMetalKnown(snapshots: SnapshotsService, metal: string): Promise<boolean> {
  if (!(await snapshots.anySnapshot())) return true;
  const known = await snapshots.knownMetals(new Date(Date.now() - FEED_METAL_WINDOW_DAYS * 24 * 60 * 60 * 1000));
  return known.includes(metal);
}

/** The 400 `feed_metal_unknown` at `feed_metal`. */
export function feedMetalUnknown(metal: string): BadRequestException {
  const message = `The price feed does not know ${metal}`;
  return new BadRequestException({
    code: 'feed_metal_unknown',
    message,
    errors: [{ path: 'feed_metal', code: 'feed_metal_unknown', message }],
  });
}
