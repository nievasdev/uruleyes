/**
 * Tests de INTEGRACIÓN del API (src/server.ts) contra un Postgres real.
 *
 * Se ejecutan SOLO si hay TEST_DATABASE_URL (si no, se auto-saltean). Corren
 * con su propia config (vitest.int.config.ts) — el runner unitario los excluye.
 * El helper scripts/con-pg-efimero.sh levanta un Postgres descartable y setea
 * TEST_DATABASE_URL, así que `npm run test:int:efimero` los corre sin necesitar
 * una base pre-provisionada.
 *
 * Flujo: migraciones → seed de un par de leyes → supertest sobre crearApp().
 * No se siembran embeddings, así que la rama semántica queda inactiva
 * (haySemantica() = false) y se ejercita el camino FTS + RRF + paginación real
 * sin cargar el modelo ni la red.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import * as crypto from "node:crypto";
import { pool } from "../db";
import { ejecutarMigraciones } from "../migrations";
import { crearApp } from "../server";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

async function sembrar(pool: Pool): Promise<void> {
  // Limpieza idempotente (por si la base de test se reutiliza).
  await pool.query(
    `TRUNCATE leyes, leyes_articulos, raw_parlamento_leyes_promulgadas,
              raw_impo_textos_leyes, busqueda_vocabulario, scraper_estado
     RESTART IDENTITY CASCADE`,
  );

  // Tabla raw (para /api/raw/parlamento-leyes-promulgadas).
  await pool.query(
    `INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, año_consultado, payload)
     VALUES ($1, $2, $3)`,
    ["parlamento-ley-20000", 2021, JSON.stringify({ Numero_de_Ley: "20000", Titulo: "Ley de despido" })],
  );

  // Texto raw de IMPO (para /api/raw/impo-textos-leyes y su detalle).
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ($1, $2, 'completado', $3)`,
    ["parlamento-ley-20000", "https://www.impo.com.uy/bases/leyes/20000-2021", "<html><body>Texto de prueba</body></html>"],
  );

  // Leyes normalizadas (tsv se genera solo a partir de título/resumen/texto).
  const leyes: Array<[string, number, string, string, string, string[], string, string]> = [
    [
      "parlamento-ley-20000", 20000, "Ley de despido y trabajo", "2021-05-10",
      "Regula el despido de los trabajadores y su indemnización.", ["laboral"],
      "El trabajador despedido tiene derecho a indemnización por despido.\n\nEl empleador debe preavisar el despido.", "completo",
    ],
    [
      "parlamento-ley-19999", 19999, "Ley de arrendamiento de vivienda", "2019-03-01",
      "Regula el arrendamiento de inmuebles destinados a vivienda.", ["vivienda"],
      "El arrendatario debe pagar el arrendamiento en plazo.", "completo",
    ],
  ];
  for (const [fid, num, titulo, fecha, resumen, temas, texto, acceso] of leyes) {
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, resumen, temas, temas_texto, texto_completo, acceso)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [fid, num, titulo, fecha, resumen, temas, temas.join(" "), texto, acceso],
    );
  }

  // Par vigente/derogada con título y texto IDÉNTICOS (mismo ts_rank) para
  // probar la penalización por derogación: sin penalización, el desempate
  // numero_ley DESC pondría primero a la derogada (20003 > 20002); con
  // penalización debe caer debajo de la vigente. Término propio ("concurso")
  // para no alterar los conteos de los tests de "despido".
  const TEXTO_CONCURSO = "El concurso de acreedores se decreta judicialmente.";
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia, derogada_por)
     VALUES ('parlamento-ley-20002', 20002, 'Ley de concurso de acreedores', '2022-01-01', $1, 'completo', 'vigente', NULL),
            ('parlamento-ley-20003', 20003, 'Ley de concurso de acreedores', '2010-01-01', $1, 'completo', 'derogada', 'Ley Nº 20.002 de 01/01/2022 artículo 10')`,
    [TEXTO_CONCURSO],
  );

  // Decreto del Poder Ejecutivo (mismo tema "despido" que la ley 20000, para
  // poder distinguir por tipo_norma en los tests del filtro `tipo`).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, anio_norma, titulo, fecha_promulgacion, resumen, temas, temas_texto, texto_completo, acceso)
     VALUES ($1, $2, 'decreto', $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      "impo-decreto-86-2025", 86, 2025, "Decreto reglamentario de despido",
      "2025-06-01", "Reglamenta el procedimiento de despido.", ["laboral"], "laboral",
      "El empleador debe notificar el despido por escrito.", "completo",
    ],
  );

  // Artículos (la unidad de búsqueda). Ley 20000 con dos que mencionan "despido".
  const arts: Array<[string, number, string, string]> = [
    ["parlamento-ley-20000", 1, "1", "El trabajador despedido tiene derecho a indemnización por despido."],
    ["parlamento-ley-20000", 2, "2", "El empleador debe preavisar el despido con antelación."],
    ["parlamento-ley-19999", 1, "1", "El arrendatario debe pagar el arrendamiento en plazo."],
    ["parlamento-ley-20002", 1, "1", TEXTO_CONCURSO],
    ["parlamento-ley-20003", 1, "1", TEXTO_CONCURSO],
    ["impo-decreto-86-2025", 1, "1", "El empleador debe notificar el despido por escrito."],
  ];
  for (const [fid, ord, numero, texto] of arts) {
    await pool.query(
      `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, $2, $3, $4)`,
      [fid, ord, numero, texto],
    );
  }

  // Constitución mínima (tipo_norma='constitucion', numero_ley NULL): para
  // probar el filtro "artículo N de la constitución" sin depender de scrapear
  // el documento real de IMPO. Un artículo con el mismo número (26) que un
  // artículo de una ley, para verificar que sin soloConstitucion ambos
  // aparecen y con soloConstitucion solo el de la Constitución.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('impo-constitucion-1967', NULL, 'constitucion', 'Constitución de la República Oriental del Uruguay',
             '1967-02-02', 'A nadie se le aplicará la pena de muerte.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, $2, $3, $4)`,
    ["impo-constitucion-1967", 1, "26", "A nadie se le aplicará la pena de muerte."],
  );

  // Ley aparte (no una de las ya sembradas) con un artículo 26, para probar
  // que "artículo 26" sin filtro de Constitución trae ambos y con el filtro
  // solo el de la Constitución.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-20001', 20001, 'Ley cualquiera con artículo 26', '2021-01-01',
             'Artículo 26 de una ley común, no de la Constitución.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, $2, $3, $4)`,
    ["parlamento-ley-20001", 1, "26", "Artículo 26 de una ley común, no de la Constitución."],
  );
}

suite("API de integración (/api/*)", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar(pool);
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("GET /health → 200 { ok: true }", async () => {
    const r = await request(app).get("/health");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
  });

  it("GET /api/raw/parlamento-leyes-promulgadas → envelope paginado", async () => {
    const r = await request(app).get("/api/raw/parlamento-leyes-promulgadas?page=1&pageSize=10");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.data)).toBe(true);
    expect(r.body.total).toBeGreaterThanOrEqual(1);
    expect(r.body.page).toBe(1);
    expect(r.body.data[0].payload).toBeDefined();
  });

  it("GET /api/raw/impo-textos-leyes → lista sin html, con html_length", async () => {
    const lista = await request(app).get("/api/raw/impo-textos-leyes");
    expect(lista.status).toBe(200);
    expect(lista.body.data[0].html).toBeUndefined();
    expect(lista.body.data[0].html_length).toBeGreaterThan(0);

    const detalle = await request(app).get("/api/raw/impo-textos-leyes/parlamento-ley-20000");
    expect(detalle.status).toBe(200);
    expect(detalle.body.html).toContain("Texto de prueba");
  });

  it("GET /api/leyes → ordenado por numero_ley DESC, sin texto_completo", async () => {
    const r = await request(app).get("/api/leyes");
    expect(r.status).toBe(200);
    // 4 leyes base (20000,19999,20002,20003) + 1 decreto (86-2025) +
    // 1 Constitución (NULL) + 1 ley 20001 (artículo 26 de prueba).
    expect(r.body.total).toBe(7);
    expect(r.body.data[0].numero_ley).toBe(20003); // DESC
    expect(r.body.data[0].texto_completo).toBeUndefined();
    expect(r.body.data[0].texto_length).toBeGreaterThan(0);
  });

  it("GET /api/leyes/:id → 200 con artículos, y cachea (MISS → HIT)", async () => {
    const miss = await request(app).get("/api/leyes/parlamento-ley-20000");
    expect(miss.status).toBe(200);
    expect(miss.body.texto_completo).toBeTruthy();
    expect(miss.body.articulos).toHaveLength(2);
    expect(miss.headers["x-cache"]).toBe("MISS");

    const hit = await request(app).get("/api/leyes/parlamento-ley-20000");
    expect(hit.headers["x-cache"]).toBe("HIT");
  });

  it("GET /api/leyes/:id inexistente → 404", async () => {
    const r = await request(app).get("/api/leyes/parlamento-ley-99999");
    expect(r.status).toBe(404);
  });

  it("GET /api/buscar/leyes?q=despido → encuentra la ley con fragmento resaltado", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=despido");
    expect(r.status).toBe(200);
    expect(r.body.total).toBeGreaterThanOrEqual(1);
    const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 20000);
    expect(hit).toBeDefined();
    expect(hit.fragmento).toContain("<b>");
  });

  it("GET /api/buscar/leyes sin q → 400", async () => {
    const r = await request(app).get("/api/buscar/leyes");
    expect(r.status).toBe(400);
  });

  it("GET /api/buscar/leyes?q=ley 20000 → filtro exacto por número (modo filtros)", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("ley 20000"));
    expect(r.status).toBe(200);
    expect(r.body.modo).toBe("filtros");
    expect(r.body.filtros.numero_ley).toBe(20000);
    expect(r.body.data.every((l: { numero_ley: number }) => l.numero_ley === 20000)).toBe(true);
  });

  it("GET /api/buscar/leyes?q=inquilino → expande sinónimo a arrendatario", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=inquilino");
    expect(r.status).toBe(200);
    expect(r.body.sinonimos).toHaveProperty("inquilino");
    const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 19999);
    expect(hit).toBeDefined();
  });

  it("GET /api/buscar/articulos?q=despido → FTS puro (sin embeddings), origen fts", async () => {
    const r = await request(app).get("/api/buscar/articulos?q=despido");
    expect(r.status).toBe(200);
    expect(r.body.semantica).toBe(false); // no se sembraron embeddings
    expect(r.body.total).toBeGreaterThanOrEqual(2);
    expect(r.body.totalCoincidencias).toBeGreaterThanOrEqual(r.body.total);
    expect(r.body.data.every((a: { origen: string }) => a.origen === "fts")).toBe(true);
  });

  it("GET /api/buscar/articulos → paginación real (toda página alcanzable)", async () => {
    const p1 = await request(app).get("/api/buscar/articulos?q=despido&tipo=ley&pageSize=1&page=1");
    const p2 = await request(app).get("/api/buscar/articulos?q=despido&tipo=ley&pageSize=1&page=2");
    expect(p1.body.total).toBe(2);
    expect(p1.body.totalPages).toBe(2);
    expect(p1.body.data).toHaveLength(1);
    expect(p2.body.data).toHaveLength(1);
    // La página 2 trae un artículo distinto al de la 1 (no se repite ni queda vacía).
    expect(p2.body.data[0].id).not.toBe(p1.body.data[0].id);
  });

  it("GET /api/buscar/leyes?q=concurso → la derogada queda debajo de la vigente equivalente", async () => {
    // Título y texto idénticos → mismo ts_rank; sin penalización ganaría la
    // derogada por numero_ley DESC (20003 > 20002). La penalización la hunde.
    const r = await request(app).get("/api/buscar/leyes?q=concurso");
    expect(r.status).toBe(200);
    const nums = r.body.data.map((l: { numero_ley: number }) => l.numero_ley);
    expect(nums.indexOf(20002)).toBeLessThan(nums.indexOf(20003));
    const derogada = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 20003);
    expect(derogada.vigencia).toBe("derogada");
    expect(derogada.derogada_por).toContain("20.002");
  });

  it("GET /api/buscar/leyes?q=ley 20003 → por número la derogada se devuelve sin penalizar", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("ley 20003"));
    expect(r.status).toBe(200);
    expect(r.body.modo).toBe("filtros");
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].numero_ley).toBe(20003);
    expect(r.body.data[0].vigencia).toBe("derogada");
  });

  it("GET /api/buscar/articulos?q=concurso → el artículo de la derogada cae al fondo", async () => {
    const r = await request(app).get("/api/buscar/articulos?q=concurso");
    expect(r.status).toBe(200);
    const nums = r.body.data.map((a: { numero_ley: number }) => a.numero_ley);
    expect(nums.indexOf(20002)).toBeLessThan(nums.indexOf(20003));
    const derogado = r.body.data.find((a: { numero_ley: number }) => a.numero_ley === 20003);
    expect(derogado.vigencia).toBe("derogada");
  });

  it("GET /api/buscar/articulos repetido → caché de búsqueda (MISS → HIT)", async () => {
    const url = "/api/buscar/articulos?q=" + encodeURIComponent("preavisar antelación");
    const miss = await request(app).get(url);
    expect(miss.status).toBe(200);
    expect(miss.headers["x-cache"]).toBe("MISS");
    const hit = await request(app).get(url);
    expect(hit.headers["x-cache"]).toBe("HIT");
  });

  it("GET /api/buscar/leyes?q=despido sin tipo → trae leyes y decretos mezclados", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=despido");
    expect(r.status).toBe(200);
    const tipos = new Set(r.body.data.map((l: { tipo_norma: string }) => l.tipo_norma));
    expect(tipos.has("ley")).toBe(true);
    expect(tipos.has("decreto")).toBe(true);
    expect(r.body.filtros.tipo).toBeNull();
  });

  it("GET /api/buscar/leyes?q=despido → conteos.ley + conteos.decreto == total sin filtrar", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=despido");
    expect(r.status).toBe(200);
    expect(r.body.conteos.ley).toBeGreaterThanOrEqual(1);
    expect(r.body.conteos.decreto).toBeGreaterThanOrEqual(1);
    expect(r.body.conteos.ley + r.body.conteos.decreto).toBe(r.body.total);
  });

  it("GET /api/buscar/leyes?q=despido&tipo=decreto → solo decretos, pero conteos trae ambos tipos", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=despido&tipo=decreto");
    expect(r.status).toBe(200);
    expect(r.body.filtros.tipo).toBe("decreto");
    expect(r.body.data.length).toBeGreaterThanOrEqual(1);
    expect(r.body.data.every((l: { tipo_norma: string }) => l.tipo_norma === "decreto")).toBe(true);
    // conteos NO se filtra por tipo (es para pintar las 4 pestañas de una): trae los dos tipos.
    expect(r.body.conteos.decreto).toBe(r.body.total);
    expect(r.body.conteos.ley).toBeGreaterThanOrEqual(1);
  });

  it("GET /api/buscar/leyes?q=despido&tipo=ley → solo leyes (excluye el decreto)", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=despido&tipo=ley");
    expect(r.status).toBe(200);
    expect(r.body.data.every((l: { tipo_norma: string }) => l.tipo_norma === "ley")).toBe(true);
    expect(r.body.conteos.ley).toBe(r.body.total);
  });

  it("GET /api/buscar/leyes?q=ley 20000 → filtro por numero_ley fuerza tipo=ley, conteos.decreto=0", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("ley 20000"));
    expect(r.status).toBe(200);
    expect(r.body.conteos.decreto).toBe(0);
    expect(r.body.conteos.ley).toBe(r.body.total);
  });

  it("GET /api/buscar/leyes?q=despido&tipo=municipal → 400 (tipo inválido)", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=despido&tipo=municipal");
    expect(r.status).toBe(400);
  });

  it("GET /api/buscar/articulos?q=despido&tipo=decreto → solo artículos de decretos", async () => {
    const r = await request(app).get("/api/buscar/articulos?q=despido&tipo=decreto");
    expect(r.status).toBe(200);
    expect(r.body.data.length).toBeGreaterThanOrEqual(1);
    expect(r.body.data.every((a: { tipo_norma: string }) => a.tipo_norma === "decreto")).toBe(true);
  });

  it("GET /api/buscar/articulos?q=despido&tipo=municipal → 400 (tipo inválido)", async () => {
    const r = await request(app).get("/api/buscar/articulos?q=despido&tipo=municipal");
    expect(r.status).toBe(400);
  });

  it("GET /api/buscar/articulos?q=articulo 26 → filtra por número, ambos (ley y Constitución)", async () => {
    const r = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent("articulo 26"));
    expect(r.status).toBe(200);
    expect(r.body.filtros.numero_articulo).toBe(26);
    expect(r.body.filtros.solo_constitucion).toBe(false);
    const fuentes = r.body.data.map((a: { fuente_id: string }) => a.fuente_id);
    expect(fuentes).toContain("impo-constitucion-1967");
    expect(fuentes).toContain("parlamento-ley-20001");
    expect(r.body.data.every((a: { numero: string }) => a.numero === "26")).toBe(true);
  });

  it("GET /api/buscar/articulos?q=articulo 26 de la constitucion → solo la Constitución", async () => {
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent("articulo 26 de la constitucion"),
    );
    expect(r.status).toBe(200);
    expect(r.body.filtros.numero_articulo).toBe(26);
    expect(r.body.filtros.solo_constitucion).toBe(true);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].fuente_id).toBe("impo-constitucion-1967");
    expect(r.body.data[0].tipo_norma).toBe("constitucion");
  });

  it("GET /api/buscar/leyes?q=ley 20000 articulo 1 → combina numero_ley + numero_articulo", async () => {
    const r = await request(app).get(
      "/api/buscar/leyes?q=" + encodeURIComponent("ley 20000 articulo 1"),
    );
    expect(r.status).toBe(200);
    expect(r.body.filtros.numero_ley).toBe(20000);
    expect(r.body.filtros.numero_articulo).toBe(1);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].fuente_id).toBe("parlamento-ley-20000");
  });

  it("GET /api/buscar/leyes?q=constitucion → filtra tipo_norma='constitucion'", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=constitucion");
    expect(r.status).toBe(200);
    expect(r.body.filtros.solo_constitucion).toBe(true);
    expect(r.body.data.every((l: { tipo_norma: string }) => l.tipo_norma === "constitucion")).toBe(true);
    expect(r.body.data.some((l: { fuente_id: string }) => l.fuente_id === "impo-constitucion-1967")).toBe(true);
  });

  it("GET /api/buscar/leyes?q=decreto 86/2025 → filtro exacto por numero_decreto + anio_decreto", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("decreto 86/2025"));
    expect(r.status).toBe(200);
    expect(r.body.filtros.numero_decreto).toBe(86);
    expect(r.body.filtros.anio_decreto).toBe(2025);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].fuente_id).toBe("impo-decreto-86-2025");
    expect(r.body.data[0].tipo_norma).toBe("decreto");
    // Igual criterio que numero_ley: el identificador impone el tipo, y las
    // otras pestañas quedan en 0 en los conteos.
    expect(r.body.conteos.ley).toBe(0);
    expect(r.body.conteos.decreto).toBe(r.body.total);
  });

  it("GET /api/buscar/leyes?q=decreto 86 → sin año, matchea igual (numeración reinicia por año)", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("decreto 86"));
    expect(r.status).toBe(200);
    expect(r.body.filtros.numero_decreto).toBe(86);
    expect(r.body.filtros.anio_decreto).toBeNull();
    expect(r.body.data.some((l: { fuente_id: string }) => l.fuente_id === "impo-decreto-86-2025")).toBe(true);
  });

  it("GET /api/buscar/leyes?q=decreto 86/2025&tipo=ley → el identificador de decreto gana sobre ?tipo= contradictorio", async () => {
    const r = await request(app).get(
      "/api/buscar/leyes?q=" + encodeURIComponent("decreto 86/2025") + "&tipo=ley",
    );
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].fuente_id).toBe("impo-decreto-86-2025");
  });

  it("GET /api/buscar/articulos?q=articulo 1 del decreto 86/2025 → combina numero_articulo + numero_decreto", async () => {
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent("articulo 1 del decreto 86/2025"),
    );
    expect(r.status).toBe(200);
    expect(r.body.filtros.numero_articulo).toBe(1);
    expect(r.body.filtros.numero_decreto).toBe(86);
    expect(r.body.filtros.anio_decreto).toBe(2025);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].fuente_id).toBe("impo-decreto-86-2025");
  });

  describe("POST /api/feedback + boost de ranking + log de búsquedas", () => {
  // Dentro de la misma suite/pool que arriba (el afterAll de la suite
  // exterior cierra el pool): usa la `app` ya montada, no re-siembra.
  let idArrendatario: number;
  let idDespido1: number;

  beforeAll(async () => {
    const r1 = await pool.query<{ id: number }>(
      `SELECT id FROM leyes_articulos WHERE fuente_id = 'parlamento-ley-19999' AND numero = '1'`,
    );
    idArrendatario = r1.rows[0].id;
    const r2 = await pool.query<{ id: number }>(
      `SELECT id FROM leyes_articulos WHERE fuente_id = 'parlamento-ley-20000' AND numero = '2'`,
    );
    idDespido1 = r2.rows[0].id;
  });

  it("voto feliz: 201 + votos=1, y otra IP suma a votos=2", async () => {
    const r1 = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", "10.0.1.1")
      .send({ q: "arrendatario", articuloId: idArrendatario });
    expect(r1.status).toBe(201);
    expect(r1.body).toEqual({ ok: true, votos: 1 });

    const r2 = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", "10.0.1.2")
      .send({ q: "arrendatario", articuloId: idArrendatario });
    expect(r2.status).toBe(201);
    expect(r2.body).toEqual({ ok: true, votos: 2 });
  });

  it("voto duplicado (misma IP + misma query + mismo artículo, ya registrado antes) → 200 yaVotado, no suma", async () => {
    // El cooldown de 90s por IP hace imposible probar esto con dos requests
    // HTTP reales en el mismo test (la segunda caería en 429, no en el
    // camino yaVotado). En cambio, sembramos DIRECTO en feedback_votos el
    // voto "previo" (misma clave que calcula el servidor: sha256(ip+salt))
    // y hacemos UN solo request — ejercita el camino ON CONFLICT DO NOTHING
    // + yaVotado sin pelear con el rate limit.
    const ip = "10.0.2.1";
    const ipHash = crypto.createHash("sha256").update(`${ip}uruleyes`).digest("hex");
    const qNormalizada = "arrendatario";

    await pool.query(
      `INSERT INTO feedback_relevancia (q_normalizada, articulo_id, votos)
       VALUES ($1, $2, 3)
       ON CONFLICT (q_normalizada, articulo_id) DO UPDATE SET votos = 3`,
      [qNormalizada, idArrendatario],
    );
    await pool.query(
      `INSERT INTO feedback_votos (ip_hash, q_normalizada, articulo_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [ipHash, qNormalizada, idArrendatario],
    );

    const r = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", ip)
      .send({ q: "arrendatario", articuloId: idArrendatario });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, yaVotado: true, votos: 3 });
  });

  it("rate limit: segundo voto inmediato de la misma IP (aunque sea otra query) → 429", async () => {
    const ip = "10.0.3.1";
    const r1 = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", ip)
      .send({ q: "arrendatario", articuloId: idArrendatario });
    expect(r1.status).toBe(201);

    const r2 = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", ip)
      .send({ q: "despido", articuloId: idDespido1 });
    expect(r2.status).toBe(429);
    expect(r2.body.error).toBe("Esperá un momento antes de votar de nuevo");
  });

  it("validaciones: q vacío → 400", async () => {
    const r = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", "10.0.4.1")
      .send({ q: "", articuloId: idArrendatario });
    expect(r.status).toBe(400);
  });

  it("validaciones: articuloId no entero positivo → 400", async () => {
    const r = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", "10.0.4.2")
      .send({ q: "despido", articuloId: -1 });
    expect(r.status).toBe(400);
  });

  it("validaciones: artículo inexistente → 404", async () => {
    const r = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", "10.0.4.3")
      .send({ q: "despido", articuloId: 999999 });
    expect(r.status).toBe(404);
  });

  it("validaciones: q solo identificador (sin texto conceptual) → 400", async () => {
    const r = await request(app)
      .post("/api/feedback")
      .set("CF-Connecting-IP", "10.0.4.4")
      .send({ q: "ley 19999", articuloId: idArrendatario });
    expect(r.status).toBe(400);
  });

  it("feedback acumulado reordena /api/buscar/articulos: el artículo votado sube", async () => {
    // Antes del voto: orden por ts_rank normal entre los dos artículos de
    // "despido" (ordinal 1 vota más términos → probablemente ya arriba).
    // Votamos fuerte el artículo de ordinal 2 (preavisar) con varias IPs
    // distintas para el término "despido" y verificamos que sube o iguala
    // la posición del ordinal 1 en la búsqueda de "despido".
    const ips = ["10.0.5.10", "10.0.5.11", "10.0.5.12", "10.0.5.13", "10.0.5.14"];
    for (const ip of ips) {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", ip)
        .send({ q: "despido", articuloId: idDespido1 });
      expect([200, 201]).toContain(r.status);
    }

    // pageSize=50 (irrelevante para el resultado, con solo 3 artículos de
    // "despido" en el corpus de test) es solo para no pisar la caché de
    // búsqueda (cacheBusquedaMw cachea por URL completa, y "?q=despido" sin
    // más ya se pidió en un test anterior con el corpus sin votos).
    const busqueda = await request(app).get("/api/buscar/articulos?q=despido&pageSize=50");
    expect(busqueda.status).toBe(200);
    const ids = busqueda.body.data.map((a: { id: number }) => a.id);
    const posDespido1 = ids.indexOf(idDespido1);
    expect(posDespido1).toBeGreaterThanOrEqual(0);
    // Con el boost, el artículo votado no puede quedar peor que sin boost;
    // idealmente encabeza el ranking de "despido".
    expect(posDespido1).toBe(0);
  });

  it("una búsqueda registra una fila en busquedas_log (fire-and-forget)", async () => {
    const antes = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;
    // pageSize=7 evita la caché de búsqueda (URL nunca pedida antes en esta
    // suite): un HIT de caché no vuelve a pasar por el handler, así que no
    // dispararía registrarBusqueda de nuevo.
    await request(app).get("/api/buscar/leyes?q=despido&pageSize=7");

    // Fire-and-forget: puede tardar un instante en insertarse tras res.json().
    let despues = antes;
    for (let i = 0; i < 20 && despues <= antes; i++) {
      await new Promise(r => setTimeout(r, 25));
      despues = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;
    }
    expect(despues).toBeGreaterThan(antes);

    const fila = (
      await pool.query(
        `SELECT endpoint, q, q_normalizada, ip_hash FROM busquedas_log ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    expect(fila.endpoint).toBe("leyes");
    expect(fila.q).toBe("despido");
    expect(fila.q_normalizada).toBe("despido");
    expect(fila.ip_hash).toBeTruthy();
    expect(fila.ip_hash).not.toContain("."); // nunca la IP cruda
  });
});

});
