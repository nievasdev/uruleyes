/**
 * Tests de INTEGRACIÓN de las "perillas" de búsqueda que sirven de tuning
 * fino y que server.ts lee UNA VEZ, al importar el módulo (constantes a
 * nivel de módulo, no reevaluadas por request). Por eso viven en un archivo
 * aparte de api.int.test.ts / api.semantica.int.test.ts: necesitan setear
 * `process.env.*` ANTES de que nada importe `../server`, así que el import
 * de `crearApp` se hace dinámico (`await import("../api/server")`) dentro de
 * `beforeAll`, después de fijar el entorno acá arriba.
 *
 * Perillas bajo test (ver server.ts):
 *  - BUSCAR_UMBRAL_SIM_SEMANTICA_LEYES (UMBRAL_SIM_SEMANTICA_LEYES, unidad
 *    NORMA): piso de similitud coseno para que un candidato semántico entre
 *    a /api/buscar/leyes. Por defecto es igual a la de artículos, pero se
 *    puede afinar aparte.
 *  - BUSCAR_CANDIDATOS_FTS (CANDIDATOS_FTS): tamaño de la ventana FTS que
 *    trae la cascada and→or antes de fusionar por RRF. Se recuenta con
 *    count(*) exacto solo cuando esa ventana se trunca.
 *
 * Mismo patrón que api.semantica.int.test.ts: mock de `../embeddings` con un
 * VECTOR_FIJO, `vectorALiteral` real desde `../embeddings-core`, migraciones
 * + seed + supertest sobre crearApp(). Se auto-saltea si no hay
 * TEST_DATABASE_URL.
 */
process.env.BUSCAR_UMBRAL_SIM_SEMANTICA_LEYES = "0.9";
process.env.BUSCAR_CANDIDATOS_FTS = "2";

import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { DIMENSIONS as DIMS, toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Vector fijo determinista (mismo criterio que api.semantica.int.test.ts):
// embeberConsulta mockeado ignora el texto de la query y siempre devuelve
// este mismo vector.
const VECTOR_FIJO = new Array(DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0));

// Vector cuya similitud coseno con VECTOR_FIJO es EXACTAMENTE 0.88: ambos
// vectores son unitarios y solo comparten la primera componente no nula, así
// que el coseno entre ellos es simplemente el producto punto = 0.88 * 1 (las
// demás componentes de VECTOR_FIJO son 0, así que no aportan). La segunda
// componente completa la norma a 1 (0.88² + y² = 1) para que el vector sea
// unitario y el coseno no se vea afectado por escalado.
const VECTOR_SIM_088 = new Array(DIMS).fill(0).map((_, i) => {
  if (i === 0) return 0.88;
  if (i === 1) return Math.sqrt(1 - 0.88 * 0.88);
  return 0;
});

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: vi.fn(async () => VECTOR_FIJO),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

async function sembrarVentanaFts(): Promise<void> {
  // 4 leyes que matchean por FTS la misma palabra ("despido"), con
  // BUSCAR_CANDIDATOS_FTS=2: la ventana FTS trae solo 2 de las 4, así que
  // total (tamaño de la lista fusionada) queda en 2 pero totalCoincidencias
  // (recontado con count(*) exacto porque la ventana se truncó) da 4.
  const leyes: Array<[string, number]> = [
    ["parlamento-ley-50001", 50001],
    ["parlamento-ley-50002", 50002],
    ["parlamento-ley-50003", 50003],
    ["parlamento-ley-50004", 50004],
  ];
  for (const [fid, num] of leyes) {
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
       VALUES ($1, $2, 'Ley de despido de prueba de ventana', '2020-01-01',
               'El despido debe indemnizarse conforme a la ley.', 'completo')`,
      [fid, num],
    );
  }
}

async function sembrarIndependenciaPerillas(): Promise<void> {
  // Ley + artículo SIN ninguna coincidencia textual con la query
  // ("eutanasia"), con embedding = VECTOR_SIM_088 (similitud coseno 0.88
  // contra el vector que devuelve el mock de embeberConsulta). Ojo con el
  // stemmer español (spanish_unaccent): nada de palabras emparentadas con
  // "eutanasia" en el texto.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, embedding)
     VALUES ('parlamento-ley-60001', 60001, 'Ley de trámites administrativos portuarios',
             '2021-01-01', 'Regula el registro de embarcaciones menores en el puerto.', 'completo', $1)`,
    [vectorALiteral(VECTOR_SIM_088)],
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, embedding)
     VALUES ('parlamento-ley-60001', 1, '1',
             'Toda embarcación menor debe registrarse ante la autoridad portuaria.', $1)`,
    [vectorALiteral(VECTOR_SIM_088)],
  );
}

suite("API de integración — perillas de similitud semántica y ventana FTS", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await pool.query(
      `TRUNCATE leyes, leyes_articulos, raw_parlamento_leyes_promulgadas,
                raw_impo_textos_leyes, busqueda_vocabulario, scraper_estado
       RESTART IDENTITY CASCADE`,
    );
    await sembrarVentanaFts();
    await sembrarIndependenciaPerillas();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(() => limpiarCacheBusqueda());

  it("BUSCAR_CANDIDATOS_FTS=2: total queda truncado a la ventana FTS pero totalCoincidencias cuenta las 4 leyes", async () => {
    // Ejercita la rama de totalCoincidenciasCascadaLeyes (leyes-matching.ts)
    // que solo recuenta con count(*) exacto cuando la ventana FTS se truncó
    // al tope (candidatosFts) — fija el invariante que usa la UI para el
    // cartel "N coincidencias · mostrando las M más relevantes".
    const r = await request(app).get("/api/buscar/leyes?q=despido");
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(2);
    expect(r.body.totalCoincidencias).toBe(4);
  });

  it("registra en busquedas_log.total el totalCoincidencias honesto, no el total navegable truncado", async () => {
    // Antes de la búsqueda híbrida, busquedas_log.total guardaba un count
    // exacto — para no romper la comparabilidad con el histórico (y porque
    // /api/admin/busquedas/agregados calcula su métrica de "sin resultados"
    // sobre esta columna: total = 0), server.ts debe seguir registrando el
    // conteo honesto de coincidencias, no el tamaño de la página navegable
    // (que la ventana FTS puede truncar). Canal PÚBLICO: el admin
    // deliberadamente no loguea (ver suite de api.int.test.ts).
    //
    // Palabra propia (no "despido", ya usado por otro test de este archivo)
    // para que la q sea única e irrepetible: así se puede filtrar
    // busquedas_log por q sin pisarse con otras filas y sin depender de
    // "la última insertada" (ese patrón de count/orden es justo lo flaky que
    // se corrigió en api.int.test.ts). 3 leyes con BUSCAR_CANDIDATOS_FTS=2
    // reproducen la misma truncación: total=2 (ventana) vs
    // totalCoincidencias=3 (recuento exacto).
    const palabra = `arrendaticioxyz${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    for (let i = 0; i < 3; i++) {
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, $2, 'Ley de prueba de logueo honesto', '2020-01-01', $3, 'completo')`,
        [`parlamento-ley-log-honesto-${i}-${palabra}`, 70001 + i, `Regula el ${palabra} en todo el territorio.`],
      );
    }

    const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(palabra)}`);
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(2);
    expect(r.body.totalCoincidencias).toBe(3);

    // Fire-and-forget: puede tardar un instante en insertarse tras res.json().
    let fila: { total: number } | undefined;
    for (let i = 0; i < 20 && !fila; i++) {
      await new Promise(res => setTimeout(res, 25));
      const filas = await pool.query("SELECT total FROM busquedas_log WHERE q = $1", [palabra]);
      fila = filas.rows[0];
    }
    expect(fila).toBeDefined();
    expect(fila!.total).toBe(r.body.totalCoincidencias);
    expect(fila!.total).not.toBe(r.body.total);
  });

  it("BUSCAR_UMBRAL_SIM_SEMANTICA_LEYES=0.9 vs UMBRAL_SIM_SEMANTICA=0.85: cada endpoint usa SU perilla", async () => {
    // Este es el test que fija que /api/buscar/articulos y /api/buscar/leyes
    // usan cada uno su propia perilla de umbral semántico: si un refactor
    // las cruza (p.ej. ambos terminan usando UMBRAL_SIM_SEMANTICA), este test
    // se cae. Con similitud 0.88: pasa el umbral de artículos (0.85) pero NO
    // el de leyes (0.9), configurado por env a 0.9 en este archivo.
    const q = "eutanasia";

    const articulos = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent(q));
    expect(articulos.status).toBe(200);
    const hitArticulo = articulos.body.data.find(
      (a: { fuente_id: string }) => a.fuente_id === "parlamento-ley-60001",
    );
    expect(hitArticulo).toBeDefined();
    expect(hitArticulo.origen).toBe("semantica");

    const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(leyes.status).toBe(200);
    const hitLey = leyes.body.data.find(
      (l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-60001",
    );
    expect(hitLey).toBeUndefined();
  });
});
