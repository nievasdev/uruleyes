/**
 * sentencias-bjn.ts
 * ──────────────────────────────────────────────────────────
 * Scraper de jurisprudencia desde la Base de Jurisprudencia
 * Nacional Pública (bjn.poderjudicial.gub.uy/BJNPUBLICA):
 * sentencias de la SCJ y los Tribunales de Apelaciones,
 * ~100k documentos con metadata curada (tesauro, resumen,
 * importancia) por el Depto. de Jurisprudencia del PJ.
 *
 * La BJN es una app JSF/Seam 2008 SIN API: todo es POST AJAX
 * (RichFaces/a4j) contra busquedaSelectiva.seam con una cookie
 * de sesión. Tres particularidades que hacen esto viable con
 * fetch pelado (verificadas empíricamente, ver
 * docs/decisiones-busqueda.md y la memoria del proyecto):
 *   1. javax.faces.ViewState es la CONSTANTE "j_id1" — no hay
 *      token CSRF rotativo.
 *   2. La búsqueda selectiva sin texto y con rango de fechas
 *      devuelve TODO el corpus del rango → se enumera por mes.
 *   3. Abrir una ficha son dos pasos: POST que selecciona la
 *      fila (estado de sesión server-side) + GET de
 *      hojaInsumo2.seam?cid=<conversación>. Por eso el detalle
 *      es SECUENCIAL dentro de una sesión: no paralelizar.
 *
 * GOTCHAS conocidos:
 *   - Los checkboxes del form ("todos los tipos", "todas las
 *     importancias") vienen marcados por defecto en la página,
 *     pero un POST que no los incluye equivale a desmarcarlos
 *     y filtra casi todo. Hay que mandarlos SIEMPRE.
 *   - Enero rinde ~3 sentencias y es real (feria judicial),
 *     no señal de bug.
 *   - El `cid` puede cambiar entre páginas: re-extraer siempre.
 *
 * Partición y reanudación: un "periodo" = año*100+mes (ej.
 * 202006) en scraper_estado (scraper_nombre='sentencias-bjn'),
 * mismo patrón que decretos pero con granularidad mensual
 * (~300-600 sentencias/mes; el año entero excedería lo sano
 * para una sola conversación Seam). Dentro de un periodo, las
 * sentencias cuyo fuente_id ya está 'completado' se saltan sin
 * pedir la ficha (la grilla alcanza para calcular el
 * fuente_id), así reanudar un mes a medias cuesta solo la
 * paginación.
 *
 * Cortesía: PAUSA_MS entre requests — es infraestructura
 * estatal legacy; el backfill completo (~100k sentencias ≈
 * 210k requests) lleva ~2.5-3 días y está bien que así sea.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "./db";
import { dormir, USER_AGENT } from "./utils";
import {
  construirFuenteId,
  fechaAIso,
  parsearFicha,
  parsearGrilla,
  type FilaGrilla,
  type ResultadoGrilla,
} from "./bjn-parser";

export const SCRAPER_NOMBRE = "sentencias-bjn";
/** La BJN carga sentencias desde ~2002; meses anteriores dan 0 y son baratos. */
export const AÑO_INICIO = 1985;
export const BASE = "https://bjn.poderjudicial.gub.uy/BJNPUBLICA";
export const PAUSA_MS = 1000;
export const MAX_REINTENTOS = 3;
export const BACKOFF_BASE_MS = 2000;
/** Filas por página que devuelve la BJN (fijo en la app). */
export const FILAS_POR_PAGINA = 10;
/**
 * Circuit breaker: si algo SISTEMÁTICO se rompe (cambia un j_id del form
 * JSF, cambia el manejo de sesión, la BJN empieza a bloquear) todos los
 * meses fallan en cadena — sin este corte, el backfill se pasaría ~1.5h
 * golpeando infraestructura estatal para terminar con el corpus entero
 * marcado en error. 5 meses consecutivos es margen de sobra para un
 * bache real (mes raro, hueco de red puntual) sin tapar un fallo real.
 */
export const MAX_MESES_ERROR_CONSECUTIVOS = 5;

/** año*100+mes → clave de partición en scraper_estado.año (INTEGER). */
export function periodoDe(anio: number, mes: number): number {
  return anio * 100 + mes;
}

export function ultimoDiaDelMes(anio: number, mes: number): number {
  return new Date(anio, mes, 0).getDate();
}

// ── Cliente Seam ────────────────────────────────────────────

interface SesionBjn {
  cookie: string;
}

async function fetchBjn(
  url: string,
  init: RequestInit,
  timeoutMs = 45_000
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

/** Abre sesión: GET a la búsqueda selectiva y captura el JSESSIONID. */
async function crearSesion(): Promise<SesionBjn> {
  const res = await fetchBjn(`${BASE}/busquedaSelectiva.seam`, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} al abrir sesión BJN`);
  const setCookies = res.headers.getSetCookie();
  const jsid = setCookies
    .map(c => /JSESSIONID=([^;]+)/.exec(c)?.[1])
    .find(Boolean);
  if (!jsid) throw new Error("BJN no devolvió JSESSIONID");
  await res.arrayBuffer(); // drenar el body
  return { cookie: `JSESSIONID=${jsid}` };
}

/** POST AJAX RichFaces (form-urlencoded) dentro de la sesión. */
async function postAjax(
  sesion: SesionBjn,
  params: Record<string, string>
): Promise<string> {
  const body = new URLSearchParams({
    AJAXREQUEST: "_viewRoot",
    "javax.faces.ViewState": "j_id1",
    "AJAX:EVENTS_COUNT": "1",
    ...params,
  });
  let ultimoError: unknown = null;
  for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
    try {
      const res = await fetchBjn(`${BASE}/busquedaSelectiva.seam`, {
        method: "POST",
        headers: {
          "User-Agent": USER_AGENT,
          Cookie: sesion.cookie,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      ultimoError = err;
      if (intento < MAX_REINTENTOS) {
        await dormir(BACKOFF_BASE_MS * Math.pow(2, intento - 1));
      }
    }
  }
  throw new Error(`POST BJN falló tras ${MAX_REINTENTOS} intentos: ${ultimoError}`);
}

/**
 * Dispara la búsqueda selectiva de un mes: sin texto, todas las
 * sedes/tipos/importancias, orden por fecha ascendente. Los
 * checkboxes van SIEMPRE (ver gotcha arriba).
 */
async function buscarMes(
  sesion: SesionBjn,
  anio: number,
  mes: number
): Promise<ResultadoGrilla> {
  const mm = String(mes).padStart(2, "0");
  const hasta = ultimoDiaDelMes(anio, mes);
  const xml = await postAjax(sesion, {
    formBusqueda: "formBusqueda",
    "formBusqueda:j_id20:j_id120:cajaQuery": "",
    "formBusqueda:j_id20:j_id23:fechaDesdeCalInputDate": `01/${mm}/${anio}`,
    "formBusqueda:j_id20:j_id147:fechaHastaCalInputDate": `${hasta}/${mm}/${anio}`,
    "formBusqueda:j_id20:j_id105:todosLosTipos": "on",
    "formBusqueda:j_id20:decorImportancia:todasLasImportancias": "on",
    "formBusqueda:j_id20:j_id240:j_id248": "FECHA_ASCENDENTE",
    "formBusqueda:j_id20:Search": "formBusqueda:j_id20:Search",
  });
  return parsearGrilla(xml);
}

/** Avanza a la página siguiente de la grilla actual. */
async function paginaSiguiente(sesion: SesionBjn): Promise<ResultadoGrilla> {
  const xml = await postAjax(sesion, {
    formResultados: "formResultados",
    "formResultados:sigLink": "formResultados:sigLink",
  });
  return parsearGrilla(xml);
}

/**
 * Baja la ficha de una fila: POST que la selecciona en la
 * conversación Seam + GET de hojaInsumo2.seam. Devuelve el HTML
 * crudo de la ficha.
 */
async function descargarFicha(
  sesion: SesionBjn,
  fila: FilaGrilla,
  cid: string
): Promise<string> {
  await postAjax(sesion, {
    formResultados: "formResultados",
    [`formResultados:dataTable:${fila.indice}:linkTituloSentencia`]:
      `formResultados:dataTable:${fila.indice}:linkTituloSentencia`,
  });
  await dormir(PAUSA_MS);

  const res = await fetchBjn(`${BASE}/hojaInsumo2.seam?cid=${cid}`, {
    headers: {
      "User-Agent": USER_AGENT,
      Cookie: sesion.cookie,
      Accept: "text/html",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} en hojaInsumo2`);
  return await res.text();
}

// ── Persistencia ────────────────────────────────────────────

async function guardarSentencia(
  fuenteId: string,
  fila: FilaGrilla,
  periodo: number,
  estado: "completado" | "error",
  html: string | null,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO raw_bjn_sentencias
      (fuente_id, numero, sede, tipo, fecha_sentencia, periodo, estado, html, error_msg)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (fuente_id) DO UPDATE SET
      estado = EXCLUDED.estado,
      html = COALESCE(EXCLUDED.html, raw_bjn_sentencias.html),
      error_msg = EXCLUDED.error_msg,
      fecha_scraping = NOW()
    `,
    [
      fuenteId,
      fila.numero,
      fila.sede,
      fila.tipo,
      fechaAIso(fila.fecha),
      periodo,
      estado,
      html,
      errorMsg,
    ]
  );
}

/** fuente_ids ya completados de un periodo (para reanudar barato). */
async function fuentesCompletadas(periodo: number): Promise<Set<string>> {
  const r = await pool.query<{ fuente_id: string }>(
    `SELECT fuente_id FROM raw_bjn_sentencias WHERE periodo = $1 AND estado = 'completado'`,
    [periodo]
  );
  return new Set(r.rows.map(x => x.fuente_id));
}

async function marcarPeriodo(
  periodo: number,
  estado: "completado" | "error",
  filas: number,
  errorMsg: string | null
): Promise<void> {
  await pool.query(
    `
    INSERT INTO scraper_estado (scraper_nombre, año, estado, filas, error_msg, ultima_corrida)
    VALUES ($1, $2, $3, $4, $5, NOW())
    ON CONFLICT (scraper_nombre, año) DO UPDATE SET
      estado = EXCLUDED.estado,
      filas = EXCLUDED.filas,
      error_msg = EXCLUDED.error_msg,
      ultima_corrida = NOW()
    `,
    [SCRAPER_NOMBRE, periodo, estado, filas, errorMsg]
  );
}

async function periodosCompletados(): Promise<Set<number>> {
  const r = await pool.query<{ año: number }>(
    `SELECT año FROM scraper_estado WHERE scraper_nombre = $1 AND estado = 'completado'`,
    [SCRAPER_NOMBRE]
  );
  return new Set(r.rows.map(x => x.año));
}

// ── Loop principal ──────────────────────────────────────────

/**
 * El periodo actual y el anterior nunca se saltean aunque estén
 * 'completado': el Depto. de Jurisprudencia carga sentencias con
 * semanas de retraso, así que los meses recientes siguen creciendo.
 */
export function debeSaltearPeriodo(
  periodo: number,
  periodoActual: number,
  periodoAnterior: number,
  completados: Set<number>
): boolean {
  if (!completados.has(periodo)) return false;
  if (periodo === periodoActual || periodo === periodoAnterior) return false;
  return true;
}

/**
 * Circuit breaker del backfill: true si hay que ABORTAR el loop de meses
 * porque se acumularon demasiados meses seguidos en error (ver comentario
 * de MAX_MESES_ERROR_CONSECUTIVOS). Un solo mes en error es normal y se
 * reintenta solo en la próxima corrida; una RACHA es la señal de que algo
 * sistemático se rompió y seguir insistiendo solo maltrata la BJN.
 */
export function debeAbortarPorErrores(erroresConsecutivos: number, max: number): boolean {
  return erroresConsecutivos >= max;
}

interface ResultadoMes {
  guardadas: number;
  errores: number;
  saltadas: number;
}

/**
 * Procesa un mes: busca, pagina y baja las fichas de todas las
 * filas nuevas. `limite` (debug) corta tras N fichas bajadas.
 */
async function procesarMes(
  anio: number,
  mes: number,
  dryRun: boolean,
  limite: number | undefined,
  bajadasPrevias: number
): Promise<ResultadoMes> {
  const periodo = periodoDe(anio, mes);
  const yaHechas = dryRun ? new Set<string>() : await fuentesCompletadas(periodo);

  const sesion = await crearSesion();
  await dormir(PAUSA_MS);

  let grilla = await buscarMes(sesion, anio, mes);
  await dormir(PAUSA_MS);

  if (grilla.total === 0) {
    console.log(`    ${anio}-${String(mes).padStart(2, "0")}: 0 sentencias.`);
    return { guardadas: 0, errores: 0, saltadas: 0 };
  }

  const paginasEsperadas = Math.ceil(grilla.total / FILAS_POR_PAGINA);
  console.log(
    `    ${anio}-${String(mes).padStart(2, "0")}: ${grilla.total} sentencias, ` +
      `${paginasEsperadas} páginas${yaHechas.size ? ` (${yaHechas.size} ya bajadas)` : ""}.`
  );

  let guardadas = 0;
  let errores = 0;
  let saltadas = 0;
  let firmaPaginaAnterior = "";

  for (let pagina = 1; pagina <= paginasEsperadas; pagina++) {
    if (pagina > 1) {
      grilla = await paginaSiguiente(sesion);
      await dormir(PAUSA_MS);
    }
    if (grilla.filas.length === 0) break;

    // Guard anti-loop: si la BJN devuelve la misma página dos veces
    // (fin real de resultados aunque falten páginas "esperadas"), cortar.
    const firma = grilla.filas.map(f => `${f.numero}|${f.sede}`).join(";");
    if (firma === firmaPaginaAnterior) break;
    firmaPaginaAnterior = firma;

    for (const fila of grilla.filas) {
      if (limite !== undefined && bajadasPrevias + guardadas >= limite) {
        return { guardadas, errores, saltadas };
      }
      const fuenteId = construirFuenteId(fila);
      if (yaHechas.has(fuenteId)) {
        saltadas++;
        continue;
      }

      try {
        if (!grilla.cid) throw new Error("grilla sin cid de conversación");
        const html = await descargarFicha(sesion, fila, grilla.cid);
        await dormir(PAUSA_MS);

        const ficha = parsearFicha(html);
        if (!ficha) throw new Error("la ficha no parsea (¿sesión vencida?)");

        if (!dryRun) await guardarSentencia(fuenteId, fila, periodo, "completado", html, null);
        guardadas++;
        console.log(
          `      ✓ ${fila.numero} ${fila.fecha} ${fila.sede} (${(html.length / 1024).toFixed(0)} KB)`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errores++;
        if (!dryRun) await guardarSentencia(fuenteId, fila, periodo, "error", null, msg);
        console.log(`      ✗ ${fila.numero} ${fila.fecha}: ${msg}`);
      }
    }
  }

  return { guardadas, errores, saltadas };
}

export interface SentenciasBjnOpts {
  dryRun: boolean;
  /** "YYYY-MM" para procesar un único mes (debug/reintento). */
  soloMes?: string;
  /** Cap global de fichas a bajar en esta corrida (debug). */
  limite?: number;
}

export async function sentenciasBjn(opts: SentenciasBjnOpts): Promise<number> {
  const { dryRun, soloMes, limite } = opts;
  const ahora = new Date();
  const periodoActual = periodoDe(ahora.getFullYear(), ahora.getMonth() + 1);
  const mesPrevio = new Date(ahora.getFullYear(), ahora.getMonth() - 1, 1);
  const periodoAnterior = periodoDe(mesPrevio.getFullYear(), mesPrevio.getMonth() + 1);

  console.log("━".repeat(64));
  console.log("  Scraper BJN - Jurisprudencia (SCJ + Tribunales de Apelaciones)");
  console.log("━".repeat(64));
  console.log(`  Modo:  ${dryRun ? "DRY RUN (no escribe en la base)" : "EXECUTE"}`);
  console.log(`  Pausa: ${PAUSA_MS} ms entre requests (secuencial por diseño)`);

  let periodos: Array<[number, number]>;
  if (soloMes) {
    const m = /^(\d{4})-(\d{2})$/.exec(soloMes);
    if (!m) throw new Error(`--solo-mes inválido: "${soloMes}" (esperado YYYY-MM)`);
    periodos = [[Number(m[1]), Number(m[2])]];
  } else {
    periodos = [];
    for (let anio = AÑO_INICIO; anio <= ahora.getFullYear(); anio++) {
      const mesFin = anio === ahora.getFullYear() ? ahora.getMonth() + 1 : 12;
      for (let mes = 1; mes <= mesFin; mes++) periodos.push([anio, mes]);
    }
  }

  const completados = soloMes ? new Set<number>() : await periodosCompletados();
  console.log(`  Meses: ${periodos.length}${soloMes ? " (solo-mes)" : ""}${limite ? ` · límite ${limite} fichas` : ""}`);
  console.log("━".repeat(64));

  const t0 = Date.now();
  let totalGuardadas = 0;
  // Racha de meses consecutivos terminados en error (se resetea a 0 en
  // cada mes OK). Alimenta el circuit breaker: ver MAX_MESES_ERROR_CONSECUTIVOS.
  let erroresConsecutivos = 0;
  let ultimoError: string | null = null;

  for (const [anio, mes] of periodos) {
    const periodo = periodoDe(anio, mes);
    if (debeSaltearPeriodo(periodo, periodoActual, periodoAnterior, completados)) continue;

    try {
      const r = await procesarMes(anio, mes, dryRun, limite, totalGuardadas);
      totalGuardadas += r.guardadas;
      const cortoLimite = limite !== undefined && totalGuardadas >= limite;
      const mesOk = r.errores === 0 && !cortoLimite;
      // Con errores o corte por límite el mes queda 'error' para
      // reintentarse entero en la próxima corrida (reanudar es barato).
      if (!dryRun) {
        await marcarPeriodo(
          periodo,
          mesOk ? "completado" : "error",
          r.guardadas + r.saltadas,
          r.errores > 0 ? `${r.errores} fichas con error` : cortoLimite ? "corte por --limite" : null
        );
      }
      if (mesOk) {
        erroresConsecutivos = 0;
      } else if (r.errores > 0) {
        // El corte por --limite no cuenta como error sistemático: es
        // el debug cortando adrede, no la BJN rompiéndose.
        erroresConsecutivos++;
        ultimoError = `${r.errores} fichas con error en ${anio}-${String(mes).padStart(2, "0")}`;
      }
      if (cortoLimite) {
        console.log(`\n  ⏸ Corte por --limite=${limite}.`);
        break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!dryRun) await marcarPeriodo(periodo, "error", 0, msg);
      console.log(`    ✗ ${anio}-${String(mes).padStart(2, "0")} falló: ${msg}`);
      erroresConsecutivos++;
      ultimoError = msg;
    }

    if (debeAbortarPorErrores(erroresConsecutivos, MAX_MESES_ERROR_CONSECUTIVOS)) {
      throw new Error(
        `Circuit breaker: ${erroresConsecutivos} meses consecutivos en error ` +
          `(máx ${MAX_MESES_ERROR_CONSECUTIVOS}). Último error: ${ultimoError}. ` +
          `Probable fallo sistemático (form JSF, sesión, o bloqueo de la BJN) — se corta ` +
          `para no seguir golpeando infraestructura estatal.`
      );
    }
  }

  const min = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(`\n  Total fichas bajadas: ${totalGuardadas} en ${min} min`);
  if (dryRun) console.log(`\n  ℹ Esto fue un DRY RUN. No se escribió nada en la base.`);

  return totalGuardadas;
}
