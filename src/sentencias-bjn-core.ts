/**
 * sentencias-bjn-core.ts
 * ──────────────────────────────────────────────────────────
 * Lógica PURA del scraper de jurisprudencia: particionado por
 * periodo (año*100+mes), reanudación y circuit breaker. Sin IO
 * y — esto es lo importante — SIN importar `db`.
 *
 * Vive separado de sentencias-bjn.ts por la misma razón que
 * bjn-parser.ts se separó de él y sentencias-core.ts de
 * normalizar-sentencias.ts: `db.ts` LANZA al cargarse si no hay
 * DATABASE_URL, así que cualquier test unitario que importe un
 * módulo con IO se cae entero en un entorno sin base — que es
 * exactamente lo que pasa en CI. En local el .env lo tapa y el
 * problema no se ve.
 * ──────────────────────────────────────────────────────────
 */

/** La BJN carga sentencias desde ~2002; meses anteriores dan 0 y son baratos. */
export const AÑO_INICIO = 1985;

/**
 * Circuit breaker: si algo SISTEMÁTICO se rompe (cambia un j_id del form
 * JSF, cambia el manejo de sesión, la BJN empieza a bloquear) todos los
 * meses fallan en cadena — sin este corte, el backfill se pasaría ~1.5h
 * golpeando infraestructura estatal para terminar con el corpus entero
 * marcado en error. 5 meses consecutivos es margen de sobra para un
 * bache real (mes raro, hueco de red puntual) sin tapar un fallo real.
 */
export const MAX_MESES_ERROR_CONSECUTIVOS = 5;

/** año*100+mes → clave de partición en scraper_estado.año (INTEGER). */
export function periodoDe(anio: number, mes: number): number {
  return anio * 100 + mes;
}

export function ultimoDiaDelMes(anio: number, mes: number): number {
  return new Date(anio, mes, 0).getDate();
}

/**
 * El periodo actual y el anterior nunca se saltean aunque estén
 * 'completado': el Depto. de Jurisprudencia carga sentencias con
 * semanas de retraso, así que los meses recientes siguen creciendo.
 */
export function debeSaltearPeriodo(
  periodo: number,
  periodoActual: number,
  periodoAnterior: number,
  completados: Set<number>
): boolean {
  if (!completados.has(periodo)) return false;
  if (periodo === periodoActual || periodo === periodoAnterior) return false;
  return true;
}

/**
 * Circuit breaker del backfill: true si hay que ABORTAR el loop de meses
 * porque se acumularon demasiados meses seguidos en error (ver comentario
 * de MAX_MESES_ERROR_CONSECUTIVOS). Un solo mes en error es normal y se
 * reintenta solo en la próxima corrida; una RACHA es la señal de que algo
 * sistemático se rompió y seguir insistiendo solo maltrata la BJN.
 */
export function debeAbortarPorErrores(erroresConsecutivos: number, max: number): boolean {
  return erroresConsecutivos >= max;
}
