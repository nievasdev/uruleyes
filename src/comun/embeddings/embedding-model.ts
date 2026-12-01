/**
 * The local embedding model, with no database dependency, so the worker threads can import it
 * without dragging the PostgreSQL pool into each worker.
 *
 * `Xenova/multilingual-e5-small` (384 dimensions, ONNX on CPU through transformers.js). e5
 * convention: documents are prefixed "passage: " and queries "query: ".
 *
 * Batches are capped (MAX_BATCH): onnxruntime allocates a new memory arena for every distinct
 * (batch size, sequence length) it sees and never frees it. An uncapped batch (the longest ruling
 * once produced 262 chunks in one call) made the process grow to 4.1 GB until systemd throttled it.
 * If the cap is ever removed, every caller needs its own limit or the problem comes back.
 */

import * as os from "os";
import * as path from "path";

export const MODEL_NAME = "Xenova/multilingual-e5-small";
export const DIMENSIONS = 384;
/** Texts are cut to this length (e5-small takes 512 tokens). */
export const MAX_CHARS = 1200;

const DEFAULT_BATCH = 16;

/**
 * The batch cap from EMBED_BATCH, read as an integer prefix ("32abc" is 32, "4.5" is 4). Anything
 * that does not start with a positive integer — unset, empty, zero, negative, not a number — falls
 * back to 16: zero does not mean "no limit".
 */
export function parseBatchSize(raw: string | undefined): number {
  const parsed = Number.parseInt(String(raw), 10);
  return parsed > 0 ? parsed : DEFAULT_BATCH;
}

export const MAX_BATCH = parseBatchSize(process.env.EMBED_BATCH);

type Extractor = (
  texts: string[],
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

let extractor: Promise<Extractor> | null = null;

/** Loads the model once per process (about 20 s the first time). */
function loadExtractor(): Promise<Extractor> {
  extractor ??= import("@huggingface/transformers").then(({ pipeline, env }) => {
    // The library caches inside its own node_modules folder, which a non-root user (the
    // production container) cannot write; the user's home works both in Docker and on the host.
    env.cacheDir = process.env.HF_CACHE_DIR ?? path.join(os.homedir(), ".cache", "uruleyes-hf");
    return pipeline("feature-extraction", MODEL_NAME) as Promise<Extractor>;
  });
  return extractor;
}

/**
 * Embeds texts in this process, in sequential batches of at most MAX_BATCH — never in parallel,
 * which would defeat the cap. Output order matches input order. No model load for no texts.
 */
export async function embed(texts: string[], prefix: "query" | "passage"): Promise<number[][]> {
  if (texts.length === 0) return [];
  const extract = await loadExtractor();
  const prepared = texts.map(text => `${prefix}: ${text.slice(0, MAX_CHARS)}`);
  const vectors: number[][] = [];
  for (let start = 0; start < prepared.length; start += MAX_BATCH) {
    const output = await extract(prepared.slice(start, start + MAX_BATCH), { pooling: "mean", normalize: true });
    vectors.push(...output.tolist());
  }
  return vectors;
}

/** The pgvector literal of a vector: `[0.1,0.2,…]`. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
