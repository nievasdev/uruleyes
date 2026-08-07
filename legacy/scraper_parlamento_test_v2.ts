/**
 * scraper_parlamento_test_v2.ts
 * ──────────────────────────────────────────────────────────
 * Segunda iteración del test del dataset de Leyes Promulgadas
 * del Parlamento uruguayo.
 *
 * Cambios respecto a v1 (basados en los hallazgos del primer run):
 *
 *  1. FIX del campo Asunto: el endpoint JSON entrega ese campo
 *     envuelto en HTML (<a href="...">N</a>), no como número
 *     pelado. Agregamos extracción con regex.
 *
 *  2. FIX de tipos: confirmado que TODOS los campos vienen como
 *     string en el JSON real (no como number como yo asumí).
 *     Mantenemos el código defensivo igual, pero ahora sabemos
 *     cuál rama es la que se ejecuta de verdad.
 *
 *  3. NUEVO: cinco pruebas con rangos de distinta amplitud
 *     para descubrir si hay paginación, page size implícito,
 *     o algún límite no documentado en el endpoint.
 *
 * Cómo correrlo:
 *  $ npx tsx scraper_parlamento_test_v2.ts
 *
 * El output va a mostrar, para cada uno de los cinco rangos,
 * cuántas filas devolvió y cuáles son las fechas extremas. Con
 * eso podemos inferir si el endpoint está truncando o no.
 * ──────────────────────────────────────────────────────────
 */

// ─── Tipos ────────────────────────────────────────────────

interface LeyPromulgadaRaw {
  Fecha?: unknown;
  Numero_de_Ley?: unknown;
  Texto_Original?: unknown;
  Texto_Actualizado?: unknown;
  Titulo?: unknown;
  Asunto?: unknown;
  Leyes_Referenciadas?: unknown;
  Leyes_que_referencia?: unknown;
}

interface LeyPromulgadaNormalizada {
  fuente: "parlamento";
  fuente_id: string;
  tipo: "ley";
  numero: number;
  titulo: string;
  fecha_publicacion: Date;
  url_texto_original: string;
  url_texto_actualizado: string | null;
  asunto_id: number | null;
  url_asunto: string | null;
  referenciada_por_n: number;
  referencia_a_n: number;
}

// ─── Config ───────────────────────────────────────────────

const ENDPOINT = "https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json";

const USER_AGENT =
  "UruleyesBot/0.1 (+https://uruleyes.uy; contacto@uruleyes.uy) scraper-test-v2";

// ─── Utilidades ───────────────────────────────────────────

function esString(v: unknown): v is string {
  return typeof v === "string";
}

function esNumero(v: unknown): v is number {
  return typeof v === "number" && !Number.isNaN(v);
}

/**
 * Extrae el ID de asunto desde el campo HTML.
 *
 * El formato observado en el endpoint es:
 *   "<a href="http://parlamento.gub.uy/documentosyleyes/ficha-asunto/166897/ficha_completa">166897</a>"
 *
 * Capturamos los dígitos que aparecen entre el último ">" y el
 * siguiente "<", que es donde el número está renderizado como
 * texto del link. Esto es más robusto que intentar parsear el
 * href, porque si cambia la URL del Parlamento el regex sigue
 * funcionando.
 *
 * Devuelve { id, url } o null si no pudo extraer nada.
 */
function extraerAsunto(html: string): { id: number; url: string } | null {
  // Capturamos el número que aparece como texto del link.
  const matchTexto = html.match(/>(\d+)</);
  if (!matchTexto) return null;

  const id = parseInt(matchTexto[1], 10);
  if (Number.isNaN(id)) return null;

  // También capturamos el href, por si queremos usarlo después.
  // Si no lo encontramos, reconstruimos la URL canónica.
  const matchHref = html.match(/href=["']([^"']+)["']/);
  const url = matchHref
    ? matchHref[1]
    : `https://parlamento.gub.uy/documentosyleyes/ficha-asunto/${id}/ficha_completa`;

  return { id, url };
}

function normalizar(fila: LeyPromulgadaRaw): LeyPromulgadaNormalizada | null {
  // Número de ley
  let numero: number;
  if (esNumero(fila.Numero_de_Ley)) {
    numero = fila.Numero_de_Ley;
  } else if (esString(fila.Numero_de_Ley)) {
    numero = parseInt(fila.Numero_de_Ley, 10);
  } else {
    return null;
  }
  if (Number.isNaN(numero)) return null;

  // Título
  if (!esString(fila.Titulo) || fila.Titulo.trim().length === 0) return null;

  // Fecha (mismo manejo de dos formatos que en v1)
  let fecha: Date | null = null;
  if (esString(fila.Fecha)) {
    const f1 = new Date(fila.Fecha);
    if (!Number.isNaN(f1.getTime())) {
      fecha = f1;
    } else {
      const match = fila.Fecha.match(/^(\d{2})-(\d{2})-(\d{4})/);
      if (match) {
        const [, dd, mm, yyyy] = match;
        fecha = new Date(`${yyyy}-${mm}-${dd}`);
      }
    }
  }
  if (!fecha || Number.isNaN(fecha.getTime())) return null;

  // URLs
  const urlOriginal = esString(fila.Texto_Original) ? fila.Texto_Original : "";
  if (!urlOriginal) return null;

  const urlActualizado =
    esString(fila.Texto_Actualizado) && fila.Texto_Actualizado.trim().length > 0
      ? fila.Texto_Actualizado
      : null;

  // FIX: el campo Asunto viene como HTML, no como número.
  let asuntoId: number | null = null;
  let urlAsunto: string | null = null;
  if (esString(fila.Asunto)) {
    const extraido = extraerAsunto(fila.Asunto);
    if (extraido) {
      asuntoId = extraido.id;
      urlAsunto = extraido.url;
    }
  } else if (esNumero(fila.Asunto)) {
    // Por si en el futuro cambian el formato y mandan el número pelado.
    asuntoId = fila.Asunto;
    urlAsunto = `https://parlamento.gub.uy/documentosyleyes/ficha-asunto/${fila.Asunto}/ficha_completa`;
  }

  // Contadores de referencias
  const refPor = esNumero(fila.Leyes_Referenciadas)
    ? fila.Leyes_Referenciadas
    : esString(fila.Leyes_Referenciadas)
      ? parseInt(fila.Leyes_Referenciadas, 10) || 0
      : 0;

  const refA = esNumero(fila.Leyes_que_referencia)
    ? fila.Leyes_que_referencia
    : esString(fila.Leyes_que_referencia)
      ? parseInt(fila.Leyes_que_referencia, 10) || 0
      : 0;

  return {
    fuente: "parlamento",
    fuente_id: `parlamento-ley-${numero}`,
    tipo: "ley",
    numero,
    titulo: fila.Titulo.trim(),
    fecha_publicacion: fecha,
    url_texto_original: urlOriginal,
    url_texto_actualizado: urlActualizado,
    asunto_id: asuntoId,
    url_asunto: urlAsunto,
    referenciada_por_n: refPor,
    referencia_a_n: refA,
  };
}

async function fetchConTimeout(url: string, timeoutMs = 30_000): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Hace UNA prueba de fetch sobre un rango de fechas y devuelve
 * un resumen con métricas: cuántas filas vinieron, fechas
 * extremas, números de ley extremos, etc.
 *
 * Es lo que vamos a llamar cinco veces con rangos crecientes.
 */
async function probarRango(label: string, desde: string, hasta: string) {
  const url = `${ENDPOINT}?Fechadesde=${desde}&Fechahasta=${hasta}`;

  console.log(`\n┌─ ${label}`);
  console.log(`│  Rango: ${desde} → ${hasta}`);
  console.log(`│  URL:   ${url}`);

  const t0 = Date.now();
  let res: Response;
  try {
    res = await fetchConTimeout(url);
  } catch (err) {
    console.log(`│  ❌ Error de red: ${err}`);
    console.log(`└─`);
    return;
  }
  const ms = Date.now() - t0;

  console.log(`│  Status: ${res.status} ${res.statusText}  (${ms}ms)`);

  if (!res.ok) {
    console.log(`└─ ❌ Respuesta no-OK`);
    return;
  }

  const raw = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.log(`│  ❌ Body no es JSON válido`);
    console.log(`└─`);
    return;
  }

  let filas: LeyPromulgadaRaw[];
  if (Array.isArray(parsed)) {
    filas = parsed as LeyPromulgadaRaw[];
  } else if (
    typeof parsed === "object" &&
    parsed !== null &&
    "data" in parsed &&
    Array.isArray((parsed as { data: unknown }).data)
  ) {
    filas = (parsed as { data: LeyPromulgadaRaw[] }).data;
  } else {
    console.log(`│  ❌ Shape inesperado`);
    console.log(`└─`);
    return;
  }

  // Normalizamos para poder comparar fechas y números correctamente.
  const normalizadas = filas.map(normalizar).filter((x): x is LeyPromulgadaNormalizada => x !== null);

  if (normalizadas.length === 0) {
    console.log(`│  Filas recibidas: 0`);
    console.log(`└─`);
    return;
  }

  // Ordenamos por fecha para sacar extremos
  const ordenadas = [...normalizadas].sort(
    (a, b) => a.fecha_publicacion.getTime() - b.fecha_publicacion.getTime()
  );
  const fechaMin = ordenadas[0].fecha_publicacion.toISOString().slice(0, 10);
  const fechaMax = ordenadas[ordenadas.length - 1].fecha_publicacion.toISOString().slice(0, 10);

  const numeros = normalizadas.map(l => l.numero);
  const numMin = Math.min(...numeros);
  const numMax = Math.max(...numeros);

  const conAsunto = normalizadas.filter(l => l.asunto_id !== null).length;
  const sinActualizado = normalizadas.filter(l => l.url_texto_actualizado === null).length;

  console.log(`│  Filas recibidas:    ${filas.length}`);
  console.log(`│  Filas normalizadas: ${normalizadas.length}`);
  console.log(`│  Rango fechas real:  ${fechaMin} → ${fechaMax}`);
  console.log(`│  Rango leyes:        ${numMin} → ${numMax}`);
  console.log(`│  Con asunto OK:      ${conAsunto}/${normalizadas.length}`);
  console.log(`│  Sin versión IMPO:   ${sinActualizado}`);
  console.log(`│  Tamaño body:        ${(raw.length / 1024).toFixed(1)} KB`);
  console.log(`└─`);
}

// ─── Main ─────────────────────────────────────────────────

async function main() {
  console.log("━".repeat(64));
  console.log("  Test v2 - Investigación de paginación y fix del Asunto");
  console.log("  Parlamento Uruguayo - Datos Abiertos");
  console.log("━".repeat(64));

  // ── PRUEBA 1: muestra del fix del Asunto ───────────────
  // Repetimos exactamente la query del v1 para ver que el fix
  // del Asunto funciona y los IDs aparecen cargados.
  console.log("\n[1] FIX DEL CAMPO ASUNTO");
  console.log("    Repetimos la query del test v1 para verificar");
  console.log("    que ahora los IDs de asunto vienen cargados.");
  await probarRango(
    "Octubre-Diciembre 2025 (rango original v1)",
    "2025-10-01",
    "2025-12-31"
  );

  // ── PRUEBA 2: rango de UNA SEMANA ──────────────────────
  // Una semana de diciembre 2025 donde sabemos que hay actividad.
  // Si el endpoint truncara siempre a 30, esta prueba debería
  // mostrar mucho menos (porque una semana tiene menos leyes).
  console.log("\n[2] RANGO CORTO: una semana");
  console.log("    Si vemos <30 filas, confirma que el 30 del v1");
  console.log("    NO era un cap del endpoint sino la cantidad real");
  console.log("    de leyes en ese trimestre.");
  await probarRango(
    "Última semana de diciembre 2025",
    "2025-12-22",
    "2025-12-31"
  );

  // ── PRUEBA 3: rango de UN MES ──────────────────────────
  console.log("\n[3] RANGO MEDIO: un mes");
  await probarRango(
    "Diciembre 2025 completo",
    "2025-12-01",
    "2025-12-31"
  );

  // ── PRUEBA 4: rango de UN SEMESTRE ─────────────────────
  console.log("\n[4] RANGO LARGO: medio año");
  console.log("    Si esto devuelve 30 filas exactas, hay paginación.");
  console.log("    Si devuelve 50, 100 o más, el endpoint es generoso.");
  await probarRango(
    "Segundo semestre 2025",
    "2025-07-01",
    "2025-12-31"
  );

  // ── PRUEBA 5: rango de UN AÑO COMPLETO ─────────────────
  console.log("\n[5] RANGO MUY LARGO: año entero");
  console.log("    Esta es la prueba definitiva. Si el año completo");
  console.log("    devuelve la misma cantidad que el semestre, hay");
  console.log("    paginación obligatoria. Si devuelve el doble,");
  console.log("    podemos bajar años enteros sin paginar.");
  await probarRango(
    "Año 2025 completo",
    "2025-01-01",
    "2025-12-31"
  );

  // ── ANÁLISIS FINAL ─────────────────────────────────────
  console.log("\n" + "━".repeat(64));
  console.log("  CÓMO INTERPRETAR LOS RESULTADOS");
  console.log("━".repeat(64));
  console.log(`
  Comparar las cantidades devueltas de las 5 pruebas:

  ESCENARIO A — sin paginación, endpoint generoso:
    [1] 30   [2] ~5    [3] ~15   [4] ~80   [5] ~150
    Cantidades crecen proporcional al rango. Podemos bajar
    años enteros en una request. Backfill simple.

  ESCENARIO B — page size implícito de 30:
    [1] 30   [2] ~5    [3] ~15   [4] 30    [5] 30
    El endpoint nunca devuelve más de 30 sin importar el
    rango. Hay que iterar con &page=1, &page=2... hasta
    que la respuesta venga con menos de 30 filas (última pág).

  ESCENARIO C — page size mayor pero existe:
    [1] 30   [2] ~5    [3] ~15   [4] 80    [5] 100
    Hay un cap pero es más alto que 30. Hay que detectarlo
    empíricamente y paginar igual que en B.

  ESCENARIO D — sospechoso, requiere investigación:
    [1] 30   [2] 30    [3] 30    [4] 30    [5] 30
    El endpoint siempre devuelve 30 sin importar nada,
    incluyendo rangos donde la respuesta debería ser muy
    distinta. Probablemente hay paginación pero el primer
    \`page\` es 0 y devuelve siempre la primera "ventana".
  `);
}

main().catch(err => {
  console.error("❌ Error fatal:", err);
  process.exit(1);
});
