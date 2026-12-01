/**
 * Test de INTEGRACIÓN de BUSCAR_PESO_RAMA_SEMANTICA_LEYES (server.ts:
 * PESO_RAMA_SEMANTICA_LEYES, pasado como `pesoSemantica` a fusionarRRF en
 * computarLeyes()). Va en un archivo APARTE de api.perillas.int.test.ts en
 * vez de agregar un test más ahí: esa perilla se lee UNA sola vez al
 * importar `../server` (constante de módulo), así que para comparar dos
 * valores distintos de BUSCAR_PESO_RAMA_SEMANTICA_LEYES dentro del MISMO
 * proceso hace falta `vi.resetModules()` + reimport dinámico entre los dos
 * casos — separarlo en su propio archivo evita interferir con las otras
 * perillas de ese archivo (BUSCAR_UMBRAL_SIM_SEMANTICA_LEYES/
 * BUSCAR_CANDIDATOS_FTS), que sí se fijan una sola vez para todo el archivo.
 *
 * Mismo patrón de seed/mock que api.perillas.int.test.ts y
 * api.semantica.int.test.ts: mock de `../embeddings` con un VECTOR_FIJO,
 * `vectorALiteral` real desde `../embeddings-core`, migraciones + seed +
 * supertest sobre crearApp(). Se auto-saltea si no hay TEST_DATABASE_URL.
 */
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { DIMENSIONS as DIMS, toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Vector fijo determinista: embeberConsulta mockeado ignora el texto de la
// query y siempre devuelve este mismo vector (misma convención que los
// demás archivos *.int.test.ts de semántica).
const VECTOR_FIJO = new Array(DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0));

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: vi.fn(async () => VECTOR_FIJO),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

/**
 * Siembra una ley que matchea SOLO por FTS ("aeronavegacion", palabra que no
 * aparece en el texto de la ley semántica) y otra que matchea SOLO por
 * embedding (texto sin relación con la query, embedding = VECTOR_FIJO — el
 * mock de embeberConsulta matchea siempre). Ambas conviven en el corpus para
 * que la fusión RRF tenga algo que ordenar.
 */
async function sembrar(): Promise<void> {
  await pool.query(`TRUNCATE leyes, leyes_articulos RESTART IDENTITY CASCADE`);

  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-70001', 70001, 'Ley de aeronavegacion civil', '2020-01-01',
     'Regula la aeronavegacion civil y el uso del espacio aereo nacional.', 'completo')`,
  );
  // OJO: nada de "aeronavegacion" ni palabras emparentadas en el texto — debe
  // matchear SOLO por el embedding mockeado, nunca por FTS.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, embedding)
     VALUES ('parlamento-ley-70002', 70002, 'Ley sin relación textual con la query', '2020-06-01',
     'Disposición administrativa sobre trámites de exportación de mercaderías perecederas.', 'completo', $1)`,
    [vectorALiteral(VECTOR_FIJO)],
  );
  // haySemantica() (server.ts) exige pgvector instalado + al menos una fila
  // de leyes_articulos con embedding IS NOT NULL (no mira leyes.embedding) —
  // sin esta fila usarSemanticaLeyes queda en false y la rama semántica de
  // /api/buscar/leyes nunca se ejecuta.
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, embedding)
     VALUES ('parlamento-ley-70002', 1, '1',
             'Disposición administrativa sobre trámites de exportación de mercaderías perecederas.', $1)`,
    [vectorALiteral(VECTOR_FIJO)],
  );
}

suite("API de integración — perilla BUSCAR_PESO_RAMA_SEMANTICA_LEYES", () => {
  afterAll(async () => {
    await pool.end();
  });

  beforeEach(() => limpiarCacheBusqueda());

  /** Importa `../server` con el peso semántico fijado por env, en un módulo fresco. */
  async function crearAppConPeso(peso: string): Promise<Express> {
    vi.resetModules();
    process.env.BUSCAR_PESO_RAMA_SEMANTICA_LEYES = peso;
    const { crearApp } = await import("../api/server.js");
    return crearApp();
  }

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
  });

  it("BUSCAR_PESO_RAMA_SEMANTICA_LEYES=1: la ley solo-semántica entra a los resultados con origen='semantica'", async () => {
    const app = await crearAppConPeso("1");
    const q = "aeronavegacion";
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(r.status).toBe(200);
    const hit = r.body.data.find((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-70002");
    expect(hit).toBeDefined();
    expect(hit.origen).toBe("semantica");
  });

  it("BUSCAR_PESO_RAMA_SEMANTICA_LEYES=0: la rama semántica queda sin peso en la fusión RRF y la ley solo-FTS gana el orden", async () => {
    // Con peso 0 la contribución semántica al score RRF se anula (ver
    // fusionarRRF en ranking.ts, `pesoSemantica`), así que aunque la ley
    // solo-semántica siga apareciendo como candidata (usarSemantica no se
    // apaga, solo su peso), debe quedar ordenada por DEBAJO de la ley
    // solo-FTS — es la perilla que efectivamente se va a usar en producción,
    // así que este test fija que cambia el orden de la fusión.
    const app = await crearAppConPeso("0");
    const q = "aeronavegacion";
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(r.status).toBe(200);
    const idxFts = r.body.data.findIndex((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-70001");
    const idxSem = r.body.data.findIndex((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-70002");
    expect(idxFts).toBeGreaterThanOrEqual(0);
    expect(idxSem).toBeGreaterThan(idxFts);
  });
});
