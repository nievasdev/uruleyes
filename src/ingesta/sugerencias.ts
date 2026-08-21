/**
 * sugerencias.ts
 * ──────────────────────────────────────────────────────────
 * Job de minería de sugerencias de reformulación (`--sugerencias`). Lee el
 * log de búsquedas y los eventos de navegación, reconstruye sesiones con el
 * núcleo puro de sugerencias-core.ts, y propone en `sugerencias_query` los
 * pares (query mal expresada → query bien expresada) que escribieron usuarios
 * reales.
 *
 * Corre OFFLINE, en la ingesta, como todo lo que huele a IA en este proyecto
 * (principio 2 de docs/decisiones-busqueda.md). En query-time solo se lee el
 * mapa en memoria que arma sugerencias-db.ts.
 *
 * TODA candidata nace 'pendiente': nada llega a producción sin que un humano
 * (o Claude vía la skill revisar-sugerencias) la apruebe. Ver el CHECK de
 * `estado` y el comentario de la tabla en migrations.ts.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "../comun/db";
import { tieneIdentificador } from "../api/buscar/interpretar";
import {
  agruparPares,
  extraerFallidas,
  extraerPares,
  sesionizar,
  DWELL_ANCLA_MS,
  type FilaLog,
  type Par,
  type PropuestaFallida,
} from "./sugerencias-core";

/** Ventana de log que se mina. Un año cubre todo el historial hoy. */
const DIAS_VENTANA = parseInt(process.env.SUGERENCIAS_DIAS ?? "365", 10);

/** Tope de filas de log que se traen a memoria de una corrida (ver cargarSesiones). */
const MAX_FILAS_LOG = parseInt(process.env.SUGERENCIAS_MAX_FILAS ?? "200000", 10);

/**
 * Personas distintas mínimas para proponer un par.
 *
 * MEDIDO (2026-08-15, réplica de prod, 25 días — 2.534 búsquedas, 657
 * personas): 740 sesiones → 13 pares (ya con el filtro de solape de
 * sugerencias-core.ts) → **0 con >= 2 personas**. O sea que con el default de
 * 2 este job NO PROPONE NADA con el volumen de tráfico actual.
 *
 * Se deja en 2 igual, como techo de seguridad para cuando el tráfico crezca.
 * La vía realista HOY es `--min-personas=1 --dry-run` y curar a mano desde el
 * panel: con el filtro de solape esas 13 candidatas son 12 reformulaciones
 * buenas y 1 mala ("despido indirecto" → "despido", que ensancha en vez de
 * precisar — el caso que el filtro no puede ver y el moderador sí).
 *
 * Antes del filtro de solape eran 47 pares con ~6-8 útiles: casi todo eran
 * saltos de tema dentro de la misma sesión ("Nocturnidad" → "Licencia anual").
 */
const MIN_PERSONAS = parseInt(process.env.SUGERENCIAS_MIN_PERSONAS ?? "2", 10);

/**
 * Lo que la corrida le pasa a la etapa siguiente. Los conteos (sesiones,
 * pares, insertadas…) NO van acá: se imprimen y se terminan ahí, y devolverlos
 * era una API que nadie leía.
 */
export interface ResultadoSugerencias {
  /** Queries fallidas sin par real: el material de --sugerencias-llm. */
  fallidas: PropuestaFallida[];
  /** Pares crudos: los ejemplos few-shot que consume --sugerencias-llm. */
  ejemplos: Par[];
}

/** Clave de ancla: una persona ancló en los resultados de esta query. */
function claveAncla(ipHash: string, qNormalizada: string): string {
  // Separador simple: ip_hash es un sha256 en hex (largo fijo, sin espacios),
  // así que no puede colisionar con los espacios de q_normalizada.
  return `${ipHash} ${qNormalizada}`;
}

/** Carga el log y los eventos, y arma las sesiones + el predicado de ancla. */
async function cargarSesiones(dias: number) {
  // Tope duro: esto entra entero a memoria. Hoy la ventana de un año son
  // ~2.500 filas y sobra, pero el log solo crece y sin guarda un día este job
  // se come la RAM del server (4 cores / 15 GB compartidos con Postgres y la
  // API). Se traen las MÁS RECIENTES: si hay que recortar, lo viejo es lo
  // prescindible. El orden final lo pone sesionizar(), que ordena por ip y ts.
  const { rows: filas } = await pool.query<{
    ip_hash: string;
    q: string;
    q_normalizada: string;
    ts: Date;
    total: number | null;
  }>(
    `SELECT ip_hash, q, q_normalizada, ts, total
       FROM busquedas_log
      WHERE ts >= now() - ($1 || ' days')::interval
      ORDER BY ts DESC
      LIMIT $2`,
    [String(dias), MAX_FILAS_LOG]
  );
  if (filas.length === MAX_FILAS_LOG) {
    console.warn(
      `⚠ Se alcanzó el tope de ${MAX_FILAS_LOG} filas de busquedas_log: la minería está viendo ` +
        `solo las más recientes. Acotá con --dias=N o subí SUGERENCIAS_MAX_FILAS.`
    );
  }

  const { rows: eventos } = await pool.query<{ ip_hash: string; q_normalizada: string }>(
    `SELECT DISTINCT ip_hash, q_normalizada
       FROM eventos_navegacion
      WHERE ts >= now() - ($1 || ' days')::interval
        AND (tipo = 'click' OR (tipo = 'dwell' AND dwell_ms >= $2))`,
    [String(dias), DWELL_ANCLA_MS]
  );

  const anclas = new Set(eventos.map(e => claveAncla(e.ip_hash, e.q_normalizada)));
  // Filtro ANTES de sesionizar: una fila con identificador (ley/artículo/decreto)
  // guardaría su propuesta bajo la clave de la consulta SIN identificador (la
  // extracción de q_normalizada saca el número), que es una consulta más amplia
  // y ajena a la que la originó — "Código Civil (Art 1324)" caería bajo la
  // clave de "codigo civil" y le dispararía a cualquiera que buscara eso. Un
  // solo filtro acá cubre tanto pares reales como fallidas (--sugerencias-llm).
  const log: FilaLog[] = filas
    .filter(f => !tieneIdentificador(f.q))
    .map(f => ({
      ipHash: f.ip_hash,
      q: f.q,
      qNormalizada: f.q_normalizada,
      ts: f.ts.getTime(),
      total: f.total,
    }));

  return {
    sesiones: sesionizar(log),
    tieneAncla: (ipHash: string, qNormalizada: string) => anclas.has(claveAncla(ipHash, qNormalizada)),
  };
}

/**
 * Propone una candidata. Devuelve qué pasó, para el reporte.
 *
 * El ON CONFLICT solo pisa filas 'pendiente': una fila 'rechazada' es una
 * lápida (alguien ya decidió que esa sugerencia no va, y la minería no puede
 * revivirla en la próxima corrida) y una 'aprobada' está en producción, así
 * que tampoco se toca sin pasar por el panel.
 */
export async function proponerSugerencia(propuesta: {
  qNormalizada: string;
  qEjemplo: string;
  sugerencia: string;
  origen: "par_real" | "llm" | "manual";
  personas: number;
  evidencia: unknown;
}): Promise<"insertada" | "actualizada" | "omitida"> {
  const { rows } = await pool.query<{ estado: string; insertada: boolean }>(
    `INSERT INTO sugerencias_query (q_normalizada, q_ejemplo, sugerencia, origen, personas, evidencia)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (q_normalizada) DO UPDATE
        SET sugerencia = EXCLUDED.sugerencia,
            q_ejemplo  = EXCLUDED.q_ejemplo,
            origen     = EXCLUDED.origen,
            personas   = EXCLUDED.personas,
            evidencia  = EXCLUDED.evidencia,
            actualizado = now()
      WHERE sugerencias_query.estado = 'pendiente'
     RETURNING estado, (xmax = 0) AS insertada`,
    [
      propuesta.qNormalizada,
      propuesta.qEjemplo,
      propuesta.sugerencia,
      propuesta.origen,
      propuesta.personas,
      JSON.stringify(propuesta.evidencia),
    ]
  );
  // Sin filas devueltas: el WHERE del DO UPDATE no se cumplió, o sea que la
  // fila existía ya aprobada o rechazada. Se respeta la decisión humana.
  if (rows.length === 0) return "omitida";
  return rows[0].insertada ? "insertada" : "actualizada";
}

export async function minarSugerencias(opts: {
  dias?: number;
  minPersonas?: number;
  dryRun?: boolean;
} = {}): Promise<ResultadoSugerencias> {
  const dias = opts.dias ?? DIAS_VENTANA;
  const minPersonas = opts.minPersonas ?? MIN_PERSONAS;

  const { sesiones, tieneAncla } = await cargarSesiones(dias);
  const pares = extraerPares(sesiones, tieneAncla);
  const agrupadas = agruparPares(pares);
  const propuestas = agrupadas.filter(p => p.personas >= minPersonas);

  // Las que ya tienen par humano se excluyen del material del LLM aunque el
  // umbral de personas las haya filtrado: si una persona real ya escribió la
  // reformulación, no tiene sentido que el modelo invente otra para la misma
  // query — esa evidencia es mejor que cualquier cosa que genere. Por eso el
  // Set sale de `agrupadas` y NO de `propuestas` (con el umbral por defecto
  // `propuestas` está vacío, y el LLM terminaba pisando justo esos casos).
  const resueltas = new Set(agrupadas.map(p => p.qMalNormalizada));
  const fallidas = extraerFallidas(sesiones, tieneAncla, resueltas);

  console.log(
    `🔎 Minería de sugerencias: ${sesiones.length} sesiones, ${pares.length} pares crudos, ` +
      `${agrupadas.length} agrupados, ${propuestas.length} con >= ${minPersonas} personas.`
  );

  // Cuando el umbral se lleva puesto TODO, decirlo: si no, el "0 propuestas"
  // se lee como "no hay material" y no como "hay material que el umbral
  // filtró". Con el tráfico actual este es el caso normal, no el raro (ver el
  // comentario de MIN_PERSONAS).
  if (propuestas.length === 0 && agrupadas.length > 0 && minPersonas > 1) {
    const conUmbral1 = agrupadas.length;
    console.log(
      `   ⚠ El umbral de ${minPersonas} personas filtró las ${conUmbral1} candidatas. ` +
        `Con --min-personas=1 pasarían ${conUmbral1} (revisalas con --dry-run antes de escribirlas).`
    );
  }

  let insertadas = 0;
  let actualizadas = 0;
  let omitidas = 0;

  if (opts.dryRun) {
    for (const p of propuestas) {
      console.log(`   [dry-run] "${p.qEjemplo}" → "${p.sugerencia}" (${p.personas} personas)`);
    }
  } else {
    for (const p of propuestas) {
      const resultado = await proponerSugerencia({
        qNormalizada: p.qMalNormalizada,
        qEjemplo: p.qEjemplo,
        sugerencia: p.sugerencia,
        origen: "par_real",
        personas: p.personas,
        evidencia: {
          senal: "par_real",
          veces: p.veces,
          personas: p.personas,
          totalMal: p.totalMal,
          totalBien: p.totalBien,
        },
      });
      if (resultado === "insertada") insertadas++;
      else if (resultado === "actualizada") actualizadas++;
      else omitidas++;
    }
    console.log(
      `✅ ${insertadas} nuevas, ${actualizadas} actualizadas, ${omitidas} respetadas ` +
        `(ya aprobadas o rechazadas a mano).`
    );
  }

  if (fallidas.length > 0) {
    // El número que importa es el de 0 resultados, NO el total: "sin ancla"
    // incluye a todo el que resolvió su duda leyendo el fragmento sin
    // clickear, que desde el fragmento por artículo es muchísima gente. Se
    // informa primero lo confiable para que nadie lea el total como
    // "1021 fracasos".
    const duras = fallidas.filter(f => f.sinResultados > 0).length;
    console.log(
      `📋 ${duras} queries fallaron sin resultados (material confiable para --sugerencias-llm). ` +
        `Otras ${fallidas.length - duras} no anclaron pero SÍ trajeron resultados: señal ruidosa ` +
        `(mucha gente resuelve leyendo el fragmento y no clickea) — solo con --incluir-sin-ancla.`
    );
  }

  return { fallidas, ejemplos: pares };
}

/** Las candidatas que todavía no miró nadie, con su evidencia. Para --revisar. */
export async function listarPendientes(limite = 50): Promise<FilaSugerencia[]> {
  const { rows } = await pool.query<FilaSugerencia>(
    `SELECT id, q_normalizada, q_ejemplo, sugerencia, origen, estado, personas, evidencia, primera_vez
       FROM sugerencias_query
      WHERE estado = 'pendiente'
      ORDER BY personas DESC, primera_vez ASC
      LIMIT $1`,
    [limite]
  );
  return rows;
}

/** Cuántas sugerencias están en producción ahora mismo. */
export async function contarAprobadas(): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM sugerencias_query WHERE estado = 'aprobada'`
  );
  return parseInt(rows[0]?.n ?? "0", 10);
}

export interface FilaSugerencia {
  id: string;
  q_normalizada: string;
  q_ejemplo: string;
  sugerencia: string;
  origen: string;
  estado: string;
  personas: number;
  evidencia: unknown;
  primera_vez: Date;
}
