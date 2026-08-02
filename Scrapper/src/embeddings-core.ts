/**
 * embeddings-core.ts
 * ──────────────────────────────────────────────────────────
 * Núcleo de inferencia del modelo de embeddings, SIN dependencias
 * de la base de datos. Aislado para que los worker_threads
 * (embeddings-worker.ts) puedan importar solo esto y no arrastren
 * el pool de Postgres (`db.ts`) a cada worker.
 *
 * Modelo local Xenova/multilingual-e5-small (384 dims, ONNX/CPU vía
 * transformers.js). Convención e5: documentos con prefijo "passage: "
 * y consultas con "query: ".
 *
 * `embeber()` acota internamente el tamaño de batch a `MAX_BATCH`: la
 * arena de memoria de onnxruntime aloca de nuevo por cada combinación
 * distinta de (batch_size, seq_len) que ve y NUNCA la libera. Un caller
 * que mande un array sin tope (como embeddings-sentencias.ts, que hoy junta
 * todos los chunks de una sentencia en un solo llamado) puede disparar
 * batches enormes — la sentencia más larga del corpus generó 262 chunks
 * en una sola pasada — y la RSS del proceso queda trepando durante horas
 * hasta chocar contra el `MemoryHigh` del cgroup de systemd y quedar
 * throttleado. Si en algún momento se saca este tope, hay que volver a
 * poner un límite explícito en cada caller o el problema reaparece.
 * ──────────────────────────────────────────────────────────
 */

import * as os from "os";
import * as path from "path";

export const MODELO = "Xenova/multilingual-e5-small";
export const DIMS = 384;
/** Recorte del texto a embeber (e5-small admite 512 tokens). */
export const MAX_CHARS = 1200;

/**
 * Tope de textos por invocación al extractor ONNX. Default 16, overridable
 * por EMBED_BATCH (parseo defensivo: valor ausente, no entero o <= 0 cae
 * al default). Ver comentario de cabecera del archivo para el motivo.
 */
export const MAX_BATCH = (() => {
  const crudo = Number.parseInt(process.env.EMBED_BATCH ?? "", 10);
  return Number.isInteger(crudo) && crudo > 0 ? crudo : 16;
})();

type Extractor = (
  textos: string[],
  opts: { pooling: "mean"; normalize: boolean }
) => Promise<{ tolist(): number[][] }>;

let extractorPromise: Promise<Extractor> | null = null;

/** Carga perezosa del modelo (singleton; ~20s la primera vez por proceso). */
function obtenerExtractor(): Promise<Extractor> {
  if (!extractorPromise) {
    extractorPromise = import("@huggingface/transformers").then(({ pipeline, env }) => {
      // Default de la librería: cachear el modelo dentro de su propia carpeta
      // en node_modules — falla con EACCES corriendo como usuario no-root
      // (el container de prod). Se cachea en el home del usuario en cambio,
      // escribible tanto en Docker (useradd --create-home) como en el host.
      env.cacheDir = process.env.HF_CACHE_DIR ?? path.join(os.homedir(), ".cache", "uruleyes-hf");
      return pipeline("feature-extraction", MODELO) as Promise<Extractor>;
    });
  }
  return extractorPromise;
}

/**
 * Vectoriza textos en proceso (sin caché ni workers). Procesa en sub-lotes
 * secuenciales de a lo sumo MAX_BATCH textos — nunca en paralelo, porque
 * correrlos con Promise.all anularía el propósito del tope (ver cabecera
 * del archivo). El orden de salida corresponde 1:1 al de entrada.
 */
export async function embeber(textos: string[], prefijo: "query" | "passage"): Promise<number[][]> {
  if (textos.length === 0) return [];

  const extractor = await obtenerExtractor();
  const preparados = textos.map(t => `${prefijo}: ${t.slice(0, MAX_CHARS)}`);
  const vectores: number[][] = [];

  for (let i = 0; i < preparados.length; i += MAX_BATCH) {
    const lote = preparados.slice(i, i + MAX_BATCH);
    const out = await extractor(lote, { pooling: "mean", normalize: true });
    vectores.push(...out.tolist());
  }

  return vectores;
}

/** Literal pgvector: '[0.1,0.2,...]' */
export function vectorALiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
