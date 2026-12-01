/**
 * embeddings-sentencias.int.test.ts
 * ──────────────────────────────────────────────────────────
 * Test de INTEGRACIÓN de generarEmbeddingsSentencias() contra un Postgres
 * real (mismo patrón que sentencias-api.int.test.ts: describe.skip si no
 * hay TEST_DATABASE_URL). Se mockea embeddings-core para no cargar el
 * modelo ONNX real (lentísimo, ~1 GB de descarga en CI): embeber() se
 * reemplaza por un fake DETERMINISTA que codifica el texto de entrada en
 * la dimensión 0 del vector, así se puede verificar leyendo la base que
 * el embedding guardado en cada chunk corresponde EXACTAMENTE a su propio
 * texto (que es el punto de todo el fix de troceo por MAX_BATCH). Se usa
 * importActual para conservar el vectorALiteral real, que sí se necesita
 * de verdad (embeddings-sentencias.ts lo importa desde acá).
 * ──────────────────────────────────────────────────────────
 */
import { describe, it, beforeAll, beforeEach, afterAll, expect, vi } from "vitest";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { splitIntoChunks as partirEnChunks } from "../comun/text-chunks";
import { MAX_BATCH } from "../comun/embeddings/embedding-model";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

/**
 * GUARD contra corromper una base real: generarEmbeddingsSentencias()
 * procesa TODAS las sentencias pendientes de la base, no solo las que
 * inserta este archivo (que sí están scopeadas por fuente_id 'test-embed%'
 * y se borran en cada beforeEach/afterAll). Si TEST_DATABASE_URL apuntara
 * por error a una base de desarrollo con sentencias reales sin embeber, la
 * suite las tomaría como "pendientes" y les escribiría los vectores FALSOS
 * del mock, corrompiéndolas de verdad (a diferencia del borrado, que ya
 * está scopeado, esto sería una escritura irreversible sobre datos ajenos).
 *
 * Idealmente esto se resolvería con un top-level await (chequear ANTES de
 * definir los tests y elegir describe/describe.skip), pero el paquete es
 * CommonJS (tsconfig "module": "nodenext" + package.json "type":
 * "commonjs") y tsc rechaza el await a nivel de módulo (TS1309). En su
 * lugar, el chequeo vive en el beforeAll: si encuentra sentencias
 * "pendientes" (mismo criterio que obtenerPendientes() en
 * embeddings-sentencias.ts, sin el cursor por id) que NO son del test,
 * hace throw con un mensaje accionable — un fallo ruidoso en vez de un
 * skip silencioso, pero evita el riesgo real (nunca se llega a ejecutar
 * generarEmbeddingsSentencias() sobre datos ajenos).
 */
async function verificarSinAjenasPendientes(): Promise<void> {
  const r = await pool.query<{ n: string }>(
    `
    SELECT count(*)::bigint AS n
    FROM sentencias s
    LEFT JOIN (
      SELECT sentencia_id, MIN(fecha_calculo) AS min_fecha
      FROM sentencias_chunks
      GROUP BY sentencia_id
    ) c ON c.sentencia_id = s.id
    WHERE s.texto IS NOT NULL AND btrim(s.texto) <> ''
      AND (c.sentencia_id IS NULL OR s.fecha_normalizacion > c.min_fecha)
      AND s.fuente_id NOT LIKE 'test-embed%'
    `
  );
  const n = Number(r.rows[0].n);
  if (n > 0) {
    const mensaje =
      `embeddings-sentencias.int.test.ts: se abortó la suite porque hay ${n} ` +
      `sentencia(s) PENDIENTE(S) ajenas al test (fuente_id que no empieza con ` +
      `'test-embed') en TEST_DATABASE_URL. generarEmbeddingsSentencias() procesa ` +
      `TODAS las pendientes de la base, así que correr este archivo les escribiría ` +
      `embeddings FALSOS del mock encima. Solución: usá "npm run test:int:efimero" ` +
      `(Postgres descartable) o apuntá TEST_DATABASE_URL a una base vacía.`;
    console.warn(`⚠ ${mensaje}`);
    throw new Error(mensaje);
  }
}

/** Hash simple y determinista de un string → número, para codificar el
 *  texto de entrada en la dimensión 0 del vector fake. */
function hashTexto(texto: string): number {
  let h = 0;
  for (let i = 0; i < texto.length; i++) {
    h = (h * 31 + texto.charCodeAt(i)) % 1_000_003;
  }
  return h;
}

function vectorFake(texto: string): number[] {
  return [hashTexto(texto), ...Array(383).fill(0)];
}

/** Sentencia concreta cuyo chunk deliberadamente hace fallar el fake de
 *  embeber(), para probar el aislamiento de errores del loop. */
const MARCA_ERROR = "PROVOCAR_ERROR_DE_EMBEDDING";

const embeberMock = vi.fn(async (textos: string[]) => {
  if (textos.some(t => t.includes(MARCA_ERROR))) {
    throw new Error("fallo simulado del extractor");
  }
  return textos.map(vectorFake);
});

vi.mock("../comun/embeddings/embedding-model", async () => {
  const actual = await vi.importActual<typeof import("../comun/embeddings/embedding-model")>(
    "../comun/embeddings/embedding-model",
  );
  return {
    ...actual,
    embed: (textos: string[], _prefijo: "query" | "passage") => embeberMock(textos),
  };
});

// Import dinámico tras el mock (mismo módulo en todos los tests del archivo).
let generarEmbeddingsSentencias: typeof import("../comun/embeddings/sentencias.js").generarEmbeddingsSentencias;

interface FilaChunk {
  ordinal: number;
  texto: string;
  embedding: string | null;
}

/** Arma un texto con N párrafos de contenido DISTINGUIBLE (separados por
 *  "\n", cada uno bien por encima de MIN_CHARS_CHUNK) para que
 *  partirEnChunks() genere exactamente un chunk por párrafo y cada chunk
 *  sea identificable por su índice. */
function textoConParrafos(n: number): string {
  const parrafos: string[] = [];
  for (let i = 0; i < n; i++) {
    // Relleno cercano a maxChars (1200) para que cada párrafo llene un
    // chunk por sí solo (partirEnChunks fusiona párrafos consecutivos
    // mientras entren juntos en el límite; con párrafos chicos varios
    // terminarían en el mismo chunk). El encabezado con el índice permite
    // identificar a qué párrafo corresponde cada chunk resultante.
    parrafos.push(`Párrafo número ${i} del texto de prueba. ` + "contenido ".repeat(110) + `fin-${i}`);
  }
  return parrafos.join("\n");
}

async function insertarSentencia(
  fuenteId: string,
  texto: string,
  resumen: string | null = "Resumen de prueba"
): Promise<number> {
  const r = await pool.query<{ id: number }>(
    `INSERT INTO sentencias (fuente_id, numero, anio, sede, resumen, texto)
     VALUES ($1, '1', 2020, 'Sede de prueba', $2, $3)
     RETURNING id`,
    [fuenteId, resumen, texto]
  );
  return r.rows[0].id;
}

async function chunksDe(sentenciaId: number): Promise<FilaChunk[]> {
  const r = await pool.query<FilaChunk>(
    `SELECT ordinal, texto, embedding::text AS embedding
     FROM sentencias_chunks WHERE sentencia_id = $1 ORDER BY ordinal`,
    [sentenciaId]
  );
  return r.rows;
}

function parseVector(lit: string): number[] {
  return lit.slice(1, -1).split(",").map(Number);
}

suite("generarEmbeddingsSentencias (chunking + embeddings)", () => {
  beforeAll(async () => {
    await ejecutarMigraciones();
    await verificarSinAjenasPendientes();
    ({ generarEmbeddingsSentencias } = await import("../comun/embeddings/sentencias.js"));
  });

  beforeEach(async () => {
    embeberMock.mockClear();
    // Aislamiento entre casos: se borra SOLO lo de este archivo (fuente_id
    // 'test-embed%'), nunca las tablas enteras — TEST_DATABASE_URL puede
    // apuntar a una base de desarrollo real con el corpus completo de
    // sentencias. sentencias_chunks se borra solo por el ON DELETE CASCADE
    // de la FK sentencia_id → sentencias(id).
    await pool.query(`DELETE FROM sentencias WHERE fuente_id LIKE 'test-embed%'`);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM sentencias WHERE fuente_id LIKE 'test-embed%'`);
    await pool.end();
  });

  it("escribe los chunks en orden, con el texto y el embedding correctos, incluso en los bordes de sub-lote", async () => {
    // Bastantes más párrafos que MAX_BATCH (default 16) para forzar varios
    // sub-lotes secuenciales dentro de embeber().
    const N = 25;
    const texto = textoConParrafos(N);
    const chunksEsperados = partirEnChunks(texto);
    expect(chunksEsperados.length).toBeGreaterThan(16);

    const resumen = "Resumen distinto de los chunks, va al final del array a embeber";
    const id = await insertarSentencia("test-embed-1", texto, resumen);

    const procesadas = await generarEmbeddingsSentencias({ dryRun: false });
    expect(procesadas).toBe(1);

    const filas = await chunksDe(id);
    expect(filas.length).toBe(chunksEsperados.length);

    // ordinal 0..n-1 sin huecos
    expect(filas.map(f => f.ordinal)).toEqual(chunksEsperados.map((_, i) => i));

    // texto de cada chunk coincide con el esperado en esa posición
    filas.forEach((f, i) => expect(f.texto).toBe(chunksEsperados[i]));

    // el embedding de cada chunk corresponde a SU propio texto — chequeo
    // explícito en los bordes de sub-lote (MAX_BATCH real, importado del
    // módulo mockeado vía importActual) donde el troceo podría desordenar,
    // más el resto para cubrir todo.
    const indicesClave = new Set([0, MAX_BATCH - 1, MAX_BATCH, MAX_BATCH + 1, filas.length - 1]);
    filas.forEach((f, i) => {
      const esperado = vectorFake(chunksEsperados[i]);
      const real = parseVector(f.embedding as string);
      if (indicesClave.has(i)) {
        expect(real).toEqual(esperado);
      } else {
        expect(real[0]).toBe(esperado[0]);
      }
    });

    // sentencias.embedding es no nulo y corresponde al texto de resumen
    // (el último vector que devuelve embeber()).
    const r = await pool.query<{ embedding: string }>(
      `SELECT embedding::text AS embedding FROM sentencias WHERE id = $1`,
      [id]
    );
    expect(r.rows[0].embedding).not.toBeNull();
    const textoResumenEsperado = `Sentencia 1/2020 Sede de prueba: ${resumen}`;
    expect(parseVector(r.rows[0].embedding)).toEqual(vectorFake(textoResumenEsperado));
  });

  it("re-chunkea cuando el texto cambia (fecha_normalizacion posterior a los chunks viejos), sin duplicados", async () => {
    const textoViejo = textoConParrafos(5);
    const id = await insertarSentencia("test-embed-2", textoViejo);
    await generarEmbeddingsSentencias({ dryRun: false });

    const viejos = await chunksDe(id);
    expect(viejos.length).toBe(partirEnChunks(textoViejo).length);

    const textoNuevo = textoConParrafos(8);
    await pool.query(
      `UPDATE sentencias SET texto = $2, fecha_normalizacion = NOW() WHERE id = $1`,
      [id, textoNuevo]
    );

    const procesadas = await generarEmbeddingsSentencias({ dryRun: false });
    expect(procesadas).toBe(1);

    const nuevos = await chunksDe(id);
    const esperadosNuevos = partirEnChunks(textoNuevo);
    expect(nuevos.length).toBe(esperadosNuevos.length);
    nuevos.forEach((f, i) => expect(f.texto).toBe(esperadosNuevos[i]));

    // sin ordinales repetidos
    const ordinales = nuevos.map(f => f.ordinal);
    expect(new Set(ordinales).size).toBe(ordinales.length);
  });

  it("es idempotente: correr dos veces seguidas no reprocesa ni duplica chunks", async () => {
    const texto = textoConParrafos(5);
    const id = await insertarSentencia("test-embed-3", texto);

    const primera = await generarEmbeddingsSentencias({ dryRun: false });
    expect(primera).toBe(1);
    const chunksTrasPrimera = await chunksDe(id);

    const segunda = await generarEmbeddingsSentencias({ dryRun: false });
    expect(segunda).toBe(0);

    const chunksTrasSegunda = await chunksDe(id);
    expect(chunksTrasSegunda.length).toBe(chunksTrasPrimera.length);
  });

  it("aísla el error de una sentencia: las demás se procesan igual y el conteo refleja solo las exitosas", async () => {
    const textoOk1 = textoConParrafos(3);
    const textoFalla = `${MARCA_ERROR}\n` + textoConParrafos(3);
    const textoOk2 = textoConParrafos(4);

    const idOk1 = await insertarSentencia("test-embed-err-1", textoOk1);
    const idFalla = await insertarSentencia("test-embed-err-2", textoFalla);
    const idOk2 = await insertarSentencia("test-embed-err-3", textoOk2);

    const procesadas = await generarEmbeddingsSentencias({ dryRun: false });
    expect(procesadas).toBe(2);

    expect(await chunksDe(idFalla)).toHaveLength(0);
    expect((await chunksDe(idOk1)).length).toBe(partirEnChunks(textoOk1).length);
    expect((await chunksDe(idOk2)).length).toBe(partirEnChunks(textoOk2).length);
  });

  it("dry-run: el cursor avanza y la corrida termina (no queda en loop infinito) sin escribir nada", async () => {
    // LOTE interno es 20 — con más sentencias que eso, si el cursor no
    // avanzara en dry-run (donde nada se escribe y el filtro "pendiente"
    // no se achica solo), obtenerPendientes() devolvería siempre el mismo
    // primer lote y el for(;;) de generarEmbeddingsSentencias() no
    // terminaría nunca. Este test es el guard de esa regresión.
    const TOTAL = 25;
    const ids: number[] = [];
    for (let i = 0; i < TOTAL; i++) {
      ids.push(await insertarSentencia(`test-embed-dry-${i}`, textoConParrafos(2)));
    }

    const procesadas = await generarEmbeddingsSentencias({ dryRun: true });
    expect(procesadas).toBe(TOTAL);

    // Scopeado a las sentencias de este test (fuente_id 'test-embed%'): con
    // las tablas ya no vaciadas en cada beforeEach, contar sin filtro
    // contaría filas de otros tests/otra data real de la base.
    const r = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sentencias_chunks c
       JOIN sentencias s ON s.id = c.sentencia_id
       WHERE s.fuente_id LIKE 'test-embed%'`
    );
    expect(r.rows[0].n).toBe(0);

    const r2 = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sentencias
       WHERE fuente_id LIKE 'test-embed%' AND embedding IS NOT NULL`
    );
    expect(r2.rows[0].n).toBe(0);
  });
});
