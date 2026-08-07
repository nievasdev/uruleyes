/**
 * embeddings-pool.test.ts
 * ──────────────────────────────────────────────────────────
 * Regresión: el pool de worker_threads de embeddings (embeddings.ts) tiene que
 * arrancar de verdad, no degradarse silenciosamente al fallback en proceso.
 *
 * Motivo del test: en Node 22 (la imagen Docker de producción Y el CI, ver
 * .github/workflows/ci.yml) `execArgv: ["--import", "tsx"]` fallaba al cargar
 * embeddings-worker.ts ("Cannot use import statement outside a module", porque
 * package.json declara "type": "commonjs" y el hook ESM no alcanza para un
 * archivo CJS) — el pool nunca arrancaba y CADA request de embedding de query
 * caía al fallback en proceso, exactamente lo que el pool existe para evitar.
 * El bug fue invisible en desarrollo (Node 26, donde las tres variantes de
 * execArgv funcionan) durante meses. Este test llama a la función real de
 * inicio del pool y verifica que su estado observable (estadoPool()) termina
 * en "activo", no en "degradado" — así que SÍ atrapa una regresión a
 * `--import tsx` o cualquier rotura de la carga del worker.
 *
 * Honestidad: este test corre en Node 26 en la máquina de desarrollo, donde
 * pasa incluso con el bug presente (las tres formas de execArgv cargan bien
 * ahí). La protección real la da el CI, que corre en Node 22 (ver
 * .github/workflows/ci.yml, node-version: 22) — ahí sí falla si alguien
 * vuelve a poner --import tsx o rompe la carga del worker de otra forma.
 *
 * No pide ninguna inferencia real: alcanza con que el worker llegue a estar
 * operativo (el módulo se carga y el pool queda "activo"), sin llamar a
 * embeber() ni tocar @huggingface/transformers/el modelo ONNX.
 */
import { describe, it, expect, afterAll, vi } from "vitest";

// embeddings.ts importa db.ts (pool de pg) solo para columnaEmbeddingExiste/
// generarEmbeddings*; nada de lo que este test ejercita lo necesita. Se
// mockea para poder vivir en el suite unitario (sin Postgres, sin
// DATABASE_URL) — ver la regla de pureza en pureza-unit.test.ts.
vi.mock("../comun/db", () => ({ pool: {} }));

import { esperarPoolListo, estadoPool, cerrarPool } from "../comun/embeddings/pool";

describe("pool de worker_threads de embeddings", () => {
  it(
    "arranca de verdad (estadoPool() === 'activo'), sin pedir inferencia real",
    async () => {
      expect(estadoPool()).toBe("sin-inicializar");

      // Espera a que el/los worker(s) terminen de cargar el módulo y queden
      // online — sin llamar a embeber()/embeberConsulta(), así que nunca se
      // carga el modelo ONNX. El fallo que este test atrapa (execArgv que no
      // carga el .ts del worker) revienta antes de "online", no en la inferencia.
      await esperarPoolListo();

      expect(estadoPool()).toBe("activo");
    },
    30_000
  );

  afterAll(async () => {
    await cerrarPool();
  });
});
