/**
 * Test de INTEGRACIÓN del corrector ortográfico end-to-end (Task 5b del plan
 * de cobertura de src/api/**): `corregirTypos` (server-comun.ts) usa pg_trgm
 * contra `busqueda_vocabulario` para sugerir la palabra más parecida del
 * corpus cuando un token de la query no existe ahí — server-comun.ts:410
 * (`sugerencias[fila.tok] = fila.sugerencia`) solo se ejercita cuando el
 * corrector REALMENTE encuentra una sugerencia, algo que ningún test de
 * integración existente siembra (los demás archivos de test dejan
 * `busqueda_vocabulario` vacía, así que el corrector nunca tiene nada contra
 * qué comparar). Archivo aparte para no interferir con la vocabulario
 * incidental que otros archivos puedan ir dejando (solo agrega una palabra
 * propia, nunca trunca la tabla).
 *
 * Se auto-saltea si no hay TEST_DATABASE_URL; corre con vitest.int.config.ts.
 */
import { describe, it, beforeAll, afterAll, beforeEach, expect } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { crearApp } from "../api/server";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

const FUENTE = "test-correccion-typos";
const PALABRA_CORPUS = "zzzcorreccionvocablo"; // palabra artificial, sin colisión con el resto del corpus
const TYPO = "zzzcorreccionvocalbo"; // transposición de dos letras (l/b), similarity alta por trigramas

suite("Corrector ortográfico end-to-end (corregirTypos, server-comun.ts:410)", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM busqueda_vocabulario WHERE palabra = $1`, [PALABRA_CORPUS]);
    await pool.query(`INSERT INTO busqueda_vocabulario (palabra) VALUES ($1) ON CONFLICT DO NOTHING`, [
      PALABRA_CORPUS,
    ]);
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, vigencia)
       VALUES ($1, NULL, 'Norma de prueba del corrector', '2020-01-01', $2, 'completo', 'vigente')`,
      [FUENTE, `Texto que menciona ${PALABRA_CORPUS} una sola vez.`],
    );
    app = crearApp();
  });

  beforeEach(() => limpiarCacheBusqueda());

  afterAll(async () => {
    await pool.query(`DELETE FROM leyes WHERE fuente_id = $1`, [FUENTE]);
    await pool.query(`DELETE FROM busqueda_vocabulario WHERE palabra = $1`, [PALABRA_CORPUS]);
    await pool.end();
  });

  it("un token que NO existe en el vocabulario pero es MUY parecido a uno que sí, se corrige y viaja en 'correcciones'", async () => {
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(TYPO));
    expect(r.status).toBe(200);
    expect(r.body.correcciones).toEqual({ [TYPO]: PALABRA_CORPUS });
    // La corrección se re-inyecta en el tsquery: la norma sembrada con la
    // palabra CORRECTA tiene que aparecer en los resultados de la query CON
    // el typo.
    const ids = (r.body.data as Array<{ fuente_id: string }>).map(d => d.fuente_id);
    expect(ids).toContain(FUENTE);
  });
});
