/**
 * The dedup key of a raw row from Parliament's law listing. It is the only thing derived from the
 * data before storing it as received.
 */

/** A row exactly as an external source sent it. */
export type RawPayload = Record<string, unknown>;

/** `parlamento-ley-<N>` from `Numero_de_Ley` (a string, trimmed, or a number), or null without one. */
export function parliamentSourceId(payload: RawPayload): string | null {
  const lawNumber = normalizedLawNumber(payload["Numero_de_Ley"]);
  return lawNumber === null ? null : `parlamento-ley-${lawNumber}`;
}

function normalizedLawNumber(raw: unknown): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  if (typeof raw === "number" && !Number.isNaN(raw)) return String(raw);
  return null;
}
