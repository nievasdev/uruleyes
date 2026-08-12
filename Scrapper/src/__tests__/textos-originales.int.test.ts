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
import { pool } from "../db";
import { ejecutarMigraciones } from "../migrations";
import { buscarPendientes } from "../textos-originales";
import { extraerDerogacion, normalizarPathAnexo } from "../normalizar-core";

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
  // Internacional") sin ningún "(*)": fuera de alcance de ESTE PR (fase 2,
  // ver plan §6 bis "Fuera de este PR") — no debe entrar por la rama nueva
  // de decretos-reglamento, que está acotada por base Y por etiqueta exacta.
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
      <pre class="italica">Ver: <a class="linkFicha" href="/bases/leyes-internacional/500-2023">Texto de la Norma Internacional</a>.</pre>
    </body></html>`],
  );

  // Un documento original ya bajado ('completado'): no debe volver a pedirse.
  await pool.query(
    `INSERT INTO raw_impo_textos_originales (path, url, estado, html)
     VALUES ('/bases/leyes-originales/100-2000', 'https://www.impo.com.uy/bases/leyes-originales/100-2000', 'completado', '<html></html>')`,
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

  // Alcance acotado del PR: los tratados (leyes-internacional, etiqueta
  // "Texto de la Norma Internacional") quedan fuera — fase 2 aparte.
  it("una norma con 'Texto de la Norma Internacional' y sin '(*)' NO entra por la rama nueva", async () => {
    const pendientes = await buscarPendientes();
    const paths = pendientes.map(p => p.path);
    expect(paths).not.toContain("/bases/leyes-internacional/500-2023");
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
