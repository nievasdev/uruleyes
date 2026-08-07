/**
 * scraper_parlamento_test.ts
 * ──────────────────────────────────────────────────────────
 * Script de prueba mínimo para validar el acceso al dataset
 * "Leyes promulgadas" del Parlamento uruguayo.
 *
 * Objetivo:
 *  1. Verificar que los endpoints oficiales funcionan desde
 *     tu entorno (Mini PC / laptop local).
 *  2. Validar que el schema que documentamos es el que viene
 *     realmente (por si cambió desde el research del 08/04/26).
 *  3. Dejar un esqueleto tipado del que partir para la tarea
 *     E0-11 del plan (scraper batch de Parlamento).
 *
 * Cómo correrlo:
 *  $ npm init -y
 *  $ npm install -D typescript @types/node tsx
 *  $ npx tsx scraper_parlamento_test.ts
 *
 * No requiere API keys ni ninguna config especial.
 * Los datasets del Parlamento son públicos y abiertos.
 * ──────────────────────────────────────────────────────────
 */

// ─── Tipos ────────────────────────────────────────────────
// Modelamos el schema del dataset tal como lo documentamos
// en api_parlamento_hallazgos.txt. Marcamos los campos como
// `unknown` primero y los validamos después, porque nunca
// hay que confiar en el shape de una API externa sin validar.

interface LeyPromulgadaRaw {
  // Los nombres de los campos vienen del CSV/JSON oficial.
  // Vienen en español con guiones bajos, así que los dejamos
  // tal cual y los mapeamos después a nuestro schema interno.
  Fecha?: unknown;
  Numero_de_Ley?: unknown;
  Texto_Original?: unknown;
  Texto_Actualizado?: unknown;
  Titulo?: unknown;
  Asunto?: unknown;
  Leyes_Referenciadas?: unknown;
  Leyes_que_referencia?: unknown;
}

// Este es el shape que queremos después de normalizar.
// Es el que eventualmente va a ir a la tabla `documentos`
// de PostgreSQL, más algunos campos derivados.
interface LeyPromulgadaNormalizada {
  fuente: "parlamento";
  fuente_id: string;           // "parlamento-ley-20469"
  tipo: "ley";
  numero: number;              // 20469
  titulo: string;
  fecha_publicacion: Date;
  url_texto_original: string;  // link a parlamento.gub.uy
  url_texto_actualizado: string | null; // link a IMPO (null para leyes < 1985)
  asunto_id: number | null;    // nro de expediente parlamentario
  referenciada_por_n: number;  // cuántas leyes la referencian
  referencia_a_n: number;      // a cuántas leyes referencia
}

// ─── Config ───────────────────────────────────────────────

const ENDPOINTS = {
  // URL del dataset en formato JSON.
  // Soporta query params Fechadesde, Fechahasta, page, _format.
  jsonLeyes: "https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json",
  csvLeyes: "https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/csv",
};

// User-Agent descriptivo: buena práctica cuando scrapeás
// sitios oficiales. Permite que el equipo del Parlamento
// identifique el tráfico si hay algún problema, y si alguna
// vez nos contactan podemos decirles "sí, soy yo, estoy
// haciendo esto por estas razones".
const USER_AGENT =
  "UruleyesBot/0.1 (+https://uruleyes.uy; contacto@uruleyes.uy) scraper-test";

// ─── Utilidades de validación ─────────────────────────────
// Reglas: nunca confiar en datos externos. Siempre validar
// tipos explícitamente antes de usarlos. Si algo no matchea,
// loggear la fila completa para debug y saltarla (nunca
// romper el batch entero por una fila mala).

function esString(v: unknown): v is string {
  return typeof v === "string";
}

function esNumero(v: unknown): v is number {
  return typeof v === "number" && !Number.isNaN(v);
}

/**
 * Normaliza una fila del dataset al shape interno.
 * Devuelve null si la fila no cumple con los campos mínimos
 * (por ejemplo si le falta el número de ley o el título).
 *
 * Esta función es la que más nos conviene testear a mano
 * durante la Etapa 0: pasar ~20 filas reales y verificar
 * que salen bien normalizadas.
 */
function normalizar(fila: LeyPromulgadaRaw): LeyPromulgadaNormalizada | null {
  // Parsear número de ley. Puede venir como number o string.
  let numero: number;
  if (esNumero(fila.Numero_de_Ley)) {
    numero = fila.Numero_de_Ley;
  } else if (esString(fila.Numero_de_Ley)) {
    numero = parseInt(fila.Numero_de_Ley, 10);
  } else {
    console.warn("[skip] fila sin Numero_de_Ley válido:", fila);
    return null;
  }

  if (Number.isNaN(numero)) {
    console.warn("[skip] Numero_de_Ley no parseable:", fila);
    return null;
  }

  // Validar título. Es el único texto real del dataset, así
  // que si falta es razón suficiente para saltear la fila.
  if (!esString(fila.Titulo) || fila.Titulo.trim().length === 0) {
    console.warn("[skip] fila sin Titulo:", fila);
    return null;
  }

  // Parsear fecha. Contemplamos los dos formatos observados:
  //  · ISO:  "2026-03-19"
  //  · CSV:  "19-03-2026 00:00"
  let fecha: Date | null = null;
  if (esString(fila.Fecha)) {
    // Intento 1: ISO
    const f1 = new Date(fila.Fecha);
    if (!Number.isNaN(f1.getTime())) {
      fecha = f1;
    } else {
      // Intento 2: formato DD-MM-YYYY HH:MM
      const match = fila.Fecha.match(/^(\d{2})-(\d{2})-(\d{4})/);
      if (match) {
        const [, dd, mm, yyyy] = match;
        fecha = new Date(`${yyyy}-${mm}-${dd}`);
      }
    }
  }
  if (!fecha || Number.isNaN(fecha.getTime())) {
    console.warn("[skip] fila sin Fecha parseable:", fila);
    return null;
  }

  // URLs: validamos que sean strings, pero no reventamos si
  // Texto_Actualizado viene vacío (las leyes anteriores a 1985
  // no tienen versión en IMPO, es esperado).
  const urlOriginal = esString(fila.Texto_Original) ? fila.Texto_Original : "";
  const urlActualizado =
    esString(fila.Texto_Actualizado) && fila.Texto_Actualizado.trim().length > 0
      ? fila.Texto_Actualizado
      : null;

  if (!urlOriginal) {
    console.warn("[skip] fila sin Texto_Original:", fila);
    return null;
  }

  // Asunto y contadores: son opcionales, default 0.
  const asuntoId =
    esNumero(fila.Asunto) ? fila.Asunto
    : esString(fila.Asunto) ? parseInt(fila.Asunto, 10) || null
    : null;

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
    referenciada_por_n: refPor,
    referencia_a_n: refA,
  };
}

// ─── Fetch con timeout y manejo de errores ────────────────
// Regla clave del scraping: nunca dejar un fetch sin timeout.
// Si el servidor del Parlamento se cuelga, no queremos que
// nuestro proceso se quede esperando para siempre.

async function fetchConTimeout(url: string, timeoutMs = 30_000): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
      },
      signal: controller.signal,
    });
    return res;
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Main ─────────────────────────────────────────────────

async function main() {
  console.log("━".repeat(60));
  console.log("  Test de fetch al dataset de Leyes Promulgadas");
  console.log("  Parlamento Uruguayo - Datos Abiertos");
  console.log("━".repeat(60));

  // Probamos con un rango corto (último trimestre de 2025)
  // para no bajarnos el dataset entero en una prueba.
  // Para el backfill real vamos a iterar año por año.
  const url = `${ENDPOINTS.jsonLeyes}?Fechadesde=2025-10-01&Fechahasta=2025-12-31`;

  console.log(`\n1. Fetcheando: ${url}\n`);

  let res: Response;
  try {
    res = await fetchConTimeout(url);
  } catch (err) {
    console.error("❌ Error de red:", err);
    process.exit(1);
  }

  console.log(`   Status: ${res.status} ${res.statusText}`);
  console.log(`   Content-Type: ${res.headers.get("content-type")}`);

  if (!res.ok) {
    console.error(`❌ Respuesta no-OK del servidor`);
    process.exit(1);
  }

  // Algunas veces el servidor devuelve el JSON con content-type
  // raro (text/html por ejemplo). Parseamos a mano para no
  // depender del header.
  const raw = await res.text();
  console.log(`   Tamaño del body: ${raw.length} caracteres`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error("❌ El body no es JSON válido");
    console.error("   Primeros 500 chars:", raw.slice(0, 500));
    process.exit(1);
  }

  // El dataset puede devolver array directo o envuelto en
  // un objeto. Lo manejamos flexible.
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
    console.error("❌ Shape del JSON inesperado:");
    console.error(JSON.stringify(parsed, null, 2).slice(0, 800));
    process.exit(1);
  }

  console.log(`\n2. Filas recibidas: ${filas.length}\n`);

  if (filas.length === 0) {
    console.warn("⚠️  No hay filas para ese rango. Probá con otro período.");
    process.exit(0);
  }

  // Mostramos los campos de la primera fila sin normalizar
  // para confirmar que el schema que documentamos sigue vigente.
  console.log("3. Inspección del schema (primera fila cruda):");
  const primera = filas[0];
  for (const [k, v] of Object.entries(primera)) {
    const tipo = typeof v;
    const muestra = esString(v) ? `"${v.slice(0, 60)}..."` : String(v);
    console.log(`   ${k.padEnd(25)} ${tipo.padEnd(10)} ${muestra}`);
  }

  // Normalizamos todas las filas y contamos éxitos/fallos.
  console.log(`\n4. Normalizando ${filas.length} filas...\n`);
  const normalizadas: LeyPromulgadaNormalizada[] = [];
  let fallos = 0;
  for (const fila of filas) {
    const norm = normalizar(fila);
    if (norm) {
      normalizadas.push(norm);
    } else {
      fallos++;
    }
  }

  console.log(`   ✓ OK:       ${normalizadas.length}`);
  console.log(`   ✗ Saltadas: ${fallos}`);

  // Mostramos las primeras 3 filas normalizadas para ojo humano.
  console.log(`\n5. Muestra de las primeras 3 filas normalizadas:\n`);
  for (const ley of normalizadas.slice(0, 3)) {
    console.log(`   ┌─ ${ley.fuente_id}`);
    console.log(`   │  Fecha:  ${ley.fecha_publicacion.toISOString().slice(0, 10)}`);
    console.log(`   │  Título: ${ley.titulo.slice(0, 70)}`);
    console.log(`   │  Orig:   ${ley.url_texto_original}`);
    console.log(`   │  IMPO:   ${ley.url_texto_actualizado ?? "(sin versión actualizada)"}`);
    console.log(`   │  Asunto: ${ley.asunto_id ?? "(sin asunto)"}`);
    console.log(`   └─`);
  }

  // Sanity checks adicionales para detectar anomalías temprano.
  console.log(`\n6. Sanity checks:\n`);

  const sinActualizado = normalizadas.filter(l => l.url_texto_actualizado === null);
  console.log(`   Leyes sin versión actualizada en IMPO: ${sinActualizado.length}`);

  const numeros = normalizadas.map(l => l.numero);
  const numerosUnicos = new Set(numeros);
  console.log(`   Números únicos vs total: ${numerosUnicos.size} / ${numeros.length}`);
  if (numerosUnicos.size !== numeros.length) {
    console.warn(`   ⚠️  Hay números de ley duplicados. Revisar deduplicación.`);
  }

  const fechasFueraDeRango = normalizadas.filter(l => {
    const y = l.fecha_publicacion.getFullYear();
    return y < 2025 || y > 2025;
  });
  console.log(`   Fechas fuera del rango pedido: ${fechasFueraDeRango.length}`);

  console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`  TEST COMPLETO`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`\nSiguientes pasos (tarea E0-11 del plan):`);
  console.log(`  1. Envolver este script en un loop por año (1935-2026)`);
  console.log(`  2. Insertar cada fila normalizada en PostgreSQL`);
  console.log(`     con ON CONFLICT (fuente_id) DO NOTHING`);
  console.log(`  3. Agregar backoff exponencial en fetchConTimeout`);
  console.log(`  4. Guardar progreso en tabla 'scraper_estado' para`);
  console.log(`     poder reanudar si se cae el proceso`);
  console.log(`  5. Lanzar el scraper secundario de texto completo`);
  console.log(`     (tarea E0-11b) sobre las filas ya insertadas\n`);
}

main().catch(err => {
  console.error("❌ Error fatal:", err);
  process.exit(1);
});
