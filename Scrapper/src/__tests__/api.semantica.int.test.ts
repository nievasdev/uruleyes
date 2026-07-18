/**
 * Tests de INTEGRACIÓN del API con la rama SEMÁNTICA activa (modo de
 * producción), que api.int.test.ts deja apagada a propósito (sin sembrar
 * embeddings). El objetivo es ejercitar el bug de Fix A: con semántica
 * activa, una frase entre comillas que no matchea nada por FTS puede seguir
 * trayendo candidatos puramente semánticos (`total > 0`) sin que el fallback
 * "sin comillas" se dispare — el disparador correcto es `ftsVacio`, no
 * `total === 0` (ver server.ts, computarResultados()).
 *
 * `../embeddings` se mockea para no depender del modelo real ni de la red:
 * `embeberConsulta` devuelve siempre el MISMO vector fijo, así que el
 * artículo sembrado con ese mismo vector matchea semánticamente pase lo que
 * pase en el texto de la query — es justamente lo que permite forzar el
 * escenario del bug (candidato semántico presente aun cuando la frase no
 * tiene nada que ver con el corpus). `vectorALiteral` se reexporta desde la
 * implementación real (embeddings-core) para que el literal pgvector
 * insertado en el seed y el que arma la query coincidan exactamente.
 *
 * Mismo flujo que api.int.test.ts: migraciones → seed → supertest sobre
 * crearApp(). Se auto-saltea si no hay TEST_DATABASE_URL.
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../db";
import { ejecutarMigraciones } from "../migrations";
import { DIMS, vectorALiteral } from "../embeddings-core";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Vector fijo determinista (vector(384), ver ALTER TABLE ... embedding
// vector(384) en migrations.ts): un solo 1 en la primera componente,
// resto ceros. embeberConsulta mockeado ignora el texto de la query y
// siempre devuelve este mismo vector, así que el artículo sembrado con el
// vector idéntico (distancia coseno 0) siempre entra al pool semántico.
const VECTOR_FIJO = new Array(DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0));

vi.mock("../embeddings", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: vi.fn(async () => VECTOR_FIJO),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

async function sembrar(): Promise<void> {
  await pool.query(`TRUNCATE leyes, leyes_articulos RESTART IDENTITY CASCADE`);

  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-20000', 20000, 'Ley de despido y trabajo', '2021-05-10',
     'El trabajador despedido tiene derecho a indemnización por despido.', 'completo')`,
  );
  // El único artículo del corpus lleva el vector fijo seteado como
  // embedding: haySemantica() en server.ts exige pgvector instalado (real,
  // no mockeado a ese nivel) + al menos una fila con embedding IS NOT NULL,
  // así que esta fila es la que hace que semanticaCache (60s TTL en
  // server.ts) resuelva a `true`. Si el Postgres del entorno de test no
  // tuviera pgvector, este INSERT fallaría directamente (columna
  // `embedding` no existiría) — el pg efímero de scripts/con-pg-efimero.sh
  // corre en esta máquina de desarrollo, donde pgvector SÍ está instalado
  // (verificado: /usr/share/postgresql/extension/vector.control existe),
  // así que no hizo falta mockear haySemantica().
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, embedding)
     VALUES ('parlamento-ley-20000', 1, '1',
             'El trabajador despedido tiene derecho a indemnización por despido.', $1)`,
    [vectorALiteral(VECTOR_FIJO)],
  );
}

suite("API de integración con semántica ACTIVA (/api/buscar/articulos)", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
    // Import dinámico DESPUÉS del vi.mock de arriba (hoisted por vitest de
    // todos modos, pero así queda explícito el orden: server.ts importa
    // ../embeddings en su top-level, así que el mock tiene que estar
    // registrado antes de que crearApp() dispare ese import).
    const { crearApp } = await import("../server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("frase entre comillas cuyas palabras existen pero no en ese orden + semántica activa → Fix A: modo='sin_comillas', frase_exacta=false", async () => {
    // "despido trabajador" no aparece literal en el texto ("trabajador
    // despedido... por despido"): el AND con comillas no matchea nada por
    // FTS y, al ser una frase entre comillas (un solo término para
    // reescribirComoOr), tampoco hay retry OR — ftsIds queda vacío
    // (ftsVacio=true). SIN el fix, `total` habría sido > 0 igual (el
    // candidato semántico del mock matchea siempre) y el fallback nunca se
    // habría disparado, reportando frase_exacta=true sobre un resultado que
    // no contiene la frase. CON el fix (dispara por ftsVacio, no por
    // total===0), el fallback sí corre.
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent('"despido trabajador"'),
    );
    expect(r.status).toBe(200);
    expect(r.body.semantica).toBe(true);
    expect(r.body.modo).toBe("sin_comillas");
    expect(r.body.frase_exacta).toBe(false);
  });

  it("frase cuyas palabras no existen en ningún texto + semántica activa → resultados semánticos, frase_exacta=false", async () => {
    // Ninguna de estas palabras existe en el corpus (ni en el texto ni en
    // busqueda_vocabulario), así que el rerun sin comillas también queda en
    // 0 por FTS (ftsVacio sigue true en ambas pasadas). El único resultado
    // que puede aparecer es el candidato semántico del mock (matchea
    // siempre, sin importar la query) — si aparece, frase_exacta debe ser
    // false de todos modos: nunca hubo matcheo FTS con la frase literal.
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent('"criptomoneda blockchain inexistente"'),
    );
    expect(r.status).toBe(200);
    expect(r.body.frase_exacta).toBe(false);
    if (r.body.total > 0) {
      expect(r.body.data.every((a: { origen: string }) => a.origen === "semantica")).toBe(true);
    }
  });

  it("control: frase que SÍ machea literal en FTS con semántica activa → frase_exacta=true, modo='and'", async () => {
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent('"trabajador despedido tiene derecho"'),
    );
    expect(r.status).toBe(200);
    expect(r.body.semantica).toBe(true);
    expect(r.body.total).toBeGreaterThan(0);
    expect(r.body.frase_exacta).toBe(true);
    expect(r.body.modo).toBe("and");
  });
});
