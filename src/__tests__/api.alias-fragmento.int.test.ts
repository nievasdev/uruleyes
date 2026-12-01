/**
 * Test de INTEGRACIÓN del fragmento de la norma promovida por ALIAS que
 * INSERTA (la norma no vino ni del FTS ni de la semántica). Hallazgo 🟠 #1
 * del code review de la rama refactor (2026-08-14): el handler de
 * /api/buscar/leyes calculaba los ids "nombrados por título" solo con los
 * títulos de `datosCandidatos` (= ftsIds ∪ semIds), así que el id insertado
 * por el alias quedaba afuera y el fragmento salía de un artículo profundo
 * (el art. 187 del Código Civil) en vez del prefijo de la ley — la
 * regresión exacta que el PR #36 vino a evitar.
 *
 * Cómo se reproduce el caso real ("codigo civil" deja al Código Civil fuera
 * de la ventana FTS): BUSCAR_CANDIDATOS_FTS=1 + una norma "ruido" que le
 * gana por ts_rank. El ruido es una MODIFICATORIA para que la REGLA 1
 * (promoción por título) no la toque. La semántica va apagada (FTS puro y
 * determinista, sin modelo ONNX), mismo mock que
 * api.promocion-titulo.int.test.ts.
 *
 * Archivo APARTE porque CANDIDATOS_FTS es constante de módulo: se fija con
 * vi.hoisted ANTES de que se evalúe cualquier import, y todo lo de api/ se
 * importa dinámicamente en beforeAll.
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";

vi.hoisted(() => {
  process.env.BUSCAR_CANDIDATOS_FTS = "1";
});

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => false),
  embeberConsulta: vi.fn(async () => []),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

// Mismo fuente_id al que apunta el alias sembrado por ejecutarMigraciones()
// ("codigo civil" → migrations.ts, ALIAS de códigos).
const FUENTE_CC = "impo-codigo-codigo-civil";
const FUENTE_RUIDO = "parlamento-ley-78001";
const Q = "codigo civil";

const TEXTO_ARRANQUE_CC = "Disposiciones generales sobre el estado civil de las personas.";
// Menciona "Código Civil" a propósito: es lo que hace que el LATERAL de
// sqlDetallesLeyes lo elija como fuente del fragmento si la norma NO está
// marcada como nombrada por título (el bug).
const TEXTO_ART_187_CC =
  "Las medidas provisionales de divorcio previstas en este Código Civil se rigen por el presente artículo.";

async function sembrar(): Promise<void> {
  await pool.query(`TRUNCATE leyes, leyes_articulos RESTART IDENTITY CASCADE`);

  // EL CÓDIGO CIVIL: una sola mención de los términos en el texto (queda
  // debajo del ruido por ts_rank → fuera de la ventana FTS de 1).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
     VALUES ($1, NULL, 'codigo', 'Código Civil', '1868-01-01', $2, 'completo', 'vigente')`,
    [FUENTE_CC, TEXTO_ARRANQUE_CC],
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
       ($1, 1, '1', $2),
       ($1, 187, '187', $3)`,
    [FUENTE_CC, TEXTO_ARRANQUE_CC, TEXTO_ART_187_CC],
  );

  // EL RUIDO: modificatoria (no promovible por título) que repite los
  // términos en título y texto para ganarle al Código Civil por ts_rank.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
     VALUES ($1, 78001, 'MODIFICACIONES AL CODIGO CIVIL', '2020-01-01', $2, 'completo', 'vigente')`,
    [
      FUENTE_RUIDO,
      "Se modifica el codigo civil. El codigo civil queda redactado asi. " +
        "Toda referencia al codigo civil se entendera hecha al codigo civil modificado.",
    ],
  );
}

suite("API de integración — fragmento de la norma insertada por alias", () => {
  let app: Express;
  let setAliasLeyes: (mapa: Record<string, number | string>) => void;
  let recargarAliasLeyes: () => Promise<void>;
  let limpiarCacheBusqueda: () => void;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
    ({ setAliasLeyes } = await import("../api/buscar/interpretar.js"));
    ({ recargarAliasLeyes } = await import("../comun/alias-leyes-db.js"));
    ({ limpiarCacheBusqueda } = await import("../api/middleware.js"));
    await recargarAliasLeyes();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("precondición: sin el alias, el Código Civil NO entra (quedó fuera de la ventana FTS)", async () => {
    // Si esto dejara de cumplirse, el test de abajo pasaría trivialmente:
    // el Código Civil vendría del FTS y ya tendría su título en
    // datosCandidatos, sin inserción de por medio.
    setAliasLeyes({});
    try {
      limpiarCacheBusqueda();
      const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((l: { fuente_id: string }) => l.fuente_id);
      expect(fuentes).toContain(FUENTE_RUIDO);
      expect(fuentes).not.toContain(FUENTE_CC);
    } finally {
      await recargarAliasLeyes();
    }
  });

  it("con el alias: el Código Civil queda primero y su fragmento sale del prefijo, no del art. 187", async () => {
    limpiarCacheBusqueda();
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(r.status).toBe(200);
    expect(r.body.data[0].fuente_id).toBe(FUENTE_CC);
    const hit = r.body.data[0];
    expect(hit.articulo).toBeNull();
    expect(hit.fragmento).not.toContain("divorcio");
  });

  it("la query extra de títulos se paga SOLO cuando el alias insertó: sin inserción, una sola", async () => {
    // Fija el ahorro de roundtrip del port (dfc4102): los títulos salen de
    // datosCandidatos y solo se completan los ids de la página que faltan.
    const SQL_TITULOS = "SELECT l.id, l.titulo, l.vigencia FROM leyes l";
    const espia = vi.spyOn(pool, "query");
    const contarTitulos = () =>
      espia.mock.calls.filter(([sql]) => typeof sql === "string" && sql.includes(SQL_TITULOS)).length;
    try {
      setAliasLeyes({});
      limpiarCacheBusqueda();
      await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
      expect(contarTitulos()).toBe(1);

      espia.mockClear();
      await recargarAliasLeyes();
      limpiarCacheBusqueda();
      await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
      expect(contarTitulos()).toBe(2);
    } finally {
      espia.mockRestore();
      await recargarAliasLeyes();
    }
  });

  it("el ruido (modificatoria, sí vino del FTS) conserva su fragmento normal", async () => {
    // Control: el fix completa títulos SOLO de los ids faltantes; no cambia
    // qué normas se consideran nombradas por título.
    limpiarCacheBusqueda();
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    const ruido = r.body.data.find((l: { fuente_id: string }) => l.fuente_id === FUENTE_RUIDO);
    expect(ruido).toBeDefined();
    expect(ruido.fragmento).toContain("<b>");
  });
});
