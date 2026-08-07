/**
 * Tests de INTEGRACIÓN de los endpoints de jurisprudencia (/api/sentencias*,
 * /api/buscar/sentencias, /api/leyes/:fuenteId/sentencias) contra un Postgres
 * real. Mismo patrón que api.int.test.ts: describe.skip si no hay
 * TEST_DATABASE_URL, migraciones + seed en beforeAll, supertest sobre
 * crearApp().
 *
 * Seed con fuente_id prefijados 'test-bjn-*' (sentencias) y
 * 'test-bjn-ley-*' (la ley de cruce) para poder limpiarlos con un DELETE
 * dirigido en afterAll sin pisar otras suites que compartan la base.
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

interface SentenciaSeed {
  fuenteId: string;
  numero: string;
  anio: number;
  sede: string;
  tipo: string;
  importancia: string;
  fecha: string;
  resumen: string | null;
  descriptores: string[];
  texto: string;
}

const SENTENCIAS: SentenciaSeed[] = [
  {
    fuenteId: "test-bjn-1",
    numero: "10",
    anio: 2020,
    sede: "Tribunal Apelaciones Civil 1ºTº",
    tipo: "DEFINITIVA",
    importancia: "ALTA",
    fecha: "2020-06-10",
    resumen: "Desalojo por falta de pago de arrendamiento rural",
    descriptores: ["DERECHO CIVIL->ARRENDAMIENTO->DESALOJO"],
    texto:
      "El Tribunal confirma la sentencia de desalojo por falta de pago del arrendamiento rural, " +
      "conforme al artículo 64 de la ley 19.315 y al decreto-ley 14.219 sobre arrendamientos rurales.",
  },
  {
    fuenteId: "test-bjn-2",
    numero: "20",
    anio: 2021,
    sede: "Suprema Corte de Justicia",
    tipo: "DEFINITIVA",
    importancia: "BAJA",
    fecha: "2021-03-01",
    resumen: "Casación laboral por despido",
    descriptores: [],
    texto: "La Corte casa la sentencia de segunda instancia en materia de despido, citando la ley 18.331.",
  },
  {
    fuenteId: "test-bjn-3",
    numero: "5",
    anio: 2019,
    sede: "Tribunal Apelaciones Familia 1 T",
    tipo: "INTERLOCUTORIA",
    importancia: "MEDIA",
    fecha: "2019-11-20",
    resumen: null,
    descriptores: [],
    texto: "Cuestión de competencia en pensión alimenticia planteada por vía incidental.",
  },
];

interface CitaSeed {
  fuenteId: string;
  tipoNorma: string;
  numeroNorma: number;
  articulo: string | null;
}

const CITAS: CitaSeed[] = [
  { fuenteId: "test-bjn-1", tipoNorma: "ley", numeroNorma: 19315, articulo: "64" },
  { fuenteId: "test-bjn-1", tipoNorma: "decreto_ley", numeroNorma: 14219, articulo: null },
  { fuenteId: "test-bjn-2", tipoNorma: "ley", numeroNorma: 18331, articulo: null },
];

async function sembrar(pool: Pool): Promise<void> {
  // Limpieza idempotente (por si la base de test se reutiliza entre corridas).
  await pool.query(`DELETE FROM sentencias WHERE fuente_id LIKE 'test-bjn-%'`);
  await pool.query(`DELETE FROM leyes WHERE fuente_id LIKE 'test-bjn-%'`);

  const idPorFuente = new Map<string, number>();
  for (const s of SENTENCIAS) {
    const r = await pool.query<{ id: number }>(
      `INSERT INTO sentencias
         (fuente_id, numero, anio, sede, tipo, importancia, fecha_sentencia, resumen, descriptores, descriptores_texto, texto)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        s.fuenteId, s.numero, s.anio, s.sede, s.tipo, s.importancia, s.fecha, s.resumen,
        s.descriptores, s.descriptores.join(" ") || null, s.texto,
      ],
    );
    idPorFuente.set(s.fuenteId, r.rows[0].id);
  }

  for (const c of CITAS) {
    await pool.query(
      `INSERT INTO sentencias_citas (sentencia_id, tipo_norma, numero_norma, articulo)
       VALUES ($1, $2, $3, $4)`,
      [idPorFuente.get(c.fuenteId), c.tipoNorma, c.numeroNorma, c.articulo],
    );
  }

  // Ley de cruce para /api/leyes/:fuenteId/sentencias.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('test-bjn-ley-19315', 19315, 'Ley de arrendamientos rurales', '2014-01-01',
             'Texto mínimo de la ley 19.315.', 'completo')`,
  );
}

suite("API de jurisprudencia (/api/sentencias*, /api/buscar/sentencias)", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar(pool);
    app = crearApp();
  });

  // Cada test parte con el cache de búsquedas vacío: si no, un test que
  // siembra datos nuevos y repite una URL ya pedida antes lee la respuesta
  // cacheada (ver limpiarCacheBusqueda en middleware.ts).
  beforeEach(() => limpiarCacheBusqueda());

  afterAll(async () => {
    await pool.query(`DELETE FROM sentencias WHERE fuente_id LIKE 'test-bjn-%'`);
    await pool.query(`DELETE FROM leyes WHERE fuente_id LIKE 'test-bjn-%'`);
    await pool.end();
  });

  describe("GET /api/sentencias (listado)", () => {
    it("200 → envelope paginado, sin texto pero con texto_length, orden fecha DESC", async () => {
      const r = await request(app).get("/api/sentencias?pageSize=100");
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ page: 1, pageSize: 100 });
      expect(typeof r.body.total).toBe("number");
      expect(typeof r.body.totalPages).toBe("number");
      expect(r.body.total).toBeGreaterThanOrEqual(3);

      const fuentes = r.body.data.map((s: { fuente_id: string }) => s.fuente_id);
      expect(fuentes).toEqual(expect.arrayContaining(["test-bjn-1", "test-bjn-2", "test-bjn-3"]));

      for (const fila of r.body.data) {
        expect(fila.texto).toBeUndefined();
        expect(typeof fila.texto_length).toBe("number");
      }

      // Orden por fecha_sentencia DESC: dentro de nuestro seed, 2021 > 2020 > 2019.
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bjn-"));
      const idx = (fid: string) => propias.findIndex((s: { fuente_id: string }) => s.fuente_id === fid);
      expect(idx("test-bjn-2")).toBeLessThan(idx("test-bjn-1"));
      expect(idx("test-bjn-1")).toBeLessThan(idx("test-bjn-3"));
    });

    it("?importancia=ALTA → solo test-bjn-1", async () => {
      const r = await request(app).get("/api/sentencias?importancia=ALTA&pageSize=100");
      expect(r.status).toBe(200);
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bjn-"));
      expect(propias.map((s: { fuente_id: string }) => s.fuente_id)).toEqual(["test-bjn-1"]);
    });

    it("?importancia=banana → 400", async () => {
      const r = await request(app).get("/api/sentencias?importancia=banana");
      expect(r.status).toBe(400);
    });

    it("?tipo=INTERLOCUTORIA → solo test-bjn-3", async () => {
      const r = await request(app).get("/api/sentencias?tipo=INTERLOCUTORIA&pageSize=100");
      expect(r.status).toBe(200);
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bjn-"));
      expect(propias.map((s: { fuente_id: string }) => s.fuente_id)).toEqual(["test-bjn-3"]);
    });

    it("?anio=2021 → solo test-bjn-2", async () => {
      const r = await request(app).get("/api/sentencias?anio=2021&pageSize=100");
      expect(r.status).toBe(200);
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bjn-"));
      expect(propias.map((s: { fuente_id: string }) => s.fuente_id)).toEqual(["test-bjn-2"]);
    });

    it("?sede=suprema → ILIKE contains, case-insensitive, solo test-bjn-2", async () => {
      const r = await request(app).get("/api/sentencias?sede=suprema&pageSize=100");
      expect(r.status).toBe(200);
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bjn-"));
      expect(propias.map((s: { fuente_id: string }) => s.fuente_id)).toEqual(["test-bjn-2"]);
    });
  });

  describe("GET /api/sentencias/:fuenteId (detalle)", () => {
    it("200 → texto completo, citas (2), sin tsv", async () => {
      const r = await request(app).get("/api/sentencias/test-bjn-1");
      expect(r.status).toBe(200);
      expect(r.body.texto).toContain("arrendamiento");
      expect(r.body.tsv).toBeUndefined();
      expect(r.body.citas).toHaveLength(2);
      const conArticulo = r.body.citas.find((c: { articulo: string | null }) => c.articulo === "64");
      expect(conArticulo).toBeDefined();
      expect(conArticulo.numero_norma).toBe(19315);
    });

    it("404 si no existe", async () => {
      const r = await request(app).get("/api/sentencias/no-existe");
      expect(r.status).toBe(404);
    });
  });

  describe("GET /api/buscar/sentencias (búsqueda FTS + citas)", () => {
    it("?q=arrendamiento → encuentra test-bjn-1, modo and, fragmento y rank presentes", async () => {
      const r = await request(app).get("/api/buscar/sentencias?q=arrendamiento&pageSize=50");
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("and");
      const hit = r.body.data.find((s: { fuente_id: string }) => s.fuente_id === "test-bjn-1");
      expect(hit).toBeDefined();
      expect(hit.fragmento).toBeTruthy();
      expect(typeof hit.rank).toBe("number");
      expect(r.body.total).toBeGreaterThanOrEqual(1);
    });

    it("?q=ley 19315 → modo citas, devuelve test-bjn-1 con articulo_citado 64", async () => {
      const r = await request(app).get("/api/buscar/sentencias?q=" + encodeURIComponent("ley 19315") + "&pageSize=50");
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("citas");
      const hit = r.body.data.find((s: { fuente_id: string }) => s.fuente_id === "test-bjn-1");
      expect(hit).toBeDefined();
      expect(hit.articulo_citado).toBe("64");
    });

    it("q vacío → 400", async () => {
      const r = await request(app).get("/api/buscar/sentencias");
      expect(r.status).toBe(400);
    });

    it("?q=despido&importancia=ALTA → 0 resultados (test-bjn-2 es BAJA)", async () => {
      const r = await request(app).get("/api/buscar/sentencias?q=despido&importancia=ALTA&pageSize=50");
      expect(r.status).toBe(200);
      const propias = r.body.data.filter((s: { fuente_id: string }) => s.fuente_id.startsWith("test-bjn-"));
      expect(propias).toHaveLength(0);
    });

    it("?q=despido sin filtro → encuentra test-bjn-2", async () => {
      const r = await request(app).get("/api/buscar/sentencias?q=despido&pageSize=50");
      expect(r.status).toBe(200);
      const hit = r.body.data.find((s: { fuente_id: string }) => s.fuente_id === "test-bjn-2");
      expect(hit).toBeDefined();
    });
  });

  describe("GET /api/leyes/:fuenteId/sentencias (jurisprudencia que cita una norma)", () => {
    it("200 → {fuenteId,total,data} con test-bjn-1", async () => {
      const r = await request(app).get("/api/leyes/test-bjn-ley-19315/sentencias");
      expect(r.status).toBe(200);
      expect(r.body.fuenteId).toBe("test-bjn-ley-19315");
      expect(typeof r.body.total).toBe("number");
      const hit = r.body.data.find((s: { fuente_id: string }) => s.fuente_id === "test-bjn-1");
      expect(hit).toBeDefined();
    });

    it("404 si la ley no existe", async () => {
      const r = await request(app).get("/api/leyes/no-existe-fuente/sentencias");
      expect(r.status).toBe(404);
    });
  });

  describe("log de búsquedas (busquedas_log, endpoint='sentencias')", () => {
    it("una búsqueda de sentencias registra una fila con endpoint='sentencias'", async () => {
      const antes = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;
      // pageSize único (33) para no pisar la caché de búsqueda con los tests anteriores.
      await request(app).get("/api/buscar/sentencias?q=arrendamiento&pageSize=33");

      // Fire-and-forget: puede tardar un instante en insertarse tras res.json().
      let despues = antes;
      for (let i = 0; i < 20 && despues <= antes; i++) {
        await new Promise(r => setTimeout(r, 25));
        despues = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;
      }
      expect(despues).toBeGreaterThan(antes);

      const fila = (
        await pool.query(`SELECT endpoint, q FROM busquedas_log ORDER BY id DESC LIMIT 1`)
      ).rows[0];
      expect(fila.endpoint).toBe("sentencias");
      expect(fila.q).toBe("arrendamiento");
    });
  });
});
