/**
 * embeddings.ts
 * ──────────────────────────────────────────────────────────
 * Búsqueda semántica (fase pgvector del plan — ver
 * docs/decisiones-busqueda.md): embeddings por artículo,
 * precomputados en la INGESTA con un modelo local de
 * embeddings (Xenova/multilingual-e5-small, 384 dims, ONNX
 * sobre CPU vía transformers.js). Sin APIs ni LLM generativo:
 * en query-time solo se vectoriza la consulta (~10ms).
 *
 * Convención e5: los documentos se embeben con prefijo
 * "passage: " y las consultas con "query: ".
 *
 * Modo --embeddings: calcula los embeddings de los artículos
 * que no lo tienen (incremental, reanudable — corta y sigue
 * donde quedó). Encadenado después de --normalizar en --diario.
 * ──────────────────────────────────────────────────────────
 */

import { Worker } from "node:worker_threads";
import * as path from "node:path";
import { pool } from "../db";
import {
  MODEL_NAME as MODELO,
  DIMENSIONS as DIMS,
  MAX_CHARS,
  embed as embeber,
  toVectorLiteral as vectorALiteral,
} from "./embedding-model";

// Re-export del núcleo para no romper a los importadores de "./embeddings".
export { MODELO, DIMS, embeber, vectorALiteral };

const LOTE = 32;

// ── Pool de worker_threads para la inferencia de queries ──────────
/*
 * La inferencia del modelo e5 (ONNX/CPU) corría en el proceso del API.
 * Bajo ráfaga con miss de caché eso carga el event loop y sobre-suscribe
 * los cores (cada llamada concurrente abre hilos nativos de ONNX que se
 * pisan). Moverla a un pool chico de workers: (1) libera el event loop
 * para servir respuestas, (2) serializa la inferencia a N workers para
 * no thrashear la CPU. Si el spawn falla, se degrada a inferencia en
 * proceso (nunca fatal). Solo lo usa el camino de QUERY del API; la
 * ingesta batch (generarEmbeddings*) sigue en proceso a propósito.
 */
const EMBED_WORKERS = parseInt(process.env.EMBED_WORKERS ?? "2", 10);

interface Pendiente {
  resolve: (v: number[][]) => void;
  reject: (e: Error) => void;
}
interface WorkerHandle {
  worker: Worker;
  enVuelo: number;
}

let workers: WorkerHandle[] | null = null;
let poolRoto = false;
let seqId = 0;
const pendientes = new Map<number, Pendiente>();

function initPool(): WorkerHandle[] | null {
  if (poolRoto) return null;
  if (workers) return workers;
  try {
    const archivo = path.join(__dirname, "worker.ts");
    workers = Array.from({ length: Math.max(1, EMBED_WORKERS) }, () => {
      // El worker es un .ts, y package.json declara "type": "commonjs". En Node 22
      // (la imagen de prod Y el CI) el hook ESM (--import tsx) no alcanza para cargar
      // un archivo CJS y el worker falla con "Cannot use import statement outside a
      // module", cayendo siempre al fallback en proceso que infla la memoria. El hook
      // que corresponde es el CJS (--require tsx/cjs): funciona tanto en Node 22 (imagen
      // y CI) como en Node 26 (dev) — verificado empíricamente contra la imagen real.
      // Esta asimetría de versiones (Node 26 en desarrollo tolera --import tsx, Node 22
      // no) es justo lo que hizo invisible el bug hasta ahora.
      const worker = new Worker(archivo, { execArgv: ["--require", "tsx/cjs"] });
      const h: WorkerHandle = { worker, enVuelo: 0 };
      worker.on("message", (m: { id: number; vectors?: number[][]; error?: string }) => {
        const p = pendientes.get(m.id);
        if (!p) return;
        pendientes.delete(m.id);
        h.enVuelo--;
        if (m.error) p.reject(new Error(m.error));
        else p.resolve(m.vectors!);
      });
      worker.on("error", (err: Error) => {
        // Falla dura del worker: rechaza lo suyo y marca el pool roto.
        poolRoto = true;
        for (const [, p] of pendientes) p.reject(err);
        pendientes.clear();
      });
      worker.unref(); // no impide que el proceso termine
      return h;
    });
    console.log(`  ⚙ Pool de embeddings: ${workers.length} worker(s).`);
    return workers;
  } catch (e) {
    console.warn(`  ⚠ No se pudo crear el pool de workers (${(e as Error).message}); inferencia en proceso.`);
    poolRoto = true;
    return null;
  }
}

/**
 * Confirma que el pool arrancó de verdad SIN pedir ninguna inferencia: espera a que
 * cada worker emita "online" (el script terminó de cargar y el thread está corriendo)
 * o, si el spawn es inválido, a que el pool se marque roto. Justo el fallo que motiva
 * este chequeo (execArgv incorrecto) revienta ANTES de "online" con un error de carga
 * del módulo, así que esto alcanza para distinguir "pool activo" de "pool degradado"
 * sin cargar el modelo ONNX ni tocar @huggingface/transformers en el proceso principal.
 * Uso: tests (embeddings-pool.test.ts) y, opcionalmente, el pre-calentamiento del server.
 */
export async function esperarPoolListo(): Promise<void> {
  const wp = initPool();
  if (!wp) return; // ya degradado (o no se pudo crear) — nada que esperar
  await Promise.all(
    wp.map(
      h =>
        new Promise<void>(resolve => {
          if (poolRoto) return resolve();
          h.worker.once("online", () => resolve());
          h.worker.once("error", () => resolve()); // el listener de arriba ya marca poolRoto
        })
    )
  );
}

/** Termina todos los workers del pool. Para tests / apagado limpio; no fatal si no hay pool. */
export async function cerrarPool(): Promise<void> {
  if (!workers) return;
  await Promise.all(workers.map(h => h.worker.terminate()));
  workers = null;
}

/**
 * Estado observable del pool, para que el arranque del server pueda avisar si la
 * inferencia va a terminar corriendo en el proceso principal (ver precalentarConsultas
 * en server.ts). "sin-inicializar": todavía no se intentó crear el pool (initPool()
 * no corrió). "activo": el pool existe y no se marcó roto. "degradado": se intentó y
 * falló (poolRoto), o el pool nunca se creó igual — la inferencia cae al fallback en
 * proceso, silenciosamente correcto pero con el costo de performance que el pool existe
 * para evitar.
 */
export function estadoPool(): "activo" | "degradado" | "sin-inicializar" {
  if (workers) return poolRoto ? "degradado" : "activo";
  return poolRoto ? "degradado" : "sin-inicializar";
}

/** Vectoriza vía worker (elige el menos ocupado). Fallback a in-process. */
function embeberEnWorker(textos: string[], prefijo: "query" | "passage"): Promise<number[][]> {
  const wp = initPool();
  if (!wp) return embeber(textos, prefijo);
  const h = wp.reduce((a, b) => (b.enVuelo < a.enVuelo ? b : a));
  const id = ++seqId;
  h.enVuelo++;
  return new Promise<number[][]>((resolve, reject) => {
    pendientes.set(id, { resolve, reject });
    h.worker.postMessage({ id, textos, prefijo });
  }).catch(err => {
    // Si el worker falló, reintenta una vez en proceso para no perder la request.
    console.warn(`  ⚠ Worker de embeddings falló (${err.message}); reintento en proceso.`);
    return embeber(textos, prefijo);
  });
}

/**
 * Embedding de UNA consulta, con caché LRU + pool de workers.
 *
 * La distribución de queries es muy sesgada (un puñado de términos
 * concentra la mayoría del tráfico), así que la caché evita re-embeber
 * lo mismo; los misses van al pool de workers para no bloquear el API.
 * Clave = texto de consulta ya interpretado; valor = vector 384d. LRU
 * simple sobre Map (orden de inserción): al llenarse descarta el más viejo.
 */
const CACHE_QUERY_MAX = 1000;
const cacheQuery = new Map<string, number[]>();

// Single-flight: si N requests piden la MISMA query no cacheada antes de que
// la primera resuelva, comparten una sola inferencia en vez de encolar N en
// los workers (evita el "thundering herd" que disparaba la cola con caché fría).
const consultasEnVuelo = new Map<string, Promise<number[]>>();

export async function embeberConsulta(texto: string): Promise<number[]> {
  const clave = texto.slice(0, MAX_CHARS);
  const cacheado = cacheQuery.get(clave);
  if (cacheado) {
    cacheQuery.delete(clave); // refresca posición (MRU)
    cacheQuery.set(clave, cacheado);
    return cacheado;
  }
  const yaEnVuelo = consultasEnVuelo.get(clave);
  if (yaEnVuelo) return yaEnVuelo;

  const promesa = embeberEnWorker([texto], "query")
    .then(([vec]) => {
      cacheQuery.set(clave, vec);
      if (cacheQuery.size > CACHE_QUERY_MAX) {
        cacheQuery.delete(cacheQuery.keys().next().value as string);
      }
      return vec;
    })
    .finally(() => consultasEnVuelo.delete(clave));
  consultasEnVuelo.set(clave, promesa);
  return promesa;
}

/**
 * Pre-calienta el modelo (lo carga en los workers) y deja en caché los
 * embeddings de las consultas dadas. Pensado para llamarse al arrancar el
 * server, así el primer usuario no paga la carga perezosa del modelo (~2 s)
 * ni el miss de las queries populares. No fatal: si algo falla, solo avisa.
 */
export async function precalentarConsultas(textos: string[]): Promise<void> {
  if (textos.length === 0) return;
  const t0 = Date.now();
  try {
    // El primer embed carga el modelo en un worker; lo esperamos para no
    // disparar muchas cargas en paralelo, luego cacheamos el resto.
    await embeberConsulta(textos[0]);
    await Promise.all(textos.slice(1).map(t => embeberConsulta(t).catch(() => {})));
    console.log(`  ⚙ Embeddings pre-calentados: ${textos.length} consultas en ${((Date.now() - t0) / 1000).toFixed(1)}s.`);
  } catch (e) {
    console.warn(`  ⚠ No se pudo pre-calentar embeddings (${(e as Error).message}); seguirá perezoso.`);
  }
}

/** true si la columna embedding existe en una tabla (la migración pgvector corrió OK). */
async function columnaEmbeddingExiste(tabla: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name = $1 AND column_name = 'embedding'`,
    [tabla]
  );
  return r.rows.length > 0;
}

export async function semanticaDisponible(): Promise<boolean> {
  return columnaEmbeddingExiste("leyes_articulos");
}

/**
 * Embeddings a nivel LEY: vectoriza "Ley N: título\nresumen" para las
 * leyes que ya tienen resumen (Gemini) pero todavía no tienen embedding.
 * Encadenado tras --resumenes. Devuelve cuántas se embebieron.
 */
export async function generarEmbeddingsLeyes(opts: EmbeddingsOpts): Promise<number> {
  const { dryRun, limite } = opts;

  if (!(await columnaEmbeddingExiste("leyes"))) {
    console.log("  ⚠ pgvector no disponible — no se embeben resúmenes.");
    return 0;
  }

  const pendientesRes = await pool.query<{ fuente_id: string; texto_embeber: string }>(
    `
    SELECT fuente_id,
           -- La Constitución tiene numero_ley NULL: sin el coalesce, el NULL
           -- anula toda la concatenación y el texto a embeber queda NULL.
           coalesce('Ley ' || numero_ley || ': ', '') || coalesce(titulo, '') ||
           E'\n' || resumen AS texto_embeber
    FROM leyes
    WHERE resumen IS NOT NULL AND embedding IS NULL
    ORDER BY numero_ley DESC
    ${limite ? `LIMIT ${Math.floor(limite)}` : ""}
    `
  );
  const pendientes = pendientesRes.rows;
  if (pendientes.length === 0) {
    console.log("  ✓ No hay resúmenes nuevos para embeber.");
    return 0;
  }

  console.log(`  Embeddings de resúmenes (leyes): ${pendientes.length} pendientes`);
  const t0 = Date.now();
  let hechos = 0;

  for (let i = 0; i < pendientes.length; i += LOTE) {
    const lote = pendientes.slice(i, i + LOTE);
    const vectores = await embeber(lote.map(p => p.texto_embeber), "passage");

    if (!dryRun) {
      await pool.query(
        `
        UPDATE leyes l SET embedding = b.emb::vector
        FROM (SELECT unnest($1::text[]) AS fuente_id, unnest($2::text[]) AS emb) b
        WHERE l.fuente_id = b.fuente_id
        `,
        [lote.map(p => p.fuente_id), vectores.map(vectorALiteral)]
      );
    }

    hechos += lote.length;
    if (hechos % (LOTE * 10) === 0 || hechos === pendientes.length) {
      console.log(`    ${hechos}/${pendientes.length}`);
    }
  }

  console.log(`  Resúmenes embebidos: ${hechos} en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return hechos;
}

interface EmbeddingsOpts {
  dryRun: boolean;
  limite?: number;
}

export async function generarEmbeddings(opts: EmbeddingsOpts): Promise<void> {
  const { dryRun, limite } = opts;

  console.log("━".repeat(64));
  console.log("  Embeddings semánticos - leyes_articulos");
  console.log("━".repeat(64));
  console.log(`  Modo:   ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Modelo: ${MODELO} (${DIMS} dims, local/CPU)`);

  if (!(await semanticaDisponible())) {
    console.log("\n  ⚠ pgvector no está instalado en el servidor — nada que hacer.");
    return;
  }

  const pendientesRes = await pool.query<{ id: number; texto_embeber: string }>(
    `
    SELECT a.id,
           -- La Constitución tiene numero_ley NULL: sin el coalesce, el NULL
           -- anula toda la concatenación y el texto a embeber queda NULL.
           coalesce('Ley ' || l.numero_ley || ': ', '') || coalesce(l.titulo, '') ||
           E'\nArtículo ' || a.numero || ': ' || a.texto AS texto_embeber
    FROM leyes_articulos a
    JOIN leyes l ON l.fuente_id = a.fuente_id
    WHERE a.embedding IS NULL
    ORDER BY a.id
    ${limite ? `LIMIT ${Math.floor(limite)}` : ""}
    `
  );
  const pendientes = pendientesRes.rows;
  console.log(`  Pendientes: ${pendientes.length}${limite ? ` (limitado a ${limite})` : ""}`);
  console.log("━".repeat(64));

  if (pendientes.length === 0) {
    console.log("\n  ✓ Todos los artículos tienen embedding. Nada que hacer.");
    return;
  }

  const t0 = Date.now();
  let hechos = 0;

  for (let i = 0; i < pendientes.length; i += LOTE) {
    const lote = pendientes.slice(i, i + LOTE);
    const vectores = await embeber(lote.map(p => p.texto_embeber), "passage");

    if (!dryRun) {
      await pool.query(
        `
        UPDATE leyes_articulos a SET embedding = b.emb::vector
        FROM (SELECT unnest($1::int[]) AS id, unnest($2::text[]) AS emb) b
        WHERE a.id = b.id
        `,
        [lote.map(p => p.id), vectores.map(vectorALiteral)]
      );
    }

    hechos += lote.length;
    if (hechos % (LOTE * 10) === 0 || hechos === pendientes.length) {
      const seg = (Date.now() - t0) / 1000;
      const ritmo = hechos / seg;
      const restante = (pendientes.length - hechos) / ritmo;
      console.log(
        `  ${hechos}/${pendientes.length} (${ritmo.toFixed(0)}/s, ~${Math.ceil(restante / 60)} min restantes)`
      );
    }
  }

  console.log(`\n  Completados: ${hechos} en ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
}
