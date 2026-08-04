/**
 * normalizar.ts
 * ──────────────────────────────────────────────────────────
 * Etapa de normalización: a partir de las tablas raw
 * (raw_parlamento_leyes_promulgadas + raw_impo_textos_leyes)
 * genera las tablas tratadas para el buscador:
 *
 *   - leyes           una fila por ley, con metadata + texto plano
 *   - leyes_articulos una fila por artículo (unidad de búsqueda)
 *
 * El campo `acceso` clasifica cada ley:
 *   'completo'   se parseó el HTML de IMPO y se extrajo el texto
 *   'sin_acceso' IMPO devolvió "Acceso no válido" (ley aún no
 *                liberada al público) — se reintenta marcando la
 *                fila raw como error para que --textos la rebaje
 *   'sin_texto'  no hay HTML en raw (pre-1985 o aún no scrapeado)
 *
 * Idempotente: upsert por fuente_id; los artículos se borran y
 * reinsertan dentro de una transacción por ley. Por defecto solo
 * procesa leyes nuevas o cuyo HTML es más nuevo que la última
 * normalización; --full fuerza reprocesar todo; --solo-vacios acota a
 * las normas con algún artículo "(*)" pendiente.
 *
 * Artículos "(*)" (derogados/sustituidos en el texto actualizado): si
 * el parser encontró un link a documento original (`linkOriginal`) y
 * ese documento ya está bajado en raw_impo_textos_originales
 * (--textos-originales), se reemplaza el "(*)" por el texto real y se
 * marca `leyes_articulos.origen_texto = 'original'`; si no, se deja el
 * "(*)" tal cual (self-healing: la próxima corrida lo rellena).
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "./db";
import { parsearHtmlImpo, extraerArticuloOriginal, parsearAnexoReglamento, resolverArticulosDeAnexo, fechaPayload, esArticuloCodigoSinInlinear, desambiguarNumero, type LeyParseada, type ArticuloParseado } from "./normalizar-core";

interface FilaPendiente {
  fuente_id: string;
  payload: {
    Titulo?: string;
    Fecha?: string;
    Numero_de_Ley?: string;
    _fuente?: "impo-decreto" | "impo-constitucion" | "impo-codigo";
    anio_decreto?: number;
  };
  html: string | null;
}

interface NormalizarOpts {
  dryRun: boolean;
  limite?: number;
  full?: boolean;
  soloVacios?: boolean;
}

const RE_SOLO_ASTERISCO = /^\s*\(\*\)\s*$/;

/**
 * Separa un href de nota TEXTO ORIGINAL (ej. "/bases/leyes-originales/8569-1929/1")
 * en el path del documento ("/bases/leyes-originales/8569-1929") y el ancla del
 * artículo dentro de ese documento ("1").
 */
function separarPathYAncla(href: string): { path: string; ancla: string } | null {
  const i = href.lastIndexOf("/");
  if (i <= 0) return null;
  return { path: href.slice(0, i), ancla: href.slice(i + 1) };
}

/**
 * Descarta el #fragmento de un href de nota "TEXTO ORIGINAL" (ej.
 * "/bases/decretos-reglamento/929-1988#28" -> ".../929-1988"). El SQL de
 * textos-originales.ts guarda el path SIN fragmento (regex `[^"#]+`), así
 * que buscar con "#28" incluido da 0 filas y la norma queda sin rellenar
 * EN SILENCIO (caso real: /bases/decretos-reglamento/929-1988#28).
 */
export function quitarFragmento(href: string): string {
  return href.split("#")[0];
}

/**
 * Busca (y cachea por corrida, una query por path) el HTML de un documento
 * original ya bajado por --textos-originales. Devuelve null si todavía no
 * está 'completado' — self-healing, se rellena en una corrida futura.
 */
async function buscarHtmlOriginal(path: string, cacheHtml: Map<string, string | null>): Promise<string | null> {
  if (!cacheHtml.has(path)) {
    const r = await pool.query<{ html: string }>(
      `SELECT html FROM raw_impo_textos_originales WHERE path = $1 AND estado = 'completado'`,
      [path]
    );
    cacheHtml.set(path, r.rows[0]?.html ?? null);
  }
  return cacheHtml.get(path) ?? null;
}

/**
 * Para los artículos "(*)" con linkOriginal, busca el HTML del documento
 * original y reemplaza el texto. Dos casos, distinguidos por
 * `tipoLinkOriginal` (ver extraerLinkOriginal en normalizar-core.ts):
 *   - "original": el link apunta a un artículo puntual dentro de un
 *     documento original (ancla /N) — se extrae solo ese artículo
 *     (extraerArticuloOriginal), 1:1 con el artículo "(*)" de origen.
 *   - "reglamento": el link apunta a un anexo-reglamento completo (sin
 *     ancla de artículo) — IMPO publicó el articulado entero aparte, así
 *     que el ÚNICO artículo "(*)" del decreto se reemplaza por TODOS los
 *     artículos parseados del anexo (parsearAnexoReglamento).
 * Self-healing: si el documento todavía no se bajó o la extracción falla,
 * deja el "(*)" tal cual — la próxima corrida de --textos-originales +
 * --normalizar lo rellena. `ordinal` se renumera secuencialmente al final
 * para que quede consistente con la posible expansión de artículos.
 */
export async function rellenarTextosOriginales(
  articulos: ArticuloParseado[],
  cacheHtml: Map<string, string | null>,
  buscarHtml: (path: string, cache: Map<string, string | null>) => Promise<string | null> = buscarHtmlOriginal
): Promise<Array<ArticuloParseado & { origenTexto: "actualizado" | "original" }>> {
  const resultado: Array<ArticuloParseado & { origenTexto: "actualizado" | "original" }> = [];

  for (const art of articulos) {
    if (!RE_SOLO_ASTERISCO.test(art.texto) || !art.linkOriginal) {
      resultado.push({ ...art, origenTexto: "actualizado" });
      continue;
    }

    // Los códigos consolidados se puentean como NORMA PROPIA (ver
    // puentearCodigosPendientes / tipo_norma='codigo'), no se inlinean en
    // la ley aprobatoria: el artículo "(*)" queda tal cual.
    if (esArticuloCodigoSinInlinear(art)) {
      resultado.push({ ...art, origenTexto: "actualizado" });
      continue;
    }

    if (art.tipoLinkOriginal === "reglamento") {
      const html = await buscarHtml(quitarFragmento(art.linkOriginal), cacheHtml);
      // Los anexos vienen en DOS formatos distintos:
      //   - Ficha estándar de IMPO (<a name=N><h4>Artículo N</h4><pre>): es el
      //     caso de los códigos (codigo-ninez-adolescencia, codigo-aduanero, …).
      //     parsearHtmlImpo ya lo resuelve.
      //   - Texto plano con jerarquía TITULO/CAPITULO y artículos que reinician
      //     su numeración (decretos-reglamento, ej. 406/988): parsearAnexoReglamento.
      // Se prueba primero el formato ficha porque es el más estructurado y su
      // parser es el más probado; si no encuentra artículos, se cae al plano.
      const anexo = html
        ? (() => {
            const ficha = parsearHtmlImpo(html);
            if (ficha.articulos.length > 0) return ficha.articulos;
            return parsearAnexoReglamento(html).articulos;
          })()
        : [];
      if (anexo.length > 0) {
        for (const a of anexo) resultado.push({ ...a, origenTexto: "original" });
      } else {
        resultado.push({ ...art, origenTexto: "actualizado" });
      }
      continue;
    }

    const partes = separarPathYAncla(quitarFragmento(art.linkOriginal));
    if (!partes) {
      resultado.push({ ...art, origenTexto: "actualizado" });
      continue;
    }

    const html = await buscarHtml(partes.path, cacheHtml);
    const original = html ? extraerArticuloOriginal(html, partes.ancla) : null;
    if (original) {
      resultado.push({ ...art, texto: original.texto, origenTexto: "original" });
      // Mismo caso del anexo tragado que en parsearHtmlImpo (ver ley 15684),
      // pero llegado por el camino "original": el <pre> del anexo, sin su
      // propio <h4>, quedó pegado al artículo puntual referenciado por el
      // link. No hay caso "codigo" acá: esos artículos ya se filtraron
      // arriba (esArticuloCodigoSinInlinear) antes de llegar a este branch.
      if (original.anexoTexto) {
        // Mismo criterio que en parsearHtmlImpo: sembrar con los números ya
        // presentes en `resultado` para que un segundo o tercer anexo de la
        // misma norma no colisione con los anteriores (ver desambiguarNumero).
        const usados = new Set(resultado.map(a => a.numero));
        for (const derivado of resolverArticulosDeAnexo(original.anexoTexto)) {
          resultado.push({ ...derivado, numero: desambiguarNumero(derivado.numero, usados), origenTexto: "original" });
        }
      }
    } else {
      resultado.push({ ...art, origenTexto: "actualizado" });
    }
  }

  return resultado.map((a, i) => ({ ...a, ordinal: i + 1 }));
}

/**
 * Puentea los decretos ya scrapeados (raw_impo_decretos, estado='completado')
 * a raw_parlamento_leyes_promulgadas + raw_impo_textos_leyes, con el mismo
 * fuente_id (impo-decreto-<numero>-<año>), para que el resto de esta función
 * los procese sin cambios (parsearHtmlImpo funciona igual sobre la ficha de
 * un decreto). El payload marca _fuente: 'impo-decreto' y anio_decreto para
 * que normalizar() los clasifique como tipo_norma='decreto'.
 */
async function puentearDecretosPendientes(dryRun: boolean): Promise<number> {
  const pendientes = await pool.query<{ fuente_id: string; numero: number; anio: number; url: string; html: string }>(
    `
    SELECT d.fuente_id, d.numero, d.anio, d.url, d.html
    FROM raw_impo_decretos d
    LEFT JOIN raw_parlamento_leyes_promulgadas p ON p.fuente_id = d.fuente_id
    WHERE d.estado = 'completado' AND d.html IS NOT NULL AND p.fuente_id IS NULL
    `
  );

  if (dryRun || pendientes.rows.length === 0) return pendientes.rows.length;

  for (const d of pendientes.rows) {
    await pool.query(
      `
      INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, año_consultado, payload)
      VALUES ($1, $2, $3)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [d.fuente_id, d.anio, JSON.stringify({ Numero_de_Ley: String(d.numero), _fuente: "impo-decreto", anio_decreto: d.anio })]
    );
    await pool.query(
      `
      INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html, error_msg)
      VALUES ($1, $2, 'completado', $3, NULL)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [d.fuente_id, d.url, d.html]
    );
  }

  return pendientes.rows.length;
}

/**
 * Puentea la Constitución ya scrapeada (raw_impo_constitucion, estado=
 * 'completado') a raw_parlamento_leyes_promulgadas + raw_impo_textos_leyes,
 * mismo mecanismo que puentearDecretosPendientes: es un único documento,
 * pero su HTML tiene la misma estructura plana que una ficha de ley
 * (<a name="N"><h4>Artículo N</h4><pre>texto</pre>), así que parsearHtmlImpo
 * lo procesa sin cambios. El payload marca _fuente: 'impo-constitucion' para
 * que normalizar() la clasifique como tipo_norma='constitucion'. No tiene
 * <h2> de título ni "Promulgación" (usa <h1> y "Fecha de Publicación"), así
 * que Titulo/Fecha se completan acá como fallback de lo que el parser no
 * encuentra (ver uso de fila.payload.Titulo/Fecha en normalizar()).
 */
async function puentearConstitucionPendiente(dryRun: boolean): Promise<number> {
  const pendientes = await pool.query<{ fuente_id: string; url: string; html: string }>(
    `
    SELECT c.fuente_id, c.url, c.html
    FROM raw_impo_constitucion c
    LEFT JOIN raw_parlamento_leyes_promulgadas p ON p.fuente_id = c.fuente_id
    WHERE c.estado = 'completado' AND c.html IS NOT NULL AND p.fuente_id IS NULL
    `
  );

  if (dryRun || pendientes.rows.length === 0) return pendientes.rows.length;

  for (const c of pendientes.rows) {
    await pool.query(
      `
      INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, año_consultado, payload)
      VALUES ($1, $2, $3)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [
        c.fuente_id,
        1967,
        JSON.stringify({
          Titulo: "Constitución de la República Oriental del Uruguay",
          Fecha: "1967-02-02",
          _fuente: "impo-constitucion",
        }),
      ]
    );
    await pool.query(
      `
      INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html, error_msg)
      VALUES ($1, $2, 'completado', $3, NULL)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [c.fuente_id, c.url, c.html]
    );
  }

  return pendientes.rows.length;
}

/**
 * Puentea los códigos consolidados ya bajados por --textos-originales
 * (raw_impo_textos_originales, estado='completado', path de una base
 * "*codigo*") a raw_parlamento_leyes_promulgadas + raw_impo_textos_leyes,
 * mismo mecanismo que puentearConstitucionPendiente: son documentos con la
 * misma estructura plana de ficha de IMPO, así que parsearHtmlImpo los
 * procesa sin cambios. Decisión de arquitectura: cada código es una NORMA
 * PROPIA (tipo_norma='codigo', ver normalizar()) — no se inlinea en la ley
 * aprobatoria (ver rellenarTextosOriginales, rama "codigo").
 *
 * fuente_id: "impo-codigo-<slug>", donde <slug> es el primer segmento de
 * path después de /bases/ (ej. "/bases/codigo-civil/16603-1994" -> slug
 * "codigo-civil" -> fuente_id "impo-codigo-codigo-civil"). Determinístico
 * y estable entre corridas.
 *
 * año_consultado se extrae del propio path (el año que sigue al número,
 * ej. "16603-1994" -> 1994) — no es una ley del Parlamento así que no hay
 * otra fuente para ese dato.
 *
 * El título sale del paréntesis que IMPO pone después del ancla "Texto del
 * Código" en la nota de la ley aprobatoria (ej. "Texto del Código</a>
 * (Código General del Proceso)."), buscado en el html de
 * raw_impo_textos_leyes que referencia este path. Si ninguna ley referencia
 * el path con ese patrón (caso del Código de Comercio, verificado
 * empíricamente), se cae a un fallback derivado del slug.
 */
async function puentearCodigosPendientes(dryRun: boolean): Promise<number> {
  const pendientes = await pool.query<{ path: string; url: string; html: string; slug: string; fuente_id: string; anio: number | null }>(
    `
    WITH codigos AS (
      SELECT o.path, o.url, o.html,
        regexp_replace(o.path, '^/bases/([a-z0-9-]+)/.*$', '\\1') AS slug,
        NULLIF(regexp_replace(o.path, '^.*-(\\d{4})$', '\\1'), o.path)::int AS anio
      FROM raw_impo_textos_originales o
      WHERE o.estado = 'completado' AND o.html IS NOT NULL
        AND o.path ~ '/bases/[a-z0-9-]*codigo[a-z0-9-]*/'
    )
    SELECT c.path, c.url, c.html, c.slug, c.anio, ('impo-codigo-' || c.slug) AS fuente_id
    FROM codigos c
    LEFT JOIN raw_parlamento_leyes_promulgadas p ON p.fuente_id = ('impo-codigo-' || c.slug)
    WHERE p.fuente_id IS NULL
    `
  );

  if (dryRun || pendientes.rows.length === 0) return pendientes.rows.length;

  for (const c of pendientes.rows) {
    // Busca, entre las leyes cuyo html menciona este path, la nota con el
    // paréntesis "Texto del Código</a> (Nombre)." — no se recorta ni
    // normaliza el nombre (ej. "Código Rural actualizado" queda tal cual).
    let titulo: string | null = null;
    const refs = await pool.query<{ html: string }>(
      `SELECT html FROM raw_impo_textos_leyes WHERE html LIKE '%' || $1 || '%Texto del C%'`,
      [c.path]
    );
    const reHref = new RegExp(
      `href="${c.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>\\s*Texto del C[^<]*<\\/a>\\s*\\(([^)]+)\\)`
    );
    for (const r of refs.rows) {
      const m = reHref.exec(r.html);
      if (m) { titulo = m[1].trim(); break; }
    }
    if (!titulo) {
      // Fallback: sin nota con paréntesis (caso del Código de Comercio),
      // se deriva del slug capitalizando ("codigo-comercio" -> "Código de
      // Comercio"). No generaliza a slugs con más de dos palabras, pero
      // hoy es el único caso real.
      const partes = c.slug.split("-");
      const resto = partes.slice(1).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(" de ");
      titulo = `Código de ${resto}`;
    }

    await pool.query(
      `
      INSERT INTO raw_parlamento_leyes_promulgadas (fuente_id, año_consultado, payload)
      VALUES ($1, $2, $3)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [c.fuente_id, c.anio ?? 0, JSON.stringify({ Titulo: titulo, _fuente: "impo-codigo" })]
    );
    await pool.query(
      `
      INSERT INTO raw_impo_textos_leyes (fuente_id, url, estado, html, error_msg)
      VALUES ($1, $2, 'completado', $3, NULL)
      ON CONFLICT (fuente_id) DO NOTHING
      `,
      [c.fuente_id, c.url, c.html]
    );
  }

  return pendientes.rows.length;
}

export async function normalizar(opts: NormalizarOpts): Promise<void> {
  const { dryRun, limite, full, soloVacios } = opts;

  const puenteados = await puentearDecretosPendientes(dryRun);
  if (puenteados > 0) {
    console.log(`  Decretos puenteados al pipeline: ${puenteados}${dryRun ? " (dry-run, no se escribió)" : ""}`);
  }
  const constPuenteada = await puentearConstitucionPendiente(dryRun);
  if (constPuenteada > 0) {
    console.log(`  Constitución puenteada al pipeline: ${constPuenteada}${dryRun ? " (dry-run, no se escribió)" : ""}`);
  }
  const codigosPuenteados = await puentearCodigosPendientes(dryRun);
  if (codigosPuenteados > 0) {
    console.log(`  Códigos puenteados al pipeline: ${codigosPuenteados}${dryRun ? " (dry-run, no se escribió)" : ""}`);
  }

  console.log("━".repeat(64));
  console.log("  Normalización - tabla leyes + leyes_articulos");
  console.log("━".repeat(64));
  console.log(
    `  Modo: ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}` +
    `${full ? " (FULL: reprocesa todo)" : ""}${soloVacios ? " (SOLO-VACIOS: solo normas con artículos '(*)')" : ""}`
  );

  // Pendientes: leyes nuevas o cuyo raw cambió después de la última normalización.
  // --solo-vacios selecciona las normas con al menos un artículo "(*)" pendiente de
  // rellenar con su texto original, SIN la condición incremental por fechas (esas
  // normas ya fueron normalizadas, así que su fecha_normalizacion es más nueva que
  // el raw y el filtro incremental las dejaría afuera). Acota el reproceso a las
  // afectadas para no re-normalizar todo el corpus en prod (el DELETE+INSERT de
  // artículos anula sus embeddings).
  const res = await pool.query<FilaPendiente>(
    `
    SELECT p.fuente_id, p.payload, t.html
    FROM raw_parlamento_leyes_promulgadas p
    LEFT JOIN raw_impo_textos_leyes t
      ON t.fuente_id = p.fuente_id AND t.estado = 'completado'
    LEFT JOIN leyes l ON l.fuente_id = p.fuente_id
    ${soloVacios ? `
    WHERE EXISTS (
      SELECT 1 FROM leyes_articulos a
      WHERE a.fuente_id = p.fuente_id AND a.texto ~ '^\\s*\\(\\*\\)\\s*$'
    )
    ` : `
    WHERE ${full ? "TRUE" : `
      l.fuente_id IS NULL
      OR l.fecha_normalizacion < GREATEST(p.fecha_scraping, COALESCE(t.fecha_scraping, p.fecha_scraping))
      OR (l.acceso <> 'completo' AND t.html IS NOT NULL)
    `}
    `}
    ORDER BY p.fuente_id
    ${limite ? `LIMIT ${Math.floor(limite)}` : ""}
    `
  );

  console.log(`  Pendientes: ${res.rows.length}`);
  console.log("━".repeat(64));

  let completas = 0, sinAcceso = 0, sinTexto = 0, errores = 0;
  // Cache de HTML de documentos originales por corrida (path -> html | null),
  // para no repetir la query cuando varios artículos/normas apuntan al mismo
  // documento.
  const cacheHtmlOriginales = new Map<string, string | null>();

  for (const fila of res.rows) {
    const numeroLey = parseInt(String(fila.payload.Numero_de_Ley), 10);
    const esDecreto = fila.payload._fuente === "impo-decreto";
    const esConstitucion = fila.payload._fuente === "impo-constitucion";
    const esCodigo = fila.payload._fuente === "impo-codigo";
    // numero_ley queda NULL para la Constitución y para los códigos (no son
    // un identificador "ley N"): el payload puenteado no trae
    // Numero_de_Ley, así que Number.isFinite(numeroLey) ya da false más
    // abajo — se deja explícito acá para que el pre-parser de "ley N" y los
    // listados nunca los devuelvan como "ley 0".
    const tipoNorma = esConstitucion ? "constitucion" : esCodigo ? "codigo" : esDecreto ? "decreto" : "ley";
    const anioNorma = esDecreto ? fila.payload.anio_decreto ?? null : null;

    let parsed: LeyParseada | null = null;
    let acceso: "completo" | "sin_acceso" | "sin_texto" = "sin_texto";

    if (fila.html) {
      try {
        parsed = parsearHtmlImpo(fila.html);
        acceso = parsed.sinAcceso ? "sin_acceso" : "completo";
      } catch (err) {
        errores++;
        console.log(`  ✗ ${fila.fuente_id}: error parseando: ${err instanceof Error ? err.message : err}`);
        continue;
      }
    }

    // Para los códigos el payload MANDA sobre el <h2> del documento: IMPO
    // titula la base del código con su ley aprobatoria ("APROBADO POR LEY
    // Nº 16.603"), no con su nombre. El payload trae el nombre real, tomado
    // del paréntesis de la nota ("Código Civil") — ver puentearCodigosPendientes.
    // (La Constitución no necesita esto: su página no tiene <h2>, así que el
    // orden normal ya cae al payload.)
    const titulo = esCodigo
      ? fila.payload.Titulo ?? parsed?.titulo ?? null
      : parsed?.titulo ?? fila.payload.Titulo ?? null;
    const fechaProm = parsed?.fechaPromulgacion ?? fechaPayload(fila.payload.Fecha);

    if (acceso === "completo") completas++;
    else if (acceso === "sin_acceso") sinAcceso++;
    else sinTexto++;

    if (dryRun) {
      console.log(`  · ${fila.fuente_id} [${acceso}] ${parsed?.articulos.length ?? 0} artículos — ${titulo?.slice(0, 60)}`);
      continue;
    }

    // Rellena los artículos "(*)" con su texto original cuando el documento
    // ya está bajado en raw_impo_textos_originales; self-healing si no.
    const articulosFinales = await rellenarTextosOriginales(parsed?.articulos ?? [], cacheHtmlOriginales);
    // texto_completo se rearma desde los artículos ya rellenados (parsearHtmlImpo
    // lo arma antes de este reemplazo, así que hay que reconstruirlo acá).
    const textoCompletoFinal = articulosFinales.length
      ? articulosFinales.map(a => `Artículo ${a.numero}\n${a.texto}`).join("\n\n")
      : (parsed?.textoCompleto ?? null);

    const cliente = await pool.connect();
    try {
      await cliente.query("BEGIN");
      await cliente.query(
        `
        INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion,
                           fecha_publicacion, firmantes, texto_completo, acceso,
                           tipo_norma, anio_norma, vigencia, derogada_por)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (fuente_id) DO UPDATE SET
          numero_ley = EXCLUDED.numero_ley,
          titulo = EXCLUDED.titulo,
          fecha_promulgacion = EXCLUDED.fecha_promulgacion,
          fecha_publicacion = EXCLUDED.fecha_publicacion,
          firmantes = EXCLUDED.firmantes,
          texto_completo = EXCLUDED.texto_completo,
          acceso = EXCLUDED.acceso,
          tipo_norma = EXCLUDED.tipo_norma,
          anio_norma = EXCLUDED.anio_norma,
          vigencia = EXCLUDED.vigencia,
          derogada_por = EXCLUDED.derogada_por,
          fecha_normalizacion = NOW()
        `,
        [
          fila.fuente_id,
          Number.isFinite(numeroLey) ? numeroLey : null,
          titulo,
          fechaProm,
          parsed?.fechaPublicacion ?? null,
          parsed?.firmantes ?? null,
          textoCompletoFinal,
          acceso,
          tipoNorma,
          anioNorma,
          parsed?.vigencia ?? "vigente",
          parsed?.derogadaPor ?? null,
        ]
      );

      // Snapshot de embeddings previos (por numero+texto) para no perderlos
      // en el DELETE+INSERT de abajo: un artículo cuyo (numero, texto) no
      // cambió recupera su embedding ya calculado; uno nuevo o modificado
      // queda sin embedding hasta el próximo --embeddings (esperado).
      await cliente.query(
        `
        CREATE TEMP TABLE emb_prev ON COMMIT DROP AS
          SELECT numero, texto, embedding FROM leyes_articulos
          WHERE fuente_id = $1 AND embedding IS NOT NULL
        `,
        [fila.fuente_id]
      );

      await cliente.query("DELETE FROM leyes_articulos WHERE fuente_id = $1", [fila.fuente_id]);
      for (const art of articulosFinales) {
        await cliente.query(
          `INSERT INTO leyes_articulos (fuente_id, ordinal, numero, texto, notas, origen_texto)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [fila.fuente_id, art.ordinal, art.numero, art.texto, art.notas, art.origenTexto]
        );
      }

      await cliente.query(
        `
        UPDATE leyes_articulos a SET embedding = p.embedding
        FROM emb_prev p
        WHERE a.fuente_id = $1 AND a.numero = p.numero AND a.texto = p.texto
        `,
        [fila.fuente_id]
      );
      await cliente.query("COMMIT");
    } catch (err) {
      await cliente.query("ROLLBACK");
      errores++;
      console.log(`  ✗ ${fila.fuente_id}: ${err instanceof Error ? err.message : err}`);
    } finally {
      cliente.release();
    }
  }

  console.log(`\n  Completas:   ${completas}`);
  console.log(`  Sin acceso:  ${sinAcceso} (IMPO aún no las libera; se reintentan)`);
  console.log(`  Sin texto:   ${sinTexto}`);
  console.log(`  Errores:     ${errores}`);

  // Las "sin acceso" tienen un HTML raw inútil: lo marcamos error para
  // que --textos las vuelva a bajar en la próxima corrida.
  if (!dryRun && sinAcceso > 0) {
    await pool.query(
      `
      UPDATE raw_impo_textos_leyes t SET estado = 'error',
        error_msg = 'Acceso no válido (detectado en normalización)'
      FROM leyes l
      WHERE l.fuente_id = t.fuente_id AND l.acceso = 'sin_acceso' AND t.estado = 'completado'
      `
    );
  }

  // Refresca el vocabulario del corpus (palabras sin tildes) usado por
  // la corrección de typos con pg_trgm en el buscador. Incremental: solo
  // analiza las leyes tocadas en esta corrida (ON CONFLICT evita duplicados).
  if (!dryRun && res.rows.length > 0) {
    const t0v = Date.now();
    const vocabRes = await pool.query(
      `
      INSERT INTO busqueda_vocabulario (palabra)
      SELECT DISTINCT w FROM (
        SELECT regexp_split_to_table(
                 lower(unaccent(coalesce(titulo, '') || ' ' || coalesce(texto_completo, ''))),
                 '[^a-z0-9]+'
               ) AS w
        FROM leyes
        WHERE fuente_id = ANY($1)
      ) s
      WHERE length(w) BETWEEN 4 AND 30 AND w !~ '^[0-9]+$'
      ON CONFLICT DO NOTHING
      `,
      [res.rows.map(f => f.fuente_id)]
    );
    console.log(`  Vocabulario: +${vocabRes.rowCount} palabras nuevas (${((Date.now() - t0v) / 1000).toFixed(1)}s)`);
  }

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
  }
}
