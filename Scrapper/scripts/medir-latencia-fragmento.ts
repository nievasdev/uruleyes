/**
 * medir-latencia-fragmento.ts
 * ──────────────────────────────────────────────────────────
 * Mide el costo SQL de las dos formulaciones del `fragmento` de
 * /api/buscar/leyes (`detallesLeyes` en `crearHandlerBuscarLeyes`,
 * src/server.ts) — la vieja (`origin/main`, headline sobre el
 * prefijo de la ley) contra la nueva (rama fix/fragmento-articulo,
 * headline sobre el artículo que matchea vía LEFT JOIN LATERAL) —
 * pegando SQL directo contra Postgres. Sin HTTP, sin levantar
 * servers, sin pasar por el pool de embeddings/ONNX.
 *
 * Por qué no con dos servers (como hacía antes scripts/eval-
 * fragmento.ts): cada server sostiene ~2,4 GB de RSS por las
 * arenas de onnxruntime del pool de embeddings (la arena se asigna
 * por combinación (batch_size, seq_len) y nunca se libera — ver
 * CLAUDE.md), y los dos juntos en una máquina de 15 GB compiten por
 * memoria. Las mediciones de tiempo terminaban midiendo cuál de los
 * dos procesos tenía la RAM en cada momento, no el SQL: se vieron
 * vuelcos de A=300ms/B=150ms a A=40ms/B=400ms a mitad de corrida.
 * Por eso este script mide donde está el cambio real, el SQL, sin
 * levantar ningún server.
 *
 * El tsquery de cada consulta sale de `websearch_to_tsquery`
 * DIRECTO, no del pipeline real (`interpretarQuery` + sinónimos +
 * pre-parser de src/busqueda.ts). Es una simplificación DELIBERADA:
 * las dos variantes reciben el MISMO tsquery y los MISMOS ids de
 * `leyes` candidatos (calculados una sola vez por consulta), así que
 * lo que se mide es el DELTA entre formulaciones del fragmento, no
 * la latencia absoluta del endpoint completo.
 *
 * Uso:
 *   npx tsx scripts/medir-latencia-fragmento.ts
 *   DATABASE_URL=postgresql://mauro@localhost:5432/uruleyes_codigos npx tsx scripts/medir-latencia-fragmento.ts
 *
 * Variables de entorno:
 *   DATABASE_URL     conexión a Postgres (default: uruleyes_codigos local, la
 *                    réplica local del corpus de prod — ver docs/runbook-ab-fragmento.md)
 *   LAT_ITERACIONES  repeticiones del set por variante, alternadas (default 5)
 *   LAT_WARMUP       iteraciones de calentamiento por consulta, descartadas (default 1)
 * ──────────────────────────────────────────────────────────
 */
import { Pool } from "pg";
import { CONSULTAS_FRAGMENTO } from "../src/eval/consultas-fragmento.js";

// Pool propio en vez de reusar src/db.ts: db.ts hace dotenv.config() y tira
// si no encuentra DATABASE_URL, además de traer configuración (pool size,
// statement_timeout) pensada para el server HTTP, no para un script de
// terminal de una sola corrida. Acá alcanza con un Pool chico y un default
// explícito a la base local de desarrollo.
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://mauro@localhost:5432/uruleyes_codigos";
const ITERACIONES = Number(process.env.LAT_ITERACIONES ?? "5");
const WARMUP = Number(process.env.LAT_WARMUP ?? "1");

const pool = new Pool({ connectionString: DATABASE_URL, max: 5 });

// ── Espejo de las constantes de src/server.ts (crearHandlerBuscarLeyes) ──
// Mismos valores, mismo motivo: ver los comentarios ahí. Si cambian en
// server.ts, hay que actualizarlas acá a mano (no hay un export compartido).
const HEADLINE_MAX_CHARS = 8000;
const ARTICULO_MAX_CHARS = 8000;
const CANDIDATOS_ARTICULO = 10;
const PENALIZACION_DEROGADA = 0.5;

const OPCIONES_HEADLINE = `'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= … '`;

type Fila = { id: number; fragmento: string | null };

/** Top-20 ids de `leyes` candidatos por FTS, mismo ORDER BY/LIMIT que idsLeyesFts (src/leyes-matching.ts). */
async function candidatos(tsquery: string): Promise<number[]> {
  const r = await pool.query<{ id: number }>(
    `SELECT l.id FROM leyes l
     WHERE l.tsv @@ websearch_to_tsquery('spanish_unaccent', $1)
     ORDER BY ts_rank(l.tsv, websearch_to_tsquery('spanish_unaccent', $1)) DESC, l.numero_ley DESC
     LIMIT 20`,
    [tsquery],
  );
  return r.rows.map((f) => f.id);
}

/** VARIANTE VIEJA (origin/main): headline sobre el prefijo de la ley, sin mirar artículos. */
async function fragmentoVieja(ids: number[], tsquery: string): Promise<Fila[]> {
  const r = await pool.query<Fila>(
    `SELECT l.id,
            ts_headline('spanish_unaccent', left(coalesce(l.texto_completo, l.titulo, ''), ${HEADLINE_MAX_CHARS}),
                        websearch_to_tsquery('spanish_unaccent', $2), ${OPCIONES_HEADLINE}) AS fragmento
     FROM leyes l
     WHERE l.id = ANY($1::int[])
     ORDER BY array_position($1::int[], l.id)`,
    [ids, tsquery],
  );
  return r.rows;
}

/** VARIANTE NUEVA (rama): headline sobre el artículo que matchea, con fallback al prefijo de la ley. */
async function fragmentoNueva(ids: number[], tsquery: string): Promise<Fila[]> {
  const r = await pool.query<Fila>(
    `SELECT l.id,
            COALESCE(
              ts_headline('spanish_unaccent', left(art.texto, ${ARTICULO_MAX_CHARS}),
                          websearch_to_tsquery('spanish_unaccent', $2), ${OPCIONES_HEADLINE}),
              ts_headline('spanish_unaccent', left(coalesce(l.texto_completo, l.titulo, ''), ${HEADLINE_MAX_CHARS}),
                          websearch_to_tsquery('spanish_unaccent', $2), ${OPCIONES_HEADLINE})
            ) AS fragmento
     FROM leyes l
     LEFT JOIN LATERAL (
       SELECT c.numero, c.texto
       FROM (
         SELECT a.numero, a.texto, a.ordinal,
                ts_rank(a.tsv, websearch_to_tsquery('spanish_unaccent', $2))
                * CASE WHEN a.derogado_por IS NOT NULL THEN ${PENALIZACION_DEROGADA} ELSE 1 END AS rank_art
         FROM leyes_articulos a
         WHERE a.fuente_id = l.fuente_id AND a.tsv @@ websearch_to_tsquery('spanish_unaccent', $2)
         ORDER BY rank_art DESC, a.ordinal
         LIMIT ${CANDIDATOS_ARTICULO}
       ) c
       WHERE to_tsvector('spanish_unaccent', left(c.texto, ${ARTICULO_MAX_CHARS})) @@ websearch_to_tsquery('spanish_unaccent', $2)
       ORDER BY c.rank_art DESC, c.ordinal
       LIMIT 1
     ) art ON true
     WHERE l.id = ANY($1::int[])
     ORDER BY array_position($1::int[], l.id)`,
    [ids, tsquery],
  );
  return r.rows;
}

function mediana(tiempos: number[]): number {
  const ordenados = [...tiempos].sort((a, b) => a - b);
  const mitad = Math.floor(ordenados.length / 2);
  return ordenados.length % 2 === 0 ? (ordenados[mitad - 1] + ordenados[mitad]) / 2 : ordenados[mitad];
}

async function cronometrar(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

type ResultadoConsulta = { q: string; nueva: number; vieja: number; delta: number };

async function main() {
  const resultados: ResultadoConsulta[] = [];
  const todasNueva: number[] = [];
  const todasVieja: number[] = [];

  for (const consulta of CONSULTAS_FRAGMENTO) {
    const ids = await candidatos(consulta.q);
    if (ids.length === 0) {
      console.log(`(sin candidatos, salteada) ${consulta.q}`);
      continue;
    }

    const tiemposNueva: number[] = [];
    const tiemposVieja: number[] = [];

    for (let i = 0; i < WARMUP + ITERACIONES; i++) {
      let tNueva: number;
      let tVieja: number;
      // Se invierte el orden en las iteraciones impares: las dos variantes leen
      // las MISMAS filas de leyes.texto_completo, así que la que corre segunda
      // encuentra las páginas TOAST / shared buffers ya calientes. Alternar solo
      // entre consultas cancelaría la deriva de carga a lo largo de la corrida,
      // pero no este sesgo de a pares, que favorece sistemáticamente a la
      // segunda. Invirtiendo, cada variante corre primera la mitad de las veces.
      if (i % 2 === 0) {
        tNueva = await cronometrar(() => fragmentoNueva(ids, consulta.q));
        tVieja = await cronometrar(() => fragmentoVieja(ids, consulta.q));
      } else {
        tVieja = await cronometrar(() => fragmentoVieja(ids, consulta.q));
        tNueva = await cronometrar(() => fragmentoNueva(ids, consulta.q));
      }
      // Se descarta la primera iteración (calentamiento): mide el primer
      // acceso en frío a los bloques de esas filas/índices, no el costo
      // estable de la formulación del SQL.
      if (i >= WARMUP) {
        tiemposNueva.push(tNueva);
        tiemposVieja.push(tVieja);
      }
    }

    const medNueva = mediana(tiemposNueva);
    const medVieja = mediana(tiemposVieja);
    resultados.push({ q: consulta.q, nueva: medNueva, vieja: medVieja, delta: medNueva - medVieja });
    todasNueva.push(...tiemposNueva);
    todasVieja.push(...tiemposVieja);
  }

  console.log(`\nLatencia SQL de fragmento — ${ITERACIONES} iteraciones por consulta (+${WARMUP} de calentamiento descartada(s))\n`);
  console.table(
    resultados.map((r) => ({
      q: r.q,
      "nueva (ms)": r.nueva.toFixed(1),
      "vieja (ms)": r.vieja.toFixed(1),
      "delta (ms)": (r.delta >= 0 ? "+" : "") + r.delta.toFixed(1),
    })),
  );

  const medianaGlobalNueva = mediana(todasNueva);
  const medianaGlobalVieja = mediana(todasVieja);
  const deltaGlobal = medianaGlobalNueva - medianaGlobalVieja;
  console.log(
    `\nMediana global: nueva=${medianaGlobalNueva.toFixed(1)}ms · vieja=${medianaGlobalVieja.toFixed(1)}ms · delta=${(deltaGlobal >= 0 ? "+" : "") + deltaGlobal.toFixed(1)}ms`,
  );
  if (deltaGlobal < 0) {
    console.log(`→ la variante NUEVA salió más rápida, por ${Math.abs(deltaGlobal).toFixed(1)}ms.`);
  } else if (deltaGlobal > 0) {
    console.log(`→ la variante VIEJA salió más rápida, por ${deltaGlobal.toFixed(1)}ms.`);
  } else {
    console.log(`→ empataron.`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
