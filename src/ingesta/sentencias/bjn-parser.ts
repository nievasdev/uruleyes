/**
 * bjn-parser.ts
 * ──────────────────────────────────────────────────────────
 * Parsers PUROS para la Base de Jurisprudencia Nacional
 * (bjn.poderjudicial.gub.uy/BJNPUBLICA — app JSF/Seam legacy).
 * Sin IO: reciben el XML/HTML crudo y devuelven estructuras.
 * El cliente HTTP y el loop de scraping viven en
 * sentencias-bjn.ts; separados para poder testearlos con
 * fixtures reales sin red.
 *
 * Dos documentos distintos:
 *  - la GRILLA de resultados de busquedaSelectiva.seam
 *    (respuesta parcial AJAX de RichFaces, es un <html> entero):
 *    filas `formResultados:dataTable:<i>:linkTituloSentencia`
 *    con fecha/tipo/número/sede/procedimiento, un contador
 *    "N resultado/s" y el `cid` de conversación Seam que después
 *    se usa para abrir la ficha.
 *  - la FICHA (hojaInsumo2.seam?cid=): metadata curada por el
 *    Depto. de Jurisprudencia (número, sede, importancia, tipo,
 *    fecha, IUE, procedimiento, materias, firmantes, redactores,
 *    descriptores jerárquicos de tesauro, resumen) + el texto
 *    completo de la sentencia en #textoSentenciaBox.
 * ──────────────────────────────────────────────────────────
 */

import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";

export interface FilaGrilla {
  /** Índice de la fila dentro de la página actual (0-9). */
  indice: number;
  fecha: string;
  tipo: string;
  numero: string;
  sede: string;
  procedimiento: string;
}

export interface ResultadoGrilla {
  /** Total de sentencias que matchean la búsqueda (todas las páginas). */
  total: number;
  /** Conversación Seam para abrir fichas (cambia entre búsquedas/páginas). */
  cid: string | null;
  filas: FilaGrilla[];
}

/**
 * Parsea la respuesta AJAX de una búsqueda selectiva (o de un
 * cambio de página). Si la búsqueda no devolvió nada, total=0 y
 * filas=[] — no es un error.
 */
export function parsearGrilla(xml: string): ResultadoGrilla {
  const total = Number(/(\d+) resultado\/s/.exec(xml)?.[1] ?? 0);
  const cid = /hojaInsumo2\.seam\?cid=(\d+)/.exec(xml)?.[1] ?? null;

  // El id `dataTable:<i>:linkTituloSentencia` NO está como atributo id del
  // <a> — solo aparece dentro del JS del onclick (A4J.AJAX.Submit params).
  // Por eso las filas se recortan por regex y las celdas se leen con
  // cheerio sobre cada bloque <tr> individual.
  const filas: FilaGrilla[] = [];
  const bloques = xml.match(/<tr class="rich-table-row[\s\S]*?<\/tr>/g) ?? [];

  for (const bloque of bloques) {
    const indice = /dataTable:(\d+):linkTituloSentencia/.exec(bloque);
    if (!indice) continue;

    // Envuelto en <table>: un <tr> suelto sería descartado por el parser HTML.
    const $ = cheerio.load(`<table><tbody>${bloque}</tbody></table>`);
    // Celdas visibles de la fila: fecha | tipo | número | sede | procedimiento.
    const celdas = $("td")
      .map((_i, td) => $(td).text().replace(/\s+/g, " ").trim())
      .get()
      .filter(t => t.length > 0);

    filas.push({
      indice: Number(indice[1]),
      fecha: celdas[0] ?? "",
      tipo: celdas[1] ?? "",
      numero: celdas[2] ?? "",
      sede: celdas[3] ?? "",
      procedimiento: celdas[4] ?? "",
    });
  }

  return { total, cid, filas };
}

export interface FichaSentencia {
  numero: string;
  sede: string;
  importancia: string;
  tipo: string;
  /** dd/MM/yyyy tal como viene de la BJN. */
  fecha: string;
  iue: string;
  procedimiento: string;
  materias: string[];
  firmantes: string[];
  redactores: string[];
  /** Caminos jerárquicos del tesauro, ej. "DERECHO CIVIL->ARRENDAMIENTO->DESALOJO". */
  descriptores: string[];
  resumen: string;
  /** Texto completo de la sentencia, párrafos unidos con \n. */
  texto: string;
}

/** Texto de una celda, colapsando espacios. */
function textoCelda($: cheerio.CheerioAPI, el: AnyNode): string {
  return $(el).text().replace(/\s+/g, " ").trim();
}

/**
 * Busca la tabla cuyo primer header sea `titulo` y devuelve el
 * texto de sus celdas de datos, en orden. Las fichas de la BJN
 * son tablas RichFaces: <thead> con los labels, <tbody> con una
 * fila de datos.
 */
function celdasDeTabla($: cheerio.CheerioAPI, titulo: string): string[] {
  let resultado: string[] = [];
  $("table").each((_, tabla) => {
    if (resultado.length > 0) return;
    const headers = $(tabla)
      .find("thead th")
      .map((_i, th) => textoCelda($, th))
      .get();
    if (headers[0] !== titulo) return;
    resultado = $(tabla)
      .find("> tbody > tr > td, tbody tr td")
      .map((_i, td) => textoCelda($, td))
      .get();
  });
  return resultado;
}

/**
 * Filas nombre/cargo de las grillas de firmantes/redactores
 * (#gridFirmantes / #gridRedactores). Devuelve solo los nombres
 * ("Dra. Nilza SALVO LOPEZ DE ALDA") — el cargo es casi siempre
 * "Ministro Trib.Apela."/"Ministro S.C.J." y no aporta búsqueda.
 */
function nombresDeGrid($: cheerio.CheerioAPI, idGrid: string): string[] {
  const nombres: string[] = [];
  $(`[id='${idGrid}'] tr`).each((_, tr) => {
    const celdas = $(tr)
      .find("td")
      .map((_i, td) => textoCelda($, td))
      .get()
      .filter(t => t.length > 0);
    if (celdas.length >= 1 && celdas[0]) nombres.push(celdas[0]);
  });
  return nombres;
}

/**
 * Parsea la ficha completa (hojaInsumo2.seam). Devuelve null si
 * el HTML no parece una ficha (sin #textoSentenciaBox ni tabla
 * de metadata) — típicamente una sesión vencida que redirigió.
 */
export function parsearFicha(html: string): FichaSentencia | null {
  const $ = cheerio.load(html);

  // Tabla 1: Número | Sede | Importancia | Tipo
  const meta1 = celdasDeTabla($, "Número");
  // Tabla 2: Fecha | Ficha | Procedimiento (a veces + Materias como subtabla)
  const meta2 = celdasDeTabla($, "Fecha");

  const parrafos = $("#textoSentenciaBox p")
    .map((_i, p) => $(p).text().replace(/\s+/g, " ").trim())
    .get()
    .filter(t => t.length > 0);

  if (meta1.length === 0 && parrafos.length === 0) return null;

  // Materias: sección propia (subtabla "Materias" dentro de la tabla Fecha).
  const materias: string[] = [];
  $("th").each((_, th) => {
    if (textoCelda($, th) !== "Materias") return;
    $(th)
      .closest("table")
      .find("td")
      .each((_i, td) => {
        const t = textoCelda($, td);
        if (t) materias.push(t);
      });
  });

  // Descriptores: tabla "Abstract", columna "Camino" (caminos de tesauro).
  const descriptores = celdasDeTabla($, "Abstract")
    .map(c => c.replace(/->\s*$/, "").trim())
    .filter(c => c.includes("->") || c.length > 3);

  const resumen = celdasDeTabla($, "Resumen").join(" ").trim();

  // meta2 defensivo: la subtabla Materias puede inyectar celdas extra;
  // fecha=dd/MM/yyyy e IUE tienen forma fija, se validan por regex.
  const fecha = meta2.find(c => /^\d{2}\/\d{2}\/\d{4}$/.test(c)) ?? "";
  const iue = meta2.find(c => /^\d+-\d+\/\d{4}$/.test(c)) ?? "";
  const procedimiento =
    meta2.find(c => c !== fecha && c !== iue && c.length > 3 && !materias.includes(c)) ?? "";

  return {
    numero: meta1[0] ?? "",
    sede: meta1[1] ?? "",
    importancia: meta1[2] ?? "",
    tipo: meta1[3] ?? "",
    fecha,
    iue,
    procedimiento,
    materias,
    firmantes: nombresDeGrid($, "gridFirmantes"),
    redactores: nombresDeGrid($, "gridRedactores"),
    descriptores,
    resumen,
    texto: parrafos.join("\n"),
  };
}

export interface NumeroSentencia {
  /** Número limpio sin ceros a la izquierda ni prefijos, ej. "68". */
  numero: string;
  anio: number | null;
  /** Prefijo "i" (interlocutorias en numeración vieja) u otros. */
  prefijo: string;
}

/**
 * Normaliza los formatos de número que aparecen en la BJN:
 *   "67/2018"           → { numero: "67", anio: 2018 }
 *   "i147/2009"         → { numero: "147", anio: 2009, prefijo: "i" }
 *   "0006-000068/2013"  → { numero: "6-68", anio: 2013 }  (sede-numero con ceros)
 *   "SEF-0011-000123/2020" → conserva el prefijo alfabético
 */
export function normalizarNumero(crudo: string): NumeroSentencia {
  const limpio = crudo.trim();
  const m = /^([A-Za-z-]*?)(\d[\d-]*)\/(\d{4})$/.exec(limpio);
  if (!m) return { numero: limpio, anio: null, prefijo: "" };

  const prefijo = m[1].replace(/-+$/, "");
  const numero = m[2]
    .split("-")
    .map(p => String(Number(p)))
    .join("-");
  return { numero, anio: Number(m[3]), prefijo };
}

/** "dd/MM/yyyy" → "yyyy-MM-dd" (o null si no parsea). */
export function fechaAIso(fecha: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(fecha.trim());
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/**
 * fuente_id determinístico y único por sentencia:
 * `bjn-<sede slug>-<prefijo->-<numero>-<anio>` (el prefijo, si existe, va
 * separado por guion — NO pegado al número) +, si hace falta desambiguar
 * (misma sede reutiliza números entre definitivas e interlocutorias), el
 * tipo abreviado.
 * Ej sin prefijo: "bjn-tribunal-apelaciones-civil-1t-67-2018".
 * Ej con prefijo: "i147/2009" → "bjn-tribunal-apelaciones-civil-1t-i-147-2009".
 *
 * FORMATO CONGELADO: es la clave estable ya escrita en `raw_bjn_sentencias`
 * y `sentencias` (hay tests que la fijan). NO cambiar esta función sin un
 * plan de migración — cambiar el formato huerfanaría todas las filas
 * existentes (fuente_id ya no matchearía nada).
 */
export function construirFuenteId(ficha: Pick<FichaSentencia, "sede" | "numero" | "tipo" | "fecha">): string {
  const sede = ficha.sede
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[º°]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const { numero, anio, prefijo } = normalizarNumero(ficha.numero);
  const tipo = ficha.tipo.toLowerCase().startsWith("inter") ? "-int" : "";
  return `bjn-${sede}-${prefijo}${prefijo ? "-" : ""}${numero}-${anio ?? "sf"}${tipo}`;
}
