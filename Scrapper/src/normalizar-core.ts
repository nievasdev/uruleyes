/**
 * normalizar-core.ts
 * ──────────────────────────────────────────────────────────
 * Parser puro del HTML de IMPO, SIN dependencia de la base de datos.
 * Aislado (mismo patrón que embeddings-core.ts) para que el test
 * unitario de parsearHtmlImpo no arrastre ./db — que tira si no hay
 * DATABASE_URL/TEST_DATABASE_URL en el entorno (rompía en CI, que no
 * tiene Postgres para el runner de tests unitarios).
 * ──────────────────────────────────────────────────────────
 */

import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";

export interface ArticuloParseado {
  ordinal: number;
  numero: string;   // "1", "Unico", "2 bis", ...
  texto: string;
  notas: string | null;
  linkOriginal: string | null; // href de la nota "TEXTO ORIGINAL", ej. "/bases/leyes-originales/8569-1929/1"
}

export interface LeyParseada {
  titulo: string | null;
  fechaPromulgacion: string | null; // ISO YYYY-MM-DD
  fechaPublicacion: string | null;
  firmantes: string | null;
  articulos: ArticuloParseado[];
  textoCompleto: string | null;
  sinAcceso: boolean;
  vigencia: "vigente" | "derogada";
  derogadaPor: string | null; // "Decreto Ley Nº 10.174 de 23/06/1942 artículo 6"
}

function fechaDdMmAaaa(texto: string, etiqueta: string): string | null {
  const m = new RegExp(`${etiqueta}:\\s*(\\d{2})/(\\d{2})/(\\d{4})`).exec(texto);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

function limpiarTexto(s: string): string {
  return s.replace(/ /g, " ").replace(/[ \t]+\n/g, "\n").trim();
}

/**
 * Recolecta el cuerpo de un artículo: junta los <pre> hermanos siguientes
 * a `h4` hasta el próximo <h4> o <br class="limpiar"> (estructura plana de
 * IMPO, usada tanto en la ficha "actualizada" como en el documento
 * "original"). Separa el texto normal de las notas (pre.italica).
 */
function recolectarCuerpoArticulo(
  $: cheerio.CheerioAPI,
  h4: AnyNode
): { texto: string; notasNodos: cheerio.Cheerio<AnyNode>[] } {
  const partesTexto: string[] = [];
  const notasNodos: cheerio.Cheerio<AnyNode>[] = [];
  let nodo = $(h4).next();
  while (nodo.length && !nodo.is("h4")) {
    if (nodo.is("pre")) {
      const t = limpiarTexto(nodo.text());
      if (nodo.hasClass("italica")) {
        if (t) notasNodos.push(nodo);
      } else if (t) {
        partesTexto.push(t);
      }
    }
    // El <pre> de firmantes viene después de <br class="limpiar">:
    // no pertenece al último artículo.
    if (nodo.is("br.limpiar")) break;
    nodo = nodo.next();
  }
  return { texto: partesTexto.join("\n\n"), notasNodos };
}

/**
 * Busca, dentro de los nodos de nota (pre.italica) de un artículo, el
 * primer link "TEXTO ORIGINAL" hacia un documento original. Cuando un
 * artículo tuvo varias redacciones, la nota lista versiones de la más
 * nueva a la más vieja: el PRIMER link con "originales" en el href es
 * el que corresponde (verificado contra IMPO). Los links de "Derogada/o
 * por" apuntan a /bases/leyes/... (sin "originales"), así que no se
 * confunden con este.
 */
function extraerLinkOriginal($: cheerio.CheerioAPI, notasNodos: cheerio.Cheerio<AnyNode>[]): string | null {
  for (const nodo of notasNodos) {
    const href = nodo
      .find("a.linkFicha")
      .toArray()
      .map(a => $(a).attr("href"))
      .find(h => h && h.includes("originales"));
    if (href) return href;
  }
  return null;
}

/**
 * Parsea el HTML de una ficha de ley de IMPO. Estructura conocida:
 *   <h2>TITULO</h2> ... <h5>Promulgación: dd/mm/aaaa</h5> ...
 *   <a name="N"></a><h4><a>Artículo N</a></h4><pre>texto</pre>
 *   <pre class="italica">notas</pre> ... <br class="limpiar"><pre>FIRMANTES</pre>
 */
export function parsearHtmlImpo(html: string): LeyParseada {
  const vacio: LeyParseada = {
    titulo: null, fechaPromulgacion: null, fechaPublicacion: null,
    firmantes: null, articulos: [], textoCompleto: null, sinAcceso: false,
    vigencia: "vigente", derogadaPor: null,
  };

  if (/Acceso no v[áa]lido/i.test(html)) {
    return { ...vacio, sinAcceso: true };
  }

  const $ = cheerio.load(html);
  const textoPlano = $("body").text();

  const titulo = limpiarTexto($("h2").first().text()) || null;
  const fechaPromulgacion = fechaDdMmAaaa(textoPlano, "Promulgaci[óo]n");
  const fechaPublicacion = fechaDdMmAaaa(textoPlano, "Publicaci[óo]n");

  // Aviso de derogación a nivel de norma: IMPO lo pone en un
  // <pre class="italica"> del encabezado de la ficha, ANTES del primer
  // <h4> de artículo ("Derogada/o por: Ley Nº ... artículo N."). Los
  // avisos por artículo van después de su <h4>, así que se excluyen
  // exigiendo que no haya ningún <h4> entre los hermanos anteriores.
  let derogadaPor: string | null = null;
  $("pre.italica").each((_i, el) => {
    if (derogadaPor) return;
    const nodo = $(el);
    if (nodo.prevAll("h4").length > 0) return; // pertenece a un artículo
    const m = /^Derogad[oa](?:\/o)?\s+por:\s*([\s\S]+)/i.exec(limpiarTexto(nodo.text()));
    if (m) derogadaPor = m[1].replace(/\s+/g, " ").replace(/\.\s*$/, "").trim();
  });

  const articulos: ArticuloParseado[] = [];
  $("h4").each((_i, h4) => {
    const encabezado = limpiarTexto($(h4).text());
    const m = /Art[íi]culo\s+(.+)/i.exec(encabezado);
    if (!m) return;

    const { texto, notasNodos } = recolectarCuerpoArticulo($, h4);
    if (!texto) return;
    const notas = notasNodos.map(n => limpiarTexto(n.text()));
    articulos.push({
      ordinal: articulos.length + 1,
      numero: m[1].trim(),
      texto,
      notas: notas.length ? notas.join("\n\n") : null,
      linkOriginal: extraerLinkOriginal($, notasNodos),
    });
  });

  const firmantes = limpiarTexto($("br.limpiar").next("pre").text()) || null;

  const textoCompleto = articulos.length
    ? articulos.map(a => `Artículo ${a.numero}\n${a.texto}`).join("\n\n")
    : null;

  return {
    titulo, fechaPromulgacion, fechaPublicacion, firmantes, articulos, textoCompleto,
    sinAcceso: false,
    vigencia: derogadaPor ? "derogada" : "vigente",
    derogadaPor,
  };
}

/**
 * Extrae el texto de un artículo puntual desde el HTML de un documento
 * "original" de IMPO (misma estructura plana que la ficha "actualizada":
 * <a name="N"></a><h4>...</h4><pre>texto</pre>...). Busca el ancla `a[name=ancla]`,
 * avanza al <h4> siguiente y junta los <pre> hermanos hasta el próximo
 * <h4> o <br class="limpiar">. Devuelve null si no encuentra el ancla o
 * el artículo queda sin texto.
 */
export function extraerArticuloOriginal(html: string, ancla: string): string | null {
  const $ = cheerio.load(html);
  const nombre = $(`a[name="${ancla}"]`).first();
  if (nombre.length === 0) return null;

  let h4 = nombre.next();
  while (h4.length && !h4.is("h4")) h4 = h4.next();
  if (h4.length === 0) return null;

  const { texto } = recolectarCuerpoArticulo($, h4.get(0)!);
  return texto || null;
}

/** Convierte la Fecha del payload del Parlamento (ISO o DD-MM-YYYY HH:MM) a ISO. */
export function fechaPayload(fecha: string | undefined): string | null {
  if (!fecha) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(fecha);
  if (iso) return iso[0];
  const latam = /^(\d{2})-(\d{2})-(\d{4})/.exec(fecha);
  if (latam) return `${latam[3]}-${latam[2]}-${latam[1]}`;
  return null;
}
