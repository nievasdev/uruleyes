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
 * ──────────────────────────────────────────────────────────
 */

import * as os from "os";
import * as path from "path";

export const MODELO = "Xenova/multilingual-e5-small";
export const DIMS = 384;
/** Recorte del texto a embeber (e5-small admite 512 tokens). */
export const MAX_CHARS = 1200;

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

/** Vectoriza textos en proceso (sin caché ni workers). */
export async function embeber(textos: string[], prefijo: "query" | "passage"): Promise<number[][]> {
  const extractor = await obtenerExtractor();
  const out = await extractor(
    textos.map(t => `${prefijo}: ${t.slice(0, MAX_CHARS)}`),
    { pooling: "mean", normalize: true }
  );
  return out.tolist();
}

/** Literal pgvector: '[0.1,0.2,...]' */
export function vectorALiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
