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
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";
import { hashIp } from "../api/server-comun";
import { limpiarCacheBusqueda } from "../api/middleware";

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

  // Par de leyes AMBAS vigentes, título y texto IDÉNTICOS (mismo ts_rank),
  // para probar la penalización por artículo con derogado_por marcado (a
  // diferencia del par 20002/20003 arriba, acá la penalización es a nivel
  // ARTÍCULO, no de norma — ninguna de las dos leyes está derogada). Sin
  // penalización, el desempate numero_ley DESC pondría primero a la 20005;
  // con la penalización de idsPenalizables debe caer debajo de la 20004.
  const TEXTO_DECOMISO = "El decomiso de bienes ilícitos procede judicialmente.";
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
     VALUES ('parlamento-ley-20004', 20004, 'Ley de decomiso de bienes', '2022-01-01', $1, 'completo', 'vigente'),
            ('parlamento-ley-20005', 20005, 'Ley de decomiso de bienes', '2010-01-01', $1, 'completo', 'vigente')`,
    [TEXTO_DECOMISO],
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, derogado_por) VALUES
       ('parlamento-ley-20004', 1, '1', $1, NULL),
       ('parlamento-ley-20005', 1, '1', $1, 'Ley Nº 20.004 de 01/01/2022 artículo 5')`,
    [TEXTO_DECOMISO],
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

  // Par para probar REGLA 1 (promoción por título exacto, titulo-matching.ts):
  // la 20006 tiene título EXACTO "Ley de custodia compartida" pero menciona
  // el término una sola vez en el texto (peor ts_rank); la 20007 NO tiene el
  // término en el título pero lo repite varias veces en el texto (mejor
  // ts_rank) → sin la regla, la 20007 rankearía primero por texto; con la
  // regla prendida (default), la 20006 debe salir primero por título exacto.
  // Término propio ("custodia compartida") para no interferir con despido/
  // concurso/decomiso, ya usados arriba.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-20006', 20006, 'Ley de custodia compartida', '2015-01-01',
             'La custodia compartida de los hijos se otorga en interés del menor.', 'completo'),
            ('parlamento-ley-20007', 20007, 'Ley de tenencia de menores', '2010-01-01',
             $1, 'completo')`,
    [
      "La tenencia y custodia compartida de los hijos, la custodia compartida " +
        "en régimen alternado, y la custodia compartida como régimen general.",
    ],
  );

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

  // Cada test parte con el cache de búsquedas vacío: si no, un test que
  // siembra datos nuevos y repite una URL ya pedida antes lee la respuesta
  // cacheada (ver limpiarCacheBusqueda en middleware.ts).
  beforeEach(() => limpiarCacheBusqueda());

  it("GET /health → 200 { ok: true }", async () => {
    const r = await request(app).get("/health");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(r.headers["cache-control"]).toBe("no-store");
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
    // 4 leyes base (20000,19999,20002,20003) + 2 leyes 20004/20005 (decomiso)
    // + 2 leyes 20006/20007 (custodia compartida) + 1 decreto (86-2025) + 1
    // Constitución (NULL) + 1 ley 20001 (artículo 26 de prueba).
    expect(r.body.total).toBe(11);
    expect(r.body.data[0].numero_ley).toBe(20007); // DESC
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

  describe("frase exacta entre comillas y cascada 'sin comillas'", () => {
    it("GET /api/buscar/leyes?q=\"frase exacta que existe\" → modo=and, frase_exacta=true", async () => {
      // La frase existe literal y adyacente en el texto_completo de la ley 20000.
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent('"trabajador despedido tiene derecho"'),
      );
      expect(r.status).toBe(200);
      expect(r.body.total).toBeGreaterThan(0);
      expect(r.body.frase_exacta).toBe(true);
      expect(r.body.modo).toBe("and");
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 20000);
      expect(hit).toBeDefined();
    });

    it("GET /api/buscar/leyes?q=\"despido trabajador\" (orden invertido, no adyacente así) → cae a sin_comillas", async () => {
      // "despido trabajador" en ese orden no aparece literal (el texto dice
      // "trabajador despedido" y "por despido"), pero ambas palabras existen
      // en el corpus: la frase exacta debe fallar y el fallback sin comillas
      // (AND por palabras sueltas) debe traer resultados.
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent('"despido trabajador"'),
      );
      expect(r.status).toBe(200);
      expect(r.body.total).toBeGreaterThan(0);
      expect(r.body.modo).toBe("sin_comillas");
      expect(r.body.frase_exacta).toBe(false);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 20000);
      expect(hit).toBeDefined();
    });

    it("GET /api/buscar/articulos?q=\"trabajador despedido tiene derecho\" → modo=and, frase_exacta=true", async () => {
      const r = await request(app).get(
        "/api/buscar/articulos?q=" + encodeURIComponent('"trabajador despedido tiene derecho"'),
      );
      expect(r.status).toBe(200);
      expect(r.body.total).toBeGreaterThan(0);
      expect(r.body.frase_exacta).toBe(true);
      expect(r.body.modo).toBe("and");
    });

    it("GET /api/buscar/articulos?q=\"despido trabajador\" (no existe así) → cae a sin_comillas", async () => {
      const r = await request(app).get(
        "/api/buscar/articulos?q=" + encodeURIComponent('"despido trabajador"'),
      );
      expect(r.status).toBe(200);
      expect(r.body.total).toBeGreaterThan(0);
      expect(r.body.modo).toBe("sin_comillas");
      expect(r.body.frase_exacta).toBe(false);
    });

    it("GET /api/buscar/leyes?q=\"despido trabajador\" ley 20000 → el fallback preserva el filtro numero_ley", async () => {
      // La frase entre comillas no aparece literal (mismo caso que arriba),
      // pero acá además hay un identificador de ley explícito en la query
      // ("ley 20000" — un número suelto sin la palabra "ley" NO alcanza:
      // extraerNumeroLey() en busqueda.ts solo lo toma como filtro cuando la
      // query ENTERA es puramente numérica o cuando aparece pegado a "ley",
      // ver comentario ahí). Tras el fallback sin comillas, `interp`/`plan`
      // deben venir de la reinterpretación completa de la query original
      // (con el "ley 20000" incluido) — no solo del texto conceptual — así
      // que el filtro de numero_ley sigue vigente y sigue acotando a esa ley.
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent('"despido trabajador" ley 20000'),
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("sin_comillas");
      expect(r.body.filtros.numero_ley).toBe(20000);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 20000);
      expect(hit).toBeDefined();
    });

    it("GET /api/buscar/leyes?q=\"frase que no existe\" despido (frase + término suelto) → retry OR gana antes de la cascada sin_comillas", async () => {
      // Empíricamente (ver comentario): acá "frase que no existe" cuenta
      // como UN solo término para reescribirComoOr (una frase entre
      // comillas es indivisible), así que junto con "despido" hay 2
      // términos → sí se arma el textoOr ('"frase que no existe" or
      // despido'). Esa vía OR matchea por "despido" ANTES de llegar a
      // evaluar la cascada "sin comillas" (que solo se dispara si el propio
      // AND+OR con comillas quedó vacío) — entonces gana modo='or', no
      // 'sin_comillas'. frase_exacta queda en `true` porque ese campo solo
      // se apaga en la rama 'sin_comillas' (ver Fix A/B): es una limitación
      // conocida y no forma parte de los bugs pedidos para este fix (que
      // son específicamente sobre el fallback "sin comillas", no sobre el
      // retry OR general). Se deja documentado acá en vez de "arreglado".
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent('"frase que no existe" despido'),
      );
      expect(r.status).toBe(200);
      expect(r.body.total).toBeGreaterThan(0);
      expect(r.body.modo).toBe("or");
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 20000);
      expect(hit).toBeDefined();
    });

    it("GET /api/buscar/leyes?q=\"de la\" (puras stopwords) → 200, modo NO pasa a sin_comillas", async () => {
      // "de la" son dos stopwords: la reinterpretación sin comillas se
      // queda sin texto conceptual ni filtros (plan.texto/sinComillas dan
      // null) → el fallback revierte interp/plan al original (Fix B: el
      // revert ahora también conserva `modo`, que antes de este fix quedaba
      // mintiendo 'sin_comillas' aunque nunca se haya reejecutado la
      // búsqueda con ese plan).
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent('"de la"'),
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("sin_comillas");
      expect(r.body.modo).toBe("and");
      expect(r.body.total).toBe(0);
    });

    it("GET /api/buscar/leyes?q=\"despido (comilla sin cerrar) → 200, sin crash", async () => {
      // Empíricamente: websearch_to_tsquery('spanish_unaccent', '"despido')
      // NO trata la comilla desbalanceada como frase — Postgres directamente
      // ignora la comilla suelta y busca el término "despido" como AND
      // normal. Como matchea, el AND inicial ya trae resultados (total > 0)
      // y ni siquiera se dispara el fallback "sin comillas". `frase_exacta`
      // queda en `true` porque `interp.textoConceptual` todavía contiene el
      // carácter `"` (la detección de fraseExacta es sintáctica, no valida
      // que la comilla esté balanceada) — no es el bug que este fix ataca
      // (ese es específicamente sobre `ftsVacio` vs `total`, ver Fix A), así
      // que se deja documentado, no "corregido".
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent('"despido'),
      );
      expect(r.status).toBe(200);
      expect(r.body.total).toBeGreaterThan(0);
      expect(r.body.modo).toBe("and");
    });

    it("GET /api/buscar/articulos?q=\"despido trabajador\" ley 20000 → el fallback preserva el filtro numero_ley", async () => {
      // Ver comentario equivalente en /api/buscar/leyes sobre por qué la
      // query lleva "ley 20000" y no un número suelto.
      const r = await request(app).get(
        "/api/buscar/articulos?q=" + encodeURIComponent('"despido trabajador" ley 20000'),
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("sin_comillas");
      expect(r.body.filtros.numero_ley).toBe(20000);
      const hit = r.body.data.find((a: { numero_ley: number }) => a.numero_ley === 20000);
      expect(hit).toBeDefined();
    });

    it("GET /api/buscar/articulos?q=\"de la\" (puras stopwords) → 200, modo NO pasa a sin_comillas", async () => {
      const r = await request(app).get(
        "/api/buscar/articulos?q=" + encodeURIComponent('"de la"'),
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("sin_comillas");
      expect(r.body.modo).toBe("and");
      expect(r.body.total).toBe(0);
      // Fix A: total === 0 acá también implica ftsVacio === true (no hay
      // semántica en esta suite), así que frase_exacta debe quedar en false.
      expect(r.body.frase_exacta).toBe(false);
    });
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

  it("GET /api/buscar/leyes?q=custodia compartida → REGLA 1 promueve la norma con título exacto por encima de la que rankea mejor en RRF por texto", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("custodia compartida"));
    expect(r.status).toBe(200);
    const nums = r.body.data.map((l: { numero_ley: number }) => l.numero_ley);
    // 20007 repite el término más veces en el texto (mejor ts_rank puro),
    // pero 20006 tiene el título EXACTO "Ley de custodia compartida" →
    // BUSCAR_PROMOVER_TITULO_EXACTO=1 (default) la sube al frente.
    expect(nums[0]).toBe(20006);
    expect(nums.indexOf(20006)).toBeLessThan(nums.indexOf(20007));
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

  it("GET /api/buscar/articulos?q=decomiso → el artículo con derogado_por cae al fondo aunque ninguna norma esté derogada", async () => {
    const r = await request(app).get("/api/buscar/articulos?q=decomiso");
    expect(r.status).toBe(200);
    const nums = r.body.data.map((a: { numero_ley: number }) => a.numero_ley);
    expect(nums.indexOf(20004)).toBeLessThan(nums.indexOf(20005));
    const penalizado = r.body.data.find((a: { numero_ley: number }) => a.numero_ley === 20005);
    expect(penalizado.vigencia).toBe("vigente");
    expect(penalizado.derogado_por).toContain("20.004");
    const vigente = r.body.data.find((a: { numero_ley: number }) => a.numero_ley === 20004);
    expect(vigente.derogado_por).toBeNull();
  });

  it("GET /api/buscar/articulos repetido → caché de búsqueda (MISS → HIT)", async () => {
    const url = "/api/buscar/articulos?q=" + encodeURIComponent("preavisar antelación");
    const miss = await request(app).get(url);
    expect(miss.status).toBe(200);
    expect(miss.headers["x-cache"]).toBe("MISS");
    const hit = await request(app).get(url);
    expect(hit.headers["x-cache"]).toBe("HIT");
  });

  it("GET /api/buscar/leyes → paginación real (toda página alcanzable)", async () => {
    // /api/buscar/leyes dejó de paginar en SQL (OFFSET) y ahora arma la lista
    // fusionada por RRF (Track B, leyes-matching.ts) para después hacerle
    // slice() en memoria — a diferencia de un OFFSET/LIMIT de Postgres, la
    // alcanzabilidad de cada página (que no se repita ni quede vacía) ya no
    // es algo que Postgres garantice solo: hay que probarla explícitamente.
    // "despido" matchea 3 leyes/decretos del seed (20000, decreto 86-2025),
    // alcanza con verificar que la página 2 trae un fuente_id distinto de la 1.
    const p1 = await request(app).get("/api/buscar/leyes?q=despido&pageSize=1&page=1");
    const p2 = await request(app).get("/api/buscar/leyes?q=despido&pageSize=1&page=2");
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    expect(p1.body.data).toHaveLength(1);
    expect(p2.body.data).toHaveLength(1);
    expect(p1.body.total).toBe(p2.body.total);
    expect(p2.body.data[0].fuente_id).not.toBe(p1.body.data[0].fuente_id);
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
    expect(r.body.filtros.numero_articulo).toBe("26");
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
    expect(r.body.filtros.numero_articulo).toBe("26");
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
    expect(r.body.filtros.numero_articulo).toBe("1");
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
    expect(r.body.filtros.numero_articulo).toBe("1");
    expect(r.body.filtros.numero_decreto).toBe(86);
    expect(r.body.filtros.anio_decreto).toBe(2025);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].fuente_id).toBe("impo-decreto-86-2025");
  });

  describe("POST /api/feedback (moderado) + moderación admin + boost de ranking", () => {
    // Dentro de la misma suite/pool que arriba (el afterAll de la suite
    // exterior cierra el pool): usa la `app` ya montada, no re-siembra el
    // corpus base. Para los tests de reordenamiento se agrega un par de
    // leyes AISLADO (término único "zzzboosttermunico", ajeno al resto del
    // corpus) con rank de FTS idéntico entre sí — así el desempate
    // `numero_ley DESC` da un orden baseline determinístico (40002 antes que
    // 40001) y el boost de una propuesta aprobada sobre 40001 (factor > 1
    // aplicado sobre el MISMO rank base) alcanza para invertirlo, sin
    // depender de afinar pesos de tsvector reales del corpus.
    const ADMIN_KEY = "clave-test-feedback-admin";
    const TERMINO = "zzzboosttermunico";
    const TEXTO_A = `${TERMINO} contenido de prueba articulo.`;
    const TEXTO_B = `${TERMINO} contenido de prueba articulo.`;
    let idArticuloA: number;
    let idArticuloB: number;

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;

      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-40001', 40001, 'Ley de prueba boost A', '2020-01-01', $1, 'completo', 'vigente'),
                ('parlamento-ley-40002', 40002, 'Ley de prueba boost B', '2020-01-01', $1, 'completo', 'vigente')`,
        [`${TERMINO} contenido de prueba.`],
      );
      const artA = await pool.query<{ id: number }>(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2) RETURNING id`,
        ["parlamento-ley-40001", TEXTO_A],
      );
      idArticuloA = artA.rows[0].id;
      const artB = await pool.query<{ id: number }>(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2) RETURNING id`,
        ["parlamento-ley-40002", TEXTO_B],
      );
      idArticuloB = artB.rows[0].id;
    });

    afterAll(() => {
      delete process.env.ADMIN_KEY;
    });

    it("voto feliz: 201 + votos=1, crea una propuesta PENDIENTE (no boostea aún)", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.1")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ ok: true, votos: 1 });

      const fila = await pool.query<{ estado: string }>(
        `SELECT estado FROM feedback_relevancia WHERE fuente_id = $1 AND q_normalizada = $2`,
        ["parlamento-ley-40001", TERMINO],
      );
      expect(fila.rows[0].estado).toBe("pendiente");
    });

    it("propuesta pendiente NO reordena /api/buscar/leyes (baseline: 40002 antes que 40001 por numero_ley DESC)", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${TERMINO}&pageSize=61`);
      expect(r.status).toBe(200);
      const ids = r.body.data
        .map((l: { fuente_id: string }) => l.fuente_id)
        .filter((f: string) => f === "parlamento-ley-40001" || f === "parlamento-ley-40002");
      expect(ids).toEqual(["parlamento-ley-40002", "parlamento-ley-40001"]);
    });

    it("validaciones: q vacío → 400", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.2")
        .send({ q: "", fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(400);
    });

    it("validaciones: fuenteId inexistente → 404", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.3")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-no-existe" });
      expect(r.status).toBe(404);
    });

    it("validaciones: articuloId que pertenece a OTRA norma → 400", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.4")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001", articuloId: idArticuloB });
      expect(r.status).toBe(400);
    });

    it("validaciones: q solo identificador (sin texto conceptual) → 400", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.5")
        .send({ q: "ley 40001", fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(400);
    });

    it("validaciones: fuenteId vacío → 400", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.6")
        .send({ q: "despido", fuenteId: "" });
      expect(r.status).toBe(400);
    });

    it("validaciones: q no-string (número) → coerce a '' → 400 'q inválido'", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.9")
        .send({ q: 12345, fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("q inválido (no vacío, máximo 500 caracteres)");
    });

    it("validaciones: fuenteId no-string (número) → coerce a '' → 400 'fuenteId inválido'", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.10")
        .send({ q: TERMINO, fuenteId: 40001 });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("fuenteId inválido (no vacío)");
    });

    it("validaciones: articuloId negativo → 400", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.7")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001", articuloId: -3 });
      expect(r.status).toBe(400);
    });

    it("validaciones: articuloId no entero (1.5) → 400", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.1.8")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001", articuloId: 1.5 });
      expect(r.status).toBe(400);
    });

    it("dedup por IP (misma IP + misma query + misma norma, ya registrado antes) → 200 yaVotado, no suma", async () => {
      // El cooldown de 90s por IP hace imposible probar esto con dos requests
      // HTTP reales en el mismo test (la segunda caería en 429, no en el
      // camino yaVotado). Sembramos DIRECTO en feedback_votos el voto
      // "previo" (misma clave que calcula el servidor: sha256(ip+salt)) y
      // hacemos UN solo request — ejercita ON CONFLICT DO NOTHING + yaVotado
      // sin pelear con el rate limit.
      const ip = "10.1.2.1";
      const ipHash = hashIp(ip);

      await pool.query(
        `INSERT INTO feedback_relevancia (fuente_id, q, q_normalizada, votos)
         VALUES ($1, $2, $2, 3)
         ON CONFLICT (q_normalizada, fuente_id, (COALESCE(articulo_id, 0))) DO UPDATE SET votos = 3`,
        ["parlamento-ley-40001", TERMINO],
      );
      await pool.query(
        `INSERT INTO feedback_votos (ip_hash, q_normalizada, fuente_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [ipHash, TERMINO, "parlamento-ley-40001"],
      );

      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", ip)
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, yaVotado: true, votos: 3 });
    });

    it("dedup por IP con feedback_relevancia huérfano (sin fila): 200 yaVotado con votos=0 (server-comun no crashea con ??0)", async () => {
      // Caso de inconsistencia real: feedback_votos y feedback_relevancia se
      // escriben con dos INSERT separados (no en una transacción) — si el
      // segundo falló alguna vez, queda un voto "fantasma" sin propuesta.
      // Sembramos SOLO feedback_votos (nunca feedback_relevancia) para esa
      // tripleta, y el SELECT de yaVotado no encuentra fila: `?? 0` cubre el
      // "sin voto previo registrado" en vez de romper con `undefined`.
      const ip = "10.1.2.2";
      const ipHash = hashIp(ip);
      // Una sola palabra: normalizarParaFeedback(q) === q (ya en minúsculas,
      // sin tildes ni espacios) — la fila sembrada en feedback_votos con esa
      // misma clave coincide exacto con lo que el handler recalcula.
      const qHuerfana = "zzzfeedbackhuerfano";

      await pool.query(
        `INSERT INTO feedback_votos (ip_hash, q_normalizada, fuente_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [ipHash, qHuerfana, "parlamento-ley-40001"],
      );

      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", ip)
        .send({ q: qHuerfana, fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, yaVotado: true, votos: 0 });
    });

    it("rate limit: segundo voto inmediato de la misma IP (aunque sea otra query/norma) → 429", async () => {
      const ip = "10.1.3.1";
      const r1 = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", ip)
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001" });
      expect(r1.status).toBe(201);

      const r2 = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", ip)
        .send({ q: "despido", fuenteId: "parlamento-ley-20000" });
      expect(r2.status).toBe(429);
      expect(r2.body.error).toBe("Esperá un momento antes de votar de nuevo");
    });

    it("GET /api/admin/feedback sin X-Admin-Key → 401", async () => {
      const r = await request(app).get("/api/admin/feedback");
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "No autorizado" });
    });

    let idPropuesta40001: number;

    it("GET /api/admin/feedback?estado=pendiente → lista la propuesta con clave correcta", async () => {
      const r = await request(app)
        .get("/api/admin/feedback?estado=pendiente")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      const fila = r.body.data.find((f: { fuente_id: string }) => f.fuente_id === "parlamento-ley-40001");
      expect(fila).toBeDefined();
      expect(fila.q_normalizada).toBe(TERMINO);
      expect(fila.estado).toBe("pendiente");
      expect(fila.titulo).toBe("Ley de prueba boost A");
      idPropuesta40001 = fila.id;
    });

    it("aprobar reordena /api/buscar/leyes: 40001 boostea y supera a 40002", async () => {
      const r = await request(app)
        .post(`/api/admin/feedback/${idPropuesta40001}/aprobar`)
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, estado: "aprobada" });

      const busqueda = await request(app).get(`/api/buscar/leyes?q=${TERMINO}&pageSize=62`);
      expect(busqueda.status).toBe(200);
      const ids = busqueda.body.data
        .map((l: { fuente_id: string }) => l.fuente_id)
        .filter((f: string) => f === "parlamento-ley-40001" || f === "parlamento-ley-40002");
      expect(ids).toEqual(["parlamento-ley-40001", "parlamento-ley-40002"]);
    });

    it("la misma aprobación boostea TODOS los artículos candidatos de la norma en /api/buscar/articulos", async () => {
      const busqueda = await request(app).get(`/api/buscar/articulos?q=${TERMINO}&pageSize=63`);
      expect(busqueda.status).toBe(200);
      const ids = busqueda.body.data
        .map((a: { id: number }) => a.id)
        .filter((id: number) => id === idArticuloA || id === idArticuloB);
      expect(ids).toEqual([idArticuloA, idArticuloB]);
    });

    it("rechazar deja de boostear: vuelve al orden baseline", async () => {
      const r = await request(app)
        .post(`/api/admin/feedback/${idPropuesta40001}/rechazar`)
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, estado: "rechazada" });

      const busqueda = await request(app).get(`/api/buscar/leyes?q=${TERMINO}&pageSize=64`);
      const ids = busqueda.body.data
        .map((l: { fuente_id: string }) => l.fuente_id)
        .filter((f: string) => f === "parlamento-ley-40001" || f === "parlamento-ley-40002");
      expect(ids).toEqual(["parlamento-ley-40002", "parlamento-ley-40001"]);
    });

    it("revertir: aprobar de nuevo una propuesta ya rechazada (idempotente/reversible)", async () => {
      const r = await request(app)
        .post(`/api/admin/feedback/${idPropuesta40001}/aprobar`)
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, estado: "aprobada" });

      const lista = await request(app)
        .get("/api/admin/feedback?estado=aprobada")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(lista.body.data.some((f: { id: number }) => f.id === idPropuesta40001)).toBe(true);
    });

    it("aprobar/rechazar id inexistente → 404", async () => {
      const r = await request(app)
        .post("/api/admin/feedback/9999999/aprobar")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(404);
    });

    it("votos sobre una propuesta APROBADA aumentan votos sin tocar estado", async () => {
      const antes = await pool.query<{ votos: number; estado: string }>(
        `SELECT votos, estado FROM feedback_relevancia WHERE id = $1`,
        [idPropuesta40001],
      );
      expect(antes.rows[0].estado).toBe("aprobada");

      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.4.1")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(201);
      expect(r.body.votos).toBe(antes.rows[0].votos + 1);

      const despues = await pool.query<{ estado: string }>(
        `SELECT estado FROM feedback_relevancia WHERE id = $1`,
        [idPropuesta40001],
      );
      expect(despues.rows[0].estado).toBe("aprobada");
    });

    it("q = 'x'.repeat(501) → 400 (excede el máximo de 500 caracteres)", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.4.2")
        .send({ q: "x".repeat(501), fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(400);
    });

    it("voto con articuloId VÁLIDO de la norma → 201, y GET /api/admin/feedback lo lista con ese articulo_id", async () => {
      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.5.1")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001", articuloId: idArticuloA });
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ ok: true, votos: 1 });

      const lista = await request(app)
        .get("/api/admin/feedback?estado=pendiente")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(lista.status).toBe(200);
      const fila = lista.body.data.find(
        (f: { fuente_id: string; articulo_id: number | null }) =>
          f.fuente_id === "parlamento-ley-40001" && f.articulo_id === idArticuloA,
      );
      expect(fila).toBeDefined();
      expect(fila.q_normalizada).toBe(TERMINO);
    });

    it("misma IP+q+norma SIN articuloId → propuesta DISTINTA (201, no yaVotado): norma y artículo conviven vía COALESCE(articulo_id,0)", async () => {
      // La misma IP que el test anterior es imposible de probar con un
      // segundo request HTTP real acá: el cooldown de 90s es GLOBAL por IP
      // (limitadorFeedback en server.ts no distingue query/norma/artículo),
      // así que un segundo POST de 10.1.5.1 caería en 429 antes de llegar
      // siquiera al dedup de feedback_votos. Además feedback_votos.UNIQUE es
      // (ip_hash, q_normalizada, fuente_id) — SIN articulo_id — así que
      // aunque se sorteara el cooldown, la MISMA IP votando de nuevo la
      // MISMA (q, fuente_id) con o sin articuloId caería en yaVotado de
      // todos modos (el dedup por IP ignora articulo_id a propósito: ver
      // comentario de feedback_votos en migrations.ts). Usamos una IP nueva
      // para poder aislar lo que este test realmente verifica: que la clave
      // de AGREGACIÓN en feedback_relevancia (COALESCE(articulo_id,0)) trata
      // el voto a la norma completa y el voto a un artículo puntual como dos
      // propuestas distintas que conviven, cada una con su propio contador.
      //
      // Ojo: la propuesta a nivel norma (articulo_id IS NULL) para
      // (TERMINO, parlamento-ley-40001) YA EXISTE de tests anteriores en este
      // mismo describe (es la propuesta aprobada idPropuesta40001) — así que
      // este voto no crea esa fila, la incrementa. Lo que este test aísla es
      // justamente eso: el voto sobre la norma completa sigue su propio
      // contador SIN tocar el de la propuesta granular (con articuloId)
      // creada en el test anterior.
      const antes = await pool.query<{ votos: number }>(
        `SELECT votos FROM feedback_relevancia
         WHERE q_normalizada = $1 AND fuente_id = $2 AND articulo_id IS NULL`,
        [TERMINO, "parlamento-ley-40001"],
      );
      const votosAntes = antes.rows[0].votos;

      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", "10.1.5.2")
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001" });
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ ok: true, votos: votosAntes + 1 });

      const fila = await pool.query<{ articulo_id: number | null; votos: number }>(
        `SELECT articulo_id, votos FROM feedback_relevancia
         WHERE q_normalizada = $1 AND fuente_id = $2 AND articulo_id IS NULL`,
        [TERMINO, "parlamento-ley-40001"],
      );
      expect(fila.rows[0].votos).toBe(votosAntes + 1);

      // La propuesta granular (con articuloId) del test anterior sigue
      // existiendo aparte, con su propio contador sin verse afectada.
      const granular = await pool.query<{ votos: number }>(
        `SELECT votos FROM feedback_relevancia
         WHERE q_normalizada = $1 AND fuente_id = $2 AND articulo_id = $3`,
        [TERMINO, "parlamento-ley-40001", idArticuloA],
      );
      expect(granular.rows[0].votos).toBe(1);
    });

    it("repetir el voto granular exacto (misma IP+q+norma+articuloId ya registrado antes) → 200 yaVotado", async () => {
      // Mismo mecanismo que el test de dedup existente más arriba en este
      // archivo (el cooldown de 90s impide dos requests HTTP reales de la
      // misma IP): sembramos DIRECTO en feedback_votos el voto "previo" con
      // la clave que calcula el servidor (sha256(ip+salt)) y hacemos UN solo
      // request. feedback_votos no tiene columna articulo_id (su UNIQUE es
      // (ip_hash, q_normalizada, fuente_id), ver migrations.ts) — alcanza con
      // sembrar esa tripleta para que el servidor tome la rama yaVotado, que
      // luego resuelve los `votos` consultando feedback_relevancia con la
      // clave granular completa (incluido COALESCE(articulo_id,0)) — por
      // eso el resultado trae los votos de la propuesta CON articuloId
      // (creada en el test de arriba, votos=1) y no los de la propuesta sin
      // articuloId.
      const ip = "10.1.5.3";
      const ipHash = hashIp(ip);

      await pool.query(
        `INSERT INTO feedback_votos (ip_hash, q_normalizada, fuente_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [ipHash, TERMINO, "parlamento-ley-40001"],
      );

      const r = await request(app)
        .post("/api/feedback")
        .set("CF-Connecting-IP", ip)
        .send({ q: TERMINO, fuenteId: "parlamento-ley-40001", articuloId: idArticuloA });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, yaVotado: true, votos: 1 });
    });
  });

  describe("GET /api/admin/feedback — bordes", () => {
    const ADMIN_KEY_BORDES = "clave-test-feedback-bordes";
    // Términos de UNA sola palabra (sin guiones ni espacios): normalizarParaFeedback
    // tokeniza por \p{L}\p{N}+ y descarta tokens de largo 1, así que un sufijo
    // tipo "-a"/"-b" se perdería en la tokenización real y las tres filas
    // colisionarían en la misma q_normalizada. Con una palabra completa por fila,
    // q_normalizada == la palabra tal cual (single token, ya en minúsculas y sin
    // tildes) — coincide exacto con lo que /api/buscar/* generaría para esa q.
    const PREFIJO_BORDES = "zzzfeedbackbordes";
    const Q_A = `${PREFIJO_BORDES}uno`;
    const Q_B = `${PREFIJO_BORDES}dos`;
    const Q_C = `${PREFIJO_BORDES}tres`;

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY_BORDES;
      await pool.query(`DELETE FROM feedback_relevancia WHERE q_normalizada LIKE $1`, [`${PREFIJO_BORDES}%`]);
      await pool.query(`DELETE FROM busquedas_log WHERE q_normalizada LIKE $1`, [`${PREFIJO_BORDES}%`]);

      // 3 propuestas con votos distintos y ultima_vez creciente, para
      // verificar el orden `votos DESC, ultima_vez DESC`.
      await pool.query(
        `INSERT INTO feedback_relevancia (fuente_id, q, q_normalizada, votos, ultima_vez)
         VALUES ($1, $2, $2, $3, now() - ($4 || ' minutes')::interval)`,
        ["parlamento-ley-40001", Q_A, 5, 10],
      );
      await pool.query(
        `INSERT INTO feedback_relevancia (fuente_id, q, q_normalizada, votos, ultima_vez)
         VALUES ($1, $2, $2, $3, now() - ($4 || ' minutes')::interval)`,
        ["parlamento-ley-40001", Q_B, 5, 30],
      );
      await pool.query(
        `INSERT INTO feedback_relevancia (fuente_id, q, q_normalizada, votos, ultima_vez)
         VALUES ($1, $2, $2, $3, now() - ($4 || ' minutes')::interval)`,
        ["parlamento-ley-40001", Q_C, 1, 5],
      );
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM feedback_relevancia WHERE q_normalizada LIKE $1`, [`${PREFIJO_BORDES}%`]);
      await pool.query(`DELETE FROM busquedas_log WHERE q_normalizada LIKE $1`, [`${PREFIJO_BORDES}%`]);
      delete process.env.ADMIN_KEY;
    });

    it("?estado=cualquiera → 400", async () => {
      const r = await request(app)
        .get("/api/admin/feedback?estado=cualquiera")
        .set("X-Admin-Key", ADMIN_KEY_BORDES);
      expect(r.status).toBe(400);
    });

    it("?pageSize=999 se clampea al tope 200, totalPages coherente con total", async () => {
      const r = await request(app)
        .get("/api/admin/feedback?pageSize=999")
        .set("X-Admin-Key", ADMIN_KEY_BORDES);
      expect(r.status).toBe(200);
      expect(r.body.pageSize).toBe(200);
      expect(r.body.totalPages).toBe(Math.max(1, Math.ceil(r.body.total / 200)));
    });

    it("orden votos DESC, ultima_vez DESC", async () => {
      const r = await request(app)
        .get("/api/admin/feedback?pageSize=200")
        .set("X-Admin-Key", ADMIN_KEY_BORDES);
      expect(r.status).toBe(200);
      const filas = r.body.data.filter((f: { q_normalizada: string }) =>
        f.q_normalizada.startsWith(PREFIJO_BORDES),
      );
      expect(filas.map((f: { q_normalizada: string }) => f.q_normalizada)).toEqual([
        Q_A, // votos=5, ultima_vez más reciente entre los dos de votos=5
        Q_B, // votos=5, ultima_vez más vieja
        Q_C, // votos=1
      ]);
    });

    it("el campo busquedas cuenta las filas de busquedas_log con esa q_normalizada; una q nunca buscada → 0", async () => {
      // Q_C nunca se buscó vía /api/buscar/*: busquedas debe ser 0.
      const antesSinBuscar = await request(app)
        .get("/api/admin/feedback?pageSize=200")
        .set("X-Admin-Key", ADMIN_KEY_BORDES);
      const filaC = antesSinBuscar.body.data.find((f: { q_normalizada: string }) => f.q_normalizada === Q_C);
      expect(filaC.busquedas).toBe(0);

      // Generamos 2 búsquedas reales con la misma q_normalizada que Q_A
      // (fire-and-forget: mismo patrón de espera que el test de
      // busquedas_log más arriba en este archivo).
      const antes = (
        await pool.query("SELECT count(*)::int AS n FROM busquedas_log WHERE q_normalizada = $1", [Q_A])
      ).rows[0].n as number;

      await request(app).get(`/api/buscar/leyes?q=${Q_A}&pageSize=31`);
      await request(app).get(`/api/buscar/leyes?q=${Q_A}&pageSize=32`);

      let despues = antes;
      for (let i = 0; i < 40 && despues < antes + 2; i++) {
        await new Promise(r => setTimeout(r, 25));
        despues = (
          await pool.query("SELECT count(*)::int AS n FROM busquedas_log WHERE q_normalizada = $1", [Q_A])
        ).rows[0].n as number;
      }
      expect(despues).toBe(antes + 2);

      const r = await request(app)
        .get("/api/admin/feedback?pageSize=200")
        .set("X-Admin-Key", ADMIN_KEY_BORDES);
      const filaA = r.body.data.find((f: { q_normalizada: string }) => f.q_normalizada === Q_A);
      expect(filaA.busquedas).toBe(antes + 2);
    });
  });

  describe("log de búsquedas (busquedas_log)", () => {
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

    it("el ip_hash distingue usuarios y es estable por IP (CF-Connecting-IP)", async () => {
      const antes = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;

      // pageSize únicos (21/22/23) para no pisar la caché de búsqueda entre sí
      // ni con los demás tests del archivo (cacheBusquedaMw cachea por URL
      // completa, y un HIT no vuelve a pasar por registrarBusqueda).
      await request(app).get("/api/buscar/leyes?q=despido&pageSize=21").set("CF-Connecting-IP", "203.0.113.10");
      await request(app).get("/api/buscar/leyes?q=despido&pageSize=22").set("CF-Connecting-IP", "203.0.113.10");
      await request(app).get("/api/buscar/leyes?q=despido&pageSize=23").set("CF-Connecting-IP", "203.0.113.20");

      // Fire-and-forget: esperamos a que las 3 filas nuevas se hayan insertado.
      let despues = antes;
      for (let i = 0; i < 40 && despues < antes + 3; i++) {
        await new Promise(r => setTimeout(r, 25));
        despues = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;
      }
      expect(despues).toBeGreaterThanOrEqual(antes + 3);

      // Las últimas 3 filas, en el orden en que se insertaron (id ASC).
      const filas = (
        await pool.query(
          `SELECT ip_hash FROM busquedas_log ORDER BY id DESC LIMIT 3`,
        )
      ).rows.reverse();
      const [hashA1, hashA2, hashB] = filas.map((f: { ip_hash: string }) => f.ip_hash);

      expect(hashA1).toBe(hashA2); // misma IP → mismo hash
      expect(hashA1).not.toBe(hashB); // distinta IP → distinto hash

      // hashIp() viene del server (misma FEEDBACK_SALT, sea el default o la
      // env var): el test verifica el algoritmo sin duplicar el salt.
      const hashEsperado = hashIp("203.0.113.10");
      expect(hashA1).toBe(hashEsperado);
    });

    it("sin CF-Connecting-IP, req.ip deriva de X-Forwarded-For (trust proxy)", async () => {
      const antes = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;

      // Sin header de Cloudflare: ipReal() cae a req.ip, que con
      // `app.set("trust proxy", 1)` toma el primer hop de X-Forwarded-For
      // (supertest conecta desde loopback, que cuenta como ese hop confiable).
      await request(app).get("/api/buscar/leyes?q=despido&pageSize=24").set("X-Forwarded-For", "198.51.100.7");

      let despues = antes;
      for (let i = 0; i < 40 && despues <= antes; i++) {
        await new Promise(r => setTimeout(r, 25));
        despues = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;
      }
      expect(despues).toBeGreaterThan(antes);

      const fila = (
        await pool.query(`SELECT ip_hash FROM busquedas_log ORDER BY id DESC LIMIT 1`)
      ).rows[0];
      // Este test protege la línea `app.set("trust proxy", 1)` de server.ts:
      // si alguien la borra, req.ip vuelve a ser la IP del socket (loopback)
      // en vez de derivar de X-Forwarded-For, y este assert falla.
      const hashEsperado = hashIp("198.51.100.7");
      expect(fila.ip_hash).toBe(hashEsperado);
    });

    it("documenta la confianza en los headers: un cliente directo puede falsificar su IP", async () => {
      const antes = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;

      // Simula un cliente que llega DIRECTO al origen (sin pasar por
      // Cloudflare) y setea CF-Connecting-IP por su cuenta, mintiendo su IP.
      await request(app).get("/api/buscar/leyes?q=despido&pageSize=25").set("CF-Connecting-IP", "192.0.2.99");

      let despues = antes;
      for (let i = 0; i < 40 && despues <= antes; i++) {
        await new Promise(r => setTimeout(r, 25));
        despues = (await pool.query("SELECT count(*)::int AS n FROM busquedas_log")).rows[0].n as number;
      }
      expect(despues).toBeGreaterThan(antes);

      const fila = (
        await pool.query(`SELECT ip_hash FROM busquedas_log ORDER BY id DESC LIMIT 1`)
      ).rows[0];
      // Esto NO es un bug a arreglar en código: el server confía en
      // CF-Connecting-IP por diseño, porque en producción el origen solo es
      // alcanzable a través del Cloudflare Tunnel, que sobreescribe ese header
      // con la IP real del cliente antes de que la request llegue acá (un
      // cliente que hablara directo con el origen no podría inyectarlo). La
      // defensa contra el spoofing es de red (el origen nunca queda expuesto
      // directamente, solo detrás del túnel), no de aplicación — este test
      // deja esa suposición explícita en vez de fingir que el server valida
      // el header, para que quien lo lea sepa que confiar en él es a propósito.
      const hashEsperado = hashIp("192.0.2.99");
      expect(fila.ip_hash).toBe(hashEsperado);
    });
  });

  describe("búsqueda interna (/api/admin/buscar)", () => {
    const ADMIN_KEY = "clave-test-buscar-admin-7b3c1";

    beforeAll(() => {
      process.env.ADMIN_KEY = ADMIN_KEY;
    });

    afterAll(() => {
      delete process.env.ADMIN_KEY;
    });

    it("paridad: /api/admin/buscar/leyes y /api/buscar/leyes devuelven el mismo envelope", async () => {
      // Admin PRIMERO (no loguea) y recién después la pública (sí loguea) —
      // así el orden de las llamadas no contamina el test de "no contamina"
      // de más abajo ni ningún conteo de busquedas_log de otros tests.
      const admin = await request(app)
        .get("/api/admin/buscar/leyes?q=despido")
        .set("X-Admin-Key", ADMIN_KEY);
      const publico = await request(app).get("/api/buscar/leyes?q=despido");

      expect(admin.status).toBe(200);
      expect(publico.status).toBe(200);

      const idsAdmin = admin.body.data.map((l: { fuente_id: string }) => l.fuente_id).sort();
      const idsPublico = publico.body.data.map((l: { fuente_id: string }) => l.fuente_id).sort();
      expect(idsAdmin).toEqual(idsPublico);

      for (const campo of ["q", "page", "pageSize", "total", "modo"] as const) {
        expect(admin.body[campo]).toEqual(publico.body[campo]);
      }
    });

    it("no contamina busquedas_log: una búsqueda por el canal admin no inserta fila", async () => {
      // q única e irrepetible: contamos filas de ESA query puntual, no el
      // total global de la tabla. registrarBusqueda() es fire-and-forget
      // (sin await, deliberado para no hacer esperar al usuario), así que el
      // INSERT de un test ANTERIOR puede aterrizar dentro de la ventana de
      // 400ms de este test y contaminar un conteo global (flake real visto
      // ~1 cada 20 corridas: "expected 48 to be 47"). Filtrando por q propia
      // el assert queda inmune a lo que hagan/inserten los demás tests.
      const qUnica = `__test-no-contamina-admin-${Date.now()}-${Math.random()}`;

      // pageSize propio para no pegarle a cacheBusquedaMw con una URL ya
      // pedida (un HIT de caché tampoco pasaría por registrarBusqueda, pero
      // así el test no depende de ese detalle de implementación).
      await request(app)
        .get(`/api/admin/buscar/leyes?q=${encodeURIComponent(qUnica)}&pageSize=13`)
        .set("X-Admin-Key", ADMIN_KEY);

      // Fire-and-forget invertido: en vez de esperar a que el count SUBA
      // (como el resto de la suite "log de búsquedas"), acá esperamos un
      // rato prudencial y confirmamos que NO subió — si registrarBusqueda
      // se llamara igual, el INSERT ya habría entrado en esta ventana.
      await new Promise(r => setTimeout(r, 400));
      const despues = (
        await pool.query("SELECT count(*)::int AS n FROM busquedas_log WHERE q = $1", [qUnica])
      ).rows[0].n as number;
      expect(despues).toBe(0);
    });

    it("sin X-Admin-Key → 401", async () => {
      const r = await request(app).get("/api/admin/buscar/leyes?q=despido");
      expect(r.status).toBe(401);
    });

    it("con X-Admin-Key inválida → 401", async () => {
      const r = await request(app)
        .get("/api/admin/buscar/leyes?q=despido")
        .set("X-Admin-Key", "clave-incorrecta");
      expect(r.status).toBe(401);
    });

    it("los 3 endpoints (leyes/articulos/sentencias) responden 200 con envelope correcto", async () => {
      const rLeyes = await request(app)
        .get("/api/admin/buscar/leyes?q=despido")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(rLeyes.status).toBe(200);
      expect(Array.isArray(rLeyes.body.data)).toBe(true);

      const rArticulos = await request(app)
        .get("/api/admin/buscar/articulos?q=despido")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(rArticulos.status).toBe(200);
      expect(Array.isArray(rArticulos.body.data)).toBe(true);

      const rSentencias = await request(app)
        .get("/api/admin/buscar/sentencias?q=despido")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(rSentencias.status).toBe(200);
      expect(Array.isArray(rSentencias.body.data)).toBe(true);
    });

    it("q vacía/ausente por el canal admin → 400 (validación compartida)", async () => {
      const sinQ = await request(app).get("/api/admin/buscar/leyes").set("X-Admin-Key", ADMIN_KEY);
      expect(sinQ.status).toBe(400);

      const qVacia = await request(app)
        .get("/api/admin/buscar/leyes?q=")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(qVacia.status).toBe(400);
    });

    it("pageSize/page respetados por el canal admin (paginación compartida)", async () => {
      const r = await request(app)
        .get("/api/admin/buscar/articulos?q=despido&page=1&pageSize=1")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeLessThanOrEqual(1);
      expect(r.body.page).toBe(1);
      expect(r.body.pageSize).toBe(1);
    });
  });

  describe("admin: /api/admin/busquedas* (panel interno)", () => {
    const ADMIN_KEY = "clave-test-admin-9f8e7d";
    // Rango de fechas 2024-01-0X, ajeno al `now()` que usan las demás filas de
    // busquedas_log de este archivo (insertadas por fire-and-forget con ts
    // DEFAULT): sirve como aislamiento natural para /agregados, que no tiene
    // filtro de texto.
    const MARCA = "zzz-admin-test-marca";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      await pool.query(`DELETE FROM busquedas_log WHERE q LIKE $1`, [`${MARCA}%`]);
      const filas: Array<[string, string, string, string, string, number, string]> = [
        // ts,                     q,                          q_normalizada,         endpoint,     modo,      total, ip_hash
        ["2024-01-01T10:00:00Z", `${MARCA} despido`, "despido", "leyes", "and", 5, "hash-aaa"],
        ["2024-01-02T10:00:00Z", `${MARCA} arrendamiento`, "arrendamiento", "articulos", "and", 0, "hash-bbb"],
        ["2024-01-03T10:00:00Z", `${MARCA} sin resultado`, "", "leyes", "filtros", 0, "hash-aaa"],
        ["2024-01-04T10:00:00Z", `${MARCA} despido indirecto`, "despido indirecto", "leyes", "and", 3, "hash-ccc"],
        ["2024-01-05T10:00:00Z", `${MARCA} arrendamiento`, "arrendamiento", "articulos", "or", 2, "hash-bbb"],
      ];
      for (const [ts, q, qNorm, endpoint, modo, total, ipHash] of filas) {
        await pool.query(
          `INSERT INTO busquedas_log (ts, q, q_normalizada, endpoint, modo, total, ip_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [ts, q, qNorm, endpoint, modo, total, ipHash],
        );
      }
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM busquedas_log WHERE q LIKE $1`, [`${MARCA}%`]);
      delete process.env.ADMIN_KEY;
    });

    it("GET /api/admin/busquedas sin header X-Admin-Key → 401", async () => {
      const r = await request(app).get("/api/admin/busquedas");
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "No autorizado" });
    });

    it("GET /api/admin/busquedas con clave errónea → 401", async () => {
      const r = await request(app).get("/api/admin/busquedas").set("X-Admin-Key", "clave-incorrecta");
      expect(r.status).toBe(401);
    });

    it("sin ADMIN_KEY seteada en el entorno → 401 siempre (endpoints apagados)", async () => {
      const previo = process.env.ADMIN_KEY;
      delete process.env.ADMIN_KEY;
      try {
        const r = await request(app).get("/api/admin/busquedas").set("X-Admin-Key", ADMIN_KEY);
        expect(r.status).toBe(401);
      } finally {
        process.env.ADMIN_KEY = previo;
      }
    });

    it("con clave correcta → 200, orden ts DESC, id DESC", async () => {
      const r = await request(app)
        .get("/api/admin/busquedas?texto=" + encodeURIComponent(MARCA))
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(5);
      const tss = r.body.data.map((f: { ts: string }) => f.ts);
      const ordenado = [...tss].sort().reverse();
      expect(tss).toEqual(ordenado);
    });

    it("filtro texto: ILIKE sobre q o q_normalizada", async () => {
      // Acotado al rango de fecha 2024-01-0X de las filas sembradas arriba:
      // sin esto, una búsqueda real de "arrendamiento" en OTRO archivo de
      // integración (ej. sentencias-api.int.test.ts, que comparte esta misma
      // tabla busquedas_log sin truncarla entre archivos) puede colar una
      // fila extra con `ts = now()` y romper el conteo exacto según el orden
      // en que Vitest decida correr los archivos.
      const r = await request(app)
        .get(
          "/api/admin/busquedas?texto=" +
            encodeURIComponent("arrendamiento") +
            "&desde=2024-01-01&hasta=2024-01-06",
        )
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(2);
    });

    it("filtro desde/hasta", async () => {
      const r = await request(app)
        .get(
          `/api/admin/busquedas?texto=${encodeURIComponent(MARCA)}&desde=2024-01-03&hasta=2024-01-04T23:59:59Z`,
        )
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(2);
    });

    it("sinResultados=1 → solo filas con total=0", async () => {
      const r = await request(app)
        .get(`/api/admin/busquedas?texto=${encodeURIComponent(MARCA)}&sinResultados=1`)
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(2);
      expect(r.body.data.every((f: { total: number }) => f.total === 0)).toBe(true);
    });

    it("filtro ipHash exacto", async () => {
      const r = await request(app)
        .get(`/api/admin/busquedas?texto=${encodeURIComponent(MARCA)}&ipHash=hash-bbb`)
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(2);
      expect(r.body.data.every((f: { ip_hash: string }) => f.ip_hash === "hash-bbb")).toBe(true);
    });

    it("paginación: pageSize=2 → totalPages correcto (default 50/tope 200)", async () => {
      const r = await request(app)
        .get(`/api/admin/busquedas?texto=${encodeURIComponent(MARCA)}&pageSize=2`)
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.pageSize).toBe(2);
      expect(r.body.data).toHaveLength(2);
      expect(r.body.totalPages).toBe(3); // ceil(5/2)
    });

    it("endpoint inválido → 400", async () => {
      const r = await request(app)
        .get("/api/admin/busquedas?endpoint=otracosa")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(400);
    });

    it("desde inválido → 400", async () => {
      const r = await request(app)
        .get("/api/admin/busquedas?desde=no-es-una-fecha")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(400);
    });

    it("GET /api/admin/busquedas/agregados sin clave → 401", async () => {
      const r = await request(app).get("/api/admin/busquedas/agregados");
      expect(r.status).toBe(401);
    });

    it("GET /api/admin/busquedas/agregados: totales, pctSinResultados, topQueries y topSinResultados", async () => {
      const r = await request(app)
        .get("/api/admin/busquedas/agregados?desde=2024-01-01&hasta=2024-01-06")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(5);
      expect(r.body.usuariosUnicos).toBe(3); // hash-aaa, hash-bbb, hash-ccc
      expect(r.body.sinResultados).toBe(2); // arrendamiento(total=0) + sin resultado(total=0)
      expect(r.body.pctSinResultados).toBe(40); // 2/5 * 100

      // topQueries: excluye q_normalizada='' (la fila "sin resultado").
      const claves = r.body.topQueries.map((t: { qNormalizada: string }) => t.qNormalizada);
      expect(claves).not.toContain("");
      const arrend = r.body.topQueries.find((t: { qNormalizada: string }) => t.qNormalizada === "arrendamiento");
      expect(arrend).toEqual({ qNormalizada: "arrendamiento", veces: 2, usuarios: 1 });

      // topSinResultados: solo filas con total=0 y q_normalizada no vacía →
      // únicamente "arrendamiento" (la fila "sin resultado" queda afuera por
      // tener q_normalizada='').
      expect(r.body.topSinResultados).toHaveLength(1);
      expect(r.body.topSinResultados[0]).toEqual({ qNormalizada: "arrendamiento", veces: 1, usuarios: 1 });
    });

    it("GET /api/admin/busquedas/agregados con desde inválido → 400", async () => {
      const r = await request(app)
        .get("/api/admin/busquedas/agregados?desde=fecha-invalida")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(400);
    });

    it("GET /api/admin/busquedas/agregados sin filas en rango → pctSinResultados=0", async () => {
      const r = await request(app)
        .get("/api/admin/busquedas/agregados?desde=1999-01-01&hasta=1999-01-02")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(0);
      expect(r.body.pctSinResultados).toBe(0);
      expect(r.body.topQueries).toEqual([]);
      expect(r.body.topSinResultados).toEqual([]);
    });
  });

  describe("admin: /api/admin/alias (alias de leyes editable)", () => {
    const ADMIN_KEY = "clave-test-alias-admin";
    const TERMINO = "zzz-alias-test";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      delete process.env.ADMIN_KEY;
    });

    it("GET /api/admin/alias sin X-Admin-Key → 401", async () => {
      const r = await request(app).get("/api/admin/alias");
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "No autorizado" });
    });

    it("PUT /api/admin/alias/:termino con ley existente (numero_ley 20000, sembrada por sembrar()) → 200, GET la lista", async () => {
      const r = await request(app)
        .put(`/api/admin/alias/${TERMINO}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ numeroLey: 20000 });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, termino: TERMINO, numeroLey: 20000 });

      const lista = await request(app).get("/api/admin/alias").set("X-Admin-Key", ADMIN_KEY);
      expect(lista.status).toBe(200);
      const fila = lista.body.data.find((f: { termino: string }) => f.termino === TERMINO);
      expect(fila).toBeDefined();
      expect(fila.numero_ley).toBe(20000);
    });

    it("PUT /api/admin/alias/:termino con ley inexistente → 400", async () => {
      const r = await request(app)
        .put(`/api/admin/alias/${TERMINO}-otro`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ numeroLey: 999999 });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("No existe la ley 999999");
    });

    it("PUT /api/admin/alias/:termino con numeroLey inválido (no entero) → 400", async () => {
      const r = await request(app)
        .put(`/api/admin/alias/${TERMINO}-invalido`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ numeroLey: "20000" });
      expect(r.status).toBe(400);
    });

    it("DELETE /api/admin/alias/:termino borra la entrada; 404 si ya no existe", async () => {
      const r = await request(app).delete(`/api/admin/alias/${TERMINO}`).set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, termino: TERMINO });

      const lista = await request(app).get("/api/admin/alias").set("X-Admin-Key", ADMIN_KEY);
      expect(lista.body.data.some((f: { termino: string }) => f.termino === TERMINO)).toBe(false);

      const r2 = await request(app).delete(`/api/admin/alias/${TERMINO}`).set("X-Admin-Key", ADMIN_KEY);
      expect(r2.status).toBe(404);
    });
  });

  describe("/api/buscar/leyes con alias de fuente_id (promueve al primer puesto)", () => {
    const ADMIN_KEY = "clave-test-alias-fuente";
    const TERMINO = "codigo cooperativo test";
    const FUENTE_PROMOVIDA = "test-promovido-cooperativa";
    const FUENTE_COMPETIDORA = "test-competidor-cooperativa";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      // Competidora: el término "cooperativa" aparece muchas veces (título +
      // texto), para que gane por ts_rank a la promovida sin el alias — así
      // el test prueba de verdad que el CASE del ORDER BY (y no una
      // coincidencia de ranking) es lo que la pone primera.
      const textoCompetidor = "La cooperativa. ".repeat(30) + "Regula las cooperativas agrarias.";
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, 20100, 'Ley de cooperativa cooperativa cooperativa agraria', '2015-01-01', $2, 'completo')`,
        [FUENTE_COMPETIDORA, textoCompetidor]
      );
      // Promovida: "cooperativa" aparece una sola vez → ts_rank mucho más bajo.
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, NULL, 'codigo', 'Código Cooperativo de prueba', '1990-01-01', 'Norma de prueba que menciona cooperativa una vez.', 'completo')`,
        [FUENTE_PROMOVIDA]
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2)`,
        [FUENTE_PROMOVIDA, "Artículo de prueba que menciona cooperativa una vez."]
      );
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      await pool.query(`DELETE FROM leyes WHERE fuente_id = ANY($1)`, [[FUENTE_PROMOVIDA, FUENTE_COMPETIDORA]]);
      delete process.env.ADMIN_KEY;
    });

    it("sin alias, la competidora gana por ts_rank (confirma que el fixture prueba algo)", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=cooperativa");
      expect(r.status).toBe(200);
      const ids = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
      const posCompetidora = ids.indexOf(FUENTE_COMPETIDORA);
      const posPromovida = ids.indexOf(FUENTE_PROMOVIDA);
      expect(posCompetidora).toBeGreaterThanOrEqual(0);
      expect(posPromovida).toBeGreaterThanOrEqual(0);
      expect(posCompetidora).toBeLessThan(posPromovida);
    });

    it("con el alias cargado, la norma promovida sale PRIMERA aunque la competidora tenga mayor ts_rank", async () => {
      const put = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ fuenteId: FUENTE_PROMOVIDA });
      expect(put.status).toBe(200);

      const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} cooperativa`)}`);
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeGreaterThan(0);
      const primero = r.body.data[0] as { fuente_id: string };
      expect(primero.fuente_id).toBe(FUENTE_PROMOVIDA);

      const ids = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
      const posCompetidora = ids.indexOf(FUENTE_COMPETIDORA);
      expect(posCompetidora).toBeGreaterThan(0);
    });

    it("query = SOLO el alias -> 200 (no 400) en /api/buscar/leyes, con la norma promovida primera", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeGreaterThan(0);
      const primero = r.body.data[0] as { fuente_id: string };
      expect(primero.fuente_id).toBe(FUENTE_PROMOVIDA);
    });

    it("query = SOLO el alias -> 200 (no 400) en /api/buscar/articulos", async () => {
      const r = await request(app).get(`/api/buscar/articulos?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
    });

    it("alias + término extra -> sigue devolviendo 200 y respetando el término extra (no vuelve al comportamiento sin alias)", async () => {
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} cooperativa`)}`
      );
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeGreaterThan(0);
      const ids = r.body.data.map((f: { fuente_id: string }) => f.fuente_id);
      expect(ids).toContain(FUENTE_COMPETIDORA);
      const primero = r.body.data[0] as { fuente_id: string };
      expect(primero.fuente_id).toBe(FUENTE_PROMOVIDA);
    });
  });

  describe("filtros.fuente_id/titulo_norma/texto_conceptual (apodo de código pelado)", () => {
    // Cubre el envelope aditivo agregado a metaBusqueda: en /api/buscar/articulos
    // un apodo de código PELADO (soloAlias) acota (filtra) la búsqueda a esa
    // norma, así que filtros.fuente_id/titulo_norma tienen que informarlo. En
    // /api/buscar/leyes el mismo alias solo PROMUEVE (no acota), así que ahí
    // fuente_id tiene que viajar null — ver comentario de acotoBusqueda en
    // metaBusqueda (server.ts).
    const ADMIN_KEY = "clave-test-alias-envelope";
    const TERMINO = "codigo envelope test";
    const FUENTE = "test-envelope-codigo";
    const TITULO = "Código Envelope de prueba";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, NULL, 'codigo', $2, '1990-01-01', 'Norma de prueba del envelope.', 'completo')`,
        [FUENTE, TITULO]
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2)`,
        [FUENTE, "Artículo de prueba del envelope."]
      );
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      const put = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ fuenteId: FUENTE });
      expect(put.status).toBe(200);
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
      delete process.env.ADMIN_KEY;
    });

    it("apodo pelado cuya norma NO está sembrada en la base: filtros.titulo_norma es null, no explota (server-comun.ts:483, tituloDeNorma)", async () => {
      // "codigo penal" es un alias sembrado por las migraciones (ALIAS de
      // códigos), pero la norma que apunta ("impo-codigo-codigo-penal") no
      // tiene fila en `leyes` en esta base de test (solo "codigo civil" se
      // siembra explícitamente en api.alias-fragmento.int.test.ts) — el
      // SELECT de tituloDeNorma() devuelve 0 filas y `res.rows[0]?.titulo`
      // cae al `?? null` en vez de romper con `undefined`.
      const r = await request(app).get(`/api/buscar/articulos?q=${encodeURIComponent("codigo penal")}`);
      expect(r.status).toBe(200);
      expect(r.body.filtros.fuente_id).toBe("impo-codigo-codigo-penal");
      expect(r.body.filtros.titulo_norma).toBeNull();
    });

    it("apodo pelado en /api/buscar/articulos -> filtros.fuente_id y filtros.titulo_norma resueltos", async () => {
      const r = await request(app).get(`/api/buscar/articulos?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.filtros.fuente_id).toBe(FUENTE);
      expect(r.body.filtros.titulo_norma).toBe(TITULO);
    });

    it("el mismo apodo pelado en /api/buscar/leyes -> filtros.fuente_id null (ahí promueve, no acota)", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.filtros.fuente_id).toBeNull();
      expect(r.body.filtros.titulo_norma).toBeNull();
    });

    it("apodo + término extra -> filtros.texto_conceptual trae el residuo, sin el apodo", async () => {
      const r = await request(app).get(
        `/api/buscar/articulos?q=${encodeURIComponent(`${TERMINO} compraventa`)}`
      );
      expect(r.status).toBe(200);
      // No-regresión: con término extra el residuo tiene que seguir viajando
      // (es el caso útil del botón "Buscar «residuo» en todas las normas").
      expect(r.body.filtros.texto_conceptual).not.toBe("");
      expect(r.body.filtros.texto_conceptual).toContain("compraventa");
      expect(r.body.filtros.texto_conceptual.toLowerCase()).not.toContain("envelope");
    });

    it("apodo PELADO (soloAlias) -> filtros.texto_conceptual vacío, aunque fuente_id/titulo_norma sí vengan poblados", async () => {
      // Bug arreglado: interp.textoConceptual conserva el apodo a propósito
      // (lo necesita la promoción de /buscar/leyes para tener FTS), así que
      // antes del fix el residuo salía "codigo envelope test" — el mismo
      // apodo — y el frontend habría ofrecido un botón "Buscar «codigo
      // envelope test» en todas las normas" que vuelve a disparar el mismo
      // alias: un callejón sin salida. Con interp.soloAlias se informa "".
      const r = await request(app).get(`/api/buscar/articulos?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.filtros.texto_conceptual).toBe("");
      expect(r.body.filtros.fuente_id).toBe(FUENTE);
      expect(r.body.filtros.titulo_norma).toBe(TITULO);
    });

    it("identificador numérico (numero_ley) + término extra -> el residuo es el término, camino de numero_ley intacto", async () => {
      // No-regresión del otro lado: el fix tocó soloAlias (apodos de
      // código), no el camino de numero_ley, que ya andaba bien. Usa el
      // fixture global de la ley 20000 ("despido").
      const r = await request(app).get(
        `/api/buscar/articulos?q=${encodeURIComponent("ley 20000 despido")}`
      );
      expect(r.status).toBe(200);
      expect(r.body.filtros.texto_conceptual).not.toBe("");
      expect(r.body.filtros.texto_conceptual).toContain("despido");
    });
  });

  describe("/api/buscar/leyes alias de fuente_id que INSERTA (la norma no la trae ninguna rama)", () => {
    // El describe de arriba prueba el reordenamiento (splice+unshift) con una
    // norma que el FTS SÍ encuentra. Esto prueba la otra mitad de
    // idPromovidoLeyes/computarLeyes: el caso "insertado" — cuando la norma
    // aliaseada no matchea ni por FTS ni por semántica, y aun así tiene que
    // aparecer primera (era el bug original: "codigo civil" daba 0 resultados).
    const ADMIN_KEY = "clave-test-alias-huerfano";
    const TERMINO = "zzz expresion inventada";
    const FUENTE_HUERFANA = "test-huerfano-alias";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      // Título y texto SIN ninguna palabra en común con el alias: si el FTS
      // llegara a encontrarla igual, el test de "insertado" no probaría nada.
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, NULL, 'codigo', 'Norma de prueba aislada', '1990-01-01', 'Regula un asunto administrativo cualquiera sin relación.', 'completo')`,
        [FUENTE_HUERFANA]
      );
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      const put = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ fuenteId: FUENTE_HUERFANA });
      expect(put.status).toBe(200);
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE_HUERFANA]);
      delete process.env.ADMIN_KEY;
    });

    it("insertar siempre: la norma promovida entra aunque no la traiga ninguna rama", async () => {
      // Sin la inserción esto daría 0 resultados — es el caso original
      // ("codigo civil" no devolvía el Código Civil).
      const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBe(1);
      expect(r.body.data[0].fuente_id).toBe(FUENTE_HUERFANA);
    });

    it("totalCoincidencias cuenta la promovida que no vino de ninguna rama", async () => {
      // Fija el `+ (insertado ? 1 : 0)`: sin él, totalCoincidencias quedaría
      // en 0 aunque data.length sea 1 (el tsquery no matcheó nada de verdad).
      const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.totalCoincidencias).toBe(1);
    });

    it("no duplica la promovida cuando el FTS ya la había traído", async () => {
      // Cubre el splice-antes-del-unshift: si ordenados ya traía el id
      // promovido (porque esta vez sí matcheó por texto libre), no puede
      // quedar dos veces en el resultado.
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} administrativo`)}`
      );
      expect(r.status).toBe(200);
      const coincidencias = (r.body.data as Array<{ fuente_id: string }>).filter(
        f => f.fuente_id === FUENTE_HUERFANA
      );
      expect(coincidencias.length).toBe(1);
    });

    it("respeta el filtro ?tipo=: no inserta una norma que lo viola", async () => {
      // Como la promoción INSERTA en vez de reordenar, sin el chequeo de
      // idPromovidoLeyes() (que valida tipo_norma) devolveríamos una norma
      // que viola el filtro ?tipo=decreto (la huérfana es tipo_norma='codigo').
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(TERMINO)}&tipo=decreto`
      );
      const ids = (r.body.data as Array<{ fuente_id: string }>).map(f => f.fuente_id);
      expect(ids).not.toContain(FUENTE_HUERFANA);
    });

    it("un numero_ley explícito en la query gana sobre el alias", async () => {
      // Principio del proyecto: el match exacto por identificador manda sobre
      // cualquier apodo — "ley 20000" en la query anula la promoción del
      // alias, aunque el alias también matchee.
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} ley 20000`)}`
      );
      expect(r.status).toBe(200);
      const ids = (r.body.data as Array<{ fuente_id: string }>).map(f => f.fuente_id);
      expect(ids).not.toContain(FUENTE_HUERFANA);
      expect(ids).toContain("parlamento-ley-20000");
    });

    it("numero_ley explícito + texto conceptual: idPromovidoLeyes() corre (computarLeyes) y sigue sin promover", async () => {
      // La prueba de arriba (sin "administrativo") deja textoConceptual vacío
      // → modo 'filtros' → el handler ni siquiera llama a computarLeyes()/
      // idPromovidoLeyes() (ver el comentario grande más abajo, "Las tres
      // pruebas de abajo agregan administrativo..."). Con texto conceptual
      // real en la query, el handler SÍ toma el camino con cascada +
      // promoción, y ahí es donde idPromovidoLeyes() evalúa
      // `interp.numeroLey !== null` de verdad y corta antes de promover.
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} administrativo ley 20000`)}`
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("filtros");
      const ids = (r.body.data as Array<{ fuente_id: string }>).map(f => f.fuente_id);
      expect(ids).not.toContain(FUENTE_HUERFANA);
    });

    // Las tres pruebas de abajo agregan "administrativo" (palabra real del
    // texto de la huérfana) además del alias + la fecha: si la query queda
    // en SOLO alias + fecha, aplicarAliasLeyes() borra el alias del texto
    // ANTES de que se extraiga la fecha, el residuo conceptual queda vacío,
    // el handler cae al camino "sin texto conceptual" (modo 'filtros') — que
    // es un SELECT estructural directo, no pasa por computarLeyes() ni por
    // idPromovidoLeyes() — y la promoción no se ejecuta en absoluto. Eso
    // haría que estas pruebas fueran vacuas (pasarían igual sin el chequeo
    // de fechas). "administrativo" asegura texto conceptual no vacío para
    // forzar el camino con cascada + promoción, que es lo que se quiere
    // cubrir; el guard sobre `modo` lo deja explícito.
    it("respeta el filtro de fecha: no inserta una norma fuera del rango pedido", async () => {
      // La huérfana es de 1990-01-01. Como la promoción INSERTA en vez de
      // reordenar (no viene de ninguna rama de búsqueda), sin el chequeo de
      // fechaDesde/fechaHasta en idPromovidoLeyes() devolveríamos una norma
      // que viola "después de 2020" — el mismo riesgo que ya se cubre para
      // ?tipo= y numero_ley, pero para el tercer filtro (fechas).
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} administrativo despues de 2020`)}`
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("filtros");
      const ids = (r.body.data as Array<{ fuente_id: string }>).map(f => f.fuente_id);
      expect(ids).not.toContain(FUENTE_HUERFANA);
    });

    it("con un rango de fechas que SÍ la incluye, la norma promovida sale primera", async () => {
      // Mismo escenario que el anterior pero con "antes de 1995": la
      // huérfana (1990-01-01) cae dentro del rango, así que la inserción
      // debe seguir funcionando con el filtro activo.
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} administrativo antes de 1995`)}`
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("filtros");
      expect(r.body.data[0].fuente_id).toBe(FUENTE_HUERFANA);
    });

    it("con un rango cerrado ('entre X y Y') que la incluye, la norma promovida sale primera", async () => {
      // Cubre la tercera forma en que el pre-parser puebla fechaDesde Y
      // fechaHasta a la vez (en vez de una sola punta), asegurando que
      // idPromovidoLeyes() aplica ambas condiciones juntas.
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} administrativo entre 1985 y 1995`)}`
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("filtros");
      expect(r.body.data[0].fuente_id).toBe(FUENTE_HUERFANA);
    });

    it("fija el bug real: alias + fecha SIN ningún término propio ya no cae en modo 'filtros' devolviendo el corpus entero", async () => {
      // Antes del fix: aplicarAliasLeyes() sacaba el alias del texto porque
      // el residuo crudo ("despues de 2020") no era "" (soloAlias quedaba en
      // false), y luego extraerFechas() consumía ESE residuo por completo
      // → textoConceptual vacío → el handler caía en modo 'filtros' (SELECT
      // estructural directo por fecha, sin pasar por computarLeyes() ni por
      // idPromovidoLeyes()) — devolviendo TODA norma posterior a la fecha,
      // sin relación con el alias (el caso real medido: "codigo civil
      // despues de 2020" traía 2.846 resultados). Con el fix, la segunda
      // pasada de interpretarQuery() detecta que no quedó texto propio y
      // vuelve a poner el alias en el texto conceptual (soloAlias=true),
      // así que el handler sigue el camino normal con cascada + promoción
      // (modo !== 'filtros') y el texto del apodo sigue acotando la
      // búsqueda en vez de listar el corpus entero.
      const r = await request(app).get(
        `/api/buscar/leyes?q=${encodeURIComponent(`${TERMINO} despues de 2020`)}`
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("filtros");
      // La huérfana promovida sigue jugando su propio chequeo de fecha: es
      // de 1990-01-01, "después de 2020" la excluye — ver el test de arriba
      // ("respeta el filtro de fecha"). Lo que se fija acá es que el texto
      // del alias sobrevivió al pre-parser en vez de vaciarse.
      const ids = (r.body.data as Array<{ fuente_id: string }>).map(f => f.fuente_id);
      expect(ids).not.toContain(FUENTE_HUERFANA);
    });
  });

  describe("/api/buscar/articulos con alias pelado de código (soloAlias): filtra en vez de boostear", () => {
    // Caso real que motivó soloAlias: "cgp"/"codigo civil" PELADOS (sin
    // términos extra) en /api/buscar/articulos NO deben entrar al FTS con
    // las palabras del alias mismo (filtrarían solo los artículos que las
    // contienen por casualidad) — tienen que listar el código ENTERO, en
    // orden de ordinal, igual que ya hace "luc" con las leyes numeradas.
    // Por eso ninguno de los 3 artículos de prueba contiene "cgp"/"proceso"/
    // "civil"/"general": si el filtro no funcionara, ninguno aparecería.
    const ADMIN_KEY = "clave-test-solo-alias-articulos";
    const TERMINO = "zzz codigo prueba solo alias";
    const FUENTE_CODIGO = "test-solo-alias-codigo";
    const FUENTE_OTRA_NORMA = "test-solo-alias-otra-norma";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, NULL, 'codigo', 'Código de prueba para soloAlias', '1990-01-01', 'Texto de prueba.', 'completo')`,
        [FUENTE_CODIGO]
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
           ($1, 1, '1', 'Regula las obligaciones de las partes contratantes.'),
           ($1, 2, '2', 'Establece los plazos para presentar la demanda.'),
           ($1, 3, '3', 'Define las excepciones que puede oponer el demandado.')`,
        [FUENTE_CODIGO]
      );
      // Otra norma que SÍ matchea el término extra usado en el test (b),
      // para confirmar que el boost (no-filtro) sigue trayendo resultados
      // de otras normas cuando hay texto extra.
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, 20101, 'Ley de prueba sobre arrendamiento', '2015-01-01', 'Regula el arrendamiento urbano.', 'completo')`,
        [FUENTE_OTRA_NORMA]
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
           ($1, 1, '1', 'El arrendamiento urbano se rige por esta ley.')`,
        [FUENTE_OTRA_NORMA]
      );
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      const put = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ fuenteId: FUENTE_CODIGO });
      expect(put.status).toBe(200);
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM alias_leyes WHERE termino = $1`, [TERMINO]);
      await pool.query(`DELETE FROM leyes WHERE fuente_id = ANY($1)`, [[FUENTE_CODIGO, FUENTE_OTRA_NORMA]]);
      delete process.env.ADMIN_KEY;
    });

    it("a) alias pelado en /articulos: modo 'filtros', TODOS los resultados son del código, ordenados por ordinal", async () => {
      const r = await request(app).get(`/api/buscar/articulos?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("filtros");
      expect(r.body.data.length).toBe(3);
      expect(r.body.data.every((f: { fuente_id: string }) => f.fuente_id === FUENTE_CODIGO)).toBe(true);
      expect(r.body.data.map((f: { numero: string }) => f.numero)).toEqual(["1", "2", "3"]);
    });

    it("b) alias + término extra: sigue siendo búsqueda, entran artículos de otras normas (no-regresión del boost)", async () => {
      const r = await request(app).get(
        `/api/buscar/articulos?q=${encodeURIComponent(`${TERMINO} arrendamiento`)}`
      );
      expect(r.status).toBe(200);
      expect(r.body.modo).not.toBe("filtros");
      const ids = (r.body.data as Array<{ fuente_id: string }>).map(f => f.fuente_id);
      expect(ids).toContain(FUENTE_OTRA_NORMA);
    });

    it("c) alias pelado en /leyes: NO cambia — sigue promoviendo (no filtrando), total > 1 con la norma primera", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(TERMINO)}`);
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeGreaterThan(0);
      expect(r.body.data[0].fuente_id).toBe(FUENTE_CODIGO);
      // Decisión de producto explícita: acá NO filtramos, solo promovemos.
      expect(r.body.modo).not.toBe("filtros");
    });

    it("d) ?tipo= se ignora cuando el alias pelado manda (mismo criterio que numeroLey)", async () => {
      const r = await request(app).get(
        `/api/buscar/articulos?q=${encodeURIComponent(TERMINO)}&tipo=decreto`
      );
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBe(3);
      expect(r.body.data.every((f: { fuente_id: string }) => f.fuente_id === FUENTE_CODIGO)).toBe(true);
    });
  });

  describe("admin: /api/admin/alias — cambiar de destino (numero_ley <-> fuente_id) sobre el MISMO término", () => {
    // Cubre el ON CONFLICT DO UPDATE de admin.ts: cambiar el destino de un
    // alias existente tiene que dejar la OTRA columna en NULL explícito (no
    // alcanza con setear la nueva, hay que pisar la vieja) — si el UPDATE se
    // olvidara de eso, las dos columnas quedarían con valor y el CHECK
    // alias_leyes_un_solo_destino (num_nonnulls(numero_ley, fuente_id) = 1)
    // explota en runtime, no en el momento de escribir el código.
    const ADMIN_KEY = "clave-test-alias-conflict";
    const TERMINO_A_FUENTE = "zzz-alias-conflict-a-fuente";
    const TERMINO_A_NUMERO = "zzz-alias-conflict-a-numero";
    const FUENTE_PROPIA = "test-alias-conflict-norma";
    const FUENTE_PROPIA_2 = "test-alias-conflict-norma-2";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, tipo_norma, titulo, fecha_promulgacion, texto_completo, acceso)
         VALUES ($1, NULL, 'codigo', 'Norma de prueba para alias conflict', '1990-01-01', 'Texto de prueba.', 'completo'),
                ($2, NULL, 'codigo', 'Norma de prueba para alias conflict 2', '1990-01-01', 'Texto de prueba.', 'completo')`,
        [FUENTE_PROPIA, FUENTE_PROPIA_2]
      );
      await pool.query(`DELETE FROM alias_leyes WHERE termino IN ($1, $2)`, [TERMINO_A_FUENTE, TERMINO_A_NUMERO]);
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM alias_leyes WHERE termino IN ($1, $2)`, [TERMINO_A_FUENTE, TERMINO_A_NUMERO]);
      await pool.query(`DELETE FROM leyes WHERE fuente_id = ANY($1)`, [[FUENTE_PROPIA, FUENTE_PROPIA_2]]);
      delete process.env.ADMIN_KEY;
    });

    it("numeroLey -> fuenteId sobre el mismo término: ambos PUT 200, y la fila queda con numero_ley NULL y fuente_id seteado", async () => {
      const put1 = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO_A_FUENTE)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ numeroLey: 20000 });
      expect(put1.status).toBe(200);

      const put2 = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO_A_FUENTE)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ fuenteId: FUENTE_PROPIA });
      expect(put2.status).toBe(200);

      const lista = await request(app).get("/api/admin/alias").set("X-Admin-Key", ADMIN_KEY);
      const fila = lista.body.data.find((f: { termino: string }) => f.termino === TERMINO_A_FUENTE);
      expect(fila).toBeDefined();
      expect(fila.numero_ley).toBeNull();
      expect(fila.fuente_id).toBe(FUENTE_PROPIA);
    });

    it("fuenteId -> numeroLey sobre el mismo término (sentido inverso): fuente_id queda NULL y numero_ley seteado", async () => {
      const put1 = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO_A_NUMERO)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ fuenteId: FUENTE_PROPIA_2 });
      expect(put1.status).toBe(200);

      const put2 = await request(app)
        .put(`/api/admin/alias/${encodeURIComponent(TERMINO_A_NUMERO)}`)
        .set("X-Admin-Key", ADMIN_KEY)
        .send({ numeroLey: 20000 });
      expect(put2.status).toBe(200);

      const lista = await request(app).get("/api/admin/alias").set("X-Admin-Key", ADMIN_KEY);
      const fila = lista.body.data.find((f: { termino: string }) => f.termino === TERMINO_A_NUMERO);
      expect(fila).toBeDefined();
      expect(fila.fuente_id).toBeNull();
      expect(fila.numero_ley).toBe(20000);
    });

    it("tras cambiar el destino, /api/buscar/leyes respeta el destino NUEVO (confirma que recargarAliasLeyes() refrescó el mapa en memoria)", async () => {
      // TERMINO_A_FUENTE quedó apuntando a FUENTE_PROPIA (fuente_id) tras el
      // primer test. Si el PUT no hubiera recargado el mapa en memoria,
      // interpretarQuery seguiría usando el numero_ley viejo (o nada).
      const r = await request(app).get(`/api/buscar/leyes?q=${encodeURIComponent(TERMINO_A_FUENTE)}`);
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeGreaterThan(0);
      const primero = r.body.data[0] as { fuente_id: string };
      expect(primero.fuente_id).toBe(FUENTE_PROPIA);
    });

    it("GET /api/admin/alias devuelve la columna fuente_id en el payload (contrato con el panel)", async () => {
      const lista = await request(app).get("/api/admin/alias").set("X-Admin-Key", ADMIN_KEY);
      expect(lista.status).toBe(200);
      const fila = lista.body.data.find((f: { termino: string }) => f.termino === TERMINO_A_FUENTE);
      expect(fila).toBeDefined();
      expect(fila).toHaveProperty("fuente_id");
    });
  });

  describe("POST /api/eventos (eventos_navegacion)", () => {
    it("click válido → 204 y fila fire-and-forget con q_normalizada del server", async () => {
      const antes = (await pool.query("SELECT count(*)::int AS n FROM eventos_navegacion")).rows[0].n as number;
      const r = await request(app)
        .post("/api/eventos")
        .set("CF-Connecting-IP", "203.0.113.50")
        .send({
          tipo: "click",
          q: "Despido indirecto",
          endpoint: "articulos",
          fuenteId: "parlamento-ley-20000",
          articuloId: 3,
          posicion: 2,
        });
      expect(r.status).toBe(204);

      // Fire-and-forget: el INSERT corre después del 204.
      let despues = antes;
      for (let i = 0; i < 40 && despues <= antes; i++) {
        await new Promise(re => setTimeout(re, 25));
        despues = (await pool.query("SELECT count(*)::int AS n FROM eventos_navegacion")).rows[0].n as number;
      }
      expect(despues).toBeGreaterThan(antes);

      const fila = (
        await pool.query(`SELECT * FROM eventos_navegacion ORDER BY id DESC LIMIT 1`)
      ).rows[0];
      expect(fila.tipo).toBe("click");
      expect(fila.q).toBe("Despido indirecto");
      // q_normalizada la computa el SERVER (normalizarParaFeedback: sin
      // tildes, tokens ordenados) — nunca se confía en el cliente.
      expect(fila.q_normalizada).toBe("despido indirecto");
      expect(fila.endpoint).toBe("articulos");
      expect(fila.fuente_id).toBe("parlamento-ley-20000");
      expect(fila.articulo_id).toBe(3);
      expect(fila.posicion).toBe(2);
      expect(fila.dwell_ms).toBeNull();
      expect(fila.ip_hash).toBe(hashIp("203.0.113.50"));
    });

    it("dwell válido → 204 y fila con dwell_ms; 45 min queda capeado a 30", async () => {
      const antes = (await pool.query("SELECT count(*)::int AS n FROM eventos_navegacion")).rows[0].n as number;
      const r1 = await request(app)
        .post("/api/eventos")
        .set("CF-Connecting-IP", "203.0.113.51")
        .send({ tipo: "dwell", q: "despido", endpoint: "leyes", fuenteId: "parlamento-ley-20000", dwellMs: 42_000 });
      expect(r1.status).toBe(204);
      const r2 = await request(app)
        .post("/api/eventos")
        .set("CF-Connecting-IP", "203.0.113.51")
        .send({ tipo: "dwell", q: "despido", endpoint: "leyes", fuenteId: "parlamento-ley-20000", dwellMs: 45 * 60 * 1000 });
      expect(r2.status).toBe(204);

      let despues = antes;
      for (let i = 0; i < 40 && despues < antes + 2; i++) {
        await new Promise(re => setTimeout(re, 25));
        despues = (await pool.query("SELECT count(*)::int AS n FROM eventos_navegacion")).rows[0].n as number;
      }
      expect(despues).toBeGreaterThanOrEqual(antes + 2);

      const filas = (
        await pool.query(`SELECT dwell_ms, posicion FROM eventos_navegacion ORDER BY id DESC LIMIT 2`)
      ).rows.reverse();
      expect(filas[0].dwell_ms).toBe(42_000);
      expect(filas[1].dwell_ms).toBe(1_800_000); // cap server-side a 30 min
      expect(filas[0].posicion).toBeNull();
    });

    it("payload inválido → 400 y no inserta", async () => {
      const antes = (await pool.query("SELECT count(*)::int AS n FROM eventos_navegacion")).rows[0].n as number;
      const r = await request(app)
        .post("/api/eventos")
        .set("CF-Connecting-IP", "203.0.113.52")
        .send({ tipo: "hover", q: "despido", endpoint: "leyes", fuenteId: "parlamento-ley-20000" });
      expect(r.status).toBe(400);
      expect(r.body.error).toBeTruthy();
      // El 400 es síncrono (la validación corre antes de responder): si no
      // validó, no hay INSERT en vuelo que esperar.
      const despues = (await pool.query("SELECT count(*)::int AS n FROM eventos_navegacion")).rows[0].n as number;
      expect(despues).toBe(antes);
    });

    it("rate limit: la request 31 del minuto desde la misma IP → 429 + Retry-After", async () => {
      const ip = "203.0.113.60"; // IP propia: no comparte contador con los demás tests
      const evento = { tipo: "click", q: "despido", endpoint: "leyes", fuenteId: "parlamento-ley-20000" };
      for (let i = 0; i < 30; i++) {
        const r = await request(app).post("/api/eventos").set("CF-Connecting-IP", ip).send(evento);
        expect(r.status).toBe(204);
      }
      const r31 = await request(app).post("/api/eventos").set("CF-Connecting-IP", ip).send(evento);
      expect(r31.status).toBe(429);
      expect(r31.headers["retry-after"]).toBeTruthy();
    });
  });

  describe("admin: /api/admin/eventos/agregados (panel interno)", () => {
    const ADMIN_KEY = "clave-test-eventos-admin";
    // Rango 2024-02-0X, ajeno al now() de las filas fire-and-forget de la
    // suite anterior — el filtro desde/hasta aísla estos datos sembrados.
    // Tokens únicos (zev-*) para que queriesSinClics no choque con las
    // q_normalizada reales insertadas por los tests de POST /api/eventos
    // (su NOT EXISTS mira TODO el historial de eventos a propósito).
    const NORMA = "parlamento-ley-20000";

    beforeAll(async () => {
      process.env.ADMIN_KEY = ADMIN_KEY;
      const eventos: Array<[string, string, string, string, string, string, number | null, number | null]> = [
        // ts,                   tipo,    q,            q_normalizada, endpoint, ip_hash,  posicion, dwell_ms
        ["2024-02-01T10:00:00Z", "click", "zev sucesion", "zev-sucesion", "leyes", "hash-e1", 1, null],
        ["2024-02-01T11:00:00Z", "click", "zev sucesion", "zev-sucesion", "leyes", "hash-e2", 2, null],
        ["2024-02-01T12:00:00Z", "dwell", "zev sucesion", "zev-sucesion", "leyes", "hash-e1", null, 5_000],
        ["2024-02-01T13:00:00Z", "dwell", "zev sucesion", "zev-sucesion", "leyes", "hash-e2", null, 20_000],
        ["2024-02-01T14:00:00Z", "dwell", "zev sucesion", "zev-sucesion", "leyes", "hash-e2", null, 400_000],
        // Click con q identificador-only (q_normalizada=''): cuenta en
        // totales y topNormas pero queda fuera de topQueryNorma.
        ["2024-02-02T10:00:00Z", "click", "ley 20000", "", "leyes", "hash-e3", 1, null],
      ];
      for (const [ts, tipo, q, qNorm, endpoint, ipHash, posicion, dwellMs] of eventos) {
        await pool.query(
          `INSERT INTO eventos_navegacion (ts, tipo, q, q_normalizada, endpoint, ip_hash, fuente_id, posicion, dwell_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [ts, tipo, q, qNorm, endpoint, ipHash, NORMA, posicion, dwellMs],
        );
      }
      // Para queriesSinClics: una query CON resultados y sin click jamás
      // (zev-herencia) y otra con click (zev-sucesion) que debe quedar fuera.
      await pool.query(
        `INSERT INTO busquedas_log (ts, q, q_normalizada, endpoint, modo, total, ip_hash)
         VALUES ('2024-02-01T10:00:00Z', 'zev herencia', 'zev-herencia', 'leyes', 'and', 4, 'hash-e1'),
                ('2024-02-01T10:05:00Z', 'zev herencia', 'zev-herencia', 'leyes', 'and', 4, 'hash-e2'),
                ('2024-02-01T10:10:00Z', 'zev sucesion', 'zev-sucesion', 'leyes', 'and', 6, 'hash-e1')`,
      );
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM eventos_navegacion WHERE q LIKE 'zev %' OR q = 'ley 20000'`);
      await pool.query(`DELETE FROM busquedas_log WHERE q LIKE 'zev %'`);
      delete process.env.ADMIN_KEY;
    });

    it("sin X-Admin-Key → 401", async () => {
      const r = await request(app).get("/api/admin/eventos/agregados");
      expect(r.status).toBe(401);
    });

    it("desde inválido → 400", async () => {
      const r = await request(app)
        .get("/api/admin/eventos/agregados?desde=no-fecha")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(400);
    });

    it("agregados: totales, topNormas, topQueryNorma (mediana), distribución y queriesSinClics", async () => {
      const r = await request(app)
        .get("/api/admin/eventos/agregados?desde=2024-02-01&hasta=2024-02-03")
        .set("X-Admin-Key", ADMIN_KEY);
      expect(r.status).toBe(200);

      expect(r.body.totales).toEqual({ clicks: 3, dwells: 3, usuariosUnicos: 3 });

      // topNormas: la norma sembrada, con metadata del JOIN a leyes.
      const norma = r.body.topNormas.find((n: { fuenteId: string }) => n.fuenteId === NORMA);
      expect(norma).toBeTruthy();
      expect(norma.titulo).toBe("Ley de despido y trabajo");
      expect(norma.numeroLey).toBe(20000);
      expect(norma.clicks).toBe(3);
      expect(norma.dwellMuestras).toBe(3);
      expect(norma.dwellMedianaMs).toBe(20_000); // mediana de 5s/20s/400s — no promedio

      // topQueryNorma (métrica principal): el par (zev-sucesion, norma);
      // el click identificador-only (q_normalizada='') queda excluido.
      expect(r.body.topQueryNorma.map((t: { qNormalizada: string }) => t.qNormalizada)).not.toContain("");
      const par = r.body.topQueryNorma.find(
        (t: { qNormalizada: string }) => t.qNormalizada === "zev-sucesion",
      );
      expect(par).toBeTruthy();
      expect(par.fuenteId).toBe(NORMA);
      expect(par.clicks).toBe(2);
      expect(par.posicionPromedio).toBe(1.5); // posiciones 1 y 2
      expect(par.dwellMedianaMs).toBe(20_000);
      expect(par.dwellMuestras).toBe(3);

      // Distribución global de dwell: 5s / 20s / 400s.
      expect(r.body.distribucionDwell).toEqual({ menos10s: 1, de10a60s: 1, de1a5min: 0, mas5min: 1 });

      // queriesSinClics: zev-herencia tuvo 2 búsquedas con resultados y
      // ningún click; zev-sucesion tuvo click, así que queda fuera.
      const sinClic = r.body.queriesSinClics.map((t: { qNormalizada: string }) => t.qNormalizada);
      expect(sinClic).toContain("zev-herencia");
      expect(sinClic).not.toContain("zev-sucesion");
      const herencia = r.body.queriesSinClics.find(
        (t: { qNormalizada: string }) => t.qNormalizada === "zev-herencia",
      );
      expect(herencia.busquedas).toBe(2);
    });
  });

  /**
   * Reconteo por tipo en /api/buscar/leyes.
   *
   * Ley/decreto (recontarTipoEscopado): la cascada and→or de
   * /api/buscar/leyes se decide GLOBALMENTE sobre el corpus completo — si
   * el AND ya matchea algo (acá, el decreto sembrado abajo, que tiene AMBOS
   * términos), el fallback a OR nunca se dispara y contarPorTipo cuenta con
   * ese texto AND para los tres tipos.
   *
   * Constitución (contarArticulosConstitucion): la pestaña Constitución del
   * frontend lista ARTÍCULOS, no normas (Buscador.tsx —
   * /api/buscar/articulos?tipo=constitucion), así que su conteo tiene que
   * estar en esa unidad. Sembramos 3 artículos: dos matchean cada uno UN
   * solo término de la query (ninguno tiene los dos, así que el AND
   * acotado a Constitución falla y hace falta el nivel OR) y un tercero no
   * matchea nada — así se puede verificar tanto el nivel de cascada
   * correcto como que el conteo cuenta ARTÍCULOS (2), no la norma (1 sola
   * fila en `leyes`).
   */
  describe("Reconteo por tipo en /api/buscar/leyes (AND global vs OR acotado; unidad ARTÍCULOS en Constitución)", () => {
    beforeAll(async () => {
      // Términos frescos, sin solapar con el resto del corpus sembrado
      // arriba (evita romper invariantes de otros tests, ej.
      // conteos.ley + conteos.decreto === total para q=despido).
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, fecha_promulgacion, texto_completo, acceso)
         VALUES ('impo-decreto-200-2020', 200, 'Reglamento notarial', 'decreto', '2020-01-01',
                 'El escribano debe llevar un protocolo notarial actualizado.', 'completo')`,
      );
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma, fecha_promulgacion, texto_completo, acceso)
         VALUES ('constitucion-test', 1967, 'Constitución de la República', 'constitucion', 1967, '1967-01-01',
                 'Texto de la Constitución de prueba.', 'completo')`,
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
         ('constitucion-test', 1, '1', 'El escribano público ejerce función pública.'),
         ('constitucion-test', 2, '2', 'El registro notarial de propiedades es público.'),
         ('constitucion-test', 3, '3', 'Disposición sin relación alguna con el tema de prueba.')`,
      );
    });

    it("q='escribano notarial': el decreto matchea en AND global; ningún artículo de la Constitución tiene AMBOS términos (AND acotado falla), pero conteos.constitucion cuenta 2 (los dos artículos que matchean en el OR acotado)", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("escribano notarial"));
      expect(r.status).toBe(200);
      // Precondición: el AND matcheó globalmente (el decreto sembrado tiene
      // los dos términos) — si esto no fuera 'and', el resto del test no
      // prueba lo que se propone probar.
      expect(r.body.modo).toBe("and");
      expect(r.body.conteos.decreto).toBeGreaterThanOrEqual(1);
      // El bug: sin el reconteo, esto daría 0 (ningún artículo de la
      // Constitución tiene los dos términos, así que el AND global no
      // incluye la norma). Con el fix, cuenta ARTÍCULOS (2), no la norma (1).
      expect(r.body.conteos.constitucion).toBe(2);
    });

    it("invariante de unidad: conteos.constitucion de /leyes == total de /articulos?tipo=constitucion para la misma query", async () => {
      const q = "escribano notarial";
      const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
      const articulos = await request(app).get(
        "/api/buscar/articulos?tipo=constitucion&q=" + encodeURIComponent(q),
      );
      expect(leyes.status).toBe(200);
      expect(articulos.status).toBe(200);
      expect(leyes.body.conteos.constitucion).toBe(articulos.body.totalCoincidencias ?? articulos.body.total);
    });

    it("q='notarial' (un solo término): conteos.constitucion cuenta el único artículo con ese término (1), no los dos", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=notarial");
      expect(r.status).toBe(200);
      expect(r.body.conteos.constitucion).toBe(1);
    });

    it("q='inexistente-total-xyz' (ningún término matchea): conteos.constitucion en 0 — no inventa falsos positivos", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=inexistentetotalxyz");
      expect(r.status).toBe(200);
      expect(r.body.conteos.constitucion).toBe(0);
    });

    /**
     * Incidencia 2 del review: la precedencia del identificador sobre
     * `?tipo=` (server.ts, construirFiltrosArticulos en articulos-matching.ts)
     * tiene que aplicarse TAMBIÉN al conteo de Constitución. Si
     * contarArticulosConstitucion forzara `tipo_norma='constitucion'`
     * incondicionalmente (como hacía antes de compartir el código con
     * /api/buscar/articulos), un WHERE `tipo_norma='constitucion' AND
     * numero_ley=20000 AND tipo_norma='ley'` es imposible → conteos.
     * constitucion=0, mientras /api/buscar/articulos?tipo=constitucion
     * ignora el `tipo=constitucion` contradictorio (el identificador de la
     * query gana) y devuelve los artículos de esa ley/decreto con total>0.
     */
    it("q='ley 20000' (identificador de LEY): conteos.constitucion == /articulos?tipo=constitucion.total (el identificador manda sobre tipo=constitucion, ambos ignoran el tipo)", async () => {
      const q = "ley 20000";
      const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
      const articulos = await request(app).get(
        "/api/buscar/articulos?tipo=constitucion&q=" + encodeURIComponent(q),
      );
      expect(leyes.status).toBe(200);
      expect(articulos.status).toBe(200);
      // Precondición: el identificador de ley devuelve resultados reales (los
      // 2 artículos de la ley 20000 sembrados arriba) — si esto fuera 0, el
      // resto del test no prueba la precedencia.
      expect(articulos.body.total).toBeGreaterThan(0);
      expect(leyes.body.conteos.constitucion).toBe(articulos.body.totalCoincidencias ?? articulos.body.total);
    });

    it("q='decreto 86/2025' (identificador de DECRETO): conteos.constitucion == /articulos?tipo=constitucion.total", async () => {
      const q = "decreto 86/2025";
      const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
      const articulos = await request(app).get(
        "/api/buscar/articulos?tipo=constitucion&q=" + encodeURIComponent(q),
      );
      expect(leyes.status).toBe(200);
      expect(articulos.status).toBe(200);
      expect(articulos.body.total).toBeGreaterThan(0);
      expect(leyes.body.conteos.constitucion).toBe(articulos.body.totalCoincidencias ?? articulos.body.total);
    });

    it("q=stopword de dominio + ?tipo=ley (sin ningún otro filtro): 'data' SÍ se acota por tipo, pero 'conteos' cuenta el corpus entero (contarPorTipo sin WHERE, leyes.ts:505)", async () => {
      // "leyes" es puro stopword de dominio (tsquery null): con ?tipo=ley
      // como único filtro, la query principal SÍ arma un WHERE (tipo_norma
      // = 'ley', modo 'filtros'), pero contarPorTipo() recalcula los
      // filtros con incluirTipo:false (para poder contar CADA tipo, no solo
      // el pedido) — sin ningún otro filtro estructurado (fecha, artículo,
      // identificador), ese segundo WHERE queda vacío y el `where.length ?
      // ... : ""` cae al string vacío: cuenta TODO el corpus sembrado, no
      // solo 'ley'.
      const r = await request(app).get("/api/buscar/leyes?q=leyes&tipo=ley");
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("filtros");
      const tipos = (r.body.data as Array<{ tipo_norma: string }>).map(d => d.tipo_norma);
      expect(tipos.length).toBeGreaterThan(0);
      expect(tipos.every(t => t === "ley")).toBe(true);
      // Hay decretos y una constitución sembrados en el corpus de este mismo
      // describe (y en fixtures globales) — si contarPorTipo aplicara el
      // filtro tipo=ley igual que la query principal, estos conteos serían 0.
      expect(r.body.conteos.decreto).toBeGreaterThan(0);
    });
  });

  describe("fragmento sobre el artículo que matchea", () => {
    // Corpus AISLADO con término propio ("zzqqbuscable") para no interferir
    // con el resto de los datos sembrados.
    const TERMINO = "zzqqbuscable";

    beforeAll(async () => {
      // Norma A: el caso del bug. El término aparece recién después del
      // prefijo de 8000 chars de texto_completo (relleno con "Artículo 1
      // Disposiciones generales. " repetido), así que el headline sobre el
      // prefijo de la ley nunca lo ve — pero SÍ está en un artículo propio,
      // corto, cargado en leyes_articulos.
      const relleno = "Artículo 1 Disposiciones generales. ".repeat(400);
      const textoLargo = `${relleno}Artículo 2 contiene el término ${TERMINO} en este párrafo.`;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50001', 50001, 'Ley de prueba fragmento artículo', '2020-01-01', $1, 'completo', 'vigente')`,
        [textoLargo],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 2, '2', $2)`,
        ["parlamento-ley-50001", `Contiene el término ${TERMINO} en este párrafo.`],
      );

      // Norma B: el término aparece SOLO en el título, sin ningún artículo
      // que matchee (fallback).
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50002', 50002, $1, '2020-01-01', 'Texto sin el término buscado.', 'completo', 'vigente')`,
        [`Ley con ${TERMINO} solo en el título`],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2)`,
        ["parlamento-ley-50002", "Artículo sin el término buscado."],
      );

      // Norma C: artículo patológico, más grande que ARTICULO_MAX_CHARS, con
      // el término al final (relleno + término al final del artículo).
      const rellenoArticulo = "Texto de relleno patológico. ".repeat(400);
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50003', 50003, 'Ley de prueba artículo patológico', '2020-01-01', $1, 'completo', 'vigente')`,
        [`Artículo único. ${rellenoArticulo}${TERMINO}`],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, 'Unico', $2)`,
        ["parlamento-ley-50003", `${rellenoArticulo}${TERMINO}`],
      );

      // Norma D: MISMA norma, VARIOS artículos que matchean, para ejercitar
      // el ORDER BY ts_rank(...) DESC del LATERAL (no solo a.ordinal). El
      // artículo con mayor ts_rank (término repetido muchas veces en un
      // texto corto) está a propósito en un ordinal ALTO (5), y los de menor
      // ts_rank (término una sola vez, mucho relleno) en ordinales BAJOS
      // (1 y 2) — si el ORDER BY se rompiera y quedara solo `a.ordinal`, el
      // LATERAL elegiría el artículo 1 y el test de abajo fallaría.
      const TERMINO_MULTIPLE = "zzqqmultiple";
      const rellenoBajoRank = "Relleno de prueba para bajar el ts_rank del artículo. ".repeat(50);
      const textoArt1 = `${rellenoBajoRank}Contiene el término ${TERMINO_MULTIPLE} una sola vez.`;
      const textoArt2 = `${rellenoBajoRank}También contiene el término ${TERMINO_MULTIPLE} una sola vez.`;
      const textoArt5 =
        `Texto corto con ${TERMINO_MULTIPLE} repetido: ${TERMINO_MULTIPLE}, ${TERMINO_MULTIPLE}, ` +
        `${TERMINO_MULTIPLE}, ${TERMINO_MULTIPLE}, ${TERMINO_MULTIPLE}, ${TERMINO_MULTIPLE}, ` +
        `${TERMINO_MULTIPLE}, ${TERMINO_MULTIPLE}, ${TERMINO_MULTIPLE}.`;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50004', 50004, 'Ley de prueba múltiples artículos', '2020-01-01', $1, 'completo', 'vigente')`,
        [`${textoArt1} ${textoArt2} ${textoArt5}`],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2)`,
        ["parlamento-ley-50004", textoArt1],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 2, '2', $2)`,
        ["parlamento-ley-50004", textoArt2],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 5, '5', $2)`,
        ["parlamento-ley-50004", textoArt5],
      );

      // Norma E: ejercita la ruta websearch_to_tsquery (frase entre
      // comillas). Relleno de más de 8000 chars ANTES de la frase en
      // texto_completo (mismo patrón que la norma A, para que el prefijo de
      // la ley no la vea) y un artículo corto con la frase exacta.
      const FRASE = "zzqqfrase exacta buscable";
      const rellenoFrase = "Disposición general de relleno para la prueba de frase exacta. ".repeat(200);
      const textoCompletoE = `${rellenoFrase}Este texto contiene la frase exacta ${FRASE} en este párrafo.`;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50005', 50005, 'Ley de prueba frase exacta websearch', '2020-01-01', $1, 'completo', 'vigente')`,
        [textoCompletoE],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '3', $2)`,
        ["parlamento-ley-50005", `Contiene la frase exacta ${FRASE} en este artículo.`],
      );

      // Norma F: regresión del hallazgo del code review sobre el commit
      // 5d5264d. Artículo 1 CORTO contiene el término una sola vez, bien
      // dentro de ARTICULO_MAX_CHARS. Artículo 2 GIGANTE contiene el
      // término repetido ~10 veces, pero todas las ocurrencias están MÁS
      // ALLÁ de ARTICULO_MAX_CHARS (relleno de >8000 chars antes de la
      // primera). Sin el filtro de prefijo del LATERAL, el artículo 2 gana
      // el ORDER BY ts_rank por pura frecuencia de términos y
      // `left(art.texto, ARTICULO_MAX_CHARS)` lo corta antes del match →
      // fragmento sin resaltar. texto_completo concatena artículo 1
      // primero, así el término también cae dentro de los primeros 8000
      // chars del prefijo de la ley (no ejercitaría el bug si el fallback
      // a nivel ley tapara el problema).
      const TERMINO_REGRESION = "zzqqregresion";
      const textoArt1Regresion = `Contiene el término ${TERMINO_REGRESION} una vez en este artículo corto.`;
      const rellenoGigante = "Relleno del artículo gigante para superar el tope de ocho mil caracteres. ".repeat(
        200,
      );
      const textoArt2Regresion =
        `${rellenoGigante}El término aparece repetido varias veces: ` +
        `${TERMINO_REGRESION}, ${TERMINO_REGRESION}, ${TERMINO_REGRESION}, ${TERMINO_REGRESION}, ` +
        `${TERMINO_REGRESION}, ${TERMINO_REGRESION}, ${TERMINO_REGRESION}, ${TERMINO_REGRESION}, ` +
        `${TERMINO_REGRESION}, ${TERMINO_REGRESION}.`;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50006', 50006, 'Ley de prueba regresión artículo gigante', '2020-01-01', $1, 'completo', 'vigente')`,
        [`Artículo 1. ${textoArt1Regresion} Artículo 2. ${textoArt2Regresion}`],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2)`,
        ["parlamento-ley-50006", textoArt1Regresion],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 2, '2', $2)`,
        ["parlamento-ley-50006", textoArt2Regresion],
      );

      // Norma G: penalización de artículos derogados en la selección del
      // LATERAL. Dos artículos cortos (bien dentro de ARTICULO_MAX_CHARS):
      // el derogado contiene el término más veces (mayor ts_rank crudo),
      // el vigente lo contiene menos veces — con la penalización
      // PENALIZACION_DEROGADA aplicada dentro del LATERAL, el vigente debe
      // ganar igual.
      const TERMINO_DEROGADO = "zzqqderogado";
      const textoArtDerogado =
        `El término ${TERMINO_DEROGADO} aparece aquí y también aquí: ${TERMINO_DEROGADO}.`;
      const textoArtVigente = `El término ${TERMINO_DEROGADO} aparece aquí una sola vez.`;
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50007', 50007, 'Ley de prueba penalización derogado', '2020-01-01', $1, 'completo', 'vigente')`,
        [`Artículo 1. ${textoArtDerogado} Artículo 2. ${textoArtVigente}`],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, derogado_por) VALUES
           ('parlamento-ley-50007', 1, '1', $1, 'Ley Nº 20.010 de 01/01/2022 artículo 3'),
           ('parlamento-ley-50007', 2, '2', $2, NULL)`,
        [textoArtDerogado, textoArtVigente],
      );

      // Norma H: título completo IGUAL a "Código Civil" (el caso motivador
      // del fix: buscar "codigo civil" debía mostrar el arranque, no el
      // art. 187 de medidas provisionales de divorcio). Artículo 1 es el
      // arranque (contenido definitorio); artículo 187, más profundo, habla
      // de pensión alimenticia — un tema puntual, no lo que define al
      // código.
      const TEXTO_ARRANQUE_CC = "Disposiciones generales sobre el estado civil de las personas y sus derechos civiles.";
      // Menciona "Código Civil" DENTRO del artículo profundo a propósito:
      // es lo que reproduce el bug motivador (el artículo matchea "codigo"
      // Y "civil" por texto, así que sin el fix el LATERAL lo elegiría como
      // fuente del fragmento en vez del prefijo de la ley). Esta mención
      // vive SOLO en `leyes_articulos.texto` (lo que ve el LATERAL), no en
      // `texto_completo` — si estuviera ahí también, el fallback por
      // ts_headline la encontraría y resaltaría esa zona en vez del prefijo,
      // aunque el LATERAL esté correctamente desactivado. Efecto colateral:
      // con esta exclusión, el test de abajo NO puede detectar una
      // regresión en el CONTENIDO del fragmento (p.ej. que vuelva a mostrar
      // el art. 187) — lo único que fija de verdad es `articulo === null`;
      // el `startsWith("Disposiciones generales")` pasa aquí solo porque el
      // fixture no le deja otra opción, no porque el código garantice que el
      // fragmento arranca ahí (ver el comentario de detallesLeyes en
      // server.ts).
      const TEXTO_ART_PROFUNDO_CC =
        "El régimen de pensión alimenticia establecido por este Código Civil se rige por lo dispuesto en el presente artículo.";
      // texto_completo tiene que incluir TAMBIÉN vocabulario de "pensión
      // alimenticia" (no solo el arranque): la rama FTS de
      // /api/buscar/leyes rankea por leyes.tsv (título + texto_completo +
      // resumen), así que si "pensión alimenticia" no estuviera ahí la
      // norma ni siquiera aparecería como candidata para esa query. Pero
      // esta oración NO repite "código civil" (a propósito, ver arriba).
      const TEXTO_COMPLEMENTARIO_CC = "También regula la pensión alimenticia entre parientes.";
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50008', 50008, 'Código Civil', '1868-01-01', $1, 'completo', 'vigente')`,
        [`${TEXTO_ARRANQUE_CC} ${TEXTO_COMPLEMENTARIO_CC}`],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 1, '1', $2)`,
        ["parlamento-ley-50008", TEXTO_ARRANQUE_CC],
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES ($1, 187, '187', $2)`,
        ["parlamento-ley-50008", TEXTO_ART_PROFUNDO_CC],
      );

      // Norma I: `titulo` NULL (columna nullable en la migración; hay leyes
      // reales sin título cargado). Candidata FTS de TERMINO por
      // texto_completo, así que entra al bloque de promoción por título:
      // `tituloPromovible(f.titulo, qNorm)` llama a `normalizarBasico`, que
      // hace `s.toLowerCase()` sin guarda contra null → TypeError → 500 si
      // no se pasa `f.titulo ?? ""`. Este fixture reproduce ese caso real.
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
         VALUES ('parlamento-ley-50009', 50009, NULL, '2020-01-01', $1, 'completo', 'vigente')`,
        [`Ley sin título con el término ${TERMINO} en su texto.`],
      );
    });

    it("regresión del bug: el fragmento sale del artículo que matchea, no del prefijo de la ley", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${TERMINO}`);
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50001);
      expect(hit).toBeDefined();
      expect(hit.fragmento).toContain("<b>");
      expect(hit.articulo).toBe("2");
    });

    it("norma con titulo NULL (columna nullable): la búsqueda responde 200, no 500", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${TERMINO}`);
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50009);
      expect(hit).toBeDefined();
    });

    it("fallback: término solo en el título → fragmento no vacío, articulo null", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${TERMINO}`);
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50002);
      expect(hit).toBeDefined();
      expect(hit.articulo).toBeNull();
      expect(hit.fragmento).toBeTruthy();
    });

    it("modo filtros (sin texto conceptual): articulo es null", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("ley 50001"));
      expect(r.status).toBe(200);
      expect(r.body.modo).toBe("filtros");
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50001);
      expect(hit).toBeDefined();
      expect(hit.articulo).toBeNull();
    });

    it("artículo patológico (> ARTICULO_MAX_CHARS): degrada al prefijo de la ley, no a un fragmento sin resaltar", async () => {
      const r = await request(app).get(`/api/buscar/leyes?q=${TERMINO}`);
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50003);
      expect(hit).toBeDefined();
      // El único artículo que matchea tiene el término más allá de
      // ARTICULO_MAX_CHARS (fixture: "Artículo único. " + relleno de
      // ~12000 chars + TERMINO al final) → el LATERAL no lo elige, y el
      // COALESCE degrada al prefijo de texto_completo de la ley (mismo
      // texto: "Artículo único. " + relleno), que tampoco contiene el
      // término dentro de los primeros HEADLINE_MAX_CHARS.
      expect(hit.articulo).toBeNull();
      expect(hit.fragmento).toBeTruthy();
      expect(hit.fragmento).not.toContain("<b>");
      expect(hit.fragmento.startsWith("Artículo único.")).toBe(true);
    });

    it("regresión: artículo gigante con match fuera del cap no le gana al artículo corto con match visible", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=zzqqregresion");
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50006);
      expect(hit).toBeDefined();
      expect(hit.articulo).toBe("1");
      expect(hit.fragmento).toContain("<b>");
    });

    it("penaliza artículos derogados en la selección del fragmento: gana el vigente aunque tenga menos ocurrencias", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=zzqqderogado");
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50007);
      expect(hit).toBeDefined();
      expect(hit.articulo).toBe("2");
      expect(hit.fragmento).toContain("<b>");
    });

    it("selecciona el artículo de mayor ts_rank, no el de menor ordinal", async () => {
      const r = await request(app).get("/api/buscar/leyes?q=zzqqmultiple");
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50004);
      expect(hit).toBeDefined();
      expect(hit.fragmento).toContain("<b>");
      expect(hit.articulo).toBe("5");
    });

    it("ruta websearch (frase entre comillas): fragmento sale del artículo que matchea la frase", async () => {
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent('"zzqqfrase exacta buscable"'),
      );
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50005);
      expect(hit).toBeDefined();
      expect(hit.fragmento).toContain("<b>");
      expect(hit.articulo).toBe("3");
    });

    // Norma H: cuando el usuario NOMBRA la norma por su título completo
    // ("codigo civil"), el fragmento debe salir del PREFIJO de la ley (los
    // primeros HEADLINE_MAX_CHARS de texto_completo), no de un artículo
    // profundo que matchee por texto — aunque ese artículo exista y matchee
    // mejor por ts_rank. Dentro de ese prefijo el fragmento puede caer en
    // cualquier parte donde aparezcan los términos, no necesariamente al
    // arrancar (en este fixture cae al arrancar porque así está armado el
    // texto de prueba; con el Código Civil real cae en los arts. 21/23/24).
    // El mismo par de tests fija la regla: si la query es un TEMA en vez del
    // título completo ("pension alimenticia"), la norma sigue devolviendo el
    // artículo profundo — si esto no fuera así, la regla degeneraría en
    // "los códigos siempre muestran el prefijo", que es justo lo que se
    // quiere evitar.
    it('q="codigo civil" (título completo exacto) → articulo null, fragmento sale del prefijo de la ley', async () => {
      const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent("codigo civil"));
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50008);
      expect(hit).toBeDefined();
      expect(hit.articulo).toBeNull();
      expect(hit.fragmento.startsWith("Disposiciones generales")).toBe(true);
      expect(hit.fragmento).not.toContain("pensión alimenticia");
    });

    it('q="pension alimenticia" (tema, no el título) → misma norma, sigue devolviendo el artículo profundo', async () => {
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent("pension alimenticia"),
      );
      expect(r.status).toBe(200);
      const hit = r.body.data.find((l: { numero_ley: number }) => l.numero_ley === 50008);
      expect(hit).toBeDefined();
      expect(hit.articulo).not.toBeNull();
      expect(hit.fragmento).toContain("<b>");
    });
  });

  /**
   * Filtro por número de artículo vs. la convención de anexo
   * (numerarArticulosDeAnexo, normalizar-core.ts): un artículo que viene de
   * un ANEXO lleva `numero = "N (Anexo)"` (un solo anexo) o
   * "N (Anexo K)" (varios anexos), no "N" pelado. Sin el OR agregado a
   * filtroNumeroArticulo (articulos-matching.ts), "artículo 11" no
   * encontraba el Reglamento anexo del decreto — la cita más directa
   * quedaba con cero resultados.
   */
  describe("filtro por número de artículo incluye las variantes de anexo", () => {
    beforeAll(async () => {
      // Norma A: solo un artículo propio "1" y otro propio "11" — cubre la
      // no-regresión del "11" pelado y que "artículo 1" no matchee de más.
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, fecha_promulgacion, texto_completo, acceso)
         VALUES ('parlamento-ley-50020', 50020, 'Ley de prueba anexo A', 'ley', '2022-01-01', 'Texto de prueba.', 'completo')`,
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
         ('parlamento-ley-50020', 1, '1', 'Artículo propio uno.'),
         ('parlamento-ley-50020', 2, '11', 'Artículo propio once.')`,
      );

      // Norma B (decreto): un solo anexo, el artículo 11 vive SOLO como
      // "11 (Anexo)" — no hay "11" propio en esta norma.
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma, fecha_promulgacion, texto_completo, acceso)
         VALUES ('impo-decreto-50021-2022', 50021, 'Decreto de prueba anexo B', 'decreto', 2022, '2022-01-01', 'Texto de prueba.', 'completo')`,
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
         ('impo-decreto-50021-2022', 1, '11 (Anexo)', 'Artículo once del reglamento anexo.')`,
      );

      // Norma C: varios anexos, el artículo 11 del segundo anexo lleva
      // "11 (Anexo 2)".
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, fecha_promulgacion, texto_completo, acceso)
         VALUES ('parlamento-ley-50022', 50022, 'Ley de prueba anexo C', 'ley', '2022-01-01', 'Texto de prueba.', 'completo')`,
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
         ('parlamento-ley-50022', 1, '11 (Anexo 2)', 'Artículo once del segundo anexo.')`,
      );

      // Norma D: convive un artículo propio "11" CON uno de anexo
      // "11 (Anexo)" en la MISMA norma — los dos deben aparecer.
      await pool.query(
        `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, fecha_promulgacion, texto_completo, acceso)
         VALUES ('parlamento-ley-50023', 50023, 'Ley de prueba anexo D', 'ley', '2022-01-01', 'Texto de prueba.', 'completo')`,
      );
      await pool.query(
        `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto) VALUES
         ('parlamento-ley-50023', 1, '11', 'Artículo propio once de la norma D.'),
         ('parlamento-ley-50023', 2, '11 (Anexo)', 'Artículo once del anexo de la norma D.')`,
      );
    });

    it('/api/buscar/articulos?q="articulo 11" encuentra el "11" pelado (no regresión)', async () => {
      const r = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent("articulo 11"));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((a: { fuente_id: string; numero: string }) => `${a.fuente_id}:${a.numero}`);
      expect(fuentes).toContain("parlamento-ley-50020:11");
    });

    it('/api/buscar/articulos?q="articulo 11" también encuentra "11 (Anexo)" (un solo anexo)', async () => {
      const r = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent("articulo 11"));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((a: { fuente_id: string; numero: string }) => `${a.fuente_id}:${a.numero}`);
      expect(fuentes).toContain("impo-decreto-50021-2022:11 (Anexo)");
    });

    it('/api/buscar/articulos?q="articulo 11" también encuentra "11 (Anexo 2)" (varios anexos)', async () => {
      const r = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent("articulo 11"));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((a: { fuente_id: string; numero: string }) => `${a.fuente_id}:${a.numero}`);
      expect(fuentes).toContain("parlamento-ley-50022:11 (Anexo 2)");
    });

    it('/api/buscar/articulos?q="articulo 1" NO matchea "11" ni "11 (Anexo)" (el comodín va después de \' (Anexo\', no pegado al número)', async () => {
      const r = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent("articulo 1"));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((a: { fuente_id: string; numero: string }) => `${a.fuente_id}:${a.numero}`);
      expect(fuentes).toContain("parlamento-ley-50020:1");
      expect(fuentes).not.toContain("parlamento-ley-50020:11");
      expect(fuentes).not.toContain("impo-decreto-50021-2022:11 (Anexo)");
      expect(fuentes).not.toContain("parlamento-ley-50022:11 (Anexo 2)");
    });

    it('/api/buscar/articulos?q="articulo 11" trae AMBOS artículos de una norma que tiene "11" propio y "11 (Anexo)"', async () => {
      const r = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent("articulo 11"));
      expect(r.status).toBe(200);
      const fuentes = r.body.data.map((a: { fuente_id: string; numero: string }) => `${a.fuente_id}:${a.numero}`);
      expect(fuentes).toContain("parlamento-ley-50023:11");
      expect(fuentes).toContain("parlamento-ley-50023:11 (Anexo)");
    });

    it('/api/buscar/leyes?q="decreto 50021/2022 articulo 11" (unidad NORMA, EXISTS) encuentra la norma cuyo artículo 11 es solo "11 (Anexo)"', async () => {
      const r = await request(app).get(
        "/api/buscar/leyes?q=" + encodeURIComponent("decreto 50021/2022 articulo 11"),
      );
      expect(r.status).toBe(200);
      const numeros = r.body.data.map((l: { numero_ley: number }) => l.numero_ley);
      // Sin el fix, el EXISTS de construirFiltrosLeyes exigía a.numero='11'
      // exacto — esta norma solo tiene "11 (Anexo)", así que daría 0 filas.
      expect(numeros).toContain(50021);
    });
  });
});

/**
 * Secret de cliente con CLIENT_SECRET seteada: a diferencia de ADMIN_KEY (que
 * admin.ts relee de process.env en cada request), server.ts arma el
 * middleware UNA sola vez al importar el módulo
 * (`crearVerificadorSecretCliente(process.env.CLIENT_SECRET)` a nivel de
 * módulo, mismo patrón que el resto de server.ts). Para probarlo con la env
 * var seteada hace falta `vi.resetModules()` + reimport dinámico, así el
 * middleware se arma de nuevo leyendo el CLIENT_SECRET ya presente. Corre en
 * su propia suite (app fresca), separada de la de arriba (que se queda con
 * el comportamiento off-by-default de siempre).
 */
suite("API de integración — CLIENT_SECRET seteada", () => {
  const CLIENT_SECRET = "secreto-cliente-test-3c2b1a";
  let app: Express;
  let dbFresca: Pool;

  beforeAll(async () => {
    const previo = process.env.CLIENT_SECRET;
    process.env.CLIENT_SECRET = CLIENT_SECRET;
    vi.resetModules();
    const dbMod = await import("../comun/db.js");
    dbFresca = dbMod.pool;
    // La suite de arriba ya corrió migraciones + seed sobre la misma DB
    // (TEST_DATABASE_URL) — alcanza con reimportar server.ts fresco para que
    // arme el middleware con el CLIENT_SECRET ya seteado.
    const serverMod = await import("../api/server.js");
    app = serverMod.crearApp();
    process.env.CLIENT_SECRET = previo; // no filtrar al resto de la suite del archivo
  });

  afterAll(async () => {
    await dbFresca.end();
  });

  it("GET /health responde 200 sin header (excepción)", async () => {
    const r = await request(app).get("/health");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
  });

  it("GET /api/admin/busquedas sin X-Client-Secret responde 401 de ADMIN (no del secret de cliente)", async () => {
    // Excepción del secret de cliente: /api/admin/* pasa sin X-Client-Secret.
    // Sin X-Admin-Key, el 401 lo da authAdmin (ADMIN_KEY no está seteada en
    // esta suite), mismo mensaje escueto — solo confirmamos que no hace falta
    // el secret de cliente para llegar hasta ahí.
    const r = await request(app).get("/api/admin/busquedas");
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: "No autorizado" });
  });

  it("GET /api/leyes sin X-Client-Secret → 401", async () => {
    const r = await request(app).get("/api/leyes");
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: "No autorizado" });
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("GET /api/leyes con X-Client-Secret correcto → 200", async () => {
    const r = await request(app).get("/api/leyes").set("X-Client-Secret", CLIENT_SECRET);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.data)).toBe(true);
  });

  it("POST /api/eventos sin X-Client-Secret → 401; con el header → 204", async () => {
    // El beacon NO está exceptuado del secret (no es /health ni /api/admin):
    // por eso el frontend lo manda con fetch keepalive vía apiFetch (que sí
    // setea headers) y no con navigator.sendBeacon (que no puede).
    const evento = { tipo: "click", q: "despido", endpoint: "leyes", fuenteId: "parlamento-ley-20000" };
    const sinHeader = await request(app).post("/api/eventos").send(evento);
    expect(sinHeader.status).toBe(401);

    const conHeader = await request(app)
      .post("/api/eventos")
      .set("X-Client-Secret", CLIENT_SECRET)
      .send(evento);
    expect(conHeader.status).toBe(204);
  });
});
