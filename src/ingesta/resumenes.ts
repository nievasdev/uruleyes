/**
 * resumenes.ts
 * ──────────────────────────────────────────────────────────
 * Genera, en la INGESTA, un resumen en lenguaje claro + temas
 * (rama del derecho) por cada ley, usando la API de Gemini
 * (gemini-2.5-flash, free tier). Fiel al principio 2 del
 * buscador (ver docs/decisiones-busqueda.md): la IA va en la
 * ingesta, precomputada y en batch — NUNCA en query-time.
 *
 * El resumen es DESCRIPTIVO y NEUTRAL (qué regula la norma),
 * no interpretativo ni asesoramiento (principio 4: el producto
 * devuelve fuentes, no conclusiones jurídicas). Los `temas`
 * salen de una lista CONTROLADA (RAMAS) — no keywords libres,
 * que derivan ("laboral"/"trabajo"/"empleo") y meten ruido.
 *
 * Se guarda en leyes.resumen / leyes.temas; ambos alimentan el
 * tsv con peso B (alto valor para queries coloquiales y para
 * desempatar "de qué trata" vs "qué menciona").
 *
 * Incremental y reanudable: procesa solo leyes con resumen NULL
 * (o texto más nuevo que el resumen). Respeta el rate limit del
 * free tier con una pausa entre llamadas; si una ley falla, se
 * saltea y se reintenta en la próxima corrida (self-healing).
 *
 * Requiere GEMINI_API_KEY en .env. Si no está, el job avisa y
 * no hace nada (nunca es fatal).
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { dormir } from "../comun/utils";
import { enviarMail } from "./mailer";

export const MODELO = "gemini-2.5-flash";
const ENDPOINT = (modelo: string, key: string) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${key}`;

/** Recorte del texto que se manda (las leyes gigantes no aportan
 * más señal para un resumen y consumen cuota/contexto). */
const MAX_CHARS = 24_000;
/**
 * Pausa entre llamadas. Free tier de gemini-2.5-flash: 10 RPM
 * (1 cada 6s) y 250 RPD. Usamos ~6.5s para quedar bajo el RPM
 * con margen.
 */
const PAUSA_MS = 6_500;
/**
 * Tope de requests por corrida: nos frenamos en 240 (margen bajo
 * el límite diario de 250 RPD) para no chocar la pared del 429.
 * Una corrida diaria por cron resume ~240 leyes/día; con ~4.700
 * leyes el corpus completo tarda ~3 semanas, incremental.
 */
const CUOTA_DIARIA = 240;
const MAX_REINTENTOS = 4;
const BACKOFF_BASE_MS = 2_000;
const TIMEOUT_MS = 60_000;

// ── Proveedor de resúmenes ────────────────────────────────────────
// gemini = nube, free tier (rate-limited). ollama = modelo local en el
// server (sin cuota; para el backfill masivo del corpus). Se elige con
// la env RESUMENES_PROVIDER (default gemini para no cambiar nada existente).
export type ProveedorResumenes = "gemini" | "ollama";
export function proveedorResumenes(): ProveedorResumenes {
  return process.env.RESUMENES_PROVIDER === "ollama" ? "ollama" : "gemini";
}

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? "qwen2.5:7b";
// En CPU el prompt eval domina el tiempo; recortamos el texto más agresivo
// que con Gemini (el objeto de la norma está al inicio). Configurable.
const OLLAMA_MAX_CHARS = parseInt(process.env.OLLAMA_MAX_CHARS ?? "4000", 10);
const OLLAMA_NUM_CTX = parseInt(process.env.OLLAMA_NUM_CTX ?? "4096", 10);
// El backfill procesa de a tandas (no cargamos las ~42k filas con texto de una).
const OLLAMA_BATCH = parseInt(process.env.OLLAMA_BATCH ?? "50", 10);
// La inferencia en CPU puede tardar >2min por norma; timeout holgado.
const OLLAMA_TIMEOUT_MS = parseInt(process.env.OLLAMA_TIMEOUT_MS ?? "300000", 10);

/** Error con el código HTTP para distinguir cuota agotada (429). */
class GeminiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/**
 * Lista CONTROLADA de ramas del derecho uruguayo. Gemini debe
 * elegir 1-3 de acá (no inventar). Habilita filtros por rama en
 * el frontend y mejora el desempate de relevancia.
 */
export const RAMAS = [
  "laboral",
  "seguridad social",
  "penal",
  "civil",
  "comercial",
  "tributario",
  "familia",
  "administrativo",
  "constitucional",
  "procesal",
  "ambiental",
  "agrario",
  "vivienda",
  "salud",
  "educación",
  "internacional",
  "presupuesto",
  "consumo",
  "propiedad intelectual",
  "derechos humanos",
] as const;

const RAMAS_SET = new Set<string>(RAMAS);

interface Respuesta {
  resumen: string;
  temas: string[];
}

function construirPrompt(titulo: string, texto: string): string {
  return [
    "Sos un asistente que resume normativa uruguaya para un buscador legal.",
    "Resumí la siguiente norma (ley o decreto) en español rioplatense, en lenguaje claro y NEUTRAL.",
    "",
    "REGLAS ESTRICTAS:",
    "- Describí QUÉ REGULA la norma, en 2-4 oraciones (máx ~60 palabras).",
    "- NO interpretes ni des asesoramiento jurídico (nada de 'usted puede',",
    "  'el plazo para reclamar es', 'corresponde demandar'). Solo describí.",
    "- No inventes datos que no estén en el texto.",
    `- Elegí entre 1 y 3 temas de ESTA lista cerrada (exactamente como están): ${RAMAS.join(", ")}.`,
    "- Si ninguno aplica con claridad, devolvé el más cercano igual.",
    "",
    `TÍTULO: ${titulo}`,
    "",
    "TEXTO:",
    texto,
  ].join("\n");
}

/** Llama a Gemini con salida JSON estructurada. Reintenta con
 * backoff ante errores transitorios (429/5xx/red). */
async function pedirResumen(
  apiKey: string,
  titulo: string,
  texto: string
): Promise<Respuesta> {
  const body = {
    contents: [{ parts: [{ text: construirPrompt(titulo, texto) }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          resumen: { type: "STRING" },
          temas: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["resumen", "temas"],
      },
    },
  };

  let ultimoError: unknown = null;

  for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(ENDPOINT(MODELO, apiKey), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(t);
      }

      if (res.status === 429 || res.status >= 500) {
        throw new GeminiError(`HTTP ${res.status} (transitorio)`, res.status);
      }
      if (!res.ok) {
        throw new GeminiError(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`, res.status);
      }

      const json = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const raw = json.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!raw) throw new Error("Respuesta de Gemini sin texto");

      const parsed = JSON.parse(raw) as Respuesta;
      const resumen = (parsed.resumen ?? "").trim();
      if (!resumen) throw new Error("Resumen vacío");

      // Filtramos los temas a la lista controlada (descarta lo inventado).
      const temas = [...new Set((parsed.temas ?? []).map(t => t.toLowerCase().trim()))]
        .filter(t => RAMAS_SET.has(t));

      return { resumen, temas };
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        await dormir(BACKOFF_BASE_MS * Math.pow(2, intento - 1));
      }
    }
  }

  // Propagamos el status si el último error fue de Gemini (para detectar 429).
  const status = ultimoError instanceof GeminiError ? ultimoError.status : 0;
  throw new GeminiError(`Falló tras ${MAX_REINTENTOS} intentos: ${ultimoError}`, status);
}

/**
 * Llama a Ollama (local) con salida JSON estructurada. El schema restringe
 * `temas` a la lista RAMAS (enum) y a 1-3 items, así el modelo no puede
 * volcar la lista entera ni inventar keywords. Reintenta con backoff.
 */
async function pedirResumenOllama(titulo: string, texto: string): Promise<Respuesta> {
  const body: Record<string, unknown> = {
    model: OLLAMA_MODEL,
    stream: false,
    messages: [{ role: "user", content: construirPrompt(titulo, texto) }],
    format: {
      type: "object",
      properties: {
        resumen: { type: "string" },
        temas: {
          type: "array",
          items: { type: "string", enum: [...RAMAS] },
          minItems: 1,
          maxItems: 3,
        },
      },
      required: ["resumen", "temas"],
    },
    options: { temperature: 0.2, num_ctx: OLLAMA_NUM_CTX },
    keep_alive: "30m",
  };
  // "Thinking models" (qwen3, etc.): el razonamiento es lento en CPU y no
  // aporta a un resumen — lo desactivamos.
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
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      const json = (await res.json()) as { message?: { content?: string } };
      const raw = json.message?.content;
      if (!raw) throw new Error("Respuesta de Ollama sin contenido");
      const parsed = JSON.parse(raw) as Respuesta;
      const resumen = (parsed.resumen ?? "").trim();
      if (!resumen) throw new Error("Resumen vacío");
      // Defensa extra por si el modelo se sale del enum pese al schema.
      const temas = [...new Set((parsed.temas ?? []).map(t => t.toLowerCase().trim()))]
        .filter(t => RAMAS_SET.has(t))
        .slice(0, 3);
      return { resumen, temas };
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        await dormir(BACKOFF_BASE_MS * Math.pow(2, intento - 1));
      }
    }
  }
  throw new Error(`Ollama falló tras ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}

interface LeyPendiente {
  fuente_id: string;
  titulo: string;
  texto_completo: string;
}

async function buscarPendientes(limite?: number, excluir: string[] = []): Promise<LeyPendiente[]> {
  const params: unknown[] = [];
  let filtroExcluir = "";
  if (excluir.length) {
    params.push(excluir);
    filtroExcluir = `AND fuente_id <> ALL($${params.length})`;
  }
  let limitClause = "";
  if (limite) {
    params.push(limite);
    limitClause = `LIMIT $${params.length}`;
  }
  const res = await pool.query<LeyPendiente>(
    `
    SELECT fuente_id, coalesce(titulo, '') AS titulo, texto_completo
    FROM leyes
    WHERE resumen IS NULL
      AND acceso = 'completo'
      AND coalesce(texto_completo, '') <> ''
      ${filtroExcluir}
    ORDER BY numero_ley DESC
    ${limitClause}
    `,
    params
  );
  return res.rows;
}

async function guardar(fuenteId: string, resumen: string, temas: string[]): Promise<void> {
  await pool.query(
    `UPDATE leyes
     SET resumen = $2, temas = $3, temas_texto = $4, fecha_resumen = NOW()
     WHERE fuente_id = $1`,
    [fuenteId, resumen, temas, temas.join(" ")]
  );
}

/** Universo de leyes resumibles (con texto) y cuántas ya tienen resumen. */
async function estadisticas(): Promise<{ conResumen: number; pendientes: number; total: number }> {
  const r = await pool.query<{ con_resumen: string; pendientes: string }>(
    `
    SELECT
      count(*) FILTER (WHERE resumen IS NOT NULL) AS con_resumen,
      count(*) FILTER (WHERE resumen IS NULL)     AS pendientes
    FROM leyes
    WHERE acceso = 'completo' AND coalesce(texto_completo, '') <> ''
    `
  );
  const conResumen = parseInt(r.rows[0].con_resumen, 10);
  const pendientes = parseInt(r.rows[0].pendientes, 10);
  return { conResumen, pendientes, total: conResumen + pendientes };
}

export interface ResultadoResumenes {
  /** Cuántas leyes se resumieron en esta corrida. */
  resumidas: number;
  errores: number;
  /** true si se frenó por el límite diario de la API (429). */
  cuotaAgotada: boolean;
}

interface ResumenesOpts {
  dryRun: boolean;
  limite?: number;
  /** Modo ollama: corta la corrida a lo sumo tras N minutos (ventana nocturna). */
  maxMinutos?: number;
}

/** Punto de entrada: despacha al proveedor configurado (env RESUMENES_PROVIDER). */
export async function resumenes(opts: ResumenesOpts): Promise<ResultadoResumenes> {
  return proveedorResumenes() === "ollama"
    ? resumenesOllama(opts)
    : resumenesGemini(opts);
}

/**
 * Backfill con Ollama (local): procesa de a tandas hasta agotar los
 * pendientes (o el `limite`), sin cuota diaria ni pausas. Escribe cada
 * resumen apenas lo obtiene (durable/reanudable). Las normas que fallan
 * se excluyen para no trabar el avance (se reintentan en la próxima corrida).
 */
async function resumenesOllama(opts: ResumenesOpts): Promise<ResultadoResumenes> {
  const { dryRun, limite, maxMinutos } = opts;

  console.log("━".repeat(64));
  console.log("  Resúmenes con Ollama (local) - normas");
  console.log("━".repeat(64));
  console.log(`  Modo:   ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Modelo: ${OLLAMA_MODEL} @ ${OLLAMA_URL}`);
  console.log(`  Recorte: ${OLLAMA_MAX_CHARS} chars · num_ctx ${OLLAMA_NUM_CTX} · tanda ${OLLAMA_BATCH}`);
  console.log(`  Tope:   ${limite ?? "sin tope (todo el corpus)"}${maxMinutos ? ` · ventana ${maxMinutos} min` : ""}`);

  const e0 = await estadisticas();
  console.log(`  Pendientes: ${e0.pendientes} de ${e0.total}`);
  console.log("━".repeat(64));

  if (e0.pendientes === 0) {
    console.log("\n  ✓ Todas las normas con texto ya tienen resumen. Nada que hacer.");
    return { resumidas: 0, errores: 0, cuotaAgotada: false };
  }

  const t0 = Date.now();
  let ok = 0;
  let errores = 0;
  const cap = limite ?? Infinity;
  const errados: string[] = []; // fuente_ids que fallaron: se saltean para avanzar
  const vencida = () => maxMinutos !== undefined && (Date.now() - t0) / 60000 >= maxMinutos;

  while (ok + errores < cap && !vencida()) {
    const pedir = cap === Infinity ? OLLAMA_BATCH : Math.min(OLLAMA_BATCH, cap - (ok + errores));
    const batch = await buscarPendientes(pedir, errados);
    if (batch.length === 0) break;

    for (const { fuente_id, titulo, texto_completo } of batch) {
      if (vencida()) {
        console.log(`\n  ⏰ Fin de la ventana (${maxMinutos} min). Se frena; continúa la próxima corrida.`);
        break;
      }
      try {
        const { resumen, temas } = await pedirResumenOllama(
          titulo,
          texto_completo.slice(0, OLLAMA_MAX_CHARS)
        );
        if (!dryRun) await guardar(fuente_id, resumen, temas);
        ok++;
        console.log(`  ✓ ${fuente_id} [${temas.join(", ") || "—"}] ${resumen.slice(0, 70)}…`);
      } catch (err) {
        errores++;
        errados.push(fuente_id);
        console.log(`  ✗ ${fuente_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // En dry-run no escribimos → los pendientes no bajan → cortamos tras una tanda.
    if (dryRun) break;
  }

  const min = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(`\n  Resumidas: ${ok}  ·  Errores: ${errores}  ·  ${min} min`);
  if (dryRun) console.log(`\n  ℹ DRY RUN: no se escribió nada en la base.`);

  return { resumidas: ok, errores, cuotaAgotada: false };
}

async function resumenesGemini(opts: ResumenesOpts): Promise<ResultadoResumenes> {
  const { dryRun, limite } = opts;
  const apiKey = process.env.GEMINI_API_KEY;

  // Tope de la corrida: el límite explícito (debug) o la cuota diaria.
  const maxCorrida = limite ?? CUOTA_DIARIA;

  console.log("━".repeat(64));
  console.log("  Resúmenes con Gemini - leyes");
  console.log("━".repeat(64));
  console.log(`  Modo:   ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Modelo: ${MODELO}`);
  console.log(`  Tope:   ${maxCorrida} esta corrida (${PAUSA_MS / 1000}s entre llamadas)`);

  if (!apiKey) {
    console.log("\n  ⚠ Falta GEMINI_API_KEY en .env — nada que hacer.");
    return { resumidas: 0, errores: 0, cuotaAgotada: false };
  }

  const pendientes = await buscarPendientes(maxCorrida);
  console.log(`  A procesar: ${pendientes.length}`);
  console.log("━".repeat(64));

  if (pendientes.length === 0) {
    console.log("\n  ✓ Todas las leyes con texto ya tienen resumen. Nada que hacer.");
    return { resumidas: 0, errores: 0, cuotaAgotada: false };
  }

  const t0 = Date.now();
  let ok = 0;
  let errores = 0;
  let cuotaAgotada = false;

  for (let i = 0; i < pendientes.length; i++) {
    const { fuente_id, titulo, texto_completo } = pendientes[i];
    try {
      const { resumen, temas } = await pedirResumen(
        apiKey,
        titulo,
        texto_completo.slice(0, MAX_CHARS)
      );
      if (!dryRun) await guardar(fuente_id, resumen, temas);
      ok++;
      console.log(`  ✓ ${fuente_id} [${temas.join(", ") || "—"}] ${resumen.slice(0, 70)}…`);
    } catch (err) {
      // 429 tras todos los reintentos = cuota diaria agotada: paramos
      // limpio y seguimos mañana (el contador resetea a medianoche PT).
      if (err instanceof GeminiError && err.status === 429) {
        cuotaAgotada = true;
        console.log(`\n  ⏸ Cuota diaria agotada (429) en ${fuente_id}. Se frena; continúa la próxima corrida.`);
        break;
      }
      errores++;
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  ✗ ${fuente_id}: ${msg}`);
    }

    if (i < pendientes.length - 1) await dormir(PAUSA_MS);
  }

  const min = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(`\n  Resumidas: ${ok}  ·  Errores: ${errores}  ·  ${min} min`);
  if (dryRun) console.log(`\n  ℹ DRY RUN: no se escribió nada en la base.`);

  return { resumidas: ok, errores, cuotaAgotada };
}

/**
 * Reporte por mail de la corrida nocturna: resúmenes generados +
 * resúmenes embebidos (vectorizados) + progreso total. Lo dispara
 * el cron de --resumenes una vez que terminó de resumir Y embeber.
 */
export async function enviarReporteResumenes(
  res: ResultadoResumenes,
  embebidas: number
): Promise<void> {
  const e = await estadisticas();
  const pct = e.total > 0 ? ((e.conResumen / e.total) * 100).toFixed(1) : "0";
  const prov = proveedorResumenes();
  const etiqueta = prov === "ollama" ? `IA local (${OLLAMA_MODEL})` : `Gemini (${MODELO})`;
  // ETA a partir del ritmo REAL de esta corrida (resúmenes por noche/corrida),
  // válido para cualquier proveedor.
  const porCorrida = Math.max(1, res.resumidas);
  const corridasRestantes = Math.ceil(e.pendientes / porCorrida);
  const asunto = `Uruleyes · Resúmenes — ${res.resumidas} anoche (${pct}% del total)`;
  const cuerpo = [
    `Corrida nocturna de resúmenes + embeddings con ${etiqueta}.`,
    "",
    `Normas resumidas en esta corrida: ${res.resumidas}${res.errores ? ` (errores: ${res.errores})` : ""}.`,
    `Resúmenes vectorizados (embebidos): ${embebidas}.`,
    res.cuotaAgotada ? "Se alcanzó el límite diario de la API; el resto sigue mañana." : "",
    "",
    `Total con resumen: ${e.conResumen} de ${e.total} (${pct}%).`,
    `Pendientes por resumir: ${e.pendientes}.`,
    e.pendientes > 0
      ? `Al ritmo de esta corrida (~${porCorrida}/noche), faltan ~${corridasRestantes} noche(s).`
      : "Corpus completo. 🎉",
  ]
    .filter(Boolean)
    .join("\n");
  await enviarMail(asunto, cuerpo).catch(err => console.log(`  ⚠ Mail falló: ${err}`));
}
