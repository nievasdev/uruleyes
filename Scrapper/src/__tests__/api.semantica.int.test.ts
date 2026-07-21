/**
 * Tests de INTEGRACIÓN del API con la rama SEMÁNTICA activa (modo de
 * producción), que api.int.test.ts deja apagada a propósito (sin sembrar
 * embeddings). El objetivo es ejercitar el bug de Fix A: con semántica
 * activa, una frase entre comillas que no matchea nada por FTS puede seguir
 * trayendo candidatos puramente semánticos (`total > 0`) sin que el fallback
 * "sin comillas" se dispare — el disparador correcto es `ftsVacio`, no
 * `total === 0` (ver server.ts, computarResultados()).
 *
 * `../embeddings` se mockea para no depender del modelo real ni de la red:
 * `embeberConsulta` devuelve siempre el MISMO vector fijo, así que el
 * artículo sembrado con ese mismo vector matchea semánticamente pase lo que
 * pase en el texto de la query — es justamente lo que permite forzar el
 * escenario del bug (candidato semántico presente aun cuando la frase no
 * tiene nada que ver con el corpus). `vectorALiteral` se reexporta desde la
 * implementación real (embeddings-core) para que el literal pgvector
 * insertado en el seed y el que arma la query coincidan exactamente.
 *
 * Mismo flujo que api.int.test.ts: migraciones → seed → supertest sobre
 * crearApp(). Se auto-saltea si no hay TEST_DATABASE_URL.
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../db";
import { ejecutarMigraciones } from "../migrations";
import { DIMS, vectorALiteral } from "../embeddings-core";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Vector fijo determinista (vector(384), ver ALTER TABLE ... embedding
// vector(384) en migrations.ts): un solo 1 en la primera componente,
// resto ceros. embeberConsulta mockeado ignora el texto de la query y
// siempre devuelve este mismo vector, así que el artículo sembrado con el
// vector idéntico (distancia coseno 0) siempre entra al pool semántico.
const VECTOR_FIJO = new Array(DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0));

vi.mock("../embeddings", () => ({
  semanticaDisponible: vi.fn(async () => true),
  embeberConsulta: vi.fn(async () => VECTOR_FIJO),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

async function sembrar(): Promise<void> {
  await pool.query(`TRUNCATE leyes, leyes_articulos RESTART IDENTITY CASCADE`);

  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-20000', 20000, 'Ley de despido y trabajo', '2021-05-10',
     'El trabajador despedido tiene derecho a indemnización por despido.', 'completo')`,
  );
  // El único artículo del corpus lleva el vector fijo seteado como
  // embedding: haySemantica() en server.ts exige pgvector instalado (real,
  // no mockeado a ese nivel) + al menos una fila con embedding IS NOT NULL,
  // así que esta fila es la que hace que semanticaCache (60s TTL en
  // server.ts) resuelva a `true`. Si el Postgres del entorno de test no
  // tuviera pgvector, este INSERT fallaría directamente (columna
  // `embedding` no existiría) — el pg efímero de scripts/con-pg-efimero.sh
  // corre en esta máquina de desarrollo, donde pgvector SÍ está instalado
  // (verificado: /usr/share/postgresql/extension/vector.control existe),
  // así que no hizo falta mockear haySemantica().
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, embedding)
     VALUES ('parlamento-ley-20000', 1, '1',
             'El trabajador despedido tiene derecho a indemnización por despido.', $1)`,
    [vectorALiteral(VECTOR_FIJO)],
  );

  // Norma de tipo_norma='constitucion' SIN ningún solapamiento textual con
  // "inquilino que no paga el alquiler" (ni con ningún otro término de estos
  // tests) pero con leyes.embedding = VECTOR_FIJO: el mock de embeberConsulta
  // devuelve siempre ese mismo vector, así que cualquier query "matchea"
  // semánticamente por diseño — lo que importa acá no es la similitud real
  // (eso lo cubre el modelo real, fuera del alcance de este test) sino que
  // el WHERE de contarPorTipo() sume la rama semántica y NO deje
  // conteos.constitucion en 0 cuando /api/buscar/articulos sí devuelve esta
  // norma como candidato semántico puro (regresión del bug de conteos
  // puramente-FTS, ver server.ts contarPorTipo/debeAplicarSemantica).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, anio_norma,
                         fecha_promulgacion, texto_completo, acceso, embedding)
     VALUES ('constitucion-100', 100, 'Constitución de la República', 'constitucion', 1967,
             '1967-01-01', 'Disposición constitucional sin relación textual con inquilinos ni alquileres.',
             'completo', $1)`,
    [vectorALiteral(VECTOR_FIJO)],
  );
  // También su artículo, con el mismo vector fijo: /api/buscar/articulos
  // trabaja sobre leyes_articulos, no sobre leyes — sin esta fila la
  // invariante cruzada (si /articulos trae resultados de un tipo,
  // /leyes debe contarlo > 0) no tendría nada que comparar del lado de
  // /articulos.
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, embedding)
     VALUES ('constitucion-100', 1, '100',
             'Disposición constitucional sin relación textual con inquilinos ni alquileres.', $1)`,
    [vectorALiteral(VECTOR_FIJO)],
  );
}

suite("API de integración con semántica ACTIVA (/api/buscar/articulos)", () => {
  let app: Express;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
    // Import dinámico DESPUÉS del vi.mock de arriba (hoisted por vitest de
    // todos modos, pero así queda explícito el orden: server.ts importa
    // ../embeddings en su top-level, así que el mock tiene que estar
    // registrado antes de que crearApp() dispare ese import).
    const { crearApp } = await import("../server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("frase entre comillas cuyas palabras existen pero no en ese orden + semántica activa → Fix A: modo='sin_comillas', frase_exacta=false", async () => {
    // "despido trabajador" no aparece literal en el texto ("trabajador
    // despedido... por despido"): el AND con comillas no matchea nada por
    // FTS y, al ser una frase entre comillas (un solo término para
    // reescribirComoOr), tampoco hay retry OR — ftsIds queda vacío
    // (ftsVacio=true). SIN el fix, `total` habría sido > 0 igual (el
    // candidato semántico del mock matchea siempre) y el fallback nunca se
    // habría disparado, reportando frase_exacta=true sobre un resultado que
    // no contiene la frase. CON el fix (dispara por ftsVacio, no por
    // total===0), el fallback sí corre.
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent('"despido trabajador"'),
    );
    expect(r.status).toBe(200);
    expect(r.body.semantica).toBe(true);
    expect(r.body.modo).toBe("sin_comillas");
    expect(r.body.frase_exacta).toBe(false);
  });

  it("frase cuyas palabras no existen en ningún texto + semántica activa → resultados semánticos, frase_exacta=false", async () => {
    // Ninguna de estas palabras existe en el corpus (ni en el texto ni en
    // busqueda_vocabulario), así que el rerun sin comillas también queda en
    // 0 por FTS (ftsVacio sigue true en ambas pasadas). El único resultado
    // que puede aparecer es el candidato semántico del mock (matchea
    // siempre, sin importar la query) — si aparece, frase_exacta debe ser
    // false de todos modos: nunca hubo matcheo FTS con la frase literal.
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent('"criptomoneda blockchain inexistente"'),
    );
    expect(r.status).toBe(200);
    expect(r.body.frase_exacta).toBe(false);
    if (r.body.total > 0) {
      expect(r.body.data.every((a: { origen: string }) => a.origen === "semantica")).toBe(true);
    }
  });

  it("control: frase que SÍ machea literal en FTS con semántica activa → frase_exacta=true, modo='and'", async () => {
    const r = await request(app).get(
      "/api/buscar/articulos?q=" + encodeURIComponent('"trabajador despedido tiene derecho"'),
    );
    expect(r.status).toBe(200);
    expect(r.body.semantica).toBe(true);
    expect(r.body.total).toBeGreaterThan(0);
    expect(r.body.frase_exacta).toBe(true);
    expect(r.body.modo).toBe("and");
  });

  /**
   * Invariante cruzada del fix de conteos semánticos (server.ts,
   * contarPorTipo()/debeAplicarSemantica): antes del fix, /api/buscar/leyes
   * calculaba `conteos` con FTS puro, así que una paráfrasis que solo
   * matchea por embedding (candidato puramente semántico en
   * /api/buscar/articulos) dejaba conteos[tipo] en 0 mientras esa misma
   * pestaña, si el usuario la visitaba, mostraba resultados igual — la
   * pestaña "Constitución" parecía vacía en el contador pero traía
   * artículos. La norma "constitucion-100" sembrada arriba no tiene NINGÚN
   * solapamiento textual con esta query (por diseño): solo puede aparecer
   * por la rama semántica (embeberConsulta mockeado siempre devuelve el
   * mismo vector fijo, así que cualquier query la matchea semánticamente
   * con distancia coseno 0).
   *
   * Nota (ajuste posterior de unidad): conteos.constitucion ya NO cuenta
   * la norma (contarArticulosConstitucion, server.ts) — cuenta ARTÍCULOS,
   * porque esa pestaña del frontend lista artículos, no normas. Con un
   * solo artículo sembrado para esta norma, ambos valores coinciden acá
   * (>0 / ==1); el test de invariante de más abajo lo verifica con la
   * unidad real (comparando contra /articulos?tipo=constitucion).
   */
  it("query conceptual sin comillas ('inquilino que no paga el alquiler'): si /articulos?tipo=constitucion trae resultados, conteos.constitucion de /leyes debe ser > 0", async () => {
    const q = "inquilino que no paga el alquiler";
    const articulos = await request(app).get(
      "/api/buscar/articulos?tipo=constitucion&q=" + encodeURIComponent(q),
    );
    expect(articulos.status).toBe(200);
    // Precondición del test: la norma sembrada debe aparecer como candidato
    // puramente semántico (si esto fallara, el resto del test no prueba nada).
    expect(articulos.body.total).toBeGreaterThan(0);

    const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(leyes.status).toBe(200);
    // /api/buscar/leyes ya NO expone `semantica` (incidencia 6 del review):
    // ese campo prometía que `data` había pasado por la rama semántica, pero
    // el listado de leyes siempre fue FTS puro — solo conteos.constitucion
    // usa semántica, y en unidad artículos.
    expect(leyes.body.semantica).toBeUndefined();
    expect(leyes.body.conteos.constitucion).toBeGreaterThan(0);
  });

  it("el único artículo sembrado matchea por FTS Y por semántica a la vez, pero conteos.constitucion (unidad artículos) no lo cuenta dos veces", async () => {
    // "Disposición constitucional" está en el propio texto del artículo
    // sembrado Y su embedding coincide (mock): las dos ramas matchean el
    // mismo id. contarArticulosConstitucion (server.ts) dedupe vía
    // Set/ftsSet antes de sumar ftsCount + soloSemantica (mismo criterio
    // que totalCoincidencias de /api/buscar/articulos) — nunca duplica.
    const leyes = await request(app).get(
      "/api/buscar/leyes?q=" + encodeURIComponent("disposicion constitucional"),
    );
    expect(leyes.status).toBe(200);
    expect(leyes.body.conteos.constitucion).toBe(1);
  });

  it("invariante de unidad con semántica activa: conteos.constitucion de /leyes == totalCoincidencias de /articulos?tipo=constitucion", async () => {
    const q = "inquilino que no paga el alquiler";
    const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    const articulos = await request(app).get(
      "/api/buscar/articulos?tipo=constitucion&q=" + encodeURIComponent(q),
    );
    expect(leyes.status).toBe(200);
    expect(articulos.status).toBe(200);
    expect(leyes.body.conteos.constitucion).toBe(articulos.body.totalCoincidencias ?? articulos.body.total);
  });

  /**
   * Incidencia 1 del review (crítica, regresión real de 64d218f):
   * conteos.ley/decreto de /api/buscar/leyes NO deben incluir la rama
   * semántica — esas pestañas listan resultados de ejecutar()/
   * construirWhereBase, que es FTS puro y siempre lo fue (CLAUDE.md de
   * Scrapper: "/api/buscar/leyes ... is still pure FTS"). El commit
   * original agregó `leyes.embedding` como rama OR en contarPorTipo, así
   * que una ley que matcheaba SOLO por embedding (no por FTS) inflaba el
   * contador por encima de lo que la pestaña realmente lista — el
   * síntoma reportado: "el contador dice N y la pestaña lista menos".
   * Este test siembra exactamente ese caso (ley sin ningún solapamiento
   * textual con la query, pero con `leyes.embedding` = VECTOR_FIJO, que el
   * mock de embeberConsulta matchea siempre) y verifica el invariante
   * real: conteos.ley tiene que coincidir con el total que efectivamente
   * lista /api/buscar/leyes?tipo=ley — no más, no menos.
   */
  it("invariante inverso: una ley que matchea SOLO por embedding (no por FTS) no infla conteos.ley — /api/buscar/leyes?tipo=ley tampoco la devolvería", async () => {
    // OJO: nada de "inquilino"/"alquiler" (ni variantes) en el texto — el
    // stemmer de spanish_unaccent los emparentaría con la query por FTS
    // real, arruinando la precondición del test (tiene que matchear SOLO
    // por el embedding mockeado, nunca por texto).
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, embedding)
       VALUES ('parlamento-ley-30000', 30000, 'Ley sin relación textual con la query', '2022-01-01',
               'Disposición administrativa sobre trámites de exportación de mercaderías perecederas.', 'completo', $1)`,
      [vectorALiteral(VECTOR_FIJO)],
    );

    const q = "inquilino que no paga el alquiler";
    const soloLey = await request(app).get("/api/buscar/leyes?tipo=ley&q=" + encodeURIComponent(q));
    const sinTipo = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(soloLey.status).toBe(200);
    expect(sinTipo.status).toBe(200);

    // La ley sembrada NUNCA debe aparecer en el listado: /api/buscar/leyes es
    // FTS puro y no tiene ningún término en común con la query.
    expect(
      soloLey.body.data.some((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-30000"),
    ).toBe(false);

    // El conteo tiene que coincidir EXACTAMENTE con lo que esa pestaña lista.
    // Con el bug de incidencia 1 (contarPorTipo sumando `leyes.embedding` en
    // un OR), conteos.ley habría sido mayor a soloLey.body.total.
    expect(sinTipo.body.conteos.ley).toBe(soloLey.body.total);
  });
});
