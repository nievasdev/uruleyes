/**
 * busqueda.ts
 * ──────────────────────────────────────────────────────────
 * Pipeline determinista de interpretación de la query del
 * buscador (sin IA en query-time — ver docs/decisiones-busqueda.md):
 *
 *   1. Pre-parser de identificadores: "ley 19.889" → match
 *      exacto sobre numero_ley (regla de oro: identificadores
 *      exactos, nunca fuzzy).
 *   2. Pre-parser de fechas relativas: "después de 2020",
 *      "antes de 1995", "entre 2018 y 2020", "en 2019" →
 *      filtro de rango sobre fecha_promulgacion.
 *   3. Lo que queda es texto conceptual: se tokeniza y cada
 *      token se expande con el diccionario de sinónimos
 *      coloquial→jurídico ("inquilino" → arrendatario) en un
 *      to_tsquery `(tok | sin1 | sin2)` AND entre tokens.
 *
 * Si la query trae sintaxis explícita de buscador (comillas,
 * OR, -término), se respeta tal cual vía websearch_to_tsquery
 * y NO se aplican sinónimos (el usuario sabe lo que pide).
 * ──────────────────────────────────────────────────────────
 */

import { numberToRoman, romanToNumber } from "../../comun/roman-numerals";

/**
 * Diccionario de sinónimos coloquial→jurídico, aplicado a nivel
 * query (cada entrada se expande como OR junto al término original).
 * Curado a mano; crece con quejas reales de búsquedas fallidas.
 * Solo conceptos — los identificadores jamás pasan por acá.
 */
export const SINONIMOS: Record<string, string[]> = {
  inquilino: ["arrendatario"],
  alquiler: ["arrendamiento"],
  alquilar: ["arrendar"],
  casero: ["arrendador"],
  desalojar: ["desalojo", "lanzamiento"],
  sueldo: ["salario", "remuneración"],
  plata: ["dinero"],
  echar: ["despido", "despedir"],
  jubilación: ["pasividad", "retiro"],
  jubilado: ["pasivo", "pensionista"],
  campo: ["rural", "agropecuario"],
  chacra: ["rural", "agropecuario"],
  auto: ["vehículo", "automotor"],
  moto: ["motocicleta", "birrodado"],
  casa: ["vivienda", "inmueble"],
  hijo: ["menor", "hijos"],
  pareja: ["concubino", "cónyuge"],
  matrimonio: ["cónyuge", "casamiento"],
  divorcio: ["disolución"],
  juicio: ["proceso", "litigio"],
  multa: ["sanción"],
  robo: ["hurto", "rapiña"],
  preso: ["recluso", "privado de libertad"],
  cárcel: ["penitenciario", "reclusión"],
  patrón: ["empleador"],
  empresa: ["sociedad", "empresas"],
  impuesto: ["tributo", "gravamen"],

  // Tanda 2026-07: curada de búsquedas simuladas (abogado + usuario común)
  porro: ["marihuana", "cannabis"],
  faso: ["marihuana", "cannabis"],
  marihuana: ["cannabis"],
  vapeo: ["cigarrillo electrónico"],
  vapear: ["cigarrillo electrónico"],
  mascota: ["animal", "animales de compañía"],
  mascotas: ["animal", "animales de compañía"],
  seña: ["arras"],
  leasing: ["crédito de uso"],
  amparo: ["acción de amparo"],
  usucapión: ["prescripción adquisitiva"],
  paro: ["desempleo"],
  estafar: ["estafa", "defraudación"],
  estafaron: ["estafa", "defraudación"],
  ruido: ["ruidos molestos"],
  ruidos: ["ruidos molestos"],
  chapa: ["matrícula", "patente"],
  usurpación: ["ocupación de inmuebles"],
  delivery: ["reparto", "repartidores"],
  echaron: ["despido", "despedir"],

  // Tanda 2026-07: plataformas → término genérico de la normativa
  // (las normas casi nunca nombran plataformas; hablan de "redes sociales")
  whatsapp: ["redes sociales", "red social"],
  facebook: ["redes sociales", "red social"],
  instagram: ["redes sociales", "red social"],
  twitter: ["redes sociales", "red social"],
  tiktok: ["redes sociales", "red social"],
  telegram: ["redes sociales", "red social", "mensajería"],
  despidieron: ["despido"],
};

/**
 * Vocabulario compartido de la búsqueda: tipos usados tanto por el
 * matching de normas (leyes-matching.ts) como por el de artículos
 * (articulos-matching.ts) y por server.ts. Viven acá (módulo hoja, sin
 * imports propios) para no duplicarlos en los tres lugares — antes cada
 * uno tenía su propia copia.
 */
export type TipoNorma = "ley" | "decreto" | "constitucion";
export type FnTsquery = "to_tsquery" | "websearch_to_tsquery";

export interface QueryInterpretada {
  /** Texto conceptual que queda después de extraer filtros. */
  textoConceptual: string;
  /** Expresión para to_tsquery con sinónimos (null si textoConceptual vacío o sintaxis explícita). */
  tsquery: string | null;
  /** Variante OR de la expresión, para el fallback. */
  tsqueryOr: string | null;
  /** true si hay que usar websearch_to_tsquery con el texto tal cual. */
  usarWebsearch: boolean;
  /** Filtro exacto por número de ley ("ley 19.889" o q numérico puro). */
  numeroLey: number | null;
  /**
   * Filtro exacto por número de artículo ("artículo 26", "art. 26", "artículo
   * III"). Identificador exacto, nunca fuzzy. String (no number) porque los
   * artículos numerados en romanos ("III", "XI" — anexos/tratados, ver
   * `parsearAnexoEnCualquierFormato`) se citan tal cual, sin convertir; los
   * dígitos también viajan como string (sin ceros a la izquierda) para que
   * ambos casos compartan un solo tipo. Ver `extraerNumeroArticulo`.
   */
  numeroArticulo: string | null;
  /**
   * Filtro exacto por número de decreto ("decreto 242/2019", "decreto nº 242").
   * Identificador exacto, nunca fuzzy (misma regla que numeroLey/numeroArticulo).
   * La numeración de decretos REINICIA cada año, por eso puede venir sin año
   * (matchea todos los decretos con ese número, uno por año) o con año exacto.
   */
  numeroDecreto: number | null;
  /** Año del decreto, si la query lo especifica ("decreto 242/2019" → 2019). */
  anioDecreto: number | null;
  /** true si la query menciona la Constitución ("artículo 26 de la constitución") → filtra tipo_norma='constitucion'. */
  soloConstitucion: boolean;
  /** Rango sobre fecha_promulgacion (ISO, inclusive). */
  fechaDesde: string | null;
  fechaHasta: string | null;
  /** Sinónimos efectivamente aplicados (para transparencia en la respuesta). */
  sinonimosAplicados: Record<string, string[]>;
  /** Typos corregidos vía pg_trgm: token original → palabra del corpus ("¿quisiste decir…?"). */
  correcciones: Record<string, string>;
  /**
   * Reformulación sugerida para esta query ("probá con: …"), o null. Sale del
   * mapa en memoria que carga sugerencias-db.ts desde `sugerencias_query`,
   * solo con las filas APROBADAS — la query-time no consulta la base ni
   * corre ningún modelo (principio 2 de docs/decisiones-busqueda.md: la IA
   * va en la ingesta, acá solo se lee un mapa precomputado).
   *
   * A diferencia de `correcciones` (typo → palabra del corpus, mecánico),
   * esto es una query ENTERA alternativa y por eso pasó por moderación
   * humana antes de llegar acá. El frontend la ofrece como link; nunca
   * reemplaza la búsqueda del usuario en silencio.
   */
  sugerencia: string | null;
  /**
   * fuente_id de una norma promovida por un alias de la tabla alias_leyes sin
   * numero_ley (los códigos). null si la query no matcheó ningún alias de
   * ese tipo. server.ts lo usa para promover la norma al primer puesto del
   * ORDER BY en /api/buscar/leyes y como boost en /api/buscar/articulos.
   */
  fuenteIdPromovido: string | null;
  /**
   * true SOLO cuando la query era ÚNICAMENTE un alias de código (destino
   * fuente_id, ej. "cgp", "codigo civil") sin ningún término extra — el
   * caso "apodo pelado" de la tabla alias_leyes. false en cualquier otro caso,
   * incluidos los alias numéricos ("luc": esos ya se resuelven solos vía
   * numeroLey, que entra por el camino de match exacto de siempre) y los
   * alias de código CON términos extra ("codigo civil arrendamiento": ahí
   * fuenteIdPromovido se usa como boost, no como filtro exclusivo).
   * Hoy solo lo consume /api/buscar/articulos (construirFiltrosArticulos):
   * con la query pelada, el texto conceptual son las palabras del alias
   * mismo ("cgp", "codigo"/"civil") y meterlas al FTS filtraría los
   * artículos del código que casualmente las contienen, en vez de listar
   * el código entero — mismo resultado que "luc" ya da hoy. /api/buscar/leyes
   * NO lo usa: ahí `fuenteIdPromovido` sigue promoviendo (unshift) en vez
   * de filtrar, a propósito (ver comentario de fuenteIdPromovido arriba).
   */
  soloAlias: boolean;
}

/**
 * Corrector de typos: recibe tokens (ya sin tildes) que no machearon
 * ni sinónimo y devuelve, para los que NO existen en el vocabulario
 * del corpus, la palabra más parecida por trigramas (si la hay).
 */
export type CorrectorTypos = (tokens: string[]) => Promise<Record<string, string>>;

/** Regex del alias: límites de palabra, tolerancia de tildes en vocales
 * y espacios flexibles ("consideración" matchea "consideracion"). */
function regexAlias(alias: string): RegExp {
  const conTilde: Record<string, string> = { a: "[aá]", e: "[eé]", i: "[ií]", o: "[oó]", u: "[uú]" };
  const cuerpo = alias
    .split(" ")
    .map(p => p.replace(/[aeiou]/g, v => conTilde[v]))
    .join("\\s+");
  return new RegExp(`\\b${cuerpo}\\b`, "i");
}

/** Compila un mapa alias→destino (numero_ley o fuente_id) a la forma que usa
 * aplicarAliasLeyes: alias más largos primero, para que la forma frase gane
 * sobre la sigla (o el año gane sobre la variante sin año). */
function compilarAlias(mapa: Record<string, number | string>): Array<{ re: RegExp; destino: number | string }> {
  return Object.entries(mapa)
    .sort(([a], [b]) => b.length - a.length)
    .map(([alias, destino]) => ({ re: regexAlias(alias), destino }));
}

let ALIAS_COMPILADOS = compilarAlias({});

/**
 * Aplica el primer alias conocido que matchee ("la luc", "codigo civil"):
 * - destino number (numero_ley): reescribe el match como "ley <numero>" para
 *   que lo capture extraerNumeroLey (una sola ley por query, igual que ahí).
 * - destino string (fuente_id): SACA el match del texto (si no, seguiría
 *   compitiendo como texto libre) y lo devuelve en fuenteIdPromovido, para
 *   que server.ts promueva esa norma en el ranking. Excepción: si la query
 *   es ÚNICAMENTE el alias (nada queda después de sacarlo), NO se saca —
 *   se deja el texto conceptual tal cual para que el FTS siga corriendo
 *   con algo (si no, texto vacío + sin filtros dispara el 400 de "sin
 *   términos ni filtros" en server.ts, peor que el problema original) y
 *   la promoción por fuente_id ya alcanza para poner la norma primera.
 * Una sola promoción por query, igual que hay una sola ley por query.
 */
function aplicarAliasLeyes(q: string): { resto: string; fuenteIdPromovido: string | null; soloAlias: boolean } {
  for (const { re, destino } of ALIAS_COMPILADOS) {
    if (re.test(q)) {
      if (typeof destino === "number") {
        return { resto: q.replace(re, ` ley ${destino} `), fuenteIdPromovido: null, soloAlias: false };
      }
      const sinTermino = q.replace(re, " ").trim();
      if (sinTermino === "") {
        return { resto: q, fuenteIdPromovido: destino, soloAlias: true };
      }
      return { resto: q.replace(re, " "), fuenteIdPromovido: destino, soloAlias: false };
    }
  }
  return { resto: q, fuenteIdPromovido: null, soloAlias: false };
}

/** Extrae "ley 19.889" / "ley nº 19889" / q numérico puro. */
function extraerNumeroLey(q: string): { resto: string; numero: number | null } {
  if (/^\d{1,6}$/.test(q.trim())) {
    return { resto: "", numero: parseInt(q.trim(), 10) };
  }
  const re = /\bley\s*(?:n\s*[°º.]?\s*)?(\d{1,2}\.\d{3}|\d{3,6})\b/i;
  const m = re.exec(q);
  if (!m) return { resto: q, numero: null };
  return {
    resto: q.replace(re, " "),
    numero: parseInt(m[1].replace(".", ""), 10),
  };
}

/**
 * Extrae "artículo 26" / "articulo 26" / "art. 26" / "art 26" / "artículo
 * III" / "art. XI" (identificador exacto, nunca fuzzy — misma regla que
 * extraerNumeroLey). No confunde con palabras que empiezan con "art"
 * ("artesanal…"): tras el prefijo exige un dígito o un romano inmediato
 * (salvo espacios), así que "artesano 5" no matchea.
 *
 * El candidato puede ser dígitos (devueltos como string, sin ceros a la
 * izquierda) o letras romanas (I,V,X,L,C,D,M) — necesario para citar
 * artículos de anexos/tratados numerados en romanos (ver
 * `parsearAnexoEnCualquierFormato` en normalizar-core.ts, 3.801 artículos
 * reales con números como "III (Anexo)"). GUARDA: muchas palabras del
 * español están hechas solo de letras romanas ("mil", "vil", "id") y no son
 * un número — se descartan convirtiendo el candidato a número y volviendo a
 * escribirlo en romano CANÓNICO (`numberToRoman`); si no coincide con lo
 * tipeado (mayúsculas), no es un romano válido y el match NO se consume (el
 * texto sigue su curso normal, ej. "artículo mil" no deja ningún filtro).
 */
function extraerNumeroArticulo(q: string): { resto: string; numero: string | null } {
  const re = /\bart(?:[íi]culos?|\.)?\s*(?:n\s*[°º.]?\s*)?(\d{1,4}|[ivxlcdm]{1,15})\b/i;
  const m = re.exec(q);
  if (!m) return { resto: q, numero: null };
  const crudo = m[1];
  if (/^\d+$/.test(crudo)) {
    return { resto: q.replace(re, " "), numero: String(parseInt(crudo, 10)) };
  }
  const candidato = crudo.toUpperCase();
  const valor = romanToNumber(candidato);
  if (valor > 0 && numberToRoman(valor) === candidato) {
    return { resto: q.replace(re, " "), numero: candidato };
  }
  return { resto: q, numero: null };
}

/**
 * Normaliza el año de un decreto a 4 dígitos. IMPO muestra los años recortados
 * ("Decreto 324/007" = 2007, "324/988" = 1988) y los usuarios copian ese
 * formato, así que aceptamos sufijos de 2, 3 o 4 dígitos:
 * - 4 dígitos: tal cual.
 * - 3 dígitos (año sin el dígito de milenio): >= 900 → 1900s (988→1988),
 *   si no → 2000s (007→2007).
 * - 2 dígitos: <= año actual mod 100 → 2000s (07→2007), si no → 1900s (88→1988).
 * Fuera del rango plausible (1900..año actual + 1) devuelve null: se descarta
 * el año pero el match igual se consume para no contaminar el texto conceptual.
 */
function normalizarAnioDecreto(raw: string): number | null {
  const n = parseInt(raw, 10);
  const anioActual = new Date().getFullYear();
  let anio: number;
  if (raw.length === 4) anio = n;
  else if (raw.length === 3) anio = n >= 900 ? 1000 + n : 2000 + n;
  else anio = n <= anioActual % 100 ? 2000 + n : 1900 + n;
  return anio >= 1900 && anio <= anioActual + 1 ? anio : null;
}

/**
 * Extrae "decreto 242/2019" / "decreto 242-2019" / "decreto 242 de 2019" /
 * "decreto 242 del 2019" / "decreto 242 del año 2019" / "decreto nº 242" /
 * "decretos 242" (identificador exacto, nunca fuzzy — misma regla que
 * extraerNumeroLey/extraerNumeroArticulo). El año es opcional: la numeración
 * de decretos reinicia cada año, así que "decreto 242" sin año matchea todos
 * los decretos con ese número (uno por año), lo cual es correcto y deseado.
 * "decreto" sin número no matchea (queda como texto conceptual).
 * Con separador "/" o "-" el año puede venir recortado al estilo IMPO
 * ("324/007", "324/88" — ver normalizarAnioDecreto); la forma textual
 * ("del año …") exige 4 dígitos porque "decreto 324 del 07" es ambiguo.
 */
function extraerNumeroDecreto(q: string): { resto: string; numero: number | null; anio: number | null } {
  const re = /\bdecretos?\s*(?:n\s*[°º.]?\s*)?(\d{1,4})(?:\s*[/-]\s*(\d{2,4})|\s+del?\s+(?:año\s+)?(\d{4}))?\b/i;
  const m = re.exec(q);
  if (!m) return { resto: q, numero: null, anio: null };
  const rawAnio = m[2] ?? m[3];
  return {
    resto: q.replace(re, " "),
    numero: parseInt(m[1], 10),
    anio: rawAnio ? normalizarAnioDecreto(rawAnio) : null,
  };
}

/** Extrae la mención de "constitución/constitucion" (sin/con tilde) del texto. */
function extraerConstitucion(q: string): { resto: string; soloConstitucion: boolean } {
  const re = /\bconstituci[óo]n\b/i;
  if (!re.test(q)) return { resto: q, soloConstitucion: false };
  return { resto: q.replace(re, " "), soloConstitucion: true };
}

/** Extrae expresiones de fecha relativas y devuelve el rango y el texto restante. */
function extraerFechas(q: string): { resto: string; desde: string | null; hasta: string | null } {
  let resto = q;
  let desde: string | null = null;
  let hasta: string | null = null;

  const reglas: Array<{ re: RegExp; aplicar: (m: RegExpExecArray) => void }> = [
    {
      // "entre 2018 y 2020"
      re: /\bentre\s+(?:el\s+)?(\d{4})\s+y\s+(?:el\s+)?(\d{4})\b/i,
      aplicar: m => { desde = `${m[1]}-01-01`; hasta = `${m[2]}-12-31`; },
    },
    {
      // "después de(l) 2020", "posterior(es) a(l) 2020", "a partir de(l) 2020"
      re: /\b(?:despu[ée]s\s+de(?:l)?|posteriores?\s+a(?:l)?|a\s+partir\s+de(?:l)?)\s+(?:año\s+)?(\d{4})\b/i,
      aplicar: m => { desde = `${parseInt(m[1], 10) + 1}-01-01`; },
    },
    {
      // "antes de(l) 1995", "anterior(es) a(l) 1995", "previo a 1995"
      re: /\b(?:antes\s+de(?:l)?|anteriores?\s+a(?:l)?|previ[oa]s?\s+a(?:l)?)\s+(?:año\s+)?(\d{4})\b/i,
      aplicar: m => { hasta = `${parseInt(m[1], 10) - 1}-12-31`; },
    },
    {
      // "desde (el) 2020"
      re: /\bdesde\s+(?:el\s+)?(?:año\s+)?(\d{4})\b/i,
      aplicar: m => { desde = `${m[1]}-01-01`; },
    },
    {
      // "hasta (el) 2020"
      re: /\bhasta\s+(?:el\s+)?(?:año\s+)?(\d{4})\b/i,
      aplicar: m => { hasta = `${m[1]}-12-31`; },
    },
    {
      // "en (el año) 2020", "del (año) 2020", "del año 2020"
      re: /\b(?:en|del?)\s+(?:el\s+)?(?:año\s+)?(\d{4})\b/i,
      aplicar: m => { desde = `${m[1]}-01-01`; hasta = `${m[1]}-12-31`; },
    },
  ];

  for (const { re, aplicar } of reglas) {
    const m = re.exec(resto);
    if (m) {
      aplicar(m);
      resto = resto.replace(re, " ");
      break; // una sola expresión de fecha por query (la primera que machee)
    }
  }

  return { resto, desde, hasta };
}

/** Quita tildes/diacríticos para comparar de forma insensible a acentos. */
function quitarTildes(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "");
}

/**
 * SINONIMOS indexado sin tildes, para que "jubilacion" (mal escrito,
 * sin acento) encuentre la entrada "jubilación". El lado del texto lo
 * resuelve la config FTS 'spanish_unaccent' en Postgres.
 */
function indexarSinTildes(mapa: Record<string, string[]>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(mapa).map(([k, v]) => [quitarTildes(k), v]));
}

let SINONIMOS_SIN_TILDES: Record<string, string[]> = indexarSinTildes(SINONIMOS);

/**
 * Reemplaza el diccionario de sinónimos activo (por defecto, el SINONIMOS
 * hardcodeado de arriba, que queda como semilla/fallback). Lo llama
 * sinonimos-db.ts al cargar la tabla `sinonimos` (editable desde el panel
 * interno) al arrancar el server y tras cada mutación de /api/admin/sinonimos.
 */
export function setSinonimos(mapa: Record<string, string[]>): void {
  SINONIMOS_SIN_TILDES = indexarSinTildes(mapa);
}

/**
 * Reemplaza el diccionario de alias de leyes activo. Arranca VACÍO
 * (`compilarAlias({})` al cargar el módulo) — lo llena alias-leyes-db.ts
 * leyendo la tabla `alias_leyes` (editable desde el panel interno) al
 * arrancar el server y tras cada mutación de /api/admin/alias.
 *
 * Consecuencia de no tener fallback en memoria: si esa carga inicial falla,
 * el buscador queda SIN alias hasta el próximo intento (antes degradaba a
 * una lista base hardcodeada; ya no existe ese fallback — el literal base
 * sigue existiendo en migrations.ts, pero solo como semilla de la tabla,
 * no como fallback en memoria de este módulo).
 */
export function setAliasLeyes(mapa: Record<string, number | string>): void {
  ALIAS_COMPILADOS = compilarAlias(mapa);
}

/**
 * Sugerencias de reformulación APROBADAS, indexadas por q_normalizada.
 * Arranca vacío igual que los alias: lo llena sugerencias-db.ts leyendo la
 * tabla `sugerencias_query` al arrancar el server y tras cada mutación de
 * /api/admin/sugerencias. Sin esa carga, el buscador simplemente no sugiere
 * nada — nunca es fatal.
 */
let SUGERENCIAS: Record<string, string> = {};
/** Espejo de "SUGERENCIAS tiene algo", para cortar barato en el camino caliente. */
let HAY_SUGERENCIAS = false;

/** Reemplaza el mapa de sugerencias activo (q_normalizada → texto sugerido). */
export function setSugerencias(mapa: Record<string, string>): void {
  SUGERENCIAS = mapa;
  HAY_SUGERENCIAS = Object.keys(mapa).length > 0;
}

/**
 * Sugerencia de reformulación para esta query, o null.
 *
 * Dos guardas, las dos deliberadas:
 *
 * 1. **Nunca sobre un identificador.** Si la query trae número de ley, de
 *    artículo o de decreto, no se sugiere NADA aunque haya una fila que
 *    matchee: principio 3 de docs/decisiones-busqueda.md. Ofrecerle a un
 *    abogado "probá con…" cuando pidió la 19.889 es exactamente el riesgo
 *    legal que ese principio prohíbe, y no alcanza con que q_normalizada dé
 *    "" en el caso puro — "artículo 26 constitución despido" tiene texto
 *    conceptual Y un identificador, y ahí tampoco corresponde.
 * 2. **Nunca sugerir lo mismo que se buscó.** Si la sugerencia normaliza
 *    igual que la query, es ruido ("probá con" lo que ya escribiste).
 */
function buscarSugerencia(q: string, hayIdentificador: boolean): string | null {
  // Los dos cortes baratos primero: esto corre en CADA búsqueda, y
  // normalizarParaFeedback no es gratis (aplica alias + cuatro extractores +
  // tokeniza). Con el mapa vacío —el estado normal mientras no haya ninguna
  // sugerencia aprobada— la búsqueda no paga absolutamente nada.
  if (hayIdentificador || !HAY_SUGERENCIAS) return null;

  const qNormalizada = normalizarParaFeedback(q);
  if (qNormalizada === "") return null;
  const sugerencia = SUGERENCIAS[qNormalizada];
  if (!sugerencia) return null;
  return normalizarParaFeedback(sugerencia) === qNormalizada ? null : sugerencia;
}

/**
 * Stopwords de dominio: en este corpus TODO es una ley, así que
 * "ley(es)"/"norma(s)" como término de búsqueda es puro ruido
 * ("leyes del 2024" debe ser solo el filtro de fecha).
 */
const STOPWORDS_DOMINIO = ["ley", "leyes", "norma", "normas", "normativa"];

/**
 * Stopwords genéricas del español: palabras-función (artículos,
 * preposiciones, pronombres, conjunciones, adverbios comunes) que
 * solo aportan ruido como término conceptual. Para queries
 * conversacionales tipo "mi jefe me despidió y tengo dudas, buscame
 * todo sobre…": sin esto, cada palabra-función entra como término
 * AND y dispara el fallback OR donde mete ruido.
 *
 * CURADA A MANO (no es una lista estándar tipo NLTK): se excluyen a
 * propósito participios y formas que en derecho son términos de
 * contenido — sobre todo "estado(s)" (el Estado, bienes del Estado),
 * que las listas genéricas incluyen como participio de "estar". Ante
 * la duda, una palabra NO entra acá (mejor un poco de ruido que
 * perder un término jurídico real). El stemmer de Postgres ya
 * descarta varias de estas en el tsvector; las filtramos antes para
 * que tampoco contaminen el fallback OR ni el conteo de tokens.
 */
const STOPWORDS_ES = [
  // artículos y contracciones
  "el", "la", "los", "las", "un", "una", "unos", "unas", "lo", "al", "del",
  // preposiciones
  "a", "ante", "bajo", "con", "contra", "de", "desde", "en", "entre", "hacia",
  "hasta", "para", "por", "segun", "sin", "so", "sobre", "tras",
  // conjunciones
  "y", "e", "o", "u", "ni", "que", "pero", "porque", "pues", "aunque", "sino",
  "como", "si", "cuando", "mientras", "donde",
  // pronombres
  "yo", "tu", "vos", "el", "ella", "ello", "nosotros", "ustedes", "ellos",
  "ellas", "me", "te", "se", "nos", "les", "le", "mi", "mis", "tus", "su",
  "sus", "nuestro", "nuestra", "suyo", "este", "esta", "estos", "estas",
  "ese", "esa", "esos", "esas", "esto", "eso", "aquel", "quien", "quienes",
  "cual", "cuales", "cuyo",
  // adverbios y cuantificadores frecuentes
  "no", "si", "ya", "muy", "mas", "menos", "tan", "tanto", "tambien", "tampoco",
  "solo", "solamente", "aqui", "alli", "ahi", "asi", "todo", "toda", "todos",
  "todas", "algo", "nada", "alguna", "algunas", "alguno", "algunos", "cada",
  "mucho", "mucha", "muchos", "muchas", "poco", "poca", "otro", "otra", "otros",
  "otras", "mismo", "misma",
  // verbos de encuadre de la consulta (no son contenido jurídico)
  "busca", "buscar", "busco", "buscame", "quiero", "necesito",
  "dame", "mostrame", "mostrar", "encontrar", "saber", "decime", "ayudame",
  "dice", "dijo", "dicen", "tengo", "tiene", "tienen", "tener", "tenes", "hay",
];

const STOPWORDS = new Set([...STOPWORDS_DOMINIO, ...STOPWORDS_ES]);

/** Tokeniza el texto conceptual (letras/números, lowercase). Las
 * stopwords se comparan sin tildes ("según"→"segun") para que la
 * lista funcione con o sin acentos en la query. */
function tokenizar(texto: string): string[] {
  return (texto.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(t => t.length > 1 && !STOPWORDS.has(quitarTildes(t)));
}

/** Escapa un término para interpolarlo dentro de to_tsquery. */
function comillasTsquery(termino: string): string {
  // Los sinónimos multi-palabra ("privado de libertad") van como frase <->
  return termino
    .split(/\s+/)
    .map(p => `'${p.replace(/'/g, "")}'`)
    .join(" <-> ");
}

/**
 * Normaliza una query a una clave estable para el log de búsquedas y el
 * feedback de relevancia (ver docs/decisiones-busqueda.md): los tokens
 * conceptuales del pre-parser (mismos que alimentan el tsquery — sin
 * identificadores exactos ni filtros de fecha), sin tildes, ORDENADOS
 * alfabéticamente y unidos por espacio. Ordenar hace que "despido
 * indirecto" y "indirecto despido" mapeen a la misma clave — la relevancia
 * es sobre el conjunto de conceptos, no el orden de las palabras. Devuelve
 * "" si no quedan tokens conceptuales (query solo de filtros/identificador),
 * caso en el que ni el log ni el feedback aplican sobre texto.
 */
/**
 * ¿La consulta trae un identificador (ley, artículo o decreto)?
 *
 * Mismo criterio que usa buscarSugerencia en query-time, extraído para que la
 * minería y el LLM lo apliquen en la ENTRADA. Sin esto, una consulta con
 * identificador genera una fila cuya clave pertenece a otra consulta más
 * amplia: "Código Civil (Art 1324)" se guarda bajo "civil codigo" y termina
 * disparando en "codigo civil". Ver PLAN-sugerencias-continuacion.md.
 */
export function tieneIdentificador(q: string): boolean {
  const conNumero = extraerNumeroLey(aplicarAliasLeyes(q).resto);
  const conArticulo = extraerNumeroArticulo(conNumero.resto);
  const conDecreto = extraerNumeroDecreto(conArticulo.resto);
  return (
    conNumero.numero !== null || conArticulo.numero !== null || conDecreto.numero !== null
  );
}

export function normalizarParaFeedback(q: string): string {
  const conNumero = extraerNumeroLey(aplicarAliasLeyes(q).resto);
  const conArticulo = extraerNumeroArticulo(conNumero.resto);
  const conDecreto = extraerNumeroDecreto(conArticulo.resto);
  const conConstitucion = extraerConstitucion(conDecreto.resto);
  const conFechas = extraerFechas(conConstitucion.resto);
  const textoConceptual = conFechas.resto.replace(/\s+/g, " ").trim();
  const tokens = tokenizar(textoConceptual).map(quitarTildes);
  return [...new Set(tokens)].sort().join(" ");
}

/**
 * ¿Corresponde activar la rama semántica para esta búsqueda? Mismo criterio
 * que usa /api/buscar/articulos (server.ts, computarResultados): hace falta
 * texto conceptual (`plan.texto`/`textoUsado` — en modo 'filtros' no hay
 * nada que embeber) Y que la búsqueda semántica esté operativa (pgvector +
 * al menos un embedding calculado, `haySemantica()`). No se apaga por frase
 * entre comillas ni por filtros de numero_ley/decreto/artículo combinados
 * con texto — /api/buscar/articulos tampoco los usa para desactivarla,
 * corre la rama semántica igual mientras quede texto conceptual. Extraída acá
 * (pura, sin DB) para que /api/buscar/leyes replique exactamente el mismo
 * criterio al decidir si su conteo por tipo_norma suma la rama semántica, y
 * para poder testearla en unidad.
 */
export function debeAplicarSemantica(texto: string | null, semanticaOperativa: boolean): boolean {
  return Boolean(texto) && semanticaOperativa;
}

/**
 * Interpreta la query completa del usuario. Punto de entrada del módulo.
 *
 * Cascada por token (ver docs/decisiones-busqueda.md): sinónimo →
 * exacto en vocabulario → fuzzy (pg_trgm vía `corrector`, solo para
 * tokens que no existen en el corpus — los identificadores ya fueron
 * extraídos antes y jamás se corrigen). El token corregido vuelve a
 * pasar por el diccionario de sinónimos ("inqilino" → inquilino →
 * arrendatario).
 */
/**
 * Corre la cadena de extractores de filtros (número de ley, artículo, decreto,
 * Constitución, fechas) sobre un texto y devuelve todos los filtros más el
 * texto conceptual que queda. Extraído para poder correrla dos veces en
 * interpretarQuery (ver comentario de la segunda pasada más abajo) sin
 * duplicar la cadena.
 */
function extraerFiltros(texto: string) {
  const conNumero = extraerNumeroLey(texto);
  const conArticulo = extraerNumeroArticulo(conNumero.resto);
  const conDecreto = extraerNumeroDecreto(conArticulo.resto);
  const conConstitucion = extraerConstitucion(conDecreto.resto);
  const conFechas = extraerFechas(conConstitucion.resto);
  const textoConceptual = conFechas.resto.replace(/\s+/g, " ").trim();
  return { conNumero, conArticulo, conDecreto, conConstitucion, conFechas, textoConceptual };
}

export async function interpretarQuery(q: string, corrector?: CorrectorTypos): Promise<QueryInterpretada> {
  let alias = aplicarAliasLeyes(q);
  let { conNumero, conArticulo, conDecreto, conConstitucion, conFechas, textoConceptual } =
    extraerFiltros(alias.resto);

  // Segunda pasada: aplicarAliasLeyes decide soloAlias mirando el residuo
  // CRUDO del apodo ("codigo civil despues de 2020" deja "despues de 2020"
  // ≠ "" → no es soloAlias → el apodo se saca del texto). Pero ese residuo
  // no es sólo texto del usuario: puede ser enteramente un filtro (fecha,
  // artículo...) que el pre-parser consume acá abajo. Caso real medido: sin
  // esta segunda pasada, "codigo civil despues de 2020" quedaba con
  // textoConceptual VACÍO (el apodo se sacó, "despues de 2020" lo consumió
  // extraerFechas) y sólo el filtro de fecha → 2.846 resultados sin relación
  // con el Código Civil (matchea cualquier norma posterior a 2021). El alias
  // numérico ("luc despues de 2020") no tenía este problema porque ahí el
  // apodo se reescribe como "ley <numero>", que extraerNumeroLey sí vuelve a
  // dejar en el texto — la asimetría entre alias numérico y alias de código
  // era el bug. La verdad de "soloAlias" (¿quedó texto propio del usuario
  // más allá del apodo?) sólo se conoce DESPUÉS de extraer los filtros, así
  // que si la primera pasada sacó el apodo (fuenteIdPromovido no nulo,
  // soloAlias false) y no quedó texto conceptual, recomputamos los filtros
  // partiendo de la query CON el apodo adentro (mismo trato que ya recibe
  // el caso "apodo pelado" en aplicarAliasLeyes) y marcamos soloAlias true.
  // Excepción: si además hay un numero_ley EXPLÍCITO en la query ("zzz-alias
  // ley 20000"), no se dispara — el identificador exacto ya gana sobre
  // cualquier apodo (idPromovidoLeyes en server.ts lo respeta con
  // interp.numeroLey !== null), y reintroducir el texto del apodo ahí
  // rompería ese caso: el numero_ley pasaría a exigirse en AND junto al
  // tsquery del apodo, que la ley identificada no tiene por qué contener.
  if (alias.fuenteIdPromovido !== null && !alias.soloAlias && textoConceptual === "" && conNumero.numero === null) {
    alias = { ...alias, soloAlias: true };
    ({ conNumero, conArticulo, conDecreto, conConstitucion, conFechas, textoConceptual } = extraerFiltros(q));
  }

  // Sintaxis explícita de buscador: respetar tal cual, sin sinónimos.
  const usarWebsearch = /["]|(\s|^)-\S|\bor\b/i.test(textoConceptual);

  let tsquery: string | null = null;
  let tsqueryOr: string | null = null;
  const sinonimosAplicados: Record<string, string[]> = {};
  const correcciones: Record<string, string> = {};

  if (textoConceptual && !usarWebsearch) {
    let tokens = tokenizar(textoConceptual);

    if (corrector && tokens.length > 0) {
      // Candidatos a corrección: sin entrada de sinónimo y largo >= 4
      // (corregir tokens muy cortos mete más ruido del que saca).
      const candidatos = tokens
        .map(quitarTildes)
        .filter(t => t.length >= 4 && !SINONIMOS_SIN_TILDES[t]);
      if (candidatos.length > 0) {
        const sugerencias = await corrector(candidatos);
        tokens = tokens.map(tok => {
          const sug = sugerencias[quitarTildes(tok)];
          if (sug && sug !== quitarTildes(tok)) {
            correcciones[tok] = sug;
            return sug;
          }
          return tok;
        });
      }
    }

    const grupos = tokens.map(tok => {
      const sins = SINONIMOS_SIN_TILDES[quitarTildes(tok)];
      if (sins) sinonimosAplicados[tok] = sins;
      const variantes = [tok, ...(sins ?? [])].map(comillasTsquery);
      return variantes.length > 1 ? `(${variantes.join(" | ")})` : variantes[0];
    });
    if (grupos.length > 0) {
      tsquery = grupos.join(" & ");
      tsqueryOr = grupos.length > 1 ? grupos.join(" | ") : null;
    }
  }

  // La sugerencia se resuelve sobre la q ORIGINAL del usuario (la clave con
  // la que se minó el log y con la que se moderó), no sobre el texto que
  // quedó después de alias/filtros/correcciones.
  const sugerencia = buscarSugerencia(
    q,
    conNumero.numero !== null || conArticulo.numero !== null || conDecreto.numero !== null
  );

  return {
    textoConceptual,
    tsquery,
    tsqueryOr,
    usarWebsearch: usarWebsearch && textoConceptual.length > 0,
    sugerencia,
    numeroLey: conNumero.numero,
    numeroArticulo: conArticulo.numero,
    numeroDecreto: conDecreto.numero,
    anioDecreto: conDecreto.anio,
    soloConstitucion: conConstitucion.soloConstitucion,
    fechaDesde: conFechas.desde,
    fechaHasta: conFechas.hasta,
    sinonimosAplicados,
    correcciones,
    fuenteIdPromovido: alias.fuenteIdPromovido,
    soloAlias: alias.soloAlias,
  };
}
