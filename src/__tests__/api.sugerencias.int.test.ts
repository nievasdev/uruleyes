/**
 * Test de INTEGRACIÓN de las sugerencias de reformulación ("probá con: …")
 * contra un Postgres real y la API real. Se auto-saltea sin
 * TEST_DATABASE_URL; corre con vitest.int.config.ts.
 *
 * Lo que cubre es la FRONTERA, que es donde están los riesgos:
 *   1. Solo las sugerencias APROBADAS salen al envelope. Una pendiente (lo
 *      que propone la minería, y sobre todo lo que propone el LLM) no puede
 *      llegar a un usuario sin que alguien la haya mirado.
 *   2. Una query con identificador NUNCA recibe sugerencia, aunque haya una
 *      fila aprobada que matchee (principio 3 de docs/decisiones-busqueda.md).
 *   3. El campo viaja en los tres endpoints de búsqueda, porque sale del
 *      envelope compartido (metaBusqueda en server.ts).
 */
import { describe, it, beforeAll, afterAll, beforeEach, expect } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { recargarSugerencias } from "../comun/sugerencias-db";
import { proponerSugerencia } from "../ingesta/sugerencias";
import { normalizarParaFeedback } from "../api/buscar/interpretar";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

const Q_MALA = "echar a un empleado que faltó";
const SUGERENCIA = "notoria mala conducta";
const Q_PENDIENTE = "consulta que nadie moderó";

async function sembrar() {
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma,
                        fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-19889', 19889, 'Ley de urgente consideración', 'ley', 2020,
             '2020-07-09', 'Texto sobre notoria mala conducta del trabajador.', 'completo')
     ON CONFLICT (fuente_id) DO NOTHING`
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-ley-19889', 1, '1',
             'El empleador podrá invocar la notoria mala conducta del trabajador.')
     ON CONFLICT DO NOTHING`
  );
}

/** Inserta una sugerencia en el estado pedido y recarga el mapa en memoria. */
async function sembrarSugerencia(q: string, sugerencia: string, estado: string) {
  await pool.query(
    `INSERT INTO sugerencias_query (q_normalizada, q_ejemplo, sugerencia, origen, estado, personas)
     VALUES ($1, $2, $3, 'par_real', $4, 2)
     ON CONFLICT (q_normalizada) DO UPDATE
        SET sugerencia = EXCLUDED.sugerencia, estado = EXCLUDED.estado`,
    [normalizarParaFeedback(q), q, sugerencia, estado]
  );
  await recargarSugerencias();
}

suite("sugerencias de reformulación en /api/buscar/*", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM sugerencias_query`);
    await pool.end();
  });

  beforeEach(() => limpiarCacheBusqueda());

  it("una sugerencia APROBADA aparece en el envelope de /api/buscar/leyes", async () => {
    await sembrarSugerencia(Q_MALA, SUGERENCIA, "aprobada");

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_MALA));

    expect(r.status).toBe(200);
    expect(r.body.sugerencia).toBe(SUGERENCIA);
  });

  it("la misma sugerencia viaja en /articulos y /sentencias (envelope compartido)", async () => {
    await sembrarSugerencia(Q_MALA, SUGERENCIA, "aprobada");

    const articulos = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent(Q_MALA));
    const sentencias = await request(app).get("/api/buscar/sentencias?q=" + encodeURIComponent(Q_MALA));

    expect(articulos.body.sugerencia).toBe(SUGERENCIA);
    expect(sentencias.body.sugerencia).toBe(SUGERENCIA);
  });

  it("una sugerencia PENDIENTE no llega al usuario", async () => {
    // Es la garantía central del diseño: lo que propone la minería (y sobre
    // todo el LLM) no se publica solo.
    await sembrarSugerencia(Q_PENDIENTE, "algo sin moderar", "pendiente");

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_PENDIENTE));

    expect(r.body.sugerencia).toBeNull();
  });

  it("una sugerencia RECHAZADA tampoco llega, aunque la fila siga existiendo", async () => {
    // La fila se conserva a propósito (lápida: la minería no vuelve a
    // proponer lo mismo), así que hay que verificar que no reviva.
    await sembrarSugerencia(Q_MALA, SUGERENCIA, "rechazada");

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_MALA));

    expect(r.body.sugerencia).toBeNull();
  });

  it("una query sin sugerencia cargada devuelve null, no undefined", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=arrendamiento+rural");
    expect(r.body.sugerencia).toBeNull();
  });

  it("query de puras stopwords de dominio (qNormalizada === ''), sin identificador: null aunque haya sugerencias aprobadas cargadas (interpretar.ts:473)", async () => {
    // Con el mapa de sugerencias VACÍO, buscarSugerencia corta antes (guard
    // !HAY_SUGERENCIAS) y este branch ni se evalúa — por eso hace falta al
    // menos una sugerencia aprobada cargada (la de Q_MALA de arriba alcanza).
    // "leyes normas" son dos stopwords de dominio: normalizarParaFeedback
    // las descarta y queda "" sin haber pasado por ningún identificador.
    await sembrarSugerencia(Q_MALA, SUGERENCIA, "aprobada");

    // "?tipo=ley" es el único filtro estructurado: sin él, "leyes normas" no
    // deja ni texto conceptual ni ningún otro filtro y el handler corta con
    // 400 ("sin términos ni filtros") antes de llegar a armar el envelope.
    const r = await request(app).get(
      "/api/buscar/leyes?tipo=ley&q=" + encodeURIComponent("leyes normas"),
    );

    expect(r.status).toBe(200);
    expect(r.body.sugerencia).toBeNull();
  });

  it("NUNCA sugiere sobre una query con número de ley, aunque haya fila aprobada", async () => {
    // Principio 3: los identificadores van a match exacto y no se tocan.
    // Ofrecerle "probá con…" a alguien que pidió la 19.889 es el riesgo
    // legal que ese principio prohíbe.
    const conNumero = `ley 19889 ${Q_MALA}`;
    await sembrarSugerencia(conNumero, SUGERENCIA, "aprobada");

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(conNumero));

    expect(r.body.filtros.numero_ley).toBe(19889);
    expect(r.body.sugerencia).toBeNull();
  });

  it("NUNCA sugiere sobre una query con número de artículo", async () => {
    const conArticulo = `articulo 26 ${Q_MALA}`;
    await sembrarSugerencia(conArticulo, SUGERENCIA, "aprobada");

    const r = await request(app).get("/api/buscar/articulos?q=" + encodeURIComponent(conArticulo));

    expect(r.body.sugerencia).toBeNull();
  });

  it("la sugerencia es insensible al orden de las palabras de la query", async () => {
    // q_normalizada ordena los tokens alfabéticamente: "despido indirecto" y
    // "indirecto despido" son la misma clave, igual que en busquedas_log y
    // feedback_relevancia.
    await sembrarSugerencia("despido indirecto", SUGERENCIA, "aprobada");

    const r = await request(app).get("/api/buscar/leyes?q=indirecto+despido");

    expect(r.body.sugerencia).toBe(SUGERENCIA);
  });

  it("una sugerencia cargada a mano por PUT con una frase normal SÍ se dispara", async () => {
    // Regresión: el PUT guardaba la clave tal cual venía en la URL, pero el
    // lookup de query-time busca por normalizarParaFeedback(q). Con una frase
    // cruda ("echar a un empleado que faltó") la fila quedaba cargada y
    // MUERTA — sin ningún error visible ni en el panel ni en los logs.
    process.env.ADMIN_KEY = "clave-de-test";
    const frase = "trabajador que llega tarde siempre";

    const put = await request(app)
      .put(`/api/admin/sugerencias/${encodeURIComponent(frase)}`)
      .set("X-Admin-Key", "clave-de-test")
      .send({ sugerencia: SUGERENCIA, estado: "aprobada" });
    expect(put.status).toBe(200);
    // La clave quedó normalizada, el texto legible se conserva aparte.
    expect(put.body.sugerencia.q_normalizada).toBe(normalizarParaFeedback(frase));
    expect(put.body.sugerencia.q_ejemplo).toBe(frase);

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(frase));
    expect(r.body.sugerencia).toBe(SUGERENCIA);

    delete process.env.ADMIN_KEY;
  });

  describe("proponerSugerencia respeta las decisiones humanas (la lápida)", () => {
    // Esta es LA propiedad de seguridad del diseño: la minería corre sola y
    // repetidamente, y no puede pisar lo que un humano ya decidió. Si el
    // ON CONFLICT ... WHERE estado = 'pendiente' se rompiera, una sugerencia
    // rechazada volvería sola a producción en la próxima corrida.
    const base = {
      qEjemplo: "consulta de prueba de lapida",
      sugerencia: "propuesta nueva",
      origen: "par_real" as const,
      personas: 2,
      evidencia: { senal: "par_real" },
    };

    it("una fila RECHAZADA no revive ni cambia de texto al volver a minarse", async () => {
      const qNorm = normalizarParaFeedback("lapida rechazada");
      await pool.query(
        `INSERT INTO sugerencias_query (q_normalizada, q_ejemplo, sugerencia, origen, estado, personas)
         VALUES ($1, 'x', 'sugerencia vieja', 'par_real', 'rechazada', 1)
         ON CONFLICT (q_normalizada) DO UPDATE SET estado = 'rechazada', sugerencia = 'sugerencia vieja'`,
        [qNorm]
      );

      const resultado = await proponerSugerencia({ ...base, qNormalizada: qNorm });

      expect(resultado).toBe("omitida");
      const { rows } = await pool.query(
        `SELECT estado, sugerencia FROM sugerencias_query WHERE q_normalizada = $1`,
        [qNorm]
      );
      expect(rows[0].estado).toBe("rechazada");
      expect(rows[0].sugerencia).toBe("sugerencia vieja");
    });

    it("una fila APROBADA no se pisa con el texto nuevo de la minería", async () => {
      const qNorm = normalizarParaFeedback("lapida aprobada");
      await pool.query(
        `INSERT INTO sugerencias_query (q_normalizada, q_ejemplo, sugerencia, origen, estado, personas)
         VALUES ($1, 'x', 'la que aprobo el humano', 'par_real', 'aprobada', 1)
         ON CONFLICT (q_normalizada) DO UPDATE SET estado = 'aprobada', sugerencia = 'la que aprobo el humano'`,
        [qNorm]
      );

      const resultado = await proponerSugerencia({ ...base, qNormalizada: qNorm });

      expect(resultado).toBe("omitida");
      const { rows } = await pool.query(
        `SELECT sugerencia FROM sugerencias_query WHERE q_normalizada = $1`,
        [qNorm]
      );
      expect(rows[0].sugerencia).toBe("la que aprobo el humano");
    });

    it("una fila PENDIENTE sí se actualiza con la evidencia nueva", async () => {
      const qNorm = normalizarParaFeedback("lapida pendiente");
      await pool.query(`DELETE FROM sugerencias_query WHERE q_normalizada = $1`, [qNorm]);

      expect(await proponerSugerencia({ ...base, qNormalizada: qNorm })).toBe("insertada");
      expect(
        await proponerSugerencia({ ...base, qNormalizada: qNorm, sugerencia: "otra mejor", personas: 5 })
      ).toBe("actualizada");

      const { rows } = await pool.query(
        `SELECT sugerencia, personas, estado FROM sugerencias_query WHERE q_normalizada = $1`,
        [qNorm]
      );
      expect(rows[0].sugerencia).toBe("otra mejor");
      expect(rows[0].personas).toBe(5);
      expect(rows[0].estado).toBe("pendiente");
    });
  });

  it("aprobar por el endpoint admin la pone en vivo SIN reiniciar el server", async () => {
    // Este es el camino que la skill de moderación manda usar, justamente
    // porque el CLI (--aprobar) escribe la tabla pero corre en otro proceso y
    // no recarga el mapa en memoria de este. Si esa recarga se cayera, la
    // moderación dejaría de tener efecto y nadie se enteraría.
    process.env.ADMIN_KEY = "clave-de-test";
    const q = "empleado que llega tarde todos los dias";
    await sembrarSugerencia(q, SUGERENCIA, "pendiente");
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM sugerencias_query WHERE q_normalizada = $1`,
      [normalizarParaFeedback(q)]
    );
    const id = rows[0].id;

    // Pendiente: no se ofrece.
    const antes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(antes.body.sugerencia).toBeNull();

    const aprobar = await request(app)
      .post(`/api/admin/sugerencias/${id}/aprobar`)
      .set("X-Admin-Key", "clave-de-test");
    expect(aprobar.status).toBe(200);

    limpiarCacheBusqueda();
    const despues = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(despues.body.sugerencia).toBe(SUGERENCIA);

    // Y rechazar la saca, también en vivo.
    await request(app)
      .post(`/api/admin/sugerencias/${id}/rechazar`)
      .set("X-Admin-Key", "clave-de-test");
    limpiarCacheBusqueda();
    const rechazada = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(rechazada.body.sugerencia).toBeNull();

    delete process.env.ADMIN_KEY;
  });

  it("una sugerencia escrita a mano por PUT queda publicada y se ofrece", async () => {
    // El camino principal hoy: la minería casi no propone nada, así que las
    // sugerencias las escribe el moderador desde el panel, que pega a este PUT
    // con estado 'aprobada' (escribirla ES la decisión humana).
    process.env.ADMIN_KEY = "clave-de-test";
    const frase = "vecino que hace fiestas de madrugada";

    const put = await request(app)
      .put(`/api/admin/sugerencias/${encodeURIComponent(frase)}`)
      .set("X-Admin-Key", "clave-de-test")
      .send({ sugerencia: SUGERENCIA, estado: "aprobada" });

    expect(put.status).toBe(200);
    expect(put.body.sugerencia.origen).toBe("manual");

    limpiarCacheBusqueda();
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(frase));
    expect(r.body.sugerencia).toBe(SUGERENCIA);

    delete process.env.ADMIN_KEY;
  });

  it("el PUT rechaza una consulta que es solo un identificador (sería una fila inalcanzable)", async () => {
    process.env.ADMIN_KEY = "clave-de-test";

    const put = await request(app)
      .put(`/api/admin/sugerencias/${encodeURIComponent("ley 19889")}`)
      .set("X-Admin-Key", "clave-de-test")
      .send({ sugerencia: SUGERENCIA });

    expect(put.status).toBe(400);
    delete process.env.ADMIN_KEY;
  });

  it("no sugiere una reformulación que normaliza igual que la query buscada", async () => {
    // Sería "probá con" lo que la persona ya escribió: ruido puro.
    await sembrarSugerencia("despido indirecto", "indirecto despido", "aprobada");

    const r = await request(app).get("/api/buscar/leyes?q=despido+indirecto");

    expect(r.body.sugerencia).toBeNull();
  });
});
