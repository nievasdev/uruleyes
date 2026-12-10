/**
 * Public pagination: reading `page` and `pageSize` from the query string, and the envelope every
 * paginated endpoint answers with. The admin API has its own defaults (see admin.ts).
 */

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export interface PageRequest {
  page: number;
  pageSize: number;
}

/**
 * `page` from 1 (anything else is 1), `pageSize` between 1 and 100 (default 20). Both are read as
 * integer prefixes. A `pageSize` of 0 or not a number falls back to 20; a negative one becomes 1.
 */
export function parsePagination(query: Record<string, unknown>): PageRequest {
  const page = Math.max(1, integerOr(query.page, 1));
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, integerOr(query.pageSize, DEFAULT_PAGE_SIZE)));
  return { page, pageSize };
}

/** The integer prefix of a query value, or the fallback when it is missing, zero or not a number. */
function integerOr(raw: unknown, fallback: number): number {
  return Number.parseInt(String(raw), 10) || fallback;
}

export interface Paginated<T> extends PageRequest {
  data: T[];
  total: number;
  totalPages: number;
}

/** `totalPages` is never 0: an empty result is one empty page. */
export function paginated<T>({ data, total, page, pageSize }: PageRequest & { data: T[]; total: number }): Paginated<T> {
  return { data, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}
