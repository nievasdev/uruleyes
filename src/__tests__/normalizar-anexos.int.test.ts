/**
 * Test de INTEGRACIÓN del manejo de anexos en `normalizar()` (src/normalizar.ts)
 * contra un Postgres real. Fusiona dos archivos que antes vivían separados
 * (normalizar-anexo-mixto.int.test.ts y normalizar-solo-anexos.int.test.ts,
 * ver BUG-anexos-no-scrapeados.md §6 quater) porque repetían el mismo
 * andamiaje de siembra de las tres tablas raw sin compartir nada. Mismo
 * patrón que textos-originales.int.test.ts: se auto-saltea sin
 * TEST_DATABASE_URL, corre con vitest.int.config.ts.
 *
 * Dos grupos, dos preocupaciones distintas:
 *  - "anexo mixto": que `normalizar()` sin flags especiales resuelva bien un
 *    anexo PEGADO + un anexo por LINK en la misma norma (numeración
 *    desambiguada, campo transitorio `anexo` nunca persistido).
 *  - "--solo-anexos": que el SELECTOR del flag elija exactamente las normas
 *    con ancla de anexo (reglamento O tratado — fase 2 de BUG-anexos-no-
 *    scrapeados.md §6 bis) Y documento ya bajado, sin arrastrar el resto.
 *
 * Aislamiento entre grupos: el segundo grupo verifica CUÁNTAS normas quedan
 * en `leyes` tras correr `--solo-anexos` (incluido un conteo global), y las
 * normas que siembra el primer grupo (ancla de anexo + documento
 * 'completado') también calificarían para ese selector — si compartieran
 * datos, corromperían el conteo. Se resuelve con un TRUNCATE por `describe`
 * (cada `beforeAll` limpia las tablas sembradas antes de insertar las suyas,
 * igual que ya hacía cada archivo por separado): como el TRUNCATE corre
 * SIEMPRE al principio del `beforeAll` de cada grupo, el orden de ejecución
 * entre describes es irrelevante — cualquiera de los dos deja la mesa vacía
 * antes de sembrar la suya. Se prefirió esto (en vez de acotar los asserts a
 * fuente_id concretos) porque el propio test de "no arrastra el resto del
 * corpus" necesita un conteo global para no ser una tautología, y con
 * TRUNCATE ese conteo sigue siendo honesto.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import type { Pool } from "pg";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { normalizar } from "../ingesta/normalizar";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

// Mismo helper que normalizar.test.ts: un <pre> con N encabezados
// "Artículo K" (K=1..n), para simular un anexo pegado sin <h4> propio.
// Duplicado a propósito (3 líneas) — el repo no tiene convención de helpers
// compartidos entre archivos de test, y mover esto obligaría a inventar una.
function preConNArticulos(n: number): string {
  return Array.from({ length: n }, (_, i) => `Artículo ${i + 1}. Texto del artículo ${i + 1}.`).join("\n");
}

/** Limpia las tablas raw + normalizadas que siembran ambos grupos. */
async function limpiarTablas(pool: Pool): Promise<void> {
  await pool.query(
    `TRUNCATE leyes, leyes_articulos, raw_parlamento_leyes_promulgadas,
              raw_impo_textos_leyes, raw_impo_textos_originales, scraper_estado
     RESTART IDENTITY CASCADE`,
  );
}

/**
 * Siembra una norma mínima: fila en raw_parlamento_leyes_promulgadas +
 * raw_impo_textos_leyes ('completado', con el html dado) y, opcionalmente,
 * su documento de anexo-reglamento en raw_impo_textos_originales (bajado o
 * en error). Local a este archivo — cubre ambos grupos de casos.
 */
async function sembrarNorma(
  pool: Pool,
  opts: {
    fuenteId: string;
    numeroLey: string;
    titulo: string;
    url: string;
    html: string;
    documentoAnexo?:
      | { path: string; url: string; estado: "completado"; html: string }
      | { path: string; url: string; estado: "error"; errorMsg: string };
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, año_consultado, payload)
     VALUES ($1, 2020, $2)`,
    [opts.fuenteId, JSON.stringify({ Numero_de_Ley: opts.numeroLey, Titulo: opts.titulo, Fecha: "2020-01-01" })],
  );
  await pool.query(
    `INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html)
     VALUES ($1, $2, 'completado', $3)`,
    [opts.fuenteId, opts.url, opts.html],
  );

  const doc = opts.documentoAnexo;
  if (doc?.estado === "completado") {
    await pool.query(
      `INSERT INTO raw_impo_textos_originales (path, url, estado, html)
       VALUES ($1, $2, 'completado', $3)`,
      [doc.path, doc.url, doc.html],
    );
  } else if (doc?.estado === "error") {
    await pool.query(
      `INSERT INTO raw_impo_textos_originales (path, url, estado, error_msg)
       VALUES ($1, $2, 'error', $3)`,
      [doc.path, doc.url, doc.errorMsg],
    );
  }
}

if (HAY_DB) {
  afterAll(async () => {
    await pool.end();
  });
}

suite("normalizar() — anexo mixto (pegado + link), integración", () => {
  beforeAll(async () => {
    await ejecutarMigraciones();
    await limpiarTablas(pool);

    // Artículo 5: anexo PEGADO sin <h4> propio (preConNArticulos(10), supera
    // MIN_ARTICULOS_ANEXO_PARSEADO). Artículo 6: texto real con nota "Texto"
    // hacia un anexo-reglamento aparte, resuelto por --textos-originales.
    await sembrarNorma(pool, {
      fuenteId: "parlamento-ley-600",
      numeroLey: "600",
      titulo: "Ley con anexo mixto",
      url: "https://www.impo.com.uy/bases/leyes/600-2020",
      html: `<html><body>
        <h2>Ley con anexo mixto</h2>
        <a name="5"></a>
        <h4><a>Artículo 5</a></h4>
        <pre>Comuníquese, publíquese, etc.</pre>
        <pre>${preConNArticulos(10)}</pre>
        <a name="6"></a>
        <h4><a>Artículo 6</a></h4>
        <pre>Apruébase el Reglamento (*), el que se adjunta como Anexo.</pre>
        <pre class="italica">Ver: <a class="linkFicha" href="/bases/decretos-reglamento/600-2020/1">Texto</a>.</pre>
      </body></html>`,
      // El documento del anexo por link, ya bajado por --textos-originales.
      documentoAnexo: {
        path: "/bases/decretos-reglamento/600-2020",
        url: "https://www.impo.com.uy/bases/decretos-reglamento/600-2020",
        estado: "completado",
        html: `<html><body><pre>
Artículo 1. Texto del artículo uno del anexo por link.
Artículo 2. Texto del artículo dos del anexo por link.
Artículo 3. Texto del artículo tres del anexo por link.
</pre></body></html>`,
      },
    });

    await normalizar({ dryRun: false, full: true });
  });

  it("inserta sin fallar y con los números de anexo ya desambiguados por idx (sin sufijo bis)", async () => {
    const r = await pool.query<{ numero: string }>(
      `SELECT numero FROM leyes_articulos WHERE fuente_id = 'parlamento-ley-600' ORDER BY ordinal`,
    );
    expect(r.rows.length).toBeGreaterThan(0);
    const numeros = r.rows.map(row => row.numero);

    expect(numeros.some(n => / bis$/.test(n))).toBe(false);
    // Los 10 del anexo pegado (primer idx visto) llevan "(Anexo 1)".
    for (let i = 1; i <= 10; i++) expect(numeros).toContain(`${i} (Anexo 1)`);
    // Los 3 del anexo por link (segundo idx) llevan "(Anexo 2)".
    for (let i = 1; i <= 3; i++) expect(numeros).toContain(`${i} (Anexo 2)`);
    expect(new Set(numeros).size).toBe(numeros.length); // sin duplicados
  });

  it("el campo transitorio 'anexo' no se persiste (la columna no existe en leyes_articulos)", async () => {
    const r = await pool.query(
      `SELECT * FROM leyes_articulos WHERE fuente_id = 'parlamento-ley-600' LIMIT 1`,
    );
    expect(r.rows[0]).not.toHaveProperty("anexo");
  });
});

suite("normalizar({ soloAnexos: true }) — selección de --solo-anexos, integración", () => {
  /**
   * HTML de ficha "actualizada" con la nota de anexo-reglamento (ancla "Texto"
   * hacia /bases/decretos-reglamento/<path>/1, mismo formato real de IMPO).
   * El artículo tiene texto real (no "(*)") — es justo el caso que --solo-vacios
   * no alcanza.
   */
  function htmlConAnexo(pathSinAncla: string): string {
    return `<html><body>
      <h2>Decreto con anexo</h2>
      <a name="1"></a>
      <h4><a>Artículo 1</a></h4>
      <pre>Apruébase el Reglamento (*), el que se adjunta como Anexo.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="${pathSinAncla}/1">Texto</a>.</pre>
    </body></html>`;
  }

  /**
   * Mismo patrón que htmlConAnexo pero con la etiqueta de tratado ("Texto de
   * la Norma Internacional") — fase 2 de BUG-anexos-no-scrapeados.md §6 bis.
   */
  function htmlConAnexoTratado(pathSinAncla: string): string {
    return `<html><body>
      <h2>Ley con tratado</h2>
      <a name="Unico"></a>
      <h4><a>Artículo Unico</a></h4>
      <pre>Apruébase el Acuerdo que se adjunta.</pre>
      <pre class="italica">Ver: <a class="linkFicha" href="${pathSinAncla}/1">Texto de la Norma Internacional</a>.</pre>
    </body></html>`;
  }

  const HTML_SIN_ANCLA = `<html><body>
    <h2>Ley simple sin anexo</h2>
    <a name="1"></a>
    <h4><a>Artículo 1</a></h4>
    <pre>Texto normal, sin nota de anexo.</pre>
  </body></html>`;

  beforeAll(async () => {
    await ejecutarMigraciones();
    await limpiarTablas(pool);

    // A: ancla de anexo + documento 'completado' en raw_impo_textos_originales
    // -> ELEGIBLE.
    await sembrarNorma(pool, {
      fuenteId: "parlamento-ley-100",
      numeroLey: "100",
      titulo: "Norma con anexo bajado",
      url: "https://www.impo.com.uy/bases/decretos-reglamento/100-2020",
      html: htmlConAnexo("/bases/decretos-reglamento/100-2020"),
      documentoAnexo: {
        path: "/bases/decretos-reglamento/100-2020",
        url: "https://www.impo.com.uy/bases/decretos-reglamento/100-2020",
        estado: "completado",
        html: `<html><body><pre>Artículo 1. Texto del anexo de la norma 100.</pre></body></html>`,
      },
    });

    // B: ancla de anexo, pero el documento TODAVÍA no se bajó (sin fila en
    // raw_impo_textos_originales) -> NO elegible.
    await sembrarNorma(pool, {
      fuenteId: "parlamento-ley-101",
      numeroLey: "101",
      titulo: "Norma con anexo sin bajar",
      url: "https://www.impo.com.uy/bases/decretos-reglamento/101-2020",
      html: htmlConAnexo("/bases/decretos-reglamento/101-2020"),
    });

    // C: ancla de anexo, documento bajado pero en estado 'error' -> NO elegible.
    await sembrarNorma(pool, {
      fuenteId: "parlamento-ley-102",
      numeroLey: "102",
      titulo: "Norma con anexo en error",
      url: "https://www.impo.com.uy/bases/decretos-reglamento/102-2020",
      html: htmlConAnexo("/bases/decretos-reglamento/102-2020"),
      documentoAnexo: {
        path: "/bases/decretos-reglamento/102-2020",
        url: "https://www.impo.com.uy/bases/decretos-reglamento/102-2020",
        estado: "error",
        errorMsg: "timeout",
      },
    });

    // D: sin ancla de anexo -> NO elegible.
    await sembrarNorma(pool, {
      fuenteId: "parlamento-ley-103",
      numeroLey: "103",
      titulo: "Norma sin anexo",
      url: "https://www.impo.com.uy/bases/leyes/103-2020",
      html: HTML_SIN_ANCLA,
    });

    // E: ancla de TRATADO (leyes-internacional) + documento 'completado' ->
    // ELEGIBLE (fase 2, §6 bis) — cubre la segunda rama del EXISTS OR.
    await sembrarNorma(pool, {
      fuenteId: "parlamento-ley-104",
      numeroLey: "104",
      titulo: "Norma con tratado bajado",
      url: "https://www.impo.com.uy/bases/leyes/104-2020",
      html: htmlConAnexoTratado("/bases/leyes-internacional/104-2020"),
      documentoAnexo: {
        path: "/bases/leyes-internacional/104-2020",
        url: "https://www.impo.com.uy/bases/leyes-internacional/104-2020",
        estado: "completado",
        html: `<html><body><pre>Artículo 1. Texto del tratado de la norma 104.</pre></body></html>`,
      },
    });

    // F: DOS anclas de tratado — la PRIMERA todavía no se bajó, la SEGUNDA
    // sí está 'completado' -> ELEGIBLE (arreglo del bug: antes el WHERE
    // usaba `substring(...)`, que solo mira la primera coincidencia del
    // html, así que esta norma quedaba afuera aunque su segundo anexo ya
    // estuviera descargado — ver el comentario de las dos ramas EXISTS más
    // arriba, en normalizar.ts).
    await sembrarNorma(pool, {
      fuenteId: "parlamento-ley-105",
      numeroLey: "105",
      titulo: "Ley con dos tratados",
      url: "https://www.impo.com.uy/bases/leyes/105-2020",
      html: `<html><body>
        <h2>Ley con dos tratados</h2>
        <a name="Unico"></a>
        <h4><a>Artículo Unico</a></h4>
        <pre>Apruébanse los dos Acuerdos que se adjuntan.</pre>
        <pre class="italica">Ver: <a class="linkFicha" href="/bases/leyes-internacional/105-2020/1">Texto de la Norma Internacional</a>.</pre>
        <pre class="italica">Ver: <a class="linkFicha" href="/bases/leyes-internacional/105-2020-B/1">Texto de la Norma Internacional</a>.</pre>
      </body></html>`,
      // Sin documentoAnexo acá: la PRIMERA ancla (105-2020) queda sin fila
      // en raw_impo_textos_originales (pendiente).
    });
    // La SEGUNDA ancla (105-2020-B) sí está 'completado' — se inserta
    // aparte porque sembrarNorma solo soporta un documentoAnexo por norma.
    await pool.query(
      `INSERT INTO raw_impo_textos_originales (path, url, estado, html)
       VALUES ($1, $2, 'completado', $3)`,
      [
        "/bases/leyes-internacional/105-2020-B",
        "https://www.impo.com.uy/bases/leyes-internacional/105-2020-B",
        `<html><body><pre>Artículo 1. Texto del segundo tratado de la norma 105.</pre></body></html>`,
      ],
    );

    await normalizar({ dryRun: false, soloAnexos: true });
  });

  it("selecciona la norma con ancla de anexo y documento 'completado'", async () => {
    const r = await pool.query(`SELECT titulo FROM leyes WHERE fuente_id = 'parlamento-ley-100'`);
    expect(r.rows).toHaveLength(1);
    // El <h2> de htmlConAnexo() gana sobre el payload.Titulo (parsed?.titulo ??
    // fila.payload.Titulo en normalizar()) — es el comportamiento normal del
    // parser, no algo específico de --solo-anexos.
    expect(r.rows[0].titulo).toBe("Decreto con anexo");
  });

  it("NO selecciona la norma con ancla de anexo cuyo documento todavía no se bajó", async () => {
    const r = await pool.query(`SELECT 1 FROM leyes WHERE fuente_id = 'parlamento-ley-101'`);
    expect(r.rows).toHaveLength(0);
  });

  it("NO selecciona la norma con ancla de anexo cuyo documento está en error", async () => {
    const r = await pool.query(`SELECT 1 FROM leyes WHERE fuente_id = 'parlamento-ley-102'`);
    expect(r.rows).toHaveLength(0);
  });

  it("NO selecciona la norma sin ancla de anexo", async () => {
    const r = await pool.query(`SELECT 1 FROM leyes WHERE fuente_id = 'parlamento-ley-103'`);
    expect(r.rows).toHaveLength(0);
  });

  it("selecciona la norma con ancla de tratado y documento 'completado'", async () => {
    const r = await pool.query(`SELECT titulo FROM leyes WHERE fuente_id = 'parlamento-ley-104'`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].titulo).toBe("Ley con tratado");
  });

  it("selecciona la norma con DOS anclas de tratado cuando solo la SEGUNDA está 'completado' (no solo la primera ancla del html)", async () => {
    const r = await pool.query(`SELECT titulo FROM leyes WHERE fuente_id = 'parlamento-ley-105'`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].titulo).toBe("Ley con dos tratados");
  });

  it("no arrastra el resto del corpus: solo las normas elegibles (reglamento + tratado, incluida la de dos anclas) se procesaron", async () => {
    const r = await pool.query(`SELECT count(*)::int AS n FROM leyes`);
    expect(r.rows[0].n).toBe(3);
  });
});
