/**
 * Test de INTEGRACIÓN de buscarPendientes (src/textos-originales.ts) contra un
 * Postgres real. Mismo patrón que api.int.test.ts: se auto-saltea sin
 * TEST_DATABASE_URL, corre con vitest.int.config.ts.
 *
 * Cubre la regresión del UNION -> UNION ALL (Fix 2): una norma que matchea
 * las DOS ramas del CTE normas_afectadas (tiene un artículo "(*)" Y una nota
 * "Texto del Código") no debe devolver el path duplicado — el DISTINCT del
 * CTE `paths` es el que deduplica, no el UNION de normas_afectadas.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import type { Pool } from "pg";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { buscarPendientes } from "../ingesta/textos-originales";
import { extraerDerogacion, normalizarPathAnexo } from "../ingesta/normalizar-core";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

async function sembrar(pool: Pool): Promise<void> {
  await pool.query(
    `TRUNCATE leyes, leyes_articulos, raw_parlamento_leyes_promulgadas,
              raw_impo_textos_leyes, raw_impo_textos_originales, scraper_estado
     RESTART IDENTITY CASCADE`,
  );

  // (a) Norma con un artículo "(*)" y nota TEXTO ORIGINAL -> leyes-originales.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-ley-100', 100, 'Ley con artículo derogado', '(*)', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-ley-100', 1, '1', '(*)')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-ley-100', 'https://www.impo.com.uy/bases/leyes/100-2000', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo 1</a></h4><pre>(*)</pre>
      <pre class="italica">TEXTO ORIGINAL: <a class="linkFicha" href="/bases/leyes-originales/100-2000/1">1</a>.</pre>
    </body></html>`],
  );

  // (b) Código SIN "(*)" con ancla "Texto del Código".
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-ley-200', 200, 'Ley aprobatoria de un código', 'Texto vigente sin asterisco.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-ley-200', 1, '1', 'Texto vigente sin asterisco.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-ley-200', 'https://www.impo.com.uy/bases/leyes/200-2000', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo 1</a></h4><pre>Texto vigente sin asterisco.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/codigo-ejemplo/200-2000">Texto del Código</a> (Código de Ejemplo).</pre>
    </body></html>`],
  );

  // (c) Norma que matchea LAS DOS ramas del UNION ALL: un artículo "(*)" y
  // también una nota "Texto del Código" en el mismo html — regresión de
  // duplicados del Fix 2 (UNION -> UNION ALL).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-ley-300', 300, 'Ley mixta: artículo derogado + código', '(*)', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-ley-300', 1, '1', '(*)')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-ley-300', 'https://www.impo.com.uy/bases/leyes/300-2000', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo 1</a></h4><pre>(*)</pre>
      <pre class="italica">TEXTO ORIGINAL: <a class="linkFicha" href="/bases/leyes-originales/300-2000/1">1</a>.
      Ver también: <a class="linkFicha" href="/bases/codigo-mixto/300-2000">Texto del Código</a> (Código Mixto).</pre>
    </body></html>`],
  );

  // (d) Reglamento aprobado por decreto: el artículo aprobatorio tiene TEXTO
  // REAL (no "(*)") — caso real del decreto 200/022 (fix del bloqueo A,
  // BUG-anexos-no-scrapeados.md §6 bis). Antes del fix esta norma era
  // invisible para normas_afectadas (ningún artículo suyo matchea "(*)").
  // El href trae ancla de artículo (/1) para ejercitar el recorte del "/N"
  // (bloqueo C) en el mismo paso.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-decreto-400', 400, 'Decreto que aprueba un Reglamento', 'Apruébase el Reglamento que se adjunta como Anexo.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-decreto-400', 1, '2', 'Apruébase el Reglamento que se adjunta como Anexo.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-decreto-400', 'https://www.impo.com.uy/bases/decretos/400-2022', 'completado', $1)`,
    [`<html><body>
      <a name="2"></a><h4><a>Artículo 2</a></h4>
      <pre>Apruébase el Reglamento que se adjunta como Anexo.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/decretos-reglamento/400-2022/1">Texto</a>.</pre>
    </body></html>`],
  );

  // (e) Tratado (leyes-internacional, etiqueta "Texto de la Norma
  // Internacional") sin ningún "(*)": fase 2 de BUG-anexos-no-scrapeados.md
  // §6 bis — la medición previa que los declaraba "fuera de alcance" era del
  // parser PRE-fix; ya no aplica (ver comentario largo en textos-
  // originales.ts). El href trae ancla de artículo (/1) para ejercitar el
  // mismo recorte del "/N" que el caso (d).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-ley-500', 500, 'Ley que aprueba un Acuerdo internacional', 'Apruébase el Acuerdo que se adjunta.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-ley-500', 1, 'Unico', 'Apruébase el Acuerdo que se adjunta.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-ley-500', 'https://www.impo.com.uy/bases/leyes/500-2023', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo Unico</a></h4>
      <pre>Apruébase el Acuerdo que se adjunta.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/leyes-internacional/500-2023/1">Texto de la Norma Internacional</a>.</pre>
    </body></html>`],
  );

  // (f) Tratado vía decretos-internacional — misma etiqueta, otra base de la
  // familia (el decreto ratifica el acuerdo en vez de la ley). Path distinto
  // del de (f2) para no pisarse con el caso "ya completado" de más abajo.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-decreto-600', 600, 'Decreto que ratifica un Acuerdo internacional', 'Ratifícase el Acuerdo que se adjunta.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-decreto-600', 1, '1', 'Ratifícase el Acuerdo que se adjunta.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-decreto-600', 'https://www.impo.com.uy/bases/decretos/600-2023', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo 1</a></h4>
      <pre>Ratifícase el Acuerdo que se adjunta.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/decretos-internacional/600-2023">Texto de la Norma Internacional</a>.</pre>
    </body></html>`],
  );

  // (f2) Tratado vía decretos-internacional cuyo documento YA está bajado
  // ('completado') — path DISTINTO de (f) para no pisarse con el caso
  // pendiente de arriba.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-decreto-650', 650, 'Decreto que ratifica un Acuerdo ya bajado', 'Ratifícase el Acuerdo que se adjunta.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-decreto-650', 1, '1', 'Ratifícase el Acuerdo que se adjunta.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-decreto-650', 'https://www.impo.com.uy/bases/decretos/650-2023', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo 1</a></h4>
      <pre>Ratifícase el Acuerdo que se adjunta.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/decretos-internacional/650-2023">Texto de la Norma Internacional</a>.</pre>
    </body></html>`],
  );

  // (g) Tratado vía decretos-ley-internacional — tercera base de la familia.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-decreto-ley-700', 700, 'Decreto-Ley que aprueba un Acuerdo internacional', 'Apruébase el Acuerdo que se adjunta.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-decreto-ley-700', 1, '1', 'Apruébase el Acuerdo que se adjunta.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-decreto-ley-700', 'https://www.impo.com.uy/bases/decretos-ley/700-1975', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo 1</a></h4>
      <pre>Apruébase el Acuerdo que se adjunta.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/decretos-ley-internacional/700-1975">Texto de la Norma Internacional</a>.</pre>
    </body></html>`],
  );

  // (h) Escaneo de un tratado: ancla "Texto/imagen" (etiqueta que EMPIEZA con
  // "Texto" pero no es "Texto de la Norma Internacional" — no debe colar por
  // la rama nueva, mismo criterio de etiqueta cerrada que la rama de
  // reglamentos).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-ley-800', 800, 'Ley que aprueba un Acuerdo escaneado', 'Apruébase el Acuerdo que se adjunta.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-ley-800', 1, 'Unico', 'Apruébase el Acuerdo que se adjunta.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-ley-800', 'https://www.impo.com.uy/bases/leyes/800-2023', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo Unico</a></h4>
      <pre>Apruébase el Acuerdo que se adjunta.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/leyes-internacional/800-2023">Texto/imagen</a>.</pre>
    </body></html>`],
  );

  // (i) Ficha con LAS DOS anclas a la vez: un tratado real ("Texto de la
  // Norma Internacional") Y un escaneo ("Texto/imagen") de OTRO documento en
  // la misma nota — a diferencia de (h) (que solo tiene el escaneo y por eso
  // nunca entra en normas_afectadas, no ejercitando el filtro de la rama
  // "Texto"). Acá la norma SÍ entra (por la rama tratado), así que el
  // filtro `m[2] NOT LIKE '%imagen%'` de la rama "Texto" recién se pone a
  // prueba de verdad: tiene que devolver el path del tratado y NO el de la
  // imagen.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, texto_completo, acceso)
     VALUES ('parlamento-ley-900', 900, 'Ley que aprueba un Acuerdo con anexo escaneado aparte', 'Apruébase el Acuerdo que se adjunta.', 'completo')`,
  );
  await pool.query(
    `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto)
     VALUES ('parlamento-ley-900', 1, 'Unico', 'Apruébase el Acuerdo que se adjunta.')`,
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ('parlamento-ley-900', 'https://www.impo.com.uy/bases/leyes/900-2023', 'completado', $1)`,
    [`<html><body>
      <a name="1"></a><h4><a>Artículo Unico</a></h4>
      <pre>Apruébase el Acuerdo que se adjunta.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/leyes-internacional/900-2023/1">Texto de la Norma Internacional</a>.
      Escaneo: <a class="linkFicha" href="/bases/leyes-internacional/900-2023-escaneo/1">Texto/imagen</a>.</pre>
    </body></html>`],
  );

  // Un documento original ya bajado ('completado'): no debe volver a pedirse.
  await pool.query(
    `INSERT INTO raw_impo_textos_originales (path, url, estado, html)
     VALUES ('/bases/leyes-originales/100-2000', 'https://www.impo.com.uy/bases/leyes-originales/100-2000', 'completado', '<html></html>')`,
  );

  // El tratado (f2) ya bajado -> no debe volver a pedirse (mismo chequeo que
  // el caso (a), pero por la rama nueva).
  await pool.query(
    `INSERT INTO raw_impo_textos_originales (path, url, estado, html)
     VALUES ('/bases/decretos-internacional/650-2023', 'https://www.impo.com.uy/bases/decretos-internacional/650-2023', 'completado', '<html></html>')`,
  );
}

// Un solo `afterAll` a nivel de archivo (no uno por describe): el pool es
// compartido entre las dos suites de abajo, así que cerrarlo en el primer
// describe rompería las queries de la segunda (que corre después, mismo
// archivo, mismo pool).
if (HAY_DB) {
  afterAll(async () => {
    await pool.end();
  });
}

suite("buscarPendientes (integración)", () => {
  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar(pool);
  });

  it("devuelve los paths esperados, sin duplicados, y omite el ya completado", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);

    // El path de la norma (a) ya está 'completado' -> no debe aparecer.
    expect(paths).not.toContain("/bases/leyes-originales/100-2000");

    // Los paths de (b) y (c) deben estar presentes.
    expect(paths).toContain("/bases/codigo-ejemplo/200-2000");
    expect(paths).toContain("/bases/leyes-originales/300-2000");
    expect(paths).toContain("/bases/codigo-mixto/300-2000");

    // Sin duplicados (regresión del UNION -> UNION ALL: la norma (c) matchea
    // ambas ramas de normas_afectadas, pero el DISTINCT de `paths` dedupe).
    expect(new Set(paths).size).toBe(paths.length);

    // url se arma correctamente a partir del path.
    const codigo = pendientes.find(p => p.path === "/bases/codigo-ejemplo/200-2000");
    expect(codigo?.url).toBe("https://www.impo.com.uy/bases/codigo-ejemplo/200-2000");
  });

  // Bloqueo A del plan: una norma SIN ningún artículo "(*)" pero con ancla
  // "Texto" hacia un decretos-reglamento tiene que entrar en la cola —
  // antes del fix, normas_afectadas la ignoraba por completo.
  it("una norma sin ningún '(*)' pero con ancla de anexo (decretos-reglamento) aparece en la cola", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).toContain("/bases/decretos-reglamento/400-2022");
  });

  // Bloqueo C del plan: el path que llega a la cola de descarga viene SIN
  // el "/N" final de ancla de artículo — si no, IMPO devolvería solo ese
  // artículo en vez del reglamento entero.
  it("el path del anexo de reglamento viene sin el '/N' final", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).not.toContain("/bases/decretos-reglamento/400-2022/1");
  });

  // Fase 2 de BUG-anexos-no-scrapeados.md §6 bis: un tratado (etiqueta "Texto
  // de la Norma Internacional") sin ningún "(*)" entra por la rama nueva,
  // igual que el reglamento del caso (d) — y con el "/N" final recortado.
  it("un tratado (leyes-internacional) sin '(*)' entra por la rama nueva, con el '/N' recortado", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).toContain("/bases/leyes-internacional/500-2023");
    expect(paths).not.toContain("/bases/leyes-internacional/500-2023/1");
  });

  // Cubre las tres bases de la familia "-internacional".
  it("un tratado vía decretos-internacional entra por la rama nueva", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).toContain("/bases/decretos-internacional/600-2023");
  });

  it("un tratado vía decretos-ley-internacional entra por la rama nueva", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).toContain("/bases/decretos-ley-internacional/700-1975");
  });

  // El tratado (f2) ya está 'completado' -> no debe volver a pedirse.
  it("un tratado ya completado no vuelve a aparecer en la cola", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).not.toContain("/bases/decretos-internacional/650-2023");
  });

  // Un escaneo ("Texto/imagen") NO debe colar: la etiqueta tiene que ser
  // "Texto de la Norma Internacional" exacta, cerrada con </a>. Nota: la
  // norma (h) NUNCA entra en normas_afectadas (no tiene "(*)" ni ninguna
  // etiqueta reconocida — solo el escaneo), así que este caso por sí solo no
  // ejercita el filtro de la rama "Texto"; ver el caso (i) más abajo para
  // eso.
  it("no cuela un escaneo con etiqueta 'Texto/imagen' (norma que NO entra en normas_afectadas)", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).not.toContain("/bases/leyes-internacional/800-2023");
  });

  // Caso (i): la ficha SÍ entra en normas_afectadas (por el tratado real) y
  // trae AMBAS anclas en la misma nota — acá el filtro `m[2] NOT LIKE
  // '%imagen%'` de la rama "Texto" se pone a prueba de verdad: tiene que
  // devolver el path del tratado y descartar el del escaneo.
  it("con las dos anclas a la vez (tratado real + escaneo), devuelve el path del tratado y NO el del escaneo", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).toContain("/bases/leyes-internacional/900-2023");
    expect(paths).not.toContain("/bases/leyes-internacional/900-2023-escaneo");
  });
});

/**
 * Paridad normalizarPathAnexo (JS, normalizar-core.ts) <-> regexp_replace
 * (SQL de buscarPendientes, bloqueo C): las dos capas recortan el "/N" final
 * de ancla de artículo con implementaciones DISTINTAS (una regex de Postgres,
 * un `.replace` de JS) — si algún día divergen, la norma queda sin rellenar
 * EN SILENCIO (mismo síntoma ya documentado para quitarFragmento con el
 * decreto 929/988). Mismo patrón que el test de paridad de extraerDerogacion
 * de abajo: se corre la MISMA cascada de hrefs por los dos motores y se
 * compara el resultado.
 */
suite("paridad normalizarPathAnexo (JS) vs regexp_replace (SQL de buscarPendientes)", () => {
  async function normalizarConSql(href: string): Promise<string> {
    const r = await pool.query<{ path: string }>(
      `SELECT regexp_replace(split_part($1::text, '#', 1), '/[0-9]+$', '') AS path`,
      [href],
    );
    return r.rows[0].path;
  }

  const casos: string[] = [
    "/bases/decretos-reglamento/200-2022/1",
    "/bases/decretos-reglamento/161-1997_MANZANA",
    "/bases/leyes-internacional/20196-2023",
    "/bases/decretos-reglamento/929-1988#28",
    "/bases/decretos-reglamento/24-2003/13",
  ];

  for (const href of casos) {
    it(`da el mismo resultado que normalizarPathAnexo (JS) — ${href}`, async () => {
      const porJs = normalizarPathAnexo(href);
      const porSql = await normalizarConSql(href);
      expect(porSql).toBe(porJs);
    });
  }
});

/**
 * Paridad extraerDerogacion (JS, normalizar-core.ts) <-> substring del
 * backfill (scripts/backfill-derogado-por.sql): los dos motores de regex
 * resuelven la "pereza" distinto (ver comentario largo del .sql — Postgres
 * sigue la regla POSIX "leftmost-longest" incluso con cuantificadores
 * marcados non-greedy), así que el mismo criterio conceptual ("cortar en el
 * primer punto no seguido de un dígito") tuvo que implementarse con dos
 * regex DISTINTAS para dar el mismo resultado. Este test corre ambas sobre
 * `notas` representativas y falla si alguna vez se desincronizan de nuevo
 * (fue exactamente lo que pasó dos veces durante el desarrollo: primero el
 * SQL arrastraba basura de notas siguientes, después truncaba en un salto
 * de línea interno a la cita).
 */
suite("paridad extraerDerogacion (JS) vs substring (SQL del backfill)", () => {
  async function extraerConSql(notas: string): Promise<string | null> {
    const r = await pool.query<{ cita: string | null }>(
      `SELECT trim(both '.' from trim(regexp_replace(
          substring($1::text from '(?i)derogad[oa]s?(?:/[oas]+)?\\s+por\\s*:\\s*((?:[^.]|\\.[0-9])*)'),
          '\\s+', ' ', 'g'
        ))) AS cita`,
      [notas],
    );
    return r.rows[0].cita;
  }

  const casos: Array<[string, string]> = [
    [
      "cita con salto de línea en el medio (HTML de IMPO corta la línea ahí)",
      "(*)Notas: \n\nDerogado/s por: Decreto Ley Nº\n15.688 de 30/11/1984 artículo 225.",
    ],
    [
      "cita seguida de 'TEXTO ORIGINAL:'",
      "Derogado/s por: Decreto Ley Nº 15.688 de 30/11/1984 artículo 225. TEXTO ORIGINAL: Ley Nº 10.050 de 18/09/1941 artículo 331.",
    ],
    [
      "cita seguida de 'Redacción dada anteriormente por:'",
      "Derogado/s por: Decreto Nº 411/992 de 31/08/1992 artículo 1. Redacción dada anteriormente por: Decreto Nº 577/991 de 28/10/1991 artículo 1.",
    ],
    [
      "número de ley con punto de miles (no debe partirse ahí)",
      "Derogado/s por: Ley Nº 13.637 de 21/12/1967 artículo 147.",
    ],
    [
      "nota sin derogación",
      "TEXTO ORIGINAL: Ley Nº 8569 de 1929 artículo 1.",
    ],
  ];

  for (const [descripcion, notas] of casos) {
    it(`da el mismo resultado que extraerDerogacion (JS) — ${descripcion}`, async () => {
      const porJs = extraerDerogacion(notas);
      const porSql = await extraerConSql(notas);
      expect(porSql).toBe(porJs);
    });
  }
});
