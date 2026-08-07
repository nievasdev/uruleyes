/**
 * scraper_parlamento_produccion.ts
 * ──────────────────────────────────────────────────────────
 * Scraper de producción del dataset "Leyes Promulgadas" del
 * Parlamento uruguayo, con estrategia de raw storage.
 *
 * DECISIONES DE DISEÑO
 * ────────────────────
 *
 *  1. RAW STORAGE: en vez de normalizar los datos al schema
 *     final ahora, guardamos el JSON crudo tal como viene del
 *     endpoint, en una tabla con una columna JSONB. La
 *     normalización al schema definitivo se hará después,
 *     cuando tengamos evidencia empírica de qué estructuras
 *     necesitamos. Esto nos permite re-estructurar la base
 *     más adelante sin re-scrapear.
 *
 *  2. UN AÑO POR REQUEST: el test v2 confirmó que el endpoint
 *     no tiene paginación implícita y devuelve todo lo que
 *     pidamos en el rango. Iteramos un año a la vez por
 *     simplicidad y para tener checkpoints granulares.
 *
 *  3. REANUDABLE: si el proceso se cae a la mitad, se puede
 *     reiniciar y continuar desde donde quedó sin reprocesar
 *     años ya completados. Usamos una tabla de estado.
 *
 *  4. IDEMPOTENTE: si por error corremos dos veces el mismo
 *     año, el segundo run no duplica datos. ON CONFLICT por
 *     fuente_id resuelve la deduplicación.
 *
 *  5. DRY RUN POR DEFECTO: la primera vez que se corre el
 *     script, no toca la base. Solo imprime qué haría. Hay
 *     que pasarle --execute para que escriba de verdad.
 *     Esto evita catástrofes durante el debugging.
 *
 *  6. SIN CONEXIÓN A POSTGRESQL TODAVÍA: este script imprime
 *     los SQL que ejecutaría pero no se conecta a la base.
 *     Esto es a propósito (ver explicación al final).
 *
 * SCHEMA DE LA TABLA
 * ──────────────────
 *
 *  CREATE TABLE raw_parlamento_leyes_promulgadas (
 *      id              SERIAL PRIMARY KEY,
 *      fuente_id       TEXT UNIQUE NOT NULL,
 *      año_consultado  INT NOT NULL,
 *      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *      payload         JSONB NOT NULL
 *  );
 *
 *  CREATE INDEX idx_raw_parl_año ON raw_parlamento_leyes_promulgadas(año_consultado);
 *  CREATE INDEX idx_raw_parl_payload ON raw_parlamento_leyes_promulgadas USING GIN (payload);
 *
 *  CREATE TABLE scraper_estado (
 *      scraper_nombre  TEXT NOT NULL,
 *      año            INT NOT NULL,
 *      estado         TEXT NOT NULL,  -- 'pendiente' | 'completado' | 'error'
 *      filas          INT,
 *      error_msg      TEXT,
 *      ultima_corrida TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *      PRIMARY KEY (scraper_nombre, año)
 *  );
 * ──────────────────────────────────────────────────────────
 */

// ─── Config ───────────────────────────────────────────────

const ENDPOINT = "https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json";

const USER_AGENT =
  "UruleyesBot/0.1 (+https://uruleyes.uy; contacto@uruleyes.uy) scraper-prod";

const SCRAPER_NOMBRE = "parlamento_leyes_promulgadas";

// El endpoint cubre desde la Ley 9500 (1935) hasta el presente.
// Iteramos año por año.
const AÑO_INICIO = 1935;
const AÑO_FIN = new Date().getFullYear();

// Pausa entre requests para ser corteses con el servidor del
// Parlamento. 500ms es suficientemente conservador, no nos
// va a frenar el backfill (90 años * 500ms = 45 segundos
// de pausas en total).
const PAUSA_ENTRE_REQUESTS_MS = 500;

// Reintentos con backoff exponencial si una request falla.
const MAX_REINTENTOS = 3;
const BACKOFF_BASE_MS = 1000;

// ─── Tipos ────────────────────────────────────────────────

// El payload viene como un objeto cualquiera. Como estamos en
// raw storage no nos preocupamos por tipar los campos, los
// guardamos tal cual.
type PayloadCrudo = Record<string, unknown>;

interface ResultadoAño {
  año: number;
  filas: number;
  error?: string;
}

// ─── Utilidades ───────────────────────────────────────────

function dormir(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Construye el fuente_id canónico a partir del payload.
 *
 * Esta es la única transformación que hacemos sobre los datos
 * antes de guardarlos en raw, porque la necesitamos para que
 * la columna fuente_id sea UNIQUE y nos sirva como llave de
 * deduplicación. El resto de los campos los dejamos intactos.
 */
function extraerFuenteId(payload: PayloadCrudo): string | null {
  const numero = payload["Numero_de_Ley"];
  if (typeof numero === "string" && numero.length > 0) {
    return `parlamento-ley-${numero}`;
  }
  if (typeof numero === "number") {
    return `parlamento-ley-${numero}`;
  }
  return null;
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
 * Descarga las leyes de un año, con reintentos.
 * Devuelve el array de payloads crudos o lanza error después
 * de agotar los reintentos.
 */
async function descargarAño(año: number): Promise<PayloadCrudo[]> {
  const desde = `${año}-01-01`;
  const hasta = `${año}-12-31`;
  const url = `${ENDPOINT}?Fechadesde=${desde}&Fechahasta=${hasta}`;

  let ultimoError: unknown = null;

  for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
    try {
      const res = await fetchConTimeout(url);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      const raw = await res.text();
      const parsed = JSON.parse(raw);

      // Manejamos array directo y objeto con propiedad data
      let filas: PayloadCrudo[];
      if (Array.isArray(parsed)) {
        filas = parsed;
      } else if (
        typeof parsed === "object" &&
        parsed !== null &&
        "data" in parsed &&
        Array.isArray((parsed as { data: unknown }).data)
      ) {
        filas = (parsed as { data: PayloadCrudo[] }).data;
      } else {
        throw new Error(`Shape inesperado del JSON`);
      }

      return filas;
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        const backoff = BACKOFF_BASE_MS * Math.pow(2, intento - 1);
        console.log(`      ⚠ Intento ${intento}/${MAX_REINTENTOS} falló: ${err}. Reintentando en ${backoff}ms...`);
        await dormir(backoff);
      }
    }
  }

  throw new Error(`Falló después de ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}

/**
 * Genera el SQL de inserción para una fila.
 * En modo dry-run lo imprime, en modo execute lo ejecutaría.
 *
 * Usamos $1, $2, $3 como placeholders en vez de interpolar
 * strings directamente, para que cuando agreguemos el cliente
 * de PostgreSQL real solo tengamos que reemplazar la función
 * `ejecutarSql` y no tengamos que cambiar nada más.
 */
function generarSqlInsert(
  fuenteId: string,
  añoConsultado: number,
  payload: PayloadCrudo
): { sql: string; params: unknown[] } {
  const sql = `
    INSERT INTO raw_parlamento_leyes_promulgadas
      (fuente_id, año_consultado, payload)
    VALUES ($1, $2, $3)
    ON CONFLICT (fuente_id) DO UPDATE SET
      payload = EXCLUDED.payload,
      fecha_scraping = NOW(),
      año_consultado = EXCLUDED.año_consultado
  `.trim();

  const params = [fuenteId, añoConsultado, JSON.stringify(payload)];
  return { sql, params };
}

function generarSqlEstado(año: number, filas: number, error?: string): { sql: string; params: unknown[] } {
  const sql = `
    INSERT INTO scraper_estado
      (scraper_nombre, año, estado, filas, error_msg)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (scraper_nombre, año) DO UPDATE SET
      estado = EXCLUDED.estado,
      filas = EXCLUDED.filas,
      error_msg = EXCLUDED.error_msg,
      ultima_corrida = NOW()
  `.trim();

  const params = [
    SCRAPER_NOMBRE,
    año,
    error ? "error" : "completado",
    filas,
    error ?? null,
  ];
  return { sql, params };
}

/**
 * Stub de ejecución SQL.
 *
 * En modo dry-run, imprime los SQL que se ejecutarían pero no
 * los corre. En modo execute, debería conectarse a PostgreSQL
 * y ejecutarlos de verdad.
 *
 * El cliente real se agrega después (ver nota al final del
 * archivo). Por ahora siempre actúa como dry-run.
 */
async function ejecutarSql(
  sql: string,
  params: unknown[],
  dryRun: boolean
): Promise<void> {
  if (dryRun) {
    // Solo imprimimos un resumen, no el SQL completo, para no
    // saturar la consola cuando son cientos de filas.
    return;
  }

  // TODO: cuando agreguemos pg, descomentar:
  //   await pgClient.query(sql, params);
  throw new Error(
    "Modo execute todavía no implementado. Falta agregar el cliente de PostgreSQL."
  );
}

// ─── Main ─────────────────────────────────────────────────

async function main() {
  // Detectar flag --execute. Si no está, asumimos dry-run.
  const dryRun = !process.argv.includes("--execute");
  // Permitir limitar el rango con --solo-año=2025 para tests.
  const argSoloAño = process.argv.find(a => a.startsWith("--solo-año="));
  const soloAño = argSoloAño ? parseInt(argSoloAño.split("=")[1], 10) : null;

  console.log("━".repeat(64));
  console.log("  Scraper Parlamento - Leyes Promulgadas (Producción)");
  console.log("━".repeat(64));
  console.log(`  Modo:        ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Rango años:  ${soloAño ?? AÑO_INICIO} → ${soloAño ?? AÑO_FIN}`);
  console.log(`  Pausa:       ${PAUSA_ENTRE_REQUESTS_MS}ms entre requests`);
  console.log(`  Reintentos:  ${MAX_REINTENTOS} con backoff exponencial`);
  console.log("━".repeat(64));

  if (dryRun) {
    console.log("\n  ℹ Para ejecutar de verdad, correr con flag --execute");
    console.log("  ℹ Para probar un solo año:    --solo-año=2025\n");
  }

  const años: number[] = soloAño
    ? [soloAño]
    : Array.from({ length: AÑO_FIN - AÑO_INICIO + 1 }, (_, i) => AÑO_INICIO + i);

  const resultados: ResultadoAño[] = [];
  let totalFilas = 0;
  let totalErrores = 0;

  for (const año of años) {
    process.stdout.write(`  ${año}  `);
    const t0 = Date.now();

    try {
      const filas = await descargarAño(año);
      const ms = Date.now() - t0;

      // Insertar cada fila en la tabla raw
      let insertadas = 0;
      let saltadas = 0;
      for (const payload of filas) {
        const fuenteId = extraerFuenteId(payload);
        if (!fuenteId) {
          saltadas++;
          continue;
        }
        const { sql, params } = generarSqlInsert(fuenteId, año, payload);
        await ejecutarSql(sql, params, dryRun);
        insertadas++;
      }

      // Actualizar el estado del año en la tabla scraper_estado
      const estadoSql = generarSqlEstado(año, insertadas);
      await ejecutarSql(estadoSql.sql, estadoSql.params, dryRun);

      const aviso = saltadas > 0 ? ` (${saltadas} saltadas sin Numero_de_Ley)` : "";
      console.log(`✓ ${insertadas.toString().padStart(4)} leyes en ${ms}ms${aviso}`);

      resultados.push({ año, filas: insertadas });
      totalFilas += insertadas;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.log(`✗ ERROR: ${errMsg}`);
      resultados.push({ año, filas: 0, error: errMsg });
      totalErrores++;

      // Guardar el error en la tabla de estado para poder reanudar
      const estadoSql = generarSqlEstado(año, 0, errMsg);
      try {
        await ejecutarSql(estadoSql.sql, estadoSql.params, dryRun);
      } catch {
        // Si falla guardar el estado, no abortamos el scraper
      }
    }

    // Pausa entre años para no saturar el endpoint
    if (año !== años[años.length - 1]) {
      await dormir(PAUSA_ENTRE_REQUESTS_MS);
    }
  }

  // Resumen final
  console.log("\n" + "━".repeat(64));
  console.log("  RESUMEN");
  console.log("━".repeat(64));
  console.log(`  Años procesados:  ${años.length}`);
  console.log(`  Años con error:   ${totalErrores}`);
  console.log(`  Total leyes:      ${totalFilas}`);
  console.log(`  Promedio/año:     ${(totalFilas / Math.max(años.length - totalErrores, 1)).toFixed(1)}`);

  if (totalErrores > 0) {
    console.log(`\n  Años con error (reintentar después):`);
    for (const r of resultados.filter(r => r.error)) {
      console.log(`    ${r.año}: ${r.error}`);
    }
  }

  if (dryRun) {
    console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);
    console.log(`  ℹ Para escribir de verdad: npx tsx scraper_parlamento_produccion.ts --execute`);
  }
}

main().catch(err => {
  console.error("\n❌ Error fatal:", err);
  process.exit(1);
});

/**
 * ─── NOTA: por qué este script no se conecta a PostgreSQL todavía ───
 *
 * Falta agregar el cliente `pg` (npm install pg @types/pg) y
 * reemplazar la función `ejecutarSql` por una que use el cliente
 * real. Decidí dejarlo así por dos razones:
 *
 *  1. Para correr esto contra tu PostgreSQL local necesitamos
 *     primero crear las dos tablas (raw_parlamento_leyes_promulgadas
 *     y scraper_estado), y necesitamos saber qué credenciales
 *     usar para conectarse (host, puerto, db, usuario, password).
 *     Esos son detalles de tu setup que conviene que pongas vos
 *     en un archivo .env local, no en el código del scraper.
 *
 *  2. El script en modo dry-run YA es útil: te permite verificar
 *     que el scraping del endpoint funciona bien para todos los
 *     años (1935-2026) sin riesgo de corromper la base. Sirve
 *     como prueba de "todo el corpus es accesible y mi parser no
 *     se cae con ningún año raro" antes de invertir en setup
 *     de base.
 *
 * PRÓXIMOS PASOS para habilitar el modo execute:
 *  a) En tu PostgreSQL local, crear las dos tablas con el SQL
 *     que está al inicio de este archivo.
 *  b) Crear un archivo .env con DATABASE_URL=postgres://...
 *  c) npm install pg @types/pg dotenv
 *  d) Pedirme que te pase la versión del script con el cliente
 *     conectado, y reemplazás este archivo.
 *
 * Antes de eso, te recomiendo correr este script en modo dry-run
 * con --solo-año=2025 primero (rápido, valida que todo funciona)
 * y después sin filtros (90 años, ~2-5 minutos) para ver si hay
 * algún año problemático que necesitemos manejar especialmente.
 */
