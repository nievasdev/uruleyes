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
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { DIMENSIONS as DIMS, toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Vector fijo determinista (vector(384), ver ALTER TABLE ... embedding
// vector(384) en migrations.ts): un solo 1 en la primera componente,
// resto ceros. embeberConsulta mockeado ignora el texto de la query y
// siempre devuelve este mismo vector, así que el artículo sembrado con el
// vector idéntico (distancia coseno 0) siempre entra al pool semántico.
const VECTOR_FIJO = new Array(DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0));

vi.mock("../comun/embeddings/pool", () => ({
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
    const { crearApp } = await import("../api/server.js");
    app = crearApp();
  });

  afterAll(async () => {
    await pool.end();
  });

  // Cada test parte con el cache de búsquedas vacío: si no, un test que
  // siembra datos nuevos y repite una URL ya pedida antes lee la respuesta
  // cacheada (ver limpiarCacheBusqueda en middleware.ts).
  beforeEach(() => limpiarCacheBusqueda());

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
    // Track B (hibridación de /api/buscar/leyes, leyes-matching.ts): el
    // endpoint ahora SÍ expone `semantica` — igual que /api/buscar/articulos,
    // `data` puede traer normas que solo matchearon por embedding.
    expect(leyes.body.semantica).toBe(true);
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
   * Track B (hibridación de /api/buscar/leyes, leyes-matching.ts): a
   * diferencia del diseño anterior (FTS puro, ver incidencia 1 del review
   * histórico), /api/buscar/leyes ahora fusiona FTS+semántica por RRF —
   * mismo criterio que /api/buscar/articulos. Este test siembra una ley SIN
   * ningún solapamiento textual con la query pero con `leyes.embedding` =
   * VECTOR_FIJO (el mock de embeberConsulta matchea siempre) y verifica que
   * AHORA SÍ aparece como candidato puramente semántico — con
   * `origen: 'semantica'` — tanto en el listado (`?tipo=ley`) como en
   * `conteos.ley` (tamanoListaTipo cuenta la unión FTS∪semántica).
   */
  it("una ley que matchea SOLO por embedding (no por FTS) aparece con origen='semantica' y cuenta en conteos.ley", async () => {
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

    // La ley sembrada SÍ debe aparecer en el listado, como candidato
    // puramente semántico (RRF hibridiza /api/buscar/leyes por diseño).
    const hit = soloLey.body.data.find((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-30000");
    expect(hit).toBeDefined();
    expect(hit.origen).toBe("semantica");

    // conteos.ley (tamanoListaTipo) cuenta la unión FTS∪semántica de esa
    // pestaña — tiene que coincidir con lo que efectivamente lista.
    expect(sinTipo.body.conteos.ley).toBe(soloLey.body.total);
  });

  /**
   * Invariante badge ↔ pestaña, extendido a ley y decreto (el de
   * Constitución ya está cubierto arriba). El badge que muestra /leyes
   * (`conteos.ley`/`conteos.decreto`, vía tamanoListaTipo) tiene que
   * coincidir EXACTO con lo que la pestaña realmente trae al abrirse
   * (`?tipo=ley`/`?tipo=decreto`) — si no, el usuario ve un número en el
   * badge distinto de la lista que se abre. El corpus incluye una norma de
   * cada tipo que entra SOLO por embedding (sin solapamiento textual con la
   * query), que es justo el escenario donde este invariante se rompía antes
   * de hibridizar /api/buscar/leyes (Track B).
   */
  it("invariante badge ↔ pestaña con semántica activa: conteos.ley/decreto de /leyes == total de /leyes?tipo=ley|decreto", async () => {
    // OJO: nada de "inquilino"/"alquiler" (ni variantes) en los textos — el
    // stemmer de spanish_unaccent los emparentaría con la query por FTS
    // real, arruinando la precondición (deben matchear SOLO por el
    // embedding mockeado).
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso, embedding)
       VALUES ('parlamento-ley-40000', 40000, 'Ley sin relación textual con la query', '2022-02-01',
               'Disposición sobre habilitación de plantas industriales pesqueras.', 'completo', $1)`,
      [vectorALiteral(VECTOR_FIJO)],
    );
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, tipo_norma, fecha_promulgacion, texto_completo, acceso, embedding)
       VALUES ('impo-decreto-400-2022', 400, 'Decreto sin relación textual con la query', 'decreto', '2022-03-01',
               'Reglamentación de horarios de atención al público en oficinas portuarias.', 'completo', $1)`,
      [vectorALiteral(VECTOR_FIJO)],
    );

    const q = "inquilino que no paga el alquiler";
    const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(leyes.status).toBe(200);
    expect(leyes.body.semantica).toBe(true);

    const soloLey = await request(app).get("/api/buscar/leyes?tipo=ley&q=" + encodeURIComponent(q));
    const soloDecreto = await request(app).get("/api/buscar/leyes?tipo=decreto&q=" + encodeURIComponent(q));
    expect(soloLey.status).toBe(200);
    expect(soloDecreto.status).toBe(200);

    // Precondiciones del test: ambas normas deben entrar como candidatas
    // puramente semánticas (si esto fallara, el resto no prueba nada).
    expect(soloLey.body.data.some((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-40000")).toBe(true);
    expect(soloDecreto.body.data.some((l: { fuente_id: string }) => l.fuente_id === "impo-decreto-400-2022")).toBe(true);

    expect(leyes.body.conteos.ley).toBe(soloLey.body.total);
    expect(leyes.body.conteos.decreto).toBe(soloDecreto.body.total);
  });

  /**
   * Nivel "sin comillas" de tamanoListaTipo (server.ts): la cascada
   * and→or de la ventana FTS de contarPorTipo profundiza a un nivel extra
   * "sin comillas" cuando la ventana FTS quedó vacía Y la query original
   * traía una frase entre comillas — mismo criterio que computarLeyes()
   * para la lista propiamente dicha (ver "frase exacta entre comillas y
   * cascada 'sin comillas'" en api.int.test.ts). Sin esa profundización,
   * conteos.ley quedaría en 0 aunque ?tipo=ley sí traiga resultados (por
   * las palabras sueltas de la frase), rompiendo el invariante badge ↔
   * pestaña.
   */
  it("conteo por tipo profundiza la cascada 'sin comillas': frase entre comillas que no matchea literal pero cuyas palabras sueltas sí → conteos.ley > 0", async () => {
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
       VALUES ('parlamento-ley-45000', 45000, 'Ley de proteccion animal', '2021-08-01',
               'La proteccion de los animales domesticos es responsabilidad municipal.', 'completo')`,
    );

    // "proteccion domesticos" no aparece literal en ese orden (el texto dice
    // "animales domesticos" y "proteccion de los animales"), pero ambas
    // palabras sueltas existen en el corpus: el AND con comillas no matchea
    // nada por FTS (ftsVacio=true) y, al tratarse de una frase entre
    // comillas indivisible para reescribirComoOr, tampoco hay retry OR — el
    // fallback "sin comillas" es lo único que puede traer resultados.
    const q = '"proteccion domesticos"';
    const soloLey = await request(app).get("/api/buscar/leyes?tipo=ley&q=" + encodeURIComponent(q));
    expect(soloLey.status).toBe(200);
    expect(soloLey.body.modo).toBe("sin_comillas");
    expect(soloLey.body.total).toBeGreaterThan(0);

    const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(leyes.status).toBe(200);
    expect(leyes.body.conteos.ley).toBeGreaterThan(0);
    expect(leyes.body.conteos.ley).toBe(soloLey.body.total);
  });

  /**
   * Regresión: tamanoListaTipo (badges, contarPorTipo en server.ts) tenía
   * una guarda `!rc.ftsVacio || union(rc) > 0` que cortaba la cascada ANTES
   * de profundizar a "sin comillas" apenas ya había candidatos puramente
   * semánticos para tipo=ley en el corpus, mientras computarLeyes() (el
   * listado real de `?tipo=T`) profundiza mirando solo `ftsVacio` — el
   * badge anunciaba 2 resultados y la pestaña mostraba 3. La precondición
   * de este test es que el corpus YA tenga candidatos semánticos para
   * tipo=ley (por eso va al final del archivo, después de los tests que
   * siembran `leyes.embedding`): con el fix, la profundización a "sin
   * comillas" depende solo de `ftsVacio`, igual en ambos caminos.
   */
  it("badge ↔ pestaña con frase entre comillas Y candidatos semánticos previos: el conteo por tipo profundiza igual a 'sin comillas'", async () => {
    await pool.query(
      `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
       VALUES ('parlamento-ley-46000', 46000, 'Ley de sanidad vegetal', '2021-09-01',
               'La sanidad de los cultivos horticolas es competencia nacional.', 'completo')`,
    );
    const q = '"sanidad horticolas"';
    const soloLey = await request(app).get("/api/buscar/leyes?tipo=ley&q=" + encodeURIComponent(q));
    const leyes = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(q));
    expect(soloLey.status).toBe(200);
    expect(leyes.status).toBe(200);
    expect(soloLey.body.modo).toBe("sin_comillas");
    expect(leyes.body.conteos.ley).toBe(soloLey.body.total);
  });
});
