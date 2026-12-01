/**
 * Test de INTEGRACIÓN del FALLBACK SEMÁNTICO del boost de feedback: cuando la
 * query actual no matchea EXACTO ninguna `q_normalizada` aprobada, el boost
 * tiene que caer a similitud coseno sobre `q_embedding`.
 *
 * No existía cobertura de esa rama (api.int.test.ts prueba el boost, pero por
 * match exacto y sin semántica activa), y por eso pasó desapercibido que
 * comparaba dos representaciones distintas: `q_embedding` se guarda sobre la
 * CLAVE NORMALIZADA (POST /api/feedback) y query-time embebía el texto
 * conceptual crudo. Medido contra la réplica de producción, con esa
 * comparación cruzada las paráfrasis caen a 0.87-0.89 y quedan mezcladas con
 * consultas de otra rama del derecho: el fallback no disparaba nunca, en
 * silencio (sin match exacto simplemente no hay boost).
 *
 * `../comun/embeddings/pool` se mockea como en api.semantica.int.test.ts: embeberConsulta
 * devuelve un vector fijo, así que la propuesta sembrada con ese mismo vector
 * matchea cualquier query — lo que permite ejercitar la rama. El test que
 * protege la regresión de verdad es el último: verifica QUÉ TEXTO se embebe,
 * que es lo único que un mock de vector fijo no puede tapar.
 */
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { DIMENSIONS as DIMS, toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";
import { normalizarParaFeedback } from "../api/buscar/interpretar";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

const VECTOR_FIJO = new Array(DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0));
const VECTOR_LEJANO = new Array(DIMS).fill(0).map((_, i) => (i === 1 ? 1 : 0));

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: vi.fn(async () => VECTOR_FIJO),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

/** Término único: aísla estas dos leyes del resto del corpus sembrado. */
const TERMINO = "zzzfeedbacksemantico";
const FUENTE_A = "parlamento-ley-41001";
const FUENTE_B = "parlamento-ley-41002";

/** Query votada (la que se aprueba) y una PARÁFRASIS con otra clave. */
const Q_VOTADA = `${TERMINO} despido del trabajador`;
const Q_PARAFRASIS = `${TERMINO} cese laboral`;

async function sembrar() {
  // Dos leyes con el MISMO texto: rank de FTS idéntico, así el desempate
  // numero_ley DESC da un baseline determinístico (41002 antes que 41001) y
  // el boost sobre 41001 alcanza para invertirlo. Mismo truco que el test de
  // boost por match exacto en api.int.test.ts.
  for (const [fuente, numero] of [
    [FUENTE_A, 41001],
    [FUENTE_B, 41002],
  ] as const) {
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma,
                          fecha_promulgacion, texto_completo, acceso)
       VALUES ($1, $2, $3, 'ley', 2020, '2020-01-01', $4, 'completo')
       ON CONFLICT (fuente_id) DO NOTHING`,
      [fuente, numero, `Ley ${numero}`, `${TERMINO} contenido de prueba.`]
    );
  }
  // haySemantica() exige al menos un embedding calculado.
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, embedding)
     VALUES ($1, 1, '1', $2, $3::vector)
     ON CONFLICT DO NOTHING`,
    [FUENTE_A, `${TERMINO} contenido de prueba.`, vectorALiteral(VECTOR_FIJO)]
  );
}

/** Aprueba una propuesta para `q` sobre `fuenteId`, con el embedding dado. */
async function sembrarAprobada(q: string, fuenteId: string, vector: number[]) {
  await pool.query(
    `INSERT INTO feedback_relevancia (fuente_id, q, q_normalizada, estado, votos, q_embedding)
     VALUES ($1, $2, $3, 'aprobada', 3, $4::vector)
     ON CONFLICT (q_normalizada, fuente_id, (COALESCE(articulo_id, 0)))
     DO UPDATE SET estado = 'aprobada', votos = 3, q_embedding = EXCLUDED.q_embedding`,
    [fuenteId, q, normalizarParaFeedback(q), vectorALiteral(vector)]
  );
}

/** Orden de fuente_id devuelto por /api/buscar/leyes para una query. */
async function ordenPara(app: Express, q: string): Promise<string[]> {
  const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
  return (r.body.data as { fuente_id: string }[]).map(f => f.fuente_id);
}

suite("fallback semántico del boost de feedback", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM feedback_relevancia`);
    await pool.end();
  });

  beforeEach(async () => {
    limpiarCacheBusqueda();
    await pool.query(`DELETE FROM feedback_relevancia`);
  });

  it("sin feedback aprobado, el orden base es 41002 antes que 41001", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q_PARAFRASIS));
    // Si esto es false, la rama semántica está apagada y los tests de abajo
    // no estarían midiendo el fallback.
    expect(r.body.semantica).toBe(true);
    const orden = (r.body.data as { fuente_id: string }[]).map(f => f.fuente_id);
    expect(orden.slice(0, 2)).toEqual([FUENTE_B, FUENTE_A]);
  });

  it("una PARÁFRASIS (otra clave) dispara el boost por similitud e invierte el orden", async () => {
    await sembrarAprobada(Q_VOTADA, FUENTE_A, VECTOR_FIJO);
    // Sin esto el test no mide el fallback, sino el match exacto.
    expect(normalizarParaFeedback(Q_PARAFRASIS)).not.toBe(normalizarParaFeedback(Q_VOTADA));

    const orden = await ordenPara(app, Q_PARAFRASIS);

    expect(orden.slice(0, 2)).toEqual([FUENTE_A, FUENTE_B]);
  });

  it("una propuesta lejana NO boostea: el umbral corta", async () => {
    await sembrarAprobada(Q_VOTADA, FUENTE_A, VECTOR_LEJANO);

    const orden = await ordenPara(app, Q_PARAFRASIS);

    expect(orden.slice(0, 2)).toEqual([FUENTE_B, FUENTE_A]);
  });

  it("embebe la CLAVE NORMALIZADA, no el texto conceptual (regresión)", async () => {
    // La prueba que el mock de vector fijo no puede tapar: qué texto se manda
    // a embeber. Con el texto crudo, la similitud contra q_embedding (que se
    // guarda sobre la clave) se desploma y el boost no dispara en producción.
    const { embeberConsulta } = await import("../comun/embeddings/pool.js");
    const mock = vi.mocked(embeberConsulta);
    await sembrarAprobada(Q_VOTADA, FUENTE_A, VECTOR_FIJO);
    mock.mockClear();

    await ordenPara(app, Q_PARAFRASIS);

    const clave = normalizarParaFeedback(Q_PARAFRASIS);
    expect(clave).not.toBe(Q_PARAFRASIS);
    expect(mock.mock.calls.map((c: unknown[]) => c[0])).toContain(clave);
  });
});
