/**
 * destacados-db.ts
 * ──────────────────────────────────────────────────────────
 * La norma DESTACADA de una consulta: la respuesta curada a mano que
 * /api/buscar/leyes devuelve aparte de la lista, para que el frontend la
 * muestre arriba y marcada.
 *
 * Es la tercera palanca de curación del ranking, y la única que fija una
 * POSICIÓN en vez de mover un score:
 *
 *   · alias_leyes        → un apodo exacto ("luc") identifica una norma.
 *   · feedback_relevancia → los votos moderados EMPUJAN el score de una norma.
 *   · destacados          → un humano decide cuál es LA norma de esa consulta.
 *
 * Existe porque hay consultas que ninguna reformulación salva: cuando la
 * norma central no repite el término en el título (peso A del tsvector) y
 * cientos de normas sectoriales sí lo repiten, queda sepultada haga lo que
 * haga el usuario. El caso que lo originó: "recibo de sueldo" → decreto
 * 278/2017 (Planilla de Trabajo Unificada), cuyo art. 19 obliga a entregar
 * el recibo, y que no aparecía en ninguna página de resultados.
 *
 * ── El disparo es semántico a propósito ──────────────────
 * `sugerencias_query` dispara solo por clave normalizada exacta, y eso lo
 * volvió casi inútil: "recibo de sueldo" y "no me entregan recibos" son
 * claves distintas, así que había que curar cada fraseo a mano. Acá la
 * cascada es exacto → coseno sobre `q_embedding` (>= UMBRAL_SIM_DESTACADO),
 * el mismo patrón que ya usa el boost de feedback: una paráfrasis cae en el
 * mismo destacado sin curar nada nuevo.
 *
 * Degradación: sin pgvector (o sin embedding calculado) el destacado sigue
 * andando por match exacto. Cualquier error se atrapa y devuelve null — un
 * destacado roto NUNCA puede tumbar una búsqueda.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "./db";
import { toVectorLiteral as vectorALiteral } from "./embeddings/embedding-model";

/**
 * Piso de similitud coseno para que una consulta caiga en un destacado por
 * paráfrasis. Mismo valor que UMBRAL_SIM_FEEDBACK y por la misma razón: la
 * vía semántica solo entra cuando NO hubo match exacto, así que necesita más
 * certeza que la búsqueda semántica común (0.85).
 *
 * Acá el piso alto pesa todavía más que en el feedback: un feedback flojo
 * mueve un score y se disimula entre los resultados, mientras que un
 * destacado equivocado ocupa el lugar más visible de la página con el
 * aspecto de una respuesta curada. Ante la duda, no destacar.
 *
 * El valor NO es heredado a ojo: medido sobre la réplica de producción con
 * el ancla "recibo de sueldo" (coseno entre claves normalizadas), las cuatro
 * paráfrasis útiles caen entre 0.9208 y 0.9547, y los controles que no deben
 * disparar (otra rama del derecho) entre 0.8350 y 0.8678. 0.92 corta justo
 * ahí, con ~0.05 de margen contra el falso positivo más cercano.
 *
 * Lo que ese margen dice del modelo: el piso de ruido es alto (dos consultas
 * SIN relación ya dan 0.83), así que bajar el umbral no es gratis — a 0.89
 * entraría "comprobante de pago de salario" (0.8942), pero el margen contra
 * "despido indirecto" (0.8678) queda en 0.03 y cualquier consulta larga
 * empieza a pescar destacados ajenos. Esos casos se cubren mejor cargando la
 * clave a mano desde el panel (cuesta un clic) que aflojando el umbral para
 * todos. Perilla por env para poder medir sin recompilar, igual que las
 * BUSCAR_UMBRAL_* de server.ts.
 */
const UMBRAL_ENV = Number(process.env.BUSCAR_UMBRAL_SIM_DESTACADO);
export const UMBRAL_SIM_DESTACADO = Number.isFinite(UMBRAL_ENV) ? UMBRAL_ENV : 0.92;

/** Una fila de `destacados` en lo que le importa a query-time. */
export interface DestacadoElegido {
  fuenteId: string;
  /** Nota interna del curador (por qué esta norma). Puede viajar al cliente. */
  nota: string | null;
  /** Cómo se disparó: útil para depurar por qué una consulta trajo esto. */
  via: "exacto" | "semantico";
}

/**
 * ¿Hay al menos un destacado activo? Cacheado 60s (mismo criterio que
 * haySemantica en server.ts).
 *
 * No es una micro-optimización: sin este corte, CADA búsqueda pagaría una
 * consulta exacta y, al no encontrar nada, una consulta vectorial contra un
 * índice HNSW vacío. Con la tabla vacía —el estado normal hasta que alguien
 * cure el primer destacado— la feature tiene que costar cero.
 */
let hayCache: { valor: boolean; hasta: number } = { valor: false, hasta: 0 };

export async function hayDestacados(): Promise<boolean> {
  if (Date.now() < hayCache.hasta) return hayCache.valor;
  let valor = false;
  try {
    valor = (await pool.query("SELECT 1 FROM destacados WHERE activo LIMIT 1")).rows.length > 0;
  } catch {
    valor = false;
  }
  hayCache = { valor, hasta: Date.now() + 60_000 };
  return valor;
}

/**
 * Invalida el cache de hayDestacados(). La llaman las mutaciones admin para
 * que el primer destacado cargado se vea en la búsqueda siguiente y no hasta
 * 60s después (el panel refetchea y el moderador esperaría verlo ya).
 */
export function invalidarCacheDestacados(): void {
  hayCache = { valor: false, hasta: 0 };
}

/**
 * Destacado para esta consulta, o null. Cascada exacto → semántico, igual
 * que buscarFactoresAprobados (server.ts).
 *
 * @param qNormalizada  clave de la consulta (normalizarParaFeedback). Vacía
 *                      = consulta sin texto conceptual (solo identificador o
 *                      filtros): esas nunca reciben destacado, mismo criterio
 *                      que las sugerencias.
 * @param usarSemantica si la rama semántica está operativa para esta búsqueda.
 * @param obtenerVec    devuelve (memoizado por el handler) el embedding de la
 *                      consulta. Solo se invoca si hace falta la vía semántica.
 */
export async function buscarDestacado(
  qNormalizada: string,
  usarSemantica: boolean,
  obtenerVec: () => Promise<number[]>
): Promise<DestacadoElegido | null> {
  if (!qNormalizada) return null;
  try {
    if (!(await hayDestacados())) return null;

    const exacto = await pool.query<{ fuente_id: string; nota: string | null }>(
      `SELECT fuente_id, nota FROM destacados WHERE activo AND q_normalizada = $1`,
      [qNormalizada]
    );
    if (exacto.rows.length > 0) {
      return { fuenteId: exacto.rows[0].fuente_id, nota: exacto.rows[0].nota, via: "exacto" };
    }

    if (!usarSemantica) return null;
    const vec = await obtenerVec();
    const sem = await pool.query<{ fuente_id: string; nota: string | null }>(
      `SELECT fuente_id, nota FROM destacados
       WHERE activo AND q_embedding IS NOT NULL
         AND 1 - (q_embedding <=> $1::vector) >= $2
       ORDER BY q_embedding <=> $1::vector
       LIMIT 1`,
      [vectorALiteral(vec), UMBRAL_SIM_DESTACADO]
    );
    if (sem.rows.length === 0) return null;
    return { fuenteId: sem.rows[0].fuente_id, nota: sem.rows[0].nota, via: "semantico" };
  } catch (e) {
    // Mismo criterio que el boost de feedback: la búsqueda sigue sin destacado.
    console.warn(`⚠ Destacado omitido: ${(e as Error).message}`);
    return null;
  }
}
