/**
 * Test de INTEGRACIÓN de la norma DESTACADA (tabla `destacados`) contra un
 * Postgres real y la API real. Se auto-saltea sin TEST_DATABASE_URL.
 *
 * Cubre la frontera, que es donde están los riesgos de esta palanca:
 *
 *   1. El destacado sale en el envelope de /api/buscar/leyes y NO se repite
 *      en `data` (si no, el frontend lo pintaría dos veces).
 *   2. `activo = false` lo apaga sin borrar la curación.
 *   3. Una query con identificador nunca recibe destacado — mismo principio
 *      que las sugerencias: quien pide "ley 19889" ya sabe qué quiere.
 *   4. **El disparo semántico**, que es la razón de ser del diseño: una
 *      PARÁFRASIS (otra q_normalizada) tiene que caer en el mismo destacado.
 *   5. El umbral: un destacado lejano NO dispara. Sin este test, "todo
 *      dispara siempre" pasaría por bueno.
 *   6. El filtro por `?tipo=`: no destacar una ley en la pestaña Decretos.
 *   7. El CRUD admin completo (alta, apagado, baja).
 *
 * `../comun/embeddings/pool` se mockea igual que en api.semantica.int.test.ts: sin
 * modelo real ni red. embeberConsulta devuelve SIEMPRE el mismo vector, así
 * que un destacado sembrado con ese vector matchea cualquier consulta
 * (permite probar la vía semántica) y uno sembrado con un vector ORTOGONAL
 * no matchea ninguna (permite probar el umbral).
 */
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { DIMENSIONS as DIMS, toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";
import { normalizarParaFeedback } from "../api/buscar/interpretar";
import { invalidarCacheDestacados } from "../comun/destacados-db";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

/** Vector fijo que devuelve el mock: un 1 en la componente 0. */
const VECTOR_FIJO = new Array(DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0));
/** Ortogonal al anterior (coseno 0): sirve para probar que el umbral corta. */
const VECTOR_LEJANO = new Array(DIMS).fill(0).map((_, i) => (i === 1 ? 1 : 0));

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: vi.fn(async () => VECTOR_FIJO),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

const ADMIN_KEY = "clave-admin-de-test";

const FUENTE_DESTACADA = "impo-decreto-278-2017";
const TITULO_DESTACADO = "REGULACION DE LA PLANILLA DE TRABAJO UNIFICADA";
const Q_ORIGINAL = "recibo de sueldo";
const Q_PARAFRASIS = "no me entregan los comprobantes de pago";

async function sembrarNormas() {
  // La norma destacada: NO menciona "sueldo" en el título — es exactamente el
  // caso real que motivó la feature (queda fuera del top por peso A).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma,
                        fecha_promulgacion, texto_completo, acceso)
     VALUES ($1, 278, $2, 'decreto', 2017, '2017-09-25',
             'Todo empleador estará obligado a expedir y entregar a sus trabajadores el recibo correspondiente.', 'completo')
     ON CONFLICT (fuente_id) DO NOTHING`,
    [FUENTE_DESTACADA, TITULO_DESTACADO]
  );
  // El ruido que hoy gana: repite "sueldo" en el título (peso A).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma,
                        fecha_promulgacion, texto_completo, acceso)
     VALUES ('impo-decreto-999-1987', 999,
             'FIJACION DE SUELDO MINIMO NACIONAL. RECIBO DE SUELDO DE LA INDUSTRIA PESQUERA',
             'decreto', 1987, '1987-01-01', 'Sueldo mínimo y recibo de sueldo del sector.', 'completo')
     ON CONFLICT (fuente_id) DO NOTHING`
  );
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma,
                        fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-19889', 19889, 'Ley de urgente consideración', 'ley', 2020,
             '2020-07-09', 'Texto de la LUC sobre recibo de sueldo.', 'completo')
     ON CONFLICT (fuente_id) DO NOTHING`
  );
  // Un artículo CON embedding: haySemantica() exige al menos uno para
  // encender la rama semántica, y sin ella el destacado nunca cae a la vía
  // por similitud (el handler reusa el mismo vector memoizado de la
  // búsqueda). Sin este seed, el test de la paráfrasis mide otra cosa.
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, embedding)
     VALUES ($1, 19, '19', 'Todo empleador estará obligado a expedir y entregar el recibo.', $2::vector)
     ON CONFLICT DO NOTHING`,
    [FUENTE_DESTACADA, vectorALiteral(VECTOR_FIJO)]
  );
}

/** Siembra un destacado por SQL (sin pasar por el PUT) y limpia los caches. */
async function sembrarDestacado(
  q: string,
  fuenteId: string,
  opts: { activo?: boolean; vector?: number[]; nota?: string | null } = {}
) {
  const { activo = true, vector = VECTOR_FIJO, nota = null } = opts;
  await pool.query(
    `INSERT INTO destacados (q_normalizada, q_ejemplo, fuente_id, nota, activo, q_embedding)
     VALUES ($1, $2, $3, $4, $5, $6::vector)
     ON CONFLICT (q_normalizada) DO UPDATE
        SET fuente_id = EXCLUDED.fuente_id, activo = EXCLUDED.activo,
            nota = EXCLUDED.nota, q_embedding = EXCLUDED.q_embedding`,
    [normalizarParaFeedback(q), q, fuenteId, nota, activo, vectorALiteral(vector)]
  );
  invalidarCacheDestacados();
}

suite("norma destacada en /api/buscar/leyes", () => {
  let app: Express;

  beforeAll(async () => {
    process.env.ADMIN_KEY = ADMIN_KEY;
    await ejecutarMigraciones();
    await sembrarNormas();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  // Sin pool.end() acá: las dos suites de este archivo comparten el pool del
  // módulo, y cerrarlo en la primera dejaba a la segunda sin conexión.
  afterAll(async () => {
    await pool.query(`DELETE FROM destacados`);
  });

  beforeEach(async () => {
    limpiarCacheBusqueda();
    await pool.query(`DELETE FROM destacados`);
    invalidarCacheDestacados();
  });

  it("sin ningún destacado cargado el campo viaja null (no undefined)", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_ORIGINAL));
    expect(r.status).toBe(200);
    expect(r.body.destacado).toBeNull();
  });

  it("un destacado activo sale en el envelope con la forma de un hit", async () => {
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA, { nota: "art. 19" });

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_ORIGINAL));

    expect(r.status).toBe(200);
    expect(r.body.destacado).not.toBeNull();
    expect(r.body.destacado.fuente_id).toBe(FUENTE_DESTACADA);
    expect(r.body.destacado.titulo).toBe(TITULO_DESTACADO);
    expect(r.body.destacado.tipo_norma).toBe("decreto");
    expect(r.body.destacado.nota).toBe("art. 19");
    expect(r.body.destacado.via).toBe("exacto");
    // fragmento null a propósito: no hay match que resaltar (ver traerDestacado).
    expect(r.body.destacado.fragmento).toBeNull();
  });

  it("la norma destacada NO se repite dentro de data", async () => {
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA);

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_ORIGINAL));

    const ids = (r.body.data as { fuente_id: string }[]).map(f => f.fuente_id);
    expect(ids).not.toContain(FUENTE_DESTACADA);
  });

  it("una PARÁFRASIS dispara el mismo destacado por similitud (la razón de ser)", async () => {
    // Clave normalizada distinta: por match exacto no habría destacado.
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA);
    expect(normalizarParaFeedback(Q_PARAFRASIS)).not.toBe(normalizarParaFeedback(Q_ORIGINAL));

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_PARAFRASIS));

    expect(r.body.destacado).not.toBeNull();
    expect(r.body.destacado.fuente_id).toBe(FUENTE_DESTACADA);
    expect(r.body.destacado.via).toBe("semantico");
  });

  it("la vía semántica embebe la CLAVE NORMALIZADA, no el texto conceptual", async () => {
    // Regresión de un bug que los tests NO veían: `destacados.q_embedding` se
    // calcula sobre la clave normalizada, y el handler comparaba contra el
    // embedding del texto conceptual (crudo). Son dos representaciones
    // distintas y la similitud se desploma: medido contra la réplica de
    // producción, NINGUNA paráfrasis llegaba al umbral aunque entre claves
    // dieran 0.92-0.95. Con el mock de vector fijo el bug era invisible
    // —todo matchea con todo—, así que lo que se verifica es la LLAMADA.
    const { embeberConsulta } = await import("../comun/embeddings/pool.js");
    const mock = vi.mocked(embeberConsulta);
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA);
    mock.mockClear();

    await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_PARAFRASIS));

    const claveEsperada = normalizarParaFeedback(Q_PARAFRASIS);
    const textos = mock.mock.calls.map((c: unknown[]) => c[0]);
    // Si esto no se cumple, el test no está midiendo nada (serían el mismo string).
    expect(claveEsperada).not.toBe(Q_PARAFRASIS);
    expect(textos).toContain(claveEsperada);
  });

  it("un destacado lejano NO dispara: el umbral corta", async () => {
    // Sin esta prueba, un umbral roto ("todo matchea") pasaría desapercibido.
    await sembrarDestacado("otra consulta cualquiera", FUENTE_DESTACADA, { vector: VECTOR_LEJANO });

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_PARAFRASIS));

    expect(r.body.destacado).toBeNull();
  });

  it("activo=false lo apaga sin perder la fila", async () => {
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA, { activo: false });

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_ORIGINAL));

    expect(r.body.destacado).toBeNull();
    const { rows } = await pool.query(`SELECT activo FROM destacados WHERE fuente_id = $1`, [FUENTE_DESTACADA]);
    expect(rows).toHaveLength(1);
    expect(rows[0].activo).toBe(false);
  });

  it("NUNCA destaca sobre una query con número de ley", async () => {
    const conNumero = `ley 19889 ${Q_ORIGINAL}`;
    await sembrarDestacado(conNumero, FUENTE_DESTACADA);

    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(conNumero));

    expect(r.body.filtros.numero_ley).toBe(19889);
    expect(r.body.destacado).toBeNull();
  });

  it("no destaca una norma de otro tipo que el de la pestaña abierta", async () => {
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA); // es un decreto

    const enLeyes = await request(app).get(`/api/buscar/leyes?tipo=ley&q=${encodeURIComponent(Q_ORIGINAL)}`);
    const enDecretos = await request(app).get(`/api/buscar/leyes?tipo=decreto&q=${encodeURIComponent(Q_ORIGINAL)}`);

    expect(enLeyes.body.destacado).toBeNull();
    expect(enDecretos.body.destacado).not.toBeNull();
  });
});

suite("/api/admin/destacados", () => {
  let app: Express;
  const auth = (r: request.Test) => r.set("X-Admin-Key", ADMIN_KEY);

  beforeAll(async () => {
    process.env.ADMIN_KEY = ADMIN_KEY;
    await ejecutarMigraciones();
    await sembrarNormas();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM destacados`);
    await pool.end();
  });

  beforeEach(async () => {
    limpiarCacheBusqueda();
    await pool.query(`DELETE FROM destacados`);
    invalidarCacheDestacados();
  });

  it("PUT crea el destacado, lo normaliza y ya se ve en la búsqueda", async () => {
    const alta = await auth(
      request(app).put(`/api/admin/destacados/${encodeURIComponent("El recibo de sueldo")}`)
    ).send({ fuenteId: FUENTE_DESTACADA, nota: "art. 19" });

    expect(alta.status).toBe(200);
    // "El recibo de sueldo" → clave sin stopwords y ordenada.
    expect(alta.body.destacado.q_normalizada).toBe(normalizarParaFeedback("El recibo de sueldo"));
    expect(alta.body.destacado.q_ejemplo).toBe("El recibo de sueldo");

    // Sin esperar los 60s del cache de hayDestacados: el PUT lo invalida.
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_ORIGINAL));
    expect(r.body.destacado.fuente_id).toBe(FUENTE_DESTACADA);
  });

  it("PUT rechaza una norma inexistente y una query sin texto conceptual", async () => {
    const sinNorma = await auth(request(app).put("/api/admin/destacados/recibo%20de%20sueldo")).send({
      fuenteId: "impo-decreto-no-existe",
    });
    expect(sinNorma.status).toBe(404);

    // Solo un identificador: la fila sería inalcanzable en query-time.
    const soloId = await auth(request(app).put("/api/admin/destacados/ley%2019889")).send({
      fuenteId: FUENTE_DESTACADA,
    });
    expect(soloId.status).toBe(400);
  });

  it("PUT con activo=false apaga uno existente", async () => {
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA);

    const r = await auth(request(app).put(`/api/admin/destacados/${encodeURIComponent(Q_ORIGINAL)}`)).send({
      fuenteId: FUENTE_DESTACADA,
      activo: false,
    });

    expect(r.status).toBe(200);
    expect(r.body.destacado.activo).toBe(false);
    const busqueda = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_ORIGINAL));
    expect(busqueda.body.destacado).toBeNull();
  });

  it("GET lista con el título de la norma; DELETE lo borra y después da 404", async () => {
    await sembrarDestacado(Q_ORIGINAL, FUENTE_DESTACADA);

    const lista = await auth(request(app).get("/api/admin/destacados"));
    expect(lista.status).toBe(200);
    expect(lista.body.total).toBe(1);
    expect(lista.body.data[0].titulo).toBe(TITULO_DESTACADO);

    const baja = await auth(request(app).delete(`/api/admin/destacados/${encodeURIComponent(Q_ORIGINAL)}`));
    expect(baja.status).toBe(200);

    const otraVez = await auth(request(app).delete(`/api/admin/destacados/${encodeURIComponent(Q_ORIGINAL)}`));
    expect(otraVez.status).toBe(404);
  });

  it("sin X-Admin-Key no se puede tocar nada", async () => {
    const r = await request(app)
      .put(`/api/admin/destacados/${encodeURIComponent(Q_ORIGINAL)}`)
      .send({ fuenteId: FUENTE_DESTACADA });
    expect(r.status).toBe(401);
  });
});
