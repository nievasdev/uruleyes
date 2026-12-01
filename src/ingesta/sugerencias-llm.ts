/**
 * sugerencias-llm.ts
 * ──────────────────────────────────────────────────────────
 * Capa generativa de la minería (`--sugerencias-llm`): para las queries que
 * fracasaron y que NADIE reformuló con éxito (o sea, las que la minería de
 * pares reales no puede resolver), le pide a un modelo local vía Ollama que
 * las reescriba en el vocabulario de la legislación uruguaya.
 *
 * Tres cosas la hacen aceptable dentro de las decisiones del proyecto:
 *
 * 1. **Offline, en la ingesta.** Nunca en query-time (principio 2). Lo que
 *    llega al buscador es una fila de tabla, no una inferencia.
 * 2. **Few-shot con pares REALES.** Los ejemplos del prompt no los inventamos:
 *    salen de reformulaciones que hicieron usuarios de verdad
 *    (sugerencias-core.ts). Un qwen genérico no sabe que en Uruguay "echar a
 *    un empleado" desemboca en "notoria mala conducta"; con los pares del log,
 *    sí.
 * 3. **Doble validación antes de proponer.** El filtro duro puro
 *    (`validarCandidata`, sin números — ver el porqué allá) y después la
 *    prueba empírica: se corre la búsqueda de verdad y si la reescritura no
 *    trae resultados, se descarta. Una alucinación que además no machea nada
 *    muere acá sin que nadie la vea.
 *
 * Y aun pasando las tres, la candidata entra 'pendiente'. Nada generado por
 * un modelo llega a producción sin revisión humana.
 * ──────────────────────────────────────────────────────────
 */
import { pool } from "../comun/db";
import { interpretarQuery, normalizarParaFeedback } from "../api/buscar/interpretar";
import { sleep as dormir } from "../comun/http";
import { proponerSugerencia } from "./sugerencias";
import {
  validarCandidata,
  type MotivoDescarte,
  type Par,
  type PropuestaFallida,
} from "./sugerencias-core";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
/**
 * Mismo modelo que los resúmenes: ya está bajado en el server y los resúmenes
 * están apagados, así que no compite con nada. Al ser un job batch el tamaño
 * casi no importa — se puede bajar a qwen2.5:1.5b con esta env si se quiere
 * medir la diferencia.
 */
const OLLAMA_MODEL = process.env.SUGERENCIAS_OLLAMA_MODEL ?? "qwen2.5:7b";
const OLLAMA_TIMEOUT_MS = parseInt(process.env.SUGERENCIAS_OLLAMA_TIMEOUT_MS ?? "120000", 10);
const MAX_REINTENTOS = 3;
const BACKOFF_BASE_MS = 2_000;

/** Cuántos pares reales van como ejemplos en el prompt. */
const MAX_EJEMPLOS = 20;

/** Cuántas reescrituras pide por query (se prueba una por una y gana la primera que valida). */
const MAX_CANDIDATAS = 3;

function construirPrompt(query: string, ejemplos: Par[]): string {
  const muestras = ejemplos
    .slice(0, MAX_EJEMPLOS)
    .map(p => `- "${p.qMal}" → "${p.qBien}"`)
    .join("\n");

  return [
    "Sos un asistente de un buscador de legislación uruguaya. Tu única tarea es",
    "reescribir la consulta de un usuario usando el vocabulario con el que están",
    "redactadas las normas, para que el buscador la encuentre.",
    "",
    "Reglas estrictas:",
    "- Devolvés SOLO consultas de búsqueda, nunca explicaciones ni respuestas jurídicas.",
    "- NUNCA incluyas números (ni de ley, ni de artículo, ni de decreto, ni años).",
    "- Máximo 8 palabras por consulta.",
    "- Si no se te ocurre una reformulación mejor que la original, devolvé una lista vacía.",
    "",
    muestras
      ? `Ejemplos reales de cómo los propios usuarios reformularon su búsqueda:\n${muestras}`
      : "",
    "",
    `Consulta a reescribir: "${query}"`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Pide reescrituras a Ollama. Devuelve [] si el modelo no propone nada. */
export async function pedirReescrituras(query: string, ejemplos: Par[]): Promise<string[]> {
  const body: Record<string, unknown> = {
    model: OLLAMA_MODEL,
    stream: false,
    messages: [{ role: "user", content: construirPrompt(query, ejemplos) }],
    format: {
      type: "object",
      properties: {
        consultas: { type: "array", items: { type: "string" }, maxItems: MAX_CANDIDATAS },
      },
      required: ["consultas"],
    },
    options: { temperature: 0.3 },
    keep_alive: "30m",
  };
  if (OLLAMA_MODEL.startsWith("qwen3")) body.think = false;

  let ultimoError: unknown = null;
  for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), OLLAMA_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(`${OLLAMA_URL}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(t);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const json = (await res.json()) as { message?: { content?: string } };
      const raw = json.message?.content;
      if (!raw) throw new Error("Respuesta de Ollama sin contenido");
      const parsed = JSON.parse(raw) as { consultas?: unknown };
      if (!Array.isArray(parsed.consultas)) return [];
      return parsed.consultas.filter((c): c is string => typeof c === "string").slice(0, MAX_CANDIDATAS);
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) await dormir(BACKOFF_BASE_MS * Math.pow(2, intento - 1));
    }
  }
  throw new Error(`Ollama falló tras ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}

/**
 * ¿Esta reescritura trae resultados de verdad? Corre el mismo pre-parser que
 * el buscador y cuenta coincidencias sobre `leyes_articulos`.
 *
 * Es la prueba empírica que mata las alucinaciones: una reescritura inventada
 * que no machea ninguna norma no llega a proponerse siquiera. No usa el
 * corrector de typos (el segundo argumento de interpretarQuery) a propósito —
 * si la reescritura del modelo necesita corrección ortográfica para machear,
 * no es una buena reescritura.
 */
export async function contarResultados(query: string): Promise<number> {
  const interp = await interpretarQuery(query);
  if (!interp.tsquery) return 0;
  const { rows } = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n
       FROM leyes_articulos
      WHERE tsv @@ to_tsquery('spanish_unaccent', $1)`,
    [interp.tsquery]
  );
  return parseInt(rows[0]?.n ?? "0", 10);
}

export interface ResultadoLlm {
  consultadas: number;
  propuestas: number;
  descartadas: Record<MotivoDescarte | "sin_resultados" | "sin_propuesta", number>;
}

/**
 * Recorre las queries fallidas y propone reescrituras validadas.
 *
 * `contar` se inyecta para que los tests puedan correr esto sin base ni
 * modelo; en producción es `contarResultados` de acá arriba.
 */
export async function generarSugerenciasLlm(
  fallidas: PropuestaFallida[],
  ejemplos: Par[],
  opts: {
    limite?: number;
    dryRun?: boolean;
    /**
     * Sumar las queries que trajeron resultados pero en las que nadie ancló.
     * Apagado por default a propósito: esa señal está sucia desde que el
     * buscador muestra el fragmento por artículo (mucha gente resuelve la duda
     * leyéndolo y no clickea nunca), así que "sin ancla" ya no significa
     * "fracasó". Sin esto el job le pediría reescrituras al modelo para
     * cientos de búsquedas que salieron bien.
     */
    incluirSinAncla?: boolean;
    pedir?: (query: string, ejemplos: Par[]) => Promise<string[]>;
    contar?: (query: string) => Promise<number>;
  } = {}
): Promise<ResultadoLlm> {
  const pedir = opts.pedir ?? pedirReescrituras;
  const contar = opts.contar ?? contarResultados;
  const candidatas = opts.incluirSinAncla ? fallidas : fallidas.filter(f => f.sinResultados > 0);
  const objetivo = opts.limite ? candidatas.slice(0, opts.limite) : candidatas;

  const descartadas: ResultadoLlm["descartadas"] = {
    vacia: 0,
    larga: 0,
    con_numeros: 0,
    igual_a_la_query: 0,
    sin_texto_conceptual: 0,
    sin_resultados: 0,
    sin_propuesta: 0,
  };
  let propuestas = 0;

  for (const fallida of objetivo) {
    let candidatas: string[];
    try {
      candidatas = await pedir(fallida.qEjemplo, ejemplos);
    } catch (e) {
      console.warn(`⚠ "${fallida.qEjemplo}": ${(e as Error).message}`);
      continue;
    }
    if (candidatas.length === 0) {
      descartadas.sin_propuesta++;
      continue;
    }

    let elegida: { sugerencia: string; total: number } | null = null;
    for (const candidata of candidatas) {
      const validacion = validarCandidata(candidata, fallida.qNormalizada, normalizarParaFeedback);
      if (!validacion.ok) {
        descartadas[validacion.motivo]++;
        continue;
      }
      const total = await contar(validacion.sugerencia);
      if (total === 0) {
        descartadas.sin_resultados++;
        continue;
      }
      elegida = { sugerencia: validacion.sugerencia, total };
      break;
    }
    if (!elegida) continue;

    if (opts.dryRun) {
      console.log(`   [dry-run] "${fallida.qEjemplo}" → "${elegida.sugerencia}" (${elegida.total} resultados)`);
    } else {
      await proponerSugerencia({
        qNormalizada: fallida.qNormalizada,
        qEjemplo: fallida.qEjemplo,
        sugerencia: elegida.sugerencia,
        origen: "llm",
        personas: fallida.personas,
        evidencia: {
          senal: "llm",
          modelo: OLLAMA_MODEL,
          veces: fallida.veces,
          personas: fallida.personas,
          sinResultados: fallida.sinResultados,
          totalSugerida: elegida.total,
        },
      });
    }
    propuestas++;
  }

  return { consultadas: objetivo.length, propuestas, descartadas };
}
