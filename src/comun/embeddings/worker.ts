/**
 * embeddings-worker.ts
 * ──────────────────────────────────────────────────────────
 * Worker thread que corre la inferencia del modelo e5 fuera del
 * event loop principal del API. Recibe { id, textos, prefijo } y
 * responde { id, vectors } | { id, error }. Importa solo el núcleo
 * (embeddings-core), nunca la DB. Ver el pool en embeddings.ts.
 * ──────────────────────────────────────────────────────────
 */

import { parentPort } from "node:worker_threads";
import { embed as embeber } from "./embedding-model";

interface Pedido {
  id: number;
  textos: string[];
  prefijo: "query" | "passage";
}

if (!parentPort) throw new Error("embeddings-worker debe correr como worker_thread");

parentPort.on("message", async (msg: Pedido) => {
  try {
    const vectors = await embeber(msg.textos, msg.prefijo);
    parentPort!.postMessage({ id: msg.id, vectors });
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, error: (e as Error).message });
  }
});
