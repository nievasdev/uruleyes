/**
 * Tests de INTEGRACIÓN de bordes de /api/buscar/sentencias, jurisprudencia
 * de una norma (/api/leyes/:fuenteId/sentencias) y validaciones públicas
 * varias (sentencias/raw/leyes/articulos). Task 3 del plan de cobertura de
 * src/api/** (ver .superpowers/sdd/2026-09-21-cobertura-api-100/).
 *
 * Archivo APARTE de sentencias-api.int.test.ts porque necesita su propio
 * seed (3 sentencias con fechas bien separadas + una cita a un decreto con
 * año recortado estilo IMPO) para ejercitar los filtros de fecha del
 * intérprete y el modo 'citas' por decreto sin pisar el seed existente.
 * Mismo patrón: describe.skip si no hay TEST_DATABASE_URL, migraciones +
 * seed en beforeAll, supertest sobre crearApp().
 */
import { describe, it, beforeAll, afterAll, beforeEach, expect } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Fuente de la norma de cruce: decreto con año recortado estilo IMPO
// (324/007 → 2007), mismo caso que project_busqueda_decreto_anio_recortado.
const FUENTE_DECRETO = "impo-decreto-324-2007";

interface SentenciaSeed {
  fuenteId: string;
  numero: string;
  anio: number;
  fecha: string;
  texto: string;
}

const SENTENCIAS: SentenciaSeed[] = [
  {
    fuenteId: "test-bordes-bjn-1",
    numero: "1",
    anio: 2018,
    fecha: "2018-04-01",
    texto: "Sentencia sobre despido antes de la reforma, sin relación con decretos citados.",
  },
  {
    fuenteId: "test-bordes-bjn-2",
    numero: "2",
    anio: 2022,
    fecha: "2022-04-01",
    texto: "Sentencia sobre despido posterior, confirma la indemnización correspondiente.",
  },
  {
    fuenteId: "test-bordes-bjn-3",
    numero: "3",
    anio: 2023,
    fecha: "2023-01-01",
    texto: "Sentencia que cita el decreto 324/007 sobre régimen de trabajo rural.",
  },
];

async function sembrar(pool: Pool): Promise<void> {
  await pool.query(`DELETE FROM sentencias WHERE fuente_id LIKE 'test-bordes-bjn-%'`);
  await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE_DECRETO]);

  const idPorFuente = new Map<string, number>();
  for (const s of SENTENCIAS) {
    const r = await pool.query<{ id: number }>(
      `INSERT INTO sentencias (fuente_id, numero, anio, sede, tipo, importancia, fecha_sentencia, resumen, texto)
       VALUES ($1, $2, $3, 'Suprema Corte de Justicia', 'DEFINITIVA', 'MEDIA', $4, NULL, $5)
       RETURNING id`,
      [s.fuenteId, s.numero, s.anio, s.fecha, s.texto],
    );
    idPorFuente.set(s.fuenteId, r.rows[0].id);
  }

  // La sentencia 3 cita el decreto 324/007 (año recortado normalizado a 2007).
  await pool.query(
    `INSERT INTO sentencias_citas (sentencia_id, tipo_norma, numero_norma, anio_norma, articulo)
     VALUES ($1, 'decreto', 324, 2007, NULL)`,
    [idPorFuente.get("test-bordes-bjn-3")],
  );

  // Norma de cruce para /api/leyes/:fuenteId/sentencias con tipo_norma=decreto.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma, fecha_promulgacion, texto_completo, acceso)
     VALUES ($1, 324, 'Decreto 324/007 sobre trabajo rural', 'decreto', 2007, '2007-08-10',
             'Texto mínimo del decreto 324/007.', 'completo')`,
    [FUENTE_DECRETO],
  );
}

suite("Bordes de jurisprudencia + validaciones públicas (Task 3 cobertura)", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar(pool);
    app = crearApp();
  });

  beforeEach(() => limpiarCacheBusqueda());

  afterAll(async () => {
    await pool.query(`DELETE FROM sentencias WHERE fuente_id LIKE 'test-bordes-bjn-%'`);
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE_DECRETO]);
    await pool.end();
  });

  describe("GET /api/buscar/sentencias — filtros de fecha y citas por decreto", () => {
    it("?q=después de 2020 (solo filtro de fecha, sin texto) → modo filtros, orden fecha DESC", async () => {
      const r = await request(app).get(
        "/api/buscar/sentencias?q=" + encodeURIComponent("después de 2020") + "&pageSize=50",
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("filtros");

      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bordes-bjn-"));
      // Solo bjn-2 (2022) y bjn-3 (2023) caen en desde=2021-01-01; bjn-1 (2018) queda afuera.
      expect(propias.map((s: { fuente_id: string }) => s.fuente_id)).toEqual([
        "test-bordes-bjn-3",
        "test-bordes-bjn-2",
      ]);
    });

    it("?q=despido antes de 2019 → solo la sentencia de 2018", async () => {
      const r = await request(app).get(
        "/api/buscar/sentencias?q=" + encodeURIComponent("despido antes de 2019") + "&pageSize=50",
      );
      expect(r.status).toBe(200);
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bordes-bjn-"));
      expect(propias.map((s: { fuente_id: string }) => s.fuente_id)).toEqual(["test-bordes-bjn-1"]);
    });

    it("?q=despido después de 2020 → solo la sentencia de 2022", async () => {
      const r = await request(app).get(
        "/api/buscar/sentencias?q=" + encodeURIComponent("despido después de 2020") + "&pageSize=50",
      );
      expect(r.status).toBe(200);
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bordes-bjn-"));
      expect(propias.map((s: { fuente_id: string }) => s.fuente_id)).toEqual(["test-bordes-bjn-2"]);
    });

    it("?q=decreto 324/007 → modo citas, devuelve la sentencia que lo cita", async () => {
      const r = await request(app).get(
        "/api/buscar/sentencias?q=" + encodeURIComponent("decreto 324/007") + "&pageSize=50",
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("citas");
      const hit = r.body.data.find((s: { fuente_id: string }) => s.fuente_id === "test-bordes-bjn-3");
      expect(hit).toBeDefined();
    });
  });

  describe("GET /api/leyes/:fuenteId/sentencias — jurisprudencia de un decreto", () => {
    it("200 con la sentencia citante del decreto 324/007", async () => {
      const r = await request(app).get(`/api/leyes/${FUENTE_DECRETO}/sentencias`);
      expect(r.status).toBe(200);
      expect(r.body.fuenteId).toBe(FUENTE_DECRETO);
      const hit = r.body.data.find((s: { fuente_id: string }) => s.fuente_id === "test-bordes-bjn-3");
      expect(hit).toBeDefined();
    });
  });

  describe("GET /api/sentencias — validaciones públicas", () => {
    it("?anio=abc → 400", async () => {
      const r = await request(app).get("/api/sentencias?anio=abc");
      expect(r.status).toBe(400);
    });

    it("?tipo=xxx → 400", async () => {
      const r = await request(app).get("/api/sentencias?tipo=xxx");
      expect(r.status).toBe(400);
    });
  });

  describe("GET /api/raw/impo-textos-leyes/:fuenteId — 404", () => {
    it("fuenteId inexistente → 404", async () => {
      const r = await request(app).get("/api/raw/impo-textos-leyes/no-existe");
      expect(r.status).toBe(404);
    });
  });

  describe("Búsquedas sin términos ni filtros → 400", () => {
    it("GET /api/buscar/leyes?q=ley → 400 (solo stopword de dominio, sin filtros)", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=ley");
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("No se pudo interpretar la búsqueda (sin términos ni filtros)");
    });

    it("GET /api/buscar/articulos?q=ley → 400 (solo stopword de dominio, sin filtros)", async () => {
      const r = await request(app).get("/api/buscar/articulos?q=ley");
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("No se pudo interpretar la búsqueda (sin términos ni filtros)");
    });

    it("GET /api/buscar/articulos sin q → 400 (falta el parámetro, ni siquiera llega a interpretar)", async () => {
      const r = await request(app).get("/api/buscar/articulos");
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Falta el parámetro q (texto a buscar)");
    });

    it("GET /api/buscar/sentencias sin q → 400 (falta el parámetro, ni siquiera llega a interpretar)", async () => {
      const r = await request(app).get("/api/buscar/sentencias");
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Falta el parámetro q (texto a buscar)");
    });

    it("GET /api/buscar/sentencias?importancia=INVALIDA → 400 (filtrosSentencias corta antes de interpretar filtros de fecha, sentencias.ts:65)", async () => {
      // filtrosSentencias() devuelve null (ya respondió el 400) y el handler
      // corta ahí mismo — sin este `if (clausulas === null) return;` seguiría
      // armando la query con una respuesta ya enviada (doble respuesta).
      const r = await request(app).get("/api/buscar/sentencias?q=despido&importancia=INVALIDA");
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Parámetro importancia inválido (usar: ALTA|MEDIA|BAJA)");
    });

    it("GET /api/buscar/sentencias?tipo=INVALIDO → 400 (mismo corte temprano)", async () => {
      const r = await request(app).get("/api/buscar/sentencias?q=despido&tipo=INVALIDO");
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Parámetro tipo inválido (usar: DEFINITIVA|INTERLOCUTORIA)");
    });
  });

  describe("GET /api/buscar/sentencias sin ningún filtro estructurado (solo stopwords, sin sede/tipo/importancia/fecha)", () => {
    it("q='la de' (puras stopwords, sin querystring extra): lista TODAS las sentencias sin WHERE (sentencias.ts:138)", async () => {
      // filtrosSentencias() no agrega nada (sin ?sede/?importancia/?tipo) y
      // el pre-parser no extrae fechas de "la de" — clausulas queda [] y el
      // `where = clausulas.length > 0 ? ... : ""` cae al string vacío: un
      // SELECT sin WHERE sobre toda la tabla `sentencias`. Comparamos contra
      // un COUNT(*) crudo en vez de un número fijo porque la tabla es
      // compartida entre archivos de test (fileParallelism: false).
      const totalReal = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM sentencias`);
      const r = await request(app).get("/api/buscar/sentencias?q=" + encodeURIComponent("la de"));
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("filtros");
      expect(r.body.total).toBe(parseInt(totalReal.rows[0].n, 10));
    });
  });
});
