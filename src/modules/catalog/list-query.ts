import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor, encodeCursor } from '../../common/pagination/cursor';
import type { CursorPayload } from '../../common/pagination/cursor';
import type { Page } from '../../common/pagination/page';

// Search and sort on the catalog lists (Catalog gaps spec, "Lists"). Newest first keeps the id-only
// cursor; by name, the cursor carries the sort and the last row's name.

export const LIST_SORTS = ['name', '-created'] as const;
export type ListSort = (typeof LIST_SORTS)[number];

/** `?q=`: part of a name, in any case. */
export const searchQuerySchema = z.string().trim().min(1).max(100);

/** `?q=` and `?sort=` of a catalog list. */
export const searchAndSortQuerySchema = z.object({
  q: searchQuerySchema.optional(),
  sort: z.enum(LIST_SORTS).default('-created'),
});

/** The sort picked from the enum; never built from input. */
export function listOrderBy(sort: ListSort): ({ name: 'asc' } | { id: 'asc' | 'desc' })[] {
  return sort === 'name' ? [{ name: 'asc' }, { id: 'asc' }] : [{ id: 'desc' }];
}

/** Where a page starts: after the cursor's row, in the sort's order. */
export function listPageWhere(
  sort: ListSort,
  after: CursorPayload | undefined,
): { id: { lt: string } } | { OR: ({ name: { gt: string } } | { name: string; id: { gt: string } })[] } | Record<string, never> {
  if (!after) return {};
  if (sort === '-created') return { id: { lt: after.id } };
  const key = after.key as string;
  return { OR: [{ name: { gt: key } }, { name: key, id: { gt: after.id } }] };
}

/** The cursor for `sort`, refused (400) when made for another sort. */
export function listCursor(sort: ListSort, cursor: string | undefined, secret: string): CursorPayload | undefined {
  if (!cursor) return undefined;
  const after = decodeCursor(cursor, secret);
  const fits = sort === 'name' ? after.sort === 'name' && after.key !== undefined : after.sort === undefined && after.key === undefined;
  if (!fits) throw new BadRequestException('Invalid cursor');
  return after;
}

/** A page of the `limit + 1` rows fetched, with the cursor for `sort`. */
export function listPage<T extends { id: string; name: string }>(rows: T[], limit: number, sort: ListSort, secret: string): Page<T> {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  const payload: CursorPayload | null = !last ? null : sort === 'name' ? { id: last.id, sort, key: last.name } : { id: last.id };
  return { data, next_cursor: rows.length > limit && payload ? encodeCursor(payload, secret) : null };
}

/** Case-insensitive part-of-name match. */
export const nameContains = (q: string | undefined): { name?: { contains: string; mode: 'insensitive' } } =>
  q === undefined ? {} : { name: { contains: q, mode: 'insensitive' } };
