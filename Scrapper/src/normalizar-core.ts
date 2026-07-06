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

export interface ArticuloParseado {
  ordinal: number;
  numero: string;   // "1", "Unico", "2 bis", ...
  texto: string;
  notas: string | null;
}

export interface LeyParseada {
  titulo: string | null;
  fechaPromulgacion: string | null; // ISO YYYY-MM-DD
  fechaPublicacion: string | null;
  firmantes: string | null;
  articulos: ArticuloParseado[];
  textoCompleto: string | null;
  sinAcceso: boolean;
}

function fechaDdMmAaaa(texto: string, etiqueta: string): string | null {
  const m = new RegExp(`${etiqueta}:\\s*(\\d{2})/(\\d{2})/(\\d{4})`).exec(texto);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

function limpiarTexto(s: string): string {
  return s.replace(/ /g, " ").replace(/[ \t]+\n/g, "\n").trim();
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
  };

  if (/Acceso no v[áa]lido/i.test(html)) {
    return { ...vacio, sinAcceso: true };
  }

  const $ = cheerio.load(html);
  const textoPlano = $("body").text();

  const titulo = limpiarTexto($("h2").first().text()) || null;
  const fechaPromulgacion = fechaDdMmAaaa(textoPlano, "Promulgaci[óo]n");
  const fechaPublicacion = fechaDdMmAaaa(textoPlano, "Publicaci[óo]n");

  const articulos: ArticuloParseado[] = [];
  $("h4").each((_i, h4) => {
    const encabezado = limpiarTexto($(h4).text());
    const m = /Art[íi]culo\s+(.+)/i.exec(encabezado);
    if (!m) return;

    const partesTexto: string[] = [];
    const partesNotas: string[] = [];
    // Hermanos siguientes hasta el próximo <h4> (estructura plana de IMPO).
    let nodo = $(h4).next();
    while (nodo.length && !nodo.is("h4")) {
      if (nodo.is("pre")) {
        const t = limpiarTexto(nodo.text());
        if (t) (nodo.hasClass("italica") ? partesNotas : partesTexto).push(t);
      }
      // El <pre> de firmantes viene después de <br class="limpiar">:
      // no pertenece al último artículo.
      if (nodo.is("br.limpiar")) break;
      nodo = nodo.next();
    }

    const texto = partesTexto.join("\n\n");
    if (!texto) return;
    articulos.push({
      ordinal: articulos.length + 1,
      numero: m[1].trim(),
      texto,
      notas: partesNotas.length ? partesNotas.join("\n\n") : null,
    });
  });

  const firmantes = limpiarTexto($("br.limpiar").next("pre").text()) || null;

  const textoCompleto = articulos.length
    ? articulos.map(a => `Artículo ${a.numero}\n${a.texto}`).join("\n\n")
    : null;

  return { titulo, fechaPromulgacion, fechaPublicacion, firmantes, articulos, textoCompleto, sinAcceso: false };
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
