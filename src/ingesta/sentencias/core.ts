/**
 * sentencias-core.ts
 * ──────────────────────────────────────────────────────────
 * Lógica PURA de la normalización de jurisprudencia (sin IO):
 * extracción de citas normativas del texto de una sentencia.
 * El pipeline con base de datos vive en normalizar-sentencias.ts.
 *
 * Las citas son el puente jurisprudencia ↔ legislación: permiten
 * mostrar "sentencias que aplican esta ley" en la ficha de cada
 * norma. La extracción es deliberadamente CONSERVADORA (regex
 * sobre formas de cita convencionales): una cita perdida es un
 * costo menor; una cita inventada contamina el cruce.
 * ──────────────────────────────────────────────────────────
 */

export interface CitaNormativa {
  /** 'ley' | 'decreto' | 'decreto_ley' | 'codigo' | 'constitucion' */
  tipoNorma: string;
  /** Número de la norma (ley 19889 → 19889). NULL para códigos/constitución. */
  numeroNorma: number | null;
  /** Año de la norma — solo decretos, cuya numeración reinicia por año. */
  anioNorma?: number | null;
  /** Nombre canónico del código citado (solo tipoNorma='codigo'). */
  codigo?: string;
  /** Artículo citado si la cita lo adjunta ("art. 64 de la ley 19.315"). */
  articulo: string | null;
  /** Fragmento textual original de la cita (recortado). */
  citaTexto: string;
}

/** Códigos uruguayos reconocidos: variante en el texto → nombre canónico. */
const CODIGOS: Array<[RegExp, string]> = [
  [/c[oó]digo\s+general\s+del\s+proceso|(?<![a-z])c\.?\s*g\.?\s*p\.?(?![a-z])/i, "codigo-general-del-proceso"],
  [/c[oó]digo\s+del?\s+proceso\s+penal|(?<![a-z])c\.?\s*p\.?\s*p\.?(?![a-z])/i, "codigo-del-proceso-penal"],
  [/c[oó]digo\s+de\s+la\s+ni[ñn]ez\s+y\s+(?:la\s+)?adolescencia|(?<![a-z])c\.?\s*n\.?\s*a\.?(?![a-z])/i, "codigo-de-la-ninez-y-adolescencia"],
  [/c[oó]digo\s+civil/i, "codigo-civil"],
  [/c[oó]digo\s+de\s+comercio/i, "codigo-de-comercio"],
  [/c[oó]digo\s+penal/i, "codigo-penal"],
  [/c[oó]digo\s+tributario/i, "codigo-tributario"],
  [/c[oó]digo\s+rural/i, "codigo-rural"],
  [/c[oó]digo\s+de\s+aguas/i, "codigo-de-aguas"],
  [/c[oó]digo\s+aeron[aá]utico/i, "codigo-aeronautico"],
];

/** "19.889" / "19889" → 19889; descarta números fuera de rango plausible. */
function parsearNumeroNorma(crudo: string): number | null {
  const n = Number(crudo.replace(/\./g, ""));
  if (!Number.isInteger(n) || n < 10 || n > 99_999) return null;
  return n;
}

/**
 * "324/007" o "324/2007" (formato IMPO de decretos) → año completo.
 * Años de dos/tres dígitos: 007→2007, 998→1998, 85→1985.
 */
export function expandirAnioCorto(crudo: string): number | null {
  const n = Number(crudo);
  if (!Number.isInteger(n)) return null;
  if (crudo.length === 4) return n;
  if (n >= 0 && n <= 49) return 2000 + n;
  if (n >= 50 && n <= 999) return n >= 100 ? (n >= 900 ? 1000 + n : null) : 1900 + n;
  return null;
}

function recortar(texto: string, desde: number, hasta: number): string {
  return texto.slice(Math.max(0, desde), hasta).replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Clave de dedup de una cita. */
function claveCita(c: CitaNormativa): string {
  return `${c.tipoNorma}|${c.numeroNorma ?? c.codigo ?? ""}|${c.anioNorma ?? ""}|${c.articulo ?? ""}`;
}

/**
 * Extrae las citas normativas de un texto de sentencia. Formas
 * reconocidas (case-insensitive, con o sin puntos de millar):
 *   - "ley 19.889", "Ley Nº 19889", "ley nro 16.074"
 *   - "art. 64 de la ley 19.315" (adjunta el artículo)
 *   - "decreto-ley 14.219" / "decreto ley Nº 14219"
 *   - "decreto 324/007", "decreto Nº 324/2007"
 *   - "art. 1595 del Código Civil", "código civil" (a nivel norma)
 *   - "art. 72 de la Constitución", "Constitución de la República"
 * Devuelve citas deduplicadas en orden de aparición.
 */
export function extraerCitas(texto: string): CitaNormativa[] {
  const citas: CitaNormativa[] = [];
  const vistas = new Set<string>();

  const agregar = (c: CitaNormativa) => {
    const clave = claveCita(c);
    if (vistas.has(clave)) return;
    vistas.add(clave);
    citas.push(c);
  };

  // ── decreto-ley (antes que "ley" y que "decreto" para no partirlo) ──
  const reDecretoLey = /decreto[\s-]+ley\s*(?:n[°ºo]?[.:]?\s*|nro[.:]?\s*)?([\d.]{2,7})\b/gi;
  for (const m of texto.matchAll(reDecretoLey)) {
    const numero = parsearNumeroNorma(m[1]);
    if (numero === null) continue;
    agregar({
      tipoNorma: "decreto_ley",
      numeroNorma: numero,
      articulo: null,
      citaTexto: recortar(texto, m.index, m.index + m[0].length),
    });
  }

  // ── "art(s). X de la ley Y" — con artículo adjunto ──
  const reArtLey =
    /art(?:[íi]culos?|s)?\s*\.?\s*(\d+(?:\.\d+)?(?:\s*(?:bis|ter|quater))?)\s+(?:de\s+la\s+|de\s+)?ley\s*(?:n[°ºo]?[.:]?\s*|nro[.:]?\s*)?([\d.]{4,7})\b/gi;
  for (const m of texto.matchAll(reArtLey)) {
    const numero = parsearNumeroNorma(m[2]);
    if (numero === null) continue;
    agregar({
      tipoNorma: "ley",
      numeroNorma: numero,
      articulo: m[1].replace(/\s+/g, " ").trim(),
      citaTexto: recortar(texto, m.index, m.index + m[0].length),
    });
  }

  // ── "ley N" a secas (sin artículo) ──
  // Si la misma ley ya entró con artículo, la mención pelada es redundante.
  // Lookbehind de ancho VARIABLE ([\s-]+, no [\s-]): "decreto  ley" con dos o
  // más espacios también debe excluirse — si no, además de la cita correcta
  // de decreto_ley se cuela una cita fantasma de "ley" que contamina el
  // cruce jurisprudencia↔legislación.
  const reLey = /(?<!decreto[\s-]+)ley\s*(?:n[°ºo]?[.:]?\s*|nro[.:]?\s*)?([\d.]{4,7})\b/gi;
  for (const m of texto.matchAll(reLey)) {
    const numero = parsearNumeroNorma(m[1]);
    if (numero === null) continue;
    if (citas.some(c => c.tipoNorma === "ley" && c.numeroNorma === numero)) continue;
    agregar({
      tipoNorma: "ley",
      numeroNorma: numero,
      articulo: null,
      citaTexto: recortar(texto, m.index, m.index + m[0].length),
    });
  }

  // ── decretos "N/AAA" (numeración anual del Poder Ejecutivo) ──
  const reDecreto = /decretos?\s*(?:n[°ºo]?[.:]?\s*|nro[.:]?\s*)?(\d{1,4})\/(\d{2,4})\b/gi;
  for (const m of texto.matchAll(reDecreto)) {
    const anio = expandirAnioCorto(m[2]);
    const numero = Number(m[1]);
    if (anio === null || !Number.isInteger(numero) || numero < 1) continue;
    agregar({
      tipoNorma: "decreto",
      numeroNorma: numero,
      anioNorma: anio,
      articulo: null,
      citaTexto: recortar(texto, m.index, m.index + m[0].length),
    });
  }

  // ── códigos, con o sin artículo ──
  const reArtCodigo =
    /art(?:[íi]culos?|s)?\s*\.?\s*(\d+(?:\.\d+)?(?:\s*(?:bis|ter|quater))?)\s+(?:de[l]?\s+(?:la\s+)?)?(c[oó]digo\s+[a-záéíóúñ\s]{3,40}|C\.?\s*G\.?\s*P\.?|C\.?\s*N\.?\s*A\.?)/gi;
  for (const m of texto.matchAll(reArtCodigo)) {
    const canonico = CODIGOS.find(([re]) => re.test(m[2]))?.[1];
    if (!canonico) continue;
    agregar({
      tipoNorma: "codigo",
      numeroNorma: null,
      codigo: canonico,
      articulo: m[1].replace(/\s+/g, " ").trim(),
      citaTexto: recortar(texto, m.index, m.index + m[0].length),
    });
  }
  for (const [re, canonico] of CODIGOS) {
    const m = re.exec(texto);
    if (!m) continue;
    // Si el código ya entró con artículo, la mención pelada es redundante.
    if (citas.some(c => c.tipoNorma === "codigo" && c.codigo === canonico)) continue;
    agregar({
      tipoNorma: "codigo",
      numeroNorma: null,
      codigo: canonico,
      articulo: null,
      citaTexto: recortar(texto, m.index ?? 0, (m.index ?? 0) + m[0].length),
    });
  }

  // ── constitución ──
  const reArtConst =
    /art(?:[íi]culos?|s)?\s*\.?\s*(\d+)\s+(?:de\s+la\s+)?constituci[oó]n/gi;
  for (const m of texto.matchAll(reArtConst)) {
    agregar({
      tipoNorma: "constitucion",
      numeroNorma: null,
      articulo: m[1],
      citaTexto: recortar(texto, m.index, m.index + m[0].length),
    });
  }
  if (/constituci[oó]n\s+(?:de\s+la\s+rep[uú]blica|nacional)/i.test(texto)) {
    agregar({
      tipoNorma: "constitucion",
      numeroNorma: null,
      articulo: null,
      citaTexto: "Constitución de la República",
    });
  }

  return citas;
}
