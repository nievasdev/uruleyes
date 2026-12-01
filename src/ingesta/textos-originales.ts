/**
 * textos-originales.ts
 * ──────────────────────────────────────────────────────────
 * Scraper de los documentos "originales" de IMPO (leyes-originales,
 * decretos-originales, etc.), calcado del patrón de textos.ts.
 *
 * Los artículos derogados/sustituidos aparecen en el HTML "actualizado"
 * (raw_impo_textos_leyes) como un <pre> que solo contiene "(*)": el
 * texto real quedó en el documento original, referenciado por la nota
 * "TEXTO ORIGINAL" con un link relativo (ej.
 * /bases/leyes-originales/8569-1929/1). Ese link SIEMPRE se usa tal
 * cual viene en el HTML crudo — nunca se reconstruye desde el número,
 * porque hay 7 "bases" de originales distintas (leyes-originales,
 * decretos-originales, decretos-leyes-originales, sentencias-tca-
 * originales, leyes-especiales-originales, otras-normas-originales,
 * resoluciones-originales).
 *
 * Pendientes: se extraen con una regexp sobre el HTML crudo ya
 * guardado en raw_impo_textos_leyes (no hace falta re-parsear con
 * cheerio acá), limitado a normas que tengan al menos un artículo
 * "(*)" en leyes_articulos. Dedupe a nivel de documento (path sin el
 * /N final de artículo) — muchos artículos de la misma norma apuntan
 * al mismo documento original.
 *
 * Solo INSERTa en esta tabla nueva: cero impacto en las búsquedas de
 * clientes hasta que --normalizar --solo-vacios rellene los artículos.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "../comun/db";
import { sleep as dormir, downloadHtml as descargarHtml } from "../comun/http";

export const CONCURRENCIA = 3;
export const PAUSA_ENTRE_REQUESTS_MS = 500;

const BASE_IMPO = "https://www.impo.com.uy";

interface DocumentoPendiente {
  path: string;
  url: string;
}

/**
 * Extrae de raw_impo_textos_leyes los paths de documentos originales
 * referenciados desde normas con al menos un artículo "(*)", que
 * todavía no están 'completado' en raw_impo_textos_originales.
 */
export async function buscarPendientes(limite?: number): Promise<DocumentoPendiente[]> {
  const res = await pool.query<{ path: string }>(
    `
    WITH normas_afectadas AS (
      -- EXISTS en vez de JOIN+DISTINCT: agrupar por (fuente_id, html) con
      -- DISTINCT obliga a hashear/comparar el html completo de cada fila
      -- (columna TEXT grande) y es ~35x más lento que este semi-join.
      -- UNION ALL (no UNION): deduplicar acá por (fuente_id, html) volvería
      -- a hashear ese TEXT enorme sobre las ~3.603 filas que llegan al dedup
      -- (medido con EXPLAIN ANALYZE sobre la copia real de prod) — el
      -- DISTINCT del CTE paths de abajo ya deduplica los paths finales; las
      -- ~5 normas que matchean ambas ramas de este UNION ALL solo pagan
      -- correr el regex de la rama "Texto del Código" dos veces, no un
      -- hasheo masivo. Ahorra ~12% del tiempo total de la query (5,98s ->
      -- 5,24s; el grueso del costo es el seq scan con regex sobre
      -- leyes_articulos, no este dedup).
      SELECT t.fuente_id, t.html
      FROM raw_impo_textos_leyes t
      WHERE EXISTS (
        SELECT 1 FROM leyes_articulos a
        WHERE a.fuente_id = t.fuente_id AND a.texto ~ '^\\s*\\(\\*\\)\\s*$'
      )
      UNION ALL
      -- Códigos consolidados (Civil, Comercio, Penal, Rural, Tributario, …):
      -- la ficha de la ley aprobatoria trae el articulado de la ley marco
      -- CON texto real (no "(*)"), más una nota aparte con el ancla "Texto
      -- del Código" hacia el texto consolidado. Sin esta rama esas 5 normas
      -- quedaban afuera porque ningún artículo suyo matcheaba "(*)".
      SELECT t.fuente_id, t.html
      FROM raw_impo_textos_leyes t
      WHERE t.html ~ 'href="[^"]+"[^>]*>[[:space:]]*Texto del C'
      UNION ALL
      -- Reglamentos aprobados por decreto (fix BUG-anexos-no-scrapeados.md
      -- §6 bis, Bloqueo A): el articulado real vive en un anexo aparte
      -- referenciado por la nota "Texto" del artículo aprobatorio, PERO ese
      -- artículo tiene texto real (no "(*)") — el "(*)" en su cuerpo, si
      -- aparece, es solo la marca visual de nota ("Apruébase el Reglamento
      -- (*), el que se adjunta"), no el discriminador de derogación total.
      -- Sin esta rama esas ~1.082 normas quedaban invisibles para
      -- normas_afectadas y el anexo nunca se bajaba. Alcance ACOTADO a
      -- decretos-reglamento con la etiqueta "Texto" exacta (cerrada con
      -- </a>, sin "de la Norma Internacional" ni "/imagen" — ver el filtro
      -- de la etiqueta en la rama "paths" de abajo, mismo criterio). Los
      -- tratados tienen su propia rama, más abajo; los escaneos siguen fuera
      -- de alcance.
      SELECT t.fuente_id, t.html
      FROM raw_impo_textos_leyes t
      WHERE t.html ~ 'href="/bases/decretos-reglamento/[^"#]+"[^>]*>[[:space:]]*Texto</a>'
      UNION ALL
      -- Tratados y acuerdos internacionales (fase 2 de BUG-anexos-no-scrapeados.md
      -- §6 bis): el articulado real vive en un anexo aparte referenciado por la
      -- nota "Texto de la Norma Internacional", en tres bases (leyes-
      -- internacional, decretos-internacional, decretos-ley-internacional). La
      -- CTE "paths" de abajo YA los venía capturando — su regex de la etiqueta
      -- "Texto" no cierra la etiqueta, y "Texto de la Norma Internacional"
      -- empieza con "Texto" — así que el ÚNICO bloqueo era que estas normas
      -- nunca entraban a normas_afectadas (la medición previa que las declaraba
      -- "no sirven" era del parser PRE-fix del Bloqueo A/D y ya no aplica). Se
      -- re-midió hoy corriendo parsearAnexoEnCualquierFormato (SIN TOCAR) sobre
      -- 24 tratados reales bajados de IMPO: 14 parsean con numeración limpia
      -- (1, 2, 3…), 6 caen al artículo único "Anexo" (texto preservado y
      -- buscable — el fallback del Bloqueo D, PR #37) y 4 quedan con el prefijo
      -- "T0C1-…" (funcional pero feo de citar, ver la nota de esa regla en
      -- normalizar-core.ts) — 0 pierden texto. Por eso alcanza con habilitar la
      -- descarga acá: no hizo falta tocar ningún parser. Etiqueta cerrada con
      -- </a> por el mismo motivo que la rama de reglamentos: sin cerrar coaría
      -- variantes como "Texto/imagen" (los escaneos, fuera de alcance).
      SELECT t.fuente_id, t.html
      FROM raw_impo_textos_leyes t
      WHERE t.html ~ 'href="/bases/(leyes|decretos|decretos-ley)-internacional/[^"#]+"[^>]*>[[:space:]]*Texto de la Norma Internacional</a>'
    ),
    paths AS (
      -- "*-originales": documento original, con ancla /N de artículo.
      SELECT DISTINCT (regexp_matches(html, 'href="(/bases/[a-z-]*originales[a-z-]*/[^/"]+)', 'g'))[1] AS path
      FROM normas_afectadas
      UNION
      -- Anexos con el articulado completo aparte (sin ancla de artículo — ver
      -- parsearAnexoReglamento). Se detectan por la ETIQUETA del ancla ("Texto",
      -- "Texto del Código", "Texto de la Norma Internacional"), no por la base:
      -- IMPO usa una familia entera (decretos-reglamento, codigo-*, decretos-ley,
      -- leyes-internacional, …). Filtrar por path obligaría a enumerarlas y
      -- además colaría los links de "Derogada/o por", que apuntan a /bases/leyes/…
      -- La etiqueta se captura COMPLETA, cerrada con "</a>" (grupo 2, "Texto[^<]*")
      -- — a diferencia de una versión anterior que la dejaba sin cerrar (">Texto"
      -- a secas) para que entraran "Texto", "Texto del Código" y "Texto de la
      -- Norma Internacional" a la vez: el efecto colateral de esa forma abierta
      -- era que también entraba "Texto/imagen" (los escaneos, declarados fuera de
      -- alcance — un prefijo de "Texto/imagen" es igual de válido que uno de
      -- "Texto del Código" para un regex sin cerrar). Cerrando la etiqueta se
      -- puede filtrar por su contenido completo: el WHERE de abajo descarta
      -- cualquier etiqueta que contenga "imagen", sin perder ninguna de las
      -- formas reales en alcance.
      -- El [^"#] recorta el #ancla: si no, el mismo documento se baja dos veces
      -- bajo claves distintas (ej. decretos-reglamento/929-1988 y …#28).
      -- Se usa [[:space:]] (clase POSIX) en vez de la forma con barra: dentro
      -- de un template literal de JS esa barra no es un escape válido y
      -- colapsa a una 's' suelta, con lo que el regex que llegaba a Postgres
      -- era '>s*Texto' — funcionaba sólo porque IMPO emite '>Texto' pegado.
      -- (La línea de arriba sí la duplica correctamente para el mismo fin.)
      -- regexp_replace recorta el /N final de ancla de artículo (bloqueo C
      -- del plan, BUG-anexos-no-scrapeados.md §6 bis): la mayoría de estos
      -- links SÍ traen esa ancla (medido: 1.010 de 1.416 con la etiqueta
      -- "Texto"), y con ella IMPO devuelve solo ESE artículo en vez del
      -- documento entero. Es la misma normalización que normalizarPathAnexo
      -- en normalizar-core.ts — si los dos lados divergen, la norma queda
      -- sin rellenar en silencio. El DISTINCT de afuera dedupea DESPUÉS del
      -- recorte, así que dos anclas del mismo documento (.../200-2022/1 y
      -- .../200-2022/2) colapsan a un solo path a descargar.
      SELECT DISTINCT regexp_replace(m[1], '/[0-9]+$', '') AS path
      FROM normas_afectadas,
           regexp_matches(html, 'href="(/bases/[^"#]+)"[^>]*>[[:space:]]*(Texto[^<]*)</a>', 'g') AS m
      WHERE m[2] NOT LIKE '%imagen%'
    )
    SELECT p.path
    FROM paths p
    LEFT JOIN raw_impo_textos_originales o
      ON o.path = p.path AND o.estado = 'completado'
    WHERE o.path IS NULL
    ORDER BY p.path
    ${limite ? "LIMIT $1" : ""}
    `,
    limite ? [limite] : []
  );
  return res.rows.map(r => ({ path: r.path, url: `${BASE_IMPO}${r.path}` }));
}

async function guardarTexto(
  path: string,
  url: string,
  estado: "completado" | "error",
  html: string | null,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO raw_impo_textos_originales (path, url, estado, html, error_msg)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (path) DO UPDATE SET
      url = EXCLUDED.url,
      estado = EXCLUDED.estado,
      html = EXCLUDED.html,
      error_msg = EXCLUDED.error_msg,
      fecha_scraping = NOW()
    `,
    [path, url, estado, html, errorMsg]
  );
}

interface TextosOriginalesOpts {
  dryRun: boolean;
  limite?: number;
}

export async function textosOriginales(opts: TextosOriginalesOpts): Promise<void> {
  const { dryRun, limite } = opts;

  console.log("━".repeat(64));
  console.log("  Scraper IMPO - Textos Originales");
  console.log("━".repeat(64));
  console.log(`  Modo:         ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Concurrencia: ${CONCURRENCIA} workers`);

  const pendientes = await buscarPendientes(limite);
  console.log(`  Pendientes:   ${pendientes.length}${limite ? ` (limitado a ${limite})` : ""}`);
  console.log("━".repeat(64));

  if (pendientes.length === 0) {
    console.log("\n  ✓ No hay documentos originales pendientes. Nada que hacer.");
    return;
  }

  const t0 = Date.now();
  let completados = 0;
  let errores = 0;
  let indice = 0;

  async function worker(): Promise<void> {
    while (true) {
      const i = indice++;
      if (i >= pendientes.length) return;
      const { path, url } = pendientes[i];

      try {
        const html = await descargarHtml(url);
        if (!dryRun) {
          await guardarTexto(path, url, "completado", html, null);
        }
        completados++;
        console.log(`  ✓ ${path} (${(html.length / 1024).toFixed(1)} KB) [${completados + errores}/${pendientes.length}]`);
      } catch (err) {
        errores++;
        const msg = err instanceof Error ? err.message : String(err);
        if (!dryRun) {
          await guardarTexto(path, url, "error", null, msg);
        }
        console.log(`  ✗ ${path}: ${msg}`);
      }

      await dormir(PAUSA_ENTRE_REQUESTS_MS);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCIA }, () => worker()));

  const segundos = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n  Completados: ${completados}`);
  console.log(`  Errores:     ${errores}`);
  console.log(`  Tiempo:      ${segundos}s`);

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
}
