/**
 * The ruling filters every ruling endpoint shares (`/api/sentencias`, `/api/buscar/sentencias`):
 * reading `sede`, `importancia` and `tipo` from the query string, and the SQL conditions they
 * become. Reading never answers: an invalid value comes back as an error for the handler to send.
 */

const IMPORTANCE_LEVELS = ["ALTA", "MEDIA", "BAJA"];
const RULING_TYPES = ["DEFINITIVA", "INTERLOCUTORIA"];
const INVALID = Symbol("invalid");

/** SQL conditions over `sentencias s`, with their values numbered in order ($1, $2, …). */
export interface RulingFilter {
  clauses: string[];
  params: unknown[];
}

interface InvalidFilter {
  error: string;
}

/** A condition `<test> $n`, where `$n` is its value. */
export interface Condition {
  test: string;
  value: unknown;
}

const NO_FILTER: RulingFilter = { clauses: [], params: [] };

/**
 * `sede` matches court names that contain it, in any case (they are long and nobody types them
 * whole); `importancia` and `tipo` are closed lists, in any case.
 */
export function parseRulingFilters(query: Record<string, unknown>): RulingFilter | InvalidFilter {
  const importance = parseChoice(query.importancia, IMPORTANCE_LEVELS);
  if (importance === INVALID) return invalidChoice("importancia", IMPORTANCE_LEVELS);
  const type = parseChoice(query.tipo, RULING_TYPES);
  if (type === INVALID) return invalidChoice("tipo", RULING_TYPES);
  return withConditions(NO_FILTER, [
    ...optionalCondition("s.sede ILIKE", courtPattern(query.sede)),
    ...optionalCondition("s.importancia =", importance),
    ...optionalCondition("s.tipo =", type),
  ]);
}

/** A copy of the filter with the conditions added after the ones it has. */
export function withConditions(filter: RulingFilter, conditions: Condition[]): RulingFilter {
  const clauses = [...filter.clauses];
  const params = [...filter.params];
  for (const { test, value } of conditions) {
    params.push(value);
    clauses.push(`${test} $${params.length}`);
  }
  return { clauses, params };
}

/** The filter as a WHERE, or nothing when it has no conditions. */
export function toWhere({ clauses }: RulingFilter): string {
  return clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
}

function parseChoice(raw: unknown, choices: string[]): string | undefined | typeof INVALID {
  if (raw === undefined) return undefined;
  const choice = String(raw).toUpperCase();
  return choices.includes(choice) ? choice : INVALID;
}

function invalidChoice(parameter: string, choices: string[]): InvalidFilter {
  return { error: `Parámetro ${parameter} inválido (usar: ${choices.join("|")})` };
}

/** ILIKE wildcards typed by the user are taken literally. */
function courtPattern(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  return `%${String(raw).replace(/[%_]/g, "\\$&")}%`;
}

function optionalCondition(test: string, value: unknown): Condition[] {
  return value === undefined ? [] : [{ test, value }];
}
