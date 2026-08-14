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
import { romanoANumero } from "../comun/romanos";

// Re-exportado para no romper a quien ya lo importaba desde acá (ej. los
// tests de este módulo) — la implementación real vive en romanos.ts, módulo
// hoja compartido con busqueda.ts (ver el comentario ahí).
export { romanoANumero };

export interface ArticuloParseado {
  ordinal: number;
  numero: string;   // "1", "Unico", "2 bis", ...
  texto: string;
  notas: string | null;
  linkOriginal: string | null; // href de la nota "TEXTO ORIGINAL", ej. "/bases/leyes-originales/8569-1929/1"
  tipoLinkOriginal: "original" | "reglamento" | "codigo" | null; // qué clase de documento es linkOriginal (ver extraerLinkOriginal)
  derogadoPor: string | null; // cita de la norma que declaró derogado ESTE artículo (ver extraerDerogacion); null = IMPO no lo declara derogado, no implica vigencia
  // Campo TRANSITORIO: marca que este artículo proviene de un anexo (pegado
  // sin <h4> propio o reemplazado desde un anexo-reglamento aparte, ver
  // numerarArticulosDeAnexo) y con qué número lo devolvió el parser del
  // anexo, ANTES de cualquier sufijo de desambiguación. NO se persiste: el
  // INSERT de normalizar.ts (~línea 435) lista columnas explícitas y no
  // incluye `anexo` — se consume y descarta en numerarArticulosDeAnexo.
  anexo?: { idx: number; numeroCrudo: string } | null;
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

// Umbral de encabezados "Artículo N" dentro de un mismo <pre> para
// considerarlo un ANEXO pegado sin su propio <h4> (ver esPreDeAnexo), en vez
// de un párrafo normal de artículo que simplemente MENCIONA otro artículo de
// pasada (eso ocurre 1 vez; el <pre> del anexo de la ley 15684 —745 KB con
// el Código Civil entero— tiene 461 ocurrencias de "Artículo N").
const UMBRAL_ENCABEZADOS_ANEXO = 5;

/**
 * true si `texto` es, en sí mismo, un anexo con articulado propio pegado
 * como <pre> plano (sin su propio <h4>) en vez de un párrafo normal de
 * artículo — se detecta contando encabezados "Artículo N": un <pre> de
 * artículo real tiene como mucho una mención ocasional a otro artículo,
 * mientras que un anexo entero (código, reglamento, convenio) trae decenas
 * o cientos.
 */
function esPreDeAnexo(texto: string): boolean {
  const encabezados = texto.match(/Art[íi]culo\s+\d+/g);
  return (encabezados?.length ?? 0) >= UMBRAL_ENCABEZADOS_ANEXO;
}

// Umbral de artículos que `parsearAnexoReglamento` tiene que lograr extraer
// de un anexo para considerarlo "parseable" (ver resolverArticulosDeAnexo):
// por debajo de esto (0, 1 o 2) el anexo probablemente no tiene articulado
// real partible (baremos, tablas tarifarias, convenios sin numeración) y
// conviene preservarlo íntegro como un único artículo "Anexo".
const MIN_ARTICULOS_ANEXO_PARSEADO = 3;

/**
 * Recolecta el cuerpo de un artículo: junta los <pre> hermanos siguientes
 * a `h4` hasta el próximo <h4> o <br class="limpiar"> (estructura plana de
 * IMPO, usada tanto en la ficha "actualizada" como en el documento
 * "original"). Separa el texto normal de las notas (pre.italica).
 *
 * Cuando IMPO pega un ANEXO como <pre> plano SIN su propio <h4> (caso real:
 * ley 15684, artículo 5 = "Comuníquese, etc." + 745 KB con el Código Civil
 * entero), ese <pre> se detecta con `esPreDeAnexo` y NO se agrega al cuerpo
 * del artículo: la recolección corta ahí y el texto del anexo se devuelve
 * aparte en `anexoTexto`, para que el llamador decida qué hacer con él
 * (ver `resolverArticulosDeAnexo` en este archivo y el caso "codigo" en
 * `parsearHtmlImpo`) — nunca se descarta en silencio.
 */
function recolectarCuerpoArticulo(
  $: cheerio.CheerioAPI,
  h4: AnyNode
): { texto: string; notasNodos: cheerio.Cheerio<AnyNode>[]; anexoTexto: string | null } {
  const partesTexto: string[] = [];
  const notasNodos: cheerio.Cheerio<AnyNode>[] = [];
  let anexoTexto: string | null = null;
  let nodo = $(h4).next();
  while (nodo.length && !nodo.is("h4")) {
    if (nodo.is("pre")) {
      const t = limpiarTexto(nodo.text());
      if (nodo.hasClass("italica")) {
        if (t) notasNodos.push(nodo);
      } else if (t) {
        if (esPreDeAnexo(t)) {
          anexoTexto = t;
          break;
        }
        partesTexto.push(t);
      }
    }
    // El <pre> de firmantes viene después de <br class="limpiar">:
    // no pertenece al último artículo.
    if (nodo.is("br.limpiar")) break;
    nodo = nodo.next();
  }
  return { texto: partesTexto.join("\n\n"), notasNodos, anexoTexto };
}

/**
 * Decide qué hacer con el texto de un anexo pegado sin su propio <h4> (ver
 * `recolectarCuerpoArticulo`), una vez descartado el caso "codigo" (que se
 * resuelve en el llamador, porque ese código se puentea como norma propia y
 * acá se descartaría directo). Se re-envuelve el texto en un <pre> mínimo y
 * se prueba `parsearAnexoReglamento` (el mismo parser de los anexos-
 * reglamento con <h4> propio, ver esa función): si logra partirlo en
 * `MIN_ARTICULOS_ANEXO_PARSEADO` o más artículos, se usan esos — preserva el
 * contenido Y mejora el ranking, porque deja de ser un blob único. Si no
 * (baremos, tablas tarifarias, convenios sin articulado numerado), se
 * preserva el texto íntegro como un único artículo `numero: "Anexo"`.
 * El `ordinal` que trae cada artículo es un placeholder — el llamador
 * renumera para que quede secuencial dentro de la norma completa.
 */
export function resolverArticulosDeAnexo(anexoTexto: string): ArticuloParseado[] {
  const escapado = anexoTexto.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const { articulos } = parsearAnexoReglamento(`<pre>${escapado}</pre>`);
  if (articulos.length >= MIN_ARTICULOS_ANEXO_PARSEADO) {
    return articulos.map(a => ({ ...a, notas: null, linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null }));
  }
  return [{
    ordinal: 0,
    numero: "Anexo",
    texto: anexoTexto,
    notas: null,
    linkOriginal: null,
    tipoLinkOriginal: null,
    derogadoPor: null,
  }];
}

/**
 * Renumera, en un solo paso final, TODOS los artículos de anexo de una norma
 * (marcados con el campo transitorio `anexo`, ver ArticuloParseado) — sea
 * cual sea el call site que los generó (anexo pegado sin `<h4>`, anexo-
 * reglamento que reemplaza un "(*)", o anexo que convive con un artículo con
 * texto real). Reemplaza a `articulosDeAnexoDesambiguados`, que sembraba el
 * Set de `desambiguarNumero` solo con los artículos YA ACUMULADOS al momento
 * de procesar el anexo — los `<h4>` reales que venían DESPUÉS del anexo en
 * el documento nunca entraban al Set, y podían colisionar en número con un
 * artículo del anexo (medido: 336 normas / 853 pares duplicados contra un
 * baseline de 9/126; ver BUG-anexos-no-scrapeados.md §6 ter). Al operar
 * sobre la lista COMPLETA de una sola vez, este chequeo desaparece.
 *
 * Convención de numeración (decisión de Mauro, ver §6 ter): un artículo de
 * anexo lleva `numero = "<n> (Anexo)"` SI Y SOLO SI la norma conserva
 * artículos propios (no provenientes de anexo) — si el anexo es TODO el
 * articulado, los números quedan pelados como antes. Se descartó el sufijo
 * `bis` como desempate: en técnica legislativa "bis" significa un artículo
 * INTERCALADO por una norma modificativa posterior, así que usarlo acá le
 * afirmaría al abogado algo falso sobre la estructura de la norma, y sería
 * indistinguible de los 393 `-BIS` legítimos que ya existen en el corpus. El
 * formato `"<n> (Anexo)"` se eligió porque el frontend renderiza
 * `Art. ${numero}` literal (uruleyes-frontend/src/data/buscar.ts:363), y así
 * lee "Art. 11 (Anexo)" sin tocar el otro repo. "Preámbulo", "Anexo",
 * "Capítulo <n>" y "Título <n>" (los huecos sueltos que emite
 * parsearAnexoReglamento cuando un tramo de texto no está cubierto por
 * ningún artículo con número real — ver UMBRAL_TEXTO_SUELTO y
 * `esNumeroSuelto`) NO son números de artículo reales, así que van pegados
 * en vez de envueltos entre paréntesis — salvo "Capítulo"/"Título", que SÍ
 * se envuelven cuando hay varios anexos (`"Capítulo IX (Anexo 2)"`, ver
 * `numerarArticulosDeAnexo` más abajo): a diferencia de "Anexo 2" o
 * "Preámbulo 2", que se leen como "el segundo anexo/preámbulo", un sufijo
 * pegado a un nombre de sección ("Capítulo IX 2") se lee mal — no queda
 * claro si el "2" es parte del capítulo o del anexo. Nunca
 * "Preámbulo (Anexo)" ni "Anexo (Anexo)".
 *
 * Idempotente: el número siempre se recompone desde `anexo.numeroCrudo`
 * (nunca desde `numero`, que puede ya traer un sufijo de una pasada
 * anterior), así que correr esta función dos veces sobre la misma lista da
 * el mismo resultado.
 *
 * Genérica en `T` (en vez de fija a `ArticuloParseado[]`) solo para que
 * `rellenarTextosOriginales` pueda pasarle su acumulado, que ya trae el
 * campo extra `origenTexto`, sin perder ese campo en el tipo de retorno —
 * el comportamiento es el mismo que si el parámetro fuera `ArticuloParseado[]`.
 */
export function numerarArticulosDeAnexo<T extends ArticuloParseado>(articulos: T[]): T[] {
  const propios = articulos.filter(a => !a.anexo);
  const deAnexo = articulos.filter(a => a.anexo);
  // Sin mezcla (ningún artículo de anexo, o el anexo es TODA la norma): no
  // se toca ningún numero — preserva los códigos puenteados como norma
  // propia y las normas donde el anexo es todo el articulado.
  if (deAnexo.length === 0 || propios.length === 0) return articulos;

  const idxDistintos = new Set(deAnexo.map(a => a.anexo!.idx));
  const varios = idxDistintos.size > 1;

  const usados = new Set(propios.map(a => a.numero));
  return articulos.map(a => {
    if (!a.anexo) return a;
    const { idx, numeroCrudo } = a.anexo;
    // Los huecos sueltos (ver esNumeroSuelto) no son números reales: el
    // sufijo de desambiguación por "varios anexos" se aplica pegado al
    // nombre ("Anexo 2", "Preámbulo 2"), nunca envolviéndolo ("2 (Anexo 2)"),
    // a diferencia de un numeroCrudo numérico real — CON UNA EXCEPCIÓN:
    // "Capítulo <n>"/"Título <n>" sí llevan sufijo envuelto ("Capítulo IX
    // (Anexo 2)"), porque son un nombre compuesto y pegarle el índice
    // ("Capítulo IX 2") se lee mal — no queda claro si el "2" es parte del
    // capítulo o del anexo (ver comentario de más arriba).
    const esSuelto = esNumeroSuelto(numeroCrudo);
    const esNombreDeSeccion = numeroCrudo.startsWith("Capítulo") || numeroCrudo.startsWith("Título");
    const base = esSuelto
      ? (varios
          ? (esNombreDeSeccion ? `${numeroCrudo} (Anexo ${idx})` : `${numeroCrudo} ${idx}`)
          : numeroCrudo)
      : (varios ? `${numeroCrudo} (Anexo ${idx})` : `${numeroCrudo} (Anexo)`);
    return { ...a, numero: desambiguarNumero(base, usados) };
  });
}

/**
 * true si `numero` es un "hueco suelto" — un tramo de texto no cubierto por
 * el cuerpo de ningún artículo con número real, que `parsearAnexoReglamento`
 * preserva igual como artículo (ver UMBRAL_TEXTO_SUELTO) en vez de
 * descartarlo, y `parsearAnexoEnCualquierFormato`/`resolverArticulosDeAnexo`
 * hacen lo mismo con el documento entero cuando no hay articulado numerado.
 * Los cuatro nombres posibles son "Preámbulo" (tramo antes del primer
 * marcador), "Anexo" (fallback sin sección — nivel 4 de la cascada, o cola
 * de una norma no partible, ver resolverArticulosDeAnexo) y "Capítulo <n>"/
 * "Título <n>" (el hueco hereda la etiqueta de la sección que lo precede,
 * ver agregarHuecoSeccion). El chequeo por prefijo es seguro porque un
 * número de artículo REAL es siempre dígitos puros o el formato compuesto
 * "T<t>[C<c>]-<n>" (ver parsearAnexoReglamento) — nunca arranca con
 * "Preámbulo", "Anexo", "Capítulo" ni "Título".
 */
export function esNumeroSuelto(numero: string): boolean {
  return (
    numero.startsWith("Preámbulo") ||
    numero.startsWith("Anexo") ||
    numero.startsWith("Capítulo") ||
    numero.startsWith("Título")
  );
}

/**
 * Busca, dentro de los nodos de nota (pre.italica) de un artículo, el
 * primer link "TEXTO ORIGINAL" hacia un documento original, O un link a
 * un decreto-reglamento (/bases/decretos-reglamento/<n>-<año>) cuando IMPO
 * publica el articulado en un ANEXO aparte en vez de en la nota. Cuando un
 * artículo tuvo varias redacciones, la nota lista versiones de la más
 * nueva a la más vieja: el PRIMER link con "originales" en el href es
 * el que corresponde (verificado contra IMPO). Los links de "Derogada/o
 * por" apuntan a /bases/leyes/... (sin "originales"), así que no se
 * confunden con este. Se distingue el tipo de link porque se tratan
 * distinto en normalizar.ts: "original" resuelve UN artículo puntual por
 * ancla (/N final); "reglamento" no lleva ancla de artículo — hay que
 * parsear el anexo entero (ver parsearAnexoReglamento); "codigo" tampoco
 * lleva ancla, pero en vez de inlinearse en la ley aprobatoria se puentea
 * como norma propia (tipo_norma='codigo', ver puentearCodigosPendientes en
 * normalizar.ts) — la ley aprobatoria queda intacta.
 */
function extraerLinkOriginal(
  $: cheerio.CheerioAPI,
  notasNodos: cheerio.Cheerio<AnyNode>[]
): { href: string; tipo: "original" | "reglamento" | "codigo" } | null {
  for (const nodo of notasNodos) {
    const anclas = nodo.find("a.linkFicha").toArray();
    const hrefs = anclas.map(a => $(a).attr("href"));
    const original = hrefs.find(h => h && h.includes("originales"));
    if (original) return { href: original, tipo: "original" };
    // El anexo se identifica por la ETIQUETA del ancla, no por su base: IMPO
    // usa una familia entera de bases (decretos-reglamento, codigo-aduanero,
    // codigo-ninez-adolescencia, decretos-ley, leyes-internacional, …) y todas
    // rotulan el link como "Texto" / "Texto del Código". Filtrar por path sería
    // frágil (habría que enumerarlas) y peligroso: los links de "Derogada/o por"
    // apuntan a /bases/leyes/… y se colarían.
    const reglamento = anclas.find(a => /^Texto\b/.test($(a).text().trim()));
    const href = reglamento ? $(reglamento).attr("href") : undefined;
    if (href) {
      // Dentro de la familia "Texto"/"Texto del Código", los códigos
      // consolidados (codigo-civil, codigo-comercio, codigo-proceso-penal-2017,
      // …) se distinguen por su base — a diferencia de "reglamento" (arriba),
      // acá SÍ conviene filtrar por path porque el tratamiento aguas abajo es
      // distinto (norma propia, no inlineado). El regex incluye dígitos:
      // existe /bases/codigo-proceso-penal-2017/19293-2014.
      if (/\/bases\/[a-z0-9-]*codigo[a-z0-9-]*\//.test(href)) {
        return { href, tipo: "codigo" };
      }
      return { href, tipo: "reglamento" };
    }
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
  // Contador de anexos distintos vistos en esta ficha (1-based) — alimenta
  // el campo transitorio `anexo.idx` de cada artículo derivado, para que
  // numerarArticulosDeAnexo pueda distinguir "Anexo 1" de "Anexo 2" cuando
  // la norma trae más de un anexo pegado.
  let idxAnexo = 0;
  $("h4").each((_i, h4) => {
    const encabezado = limpiarTexto($(h4).text());
    const m = /Art[íi]culo\s+(.+)/i.exec(encabezado);
    if (!m) return;

    const { texto, notasNodos, anexoTexto } = recolectarCuerpoArticulo($, h4);
    // Si el propio artículo quedó sin texto (todo lo que había era el
    // <pre> del anexo, cortado por recolectarCuerpoArticulo) igual hay que
    // procesarlo cuando trae un anexo — si no, se pierde el contenido.
    if (!texto && !anexoTexto) return;
    const notas = notasNodos.map(n => limpiarTexto(n.text()));
    const linkOriginal = extraerLinkOriginal($, notasNodos);
    articulos.push({
      ordinal: articulos.length + 1,
      numero: m[1].trim(),
      texto,
      notas: notas.length ? notas.join("\n\n") : null,
      linkOriginal: linkOriginal?.href ?? null,
      tipoLinkOriginal: linkOriginal?.tipo ?? null,
      derogadoPor: null,
    });

    // El caso "codigo" se salta: el código consolidado se puentea como
    // norma propia aparte (ver puentearCodigosPendientes / tipo_norma=
    // 'codigo' en normalizar.ts) — incluir acá el anexo duplicaría su
    // contenido en dos normas.
    if (anexoTexto && linkOriginal?.tipo !== "codigo") {
      idxAnexo++;
      for (const derivado of resolverArticulosDeAnexo(anexoTexto)) {
        articulos.push({
          ...derivado,
          ordinal: articulos.length + 1,
          anexo: { idx: idxAnexo, numeroCrudo: derivado.numero },
        });
      }
    }
  });

  const articulosNumerados = numerarArticulosDeAnexo(articulos);

  const firmantes = limpiarTexto($("br.limpiar").next("pre").text()) || null;

  const textoCompleto = articulosNumerados.length
    ? articulosNumerados.map(a => `Artículo ${a.numero}\n${a.texto}`).join("\n\n")
    : null;

  return {
    titulo, fechaPromulgacion, fechaPublicacion, firmantes, articulos: articulosNumerados, textoCompleto,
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
 * <h4> o <br class="limpiar">.
 * Devuelve null si no encuentra el ancla o el artículo queda sin texto Y sin
 * anexo. `anexoTexto` viene no-null cuando el <pre> siguiente resultó ser un
 * anexo pegado sin su propio <h4> (ver recolectarCuerpoArticulo) — el
 * llamador (rellenarTextosOriginales en normalizar.ts) es responsable de no
 * perderlo, con la misma cascada que en parsearHtmlImpo (resolverArticulosDeAnexo).
 */
export function extraerArticuloOriginal(
  html: string,
  ancla: string
): { texto: string; anexoTexto: string | null } | null {
  const $ = cheerio.load(html);
  const nombre = $(`a[name="${ancla}"]`).first();
  if (nombre.length === 0) return null;

  let h4 = nombre.next();
  while (h4.length && !h4.is("h4")) h4 = h4.next();
  if (h4.length === 0) return null;

  const { texto, anexoTexto } = recolectarCuerpoArticulo($, h4.get(0)!);
  if (!texto && !anexoTexto) return null;
  return { texto, anexoTexto };
}

const SUFIJOS_REPETICION = ["bis", "ter", "quater", "quinquies", "sexies", "septies", "octies"];

/**
 * Desambigua un `numero` de artículo que puede repetirse dentro del mismo
 * arreglo acumulado (dos artículos con el mismo número serían ambiguos de
 * citar, ver nota de `parsearAnexoReglamento`): si `numero` está libre en
 * `usados` se devuelve tal cual; si no, se prueba `${numero} bis`,
 * `${numero} ter`, … recorriendo `SUFIJOS_REPETICION` y, agotados los
 * sufijos conocidos, `${numero} x2`, `x3`, … hasta encontrar el primer
 * candidato que NO esté en `usados`. El candidato elegido se agrega a
 * `usados` (muta el Set) para que el llamador pueda ir sembrándolo/
 * reusándolo a lo largo de una norma completa — a diferencia de un simple
 * contador de repeticiones, esto garantiza que el resultado esté
 * efectivamente libre aunque el sufijo ya exista en `usados` (ej. un
 * tercer anexo no colisiona con un "bis" ya usado por un anexo anterior).
 */
export function desambiguarNumero(numero: string, usados: Set<string>): string {
  if (!usados.has(numero)) {
    usados.add(numero);
    return numero;
  }
  for (let i = 0; i < SUFIJOS_REPETICION.length; i++) {
    const candidato = `${numero} ${SUFIJOS_REPETICION[i]}`;
    if (!usados.has(candidato)) {
      usados.add(candidato);
      return candidato;
    }
  }
  let n = SUFIJOS_REPETICION.length + 1;
  for (;;) {
    const candidato = `${numero} x${n}`;
    if (!usados.has(candidato)) {
      usados.add(candidato);
      return candidato;
    }
    n++;
  }
}

/**
 * Parsea el HTML de un anexo-reglamento de IMPO (/bases/decretos-reglamento/
 * <n>-<año>): a diferencia de las fichas de ley/decreto, acá NO hay un <h4>
 * por artículo — todo el articulado vive como texto plano dentro de una
 * secuencia de <pre> (no ".italica"), con los encabezados TITULO/CAPITULO/
 * Artículo N mezclados en el propio texto (ej. "TITULO I - AMBITO DE
 * APLICACION" o "Artículo 1º Esta reglamentación..." en la misma línea que
 * el cuerpo). La numeración de artículos se REINICIA en 1 en cada TITULO
 * (y a veces cada CAPITULO no reinicia, solo el TITULO lo hace — verificado
 * en el reglamento de seguridad e higiene, decreto 406/988).
 *
 * Convención de `numero`: "T<tituloOrdinal>C<capituloOrdinal>-<n local>"
 * cuando el artículo cae dentro de un CAPITULO (ej. "T2C3-5" = Título II,
 * Capítulo III, artículo 5), o "T<tituloOrdinal>-<n local>" cuando el
 * TITULO no tiene capítulos (ej. "T6-2"). `tituloOrdinal`/`capituloOrdinal`
 * son POSICIONALES (1º, 2º, 3º... TITULO/CAPITULO visto en el documento),
 * no el numeral romano del propio encabezado — más simple y igual de
 * estable. `ordinal` es secuencial global (orden de aparición), para que
 * el orden de lectura del documento se preserve pese al numero compuesto.
 * La PK real de leyes_articulos es `id SERIAL PRIMARY KEY` +
 * `UNIQUE (fuente_id, ordinal)` — no hay colisión de clave posible acá. La
 * razón real para desambiguar (ver `desambiguarNumero`) es la ambigüedad de
 * CITACIÓN: `a.numero = $2` devolvería 2 filas si dos artículos comparten
 * número dentro de la misma norma.
 */
export interface OpcionesAnexoReglamento {
  /**
   * Amplía SOLO la alternativa de "artículo" del regex de marcadores (ver
   * RE_MARCADOR_TOLERANTE) para reconocer además "ARTÍCULO"/"ARTICULO" en
   * MAYÚSCULAS y ordinales en palabras ("ARTÍCULO PRIMERO" -> 1, ver
   * ORDINALES_EN_PALABRAS). Apagado por defecto: el nivel 2 de la cascada de
   * `parsearAnexoEnCualquierFormato` sigue comportándose exactamente igual
   * que hoy. Pensado para usarse SOLO como nivel 3, nuevo, de esa cascada —
   * nunca en el nivel 2 mismo — porque ampliar el regex por defecto movería
   * 147 documentos NO-tratado (reglamentos, códigos) que hoy YA parsean bien
   * con el regex estricto y están en producción (ver el comentario de
   * `parsearAnexoEnCualquierFormato`).
   */
  marcadoresTolerantes?: boolean;
}

// Unidades (1-9) que se combinan con una decena ("DÉCIMO PRIMERO" = 10+1,
// "VIGÉSIMO SEGUNDO" = 20+2, etc). Con y sin tilde donde aplica (SEPTIMO).
// También aportan las unidades simples (1-9) a ORDINALES_SIMPLES más abajo —
// declaradas acá y no ahí para no repetirlas en dos lugares.
const UNIDADES_ORDINALES: Array<[nombre: string, valor: number]> = [
  ["PRIMERO", 1],
  ["SEGUNDO", 2],
  ["TERCERO", 3],
  ["CUARTO", 4],
  ["QUINTO", 5],
  ["SEXTO", 6],
  ["SEPTIMO", 7],
  ["SÉPTIMO", 7],
  ["OCTAVO", 8],
  ["NOVENO", 9],
];

// Decenas compuestas: 10 a 90 (con y sin tilde). Un ordinal fuera de esta
// lista (ej. "CENTÉSIMO", 100+) se sigue ignorando como marcador reconocido
// (ver el tipo "articulo-desconocido" del bucle de marcadores más abajo).
// ÚNICA fuente de verdad para las decenas: también aportan la parte "sola"
// (ej. "OCTOGESIMO" -> 80) a ORDINALES_SIMPLES más abajo, así que agregar una
// decena acá alcanza para que se reconozca tanto sola ("ARTÍCULO OCTOGÉSIMO")
// como en sus compuestos 81-89 ("OCTOGÉSIMO PRIMERO") — antes había que
// tocar dos tablas y olvidarse de una fallaba en silencio.
const DECENAS_ORDINALES: Array<[nombre: string, valor: number]> = [
  ["DECIMO", 10],
  ["DÉCIMO", 10],
  ["VIGESIMO", 20],
  ["VIGÉSIMO", 20],
  ["TRIGESIMO", 30],
  ["TRIGÉSIMO", 30],
  ["CUADRAGESIMO", 40],
  ["CUADRAGÉSIMO", 40],
  ["QUINCUAGESIMO", 50],
  ["QUINCUAGÉSIMO", 50],
  ["SEXAGESIMO", 60],
  ["SEXAGÉSIMO", 60],
  ["SEPTUAGESIMO", 70],
  ["SEPTUAGÉSIMO", 70],
  ["OCTOGESIMO", 80],
  ["OCTOGÉSIMO", 80],
  ["NONAGESIMO", 90],
  ["NONAGÉSIMO", 90],
];

/**
 * Ordinales en palabras -> número, para el marcador tolerante de artículo
 * (ver `OpcionesAnexoReglamento.marcadoresTolerantes`). Medido sobre los
 * 1.733 tratados reales ya descargados en `uruleyes_anexos`: cubre los 26
 * casos que usan ordinal en vez de dígito, más las decenas 40-90 (sin caso
 * real medido todavía, agregadas por completitud — ver DECENAS_ORDINALES).
 * Un ordinal fuera de esta tabla (ej. "CENTÉSIMO") deliberadamente NO tiene
 * entrada — no se inventa numeración, ver `parsearAnexoReglamento` y el
 * tipo "articulo-desconocido" del bucle de marcadores más abajo.
 *
 * Compuesta de tres piezas para no repetir las decenas en dos lugares (ver
 * DECENAS_ORDINALES arriba): las unidades 1-9 (de UNIDADES_ORDINALES), las
 * decenas 10-90 SOLAS (de DECENAS_ORDINALES) y los irregulares 11-19 que no
 * siguen el patrón decena+unidad ("UNDECIMO", "DUODECIMO",
 * "DECIMOTERCERO"...), explícitos porque no hay forma de derivarlos.
 */
const IRREGULARES_ORDINALES: Record<string, number> = {
  UNDECIMO: 11,
  UNDÉCIMO: 11,
  DUODECIMO: 12,
  DUODÉCIMO: 12,
  DECIMOTERCERO: 13,
  DECIMOCUARTO: 14,
  DECIMOQUINTO: 15,
  DECIMOSEXTO: 16,
  DECIMOSEPTIMO: 17,
  DECIMOSÉPTIMO: 17,
  DECIMOCTAVO: 18,
  DECIMOOCTAVO: 18,
  DECIMONOVENO: 19,
};

const ORDINALES_SIMPLES: Record<string, number> = {
  ...Object.fromEntries(UNIDADES_ORDINALES),
  ...Object.fromEntries(DECENAS_ORDINALES),
  ...IRREGULARES_ORDINALES,
};

/**
 * Ordinales compuestos (11-19, 21-29, 31-39) generados como decena+unidad,
 * en sus dos formas: separadas por espacio ("DECIMO PRIMERO", como aparece
 * en el Acuerdo Marco del MERCOSUR, ley 20.196: "ARTÍCULO DÉCIMO PRIMERO") y
 * pegadas ("DECIMOPRIMERO", como ya traían 13-19 en ORDINALES_SIMPLES).
 * Generado en vez de tipeado a mano para no repetir a mano las 6
 * combinaciones de tilde × 10 unidades × 2 formas por cada decena (120
 * entradas) con el riesgo de tipeo que eso implica.
 */
const ORDINALES_COMPUESTOS: Record<string, number> = {};
for (const [decNombre, decValor] of DECENAS_ORDINALES) {
  for (const [uniNombre, uniValor] of UNIDADES_ORDINALES) {
    ORDINALES_COMPUESTOS[`${decNombre} ${uniNombre}`] = decValor + uniValor;
    ORDINALES_COMPUESTOS[`${decNombre}${uniNombre}`] = decValor + uniValor;
  }
}

const ORDINALES_EN_PALABRAS: Record<string, number> = {
  ...ORDINALES_SIMPLES,
  ...ORDINALES_COMPUESTOS,
};

/**
 * Alternativa de regex para el ordinal en palabras del marcador tolerante,
 * construida a partir de las claves de ORDINALES_EN_PALABRAS (el espacio
 * interno de las formas compuestas se vuelve `[ \t]+`, para tolerar más de
 * un espacio/tab en el <pre> de origen).
 *
 * CRÍTICO — orden de las alternativas: en una alternancia de regex gana la
 * PRIMERA alternativa que matchea. Si "DECIMO" (simple) fuera antes que
 * "DECIMO PRIMERO" (compuesto), el motor pararía en "DECIMO" y jamás
 * probaría la forma compuesta — exactamente el bug real (ley 20.196: quedaba
 * "10 (Anexo)" con "PRIMERO" colgando al principio del cuerpo del artículo
 * siguiente, en vez de "11"). Por eso las claves se ordenan por LONGITUD
 * DESCENDENTE antes de armar la alternancia: las formas compuestas (más
 * largas) siempre se evalúan antes que sus decenas simples. Si alguien
 * agrega ordinales a mano en el futuro sin pasar por este `.sort`, este
 * bug puede volver a aparecer en silencio.
 */
const ALTERNATIVA_ORDINAL_PALABRA = Object.keys(ORDINALES_EN_PALABRAS)
  .sort((a, b) => b.length - a.length)
  .map((clave) => clave.replace(/ /g, "[ \\t]+"))
  .join("|");

// El `(?:[º°ª]|o(?!letra))?` final en la alternativa de artículo tolera la
// abreviatura ordinal que usa IMPO DESPUÉS del punto: "1.o" (la forma antigua
// de "1.º" = primero), "1.º" y "1.ª". El número se toma igual del grupo de
// dígitos, y lo que queda pegado al punto se descarta en vez de colarse como
// primer carácter del cuerpo del artículo ("o El Río de la Plata...").
// El lookahead negativo aplica SOLO a la "o" ASCII, que es ambigua: evita
// comerse una "o" que sea el comienzo real del cuerpo y no parte de la
// abreviatura (ej. "Artículo 1.obligaciones..." conserva "obligaciones"
// entero). Los ordinales tipográficos (º ° ª) no lo necesitan: nunca abren
// una palabra.
// DELIBERADAMENTE NO se acepta la "a" ASCII como ordinal femenino: en el
// corpus real "Artículo 118 a 120 Reservado..." (rango de artículos) y
// "Artículo 27 bis a que asuma competencia..." son texto legítimo, y
// tolerarla se comería la "a" del cuerpo. Medido: 5 casos, todos legítimos.
// No "simplificar" quitando el lookahead ni el signo de interrogación.
//
// romanoANumero: función pura, solo para DECIDIR ORDEN (ver
// `filtrarCitasRomanasAisladas` más abajo) — el `numero` que se persiste
// sigue siendo el romano TAL CUAL vino en el documento, nunca el valor
// convertido. Importada de romanos.ts (ver arriba).

// Alternativa de artículo con NUMERACIÓN ROMANA ("Artículo V", "Artículo
// XLII"): la usan los tratados internacionales y muchas leyes viejas —
// medido sobre los 6.650 documentos de `raw_impo_textos_originales`
// (`uruleyes_anexos`): 306 documentos tienen 3+ ocurrencias de "Artículo
// <romano>", sumando 4.494 artículos hoy no reconocidos (2.190 en
// MAYÚSCULAS, "ARTICULO V", y 2.304 capitalizado, "Artículo V" — de ahí que
// la alternativa se agregue en LOS DOS regex, no solo en el tolerante: la
// grafía capitalizada pasa por este regex estricto). El número se captura
// TAL CUAL vino ("I", "XLII"), nunca se convierte a arábigo (ver
// `desambiguarNumero`/citación IMPO). El lookahead negativo
// `(?![A-Za-z...]|\.?\d)`, evaluado ANTES de consumir el ordinal/punto
// opcional, descarta dos falsos positivos reales del corpus: una palabra
// que empieza con letras romanas ("Artículo Vigésimo" — sin esto "V"
// matchearía y dejaría "igésimo" colgando; ya cubierto por la alternativa de
// ordinales en palabras) y la numeración decimal ("Artículo I.1" — sin
// el `\.?\d` en el lookahead, "I" matchearía y ".1" quedaría pegado al
// cuerpo del artículo siguiente). El anclaje a principio de línea
// (`^[ \t]*`, ya presente) es lo que evita que una letra romana suelta en
// medio de un párrafo ("...el punto V del anexo...") dispare esta
// alternativa. Ver MIN_ARTICULOS_ROMANOS más abajo: por debajo de 3
// ocurrencias en el documento, estos marcadores NO se usan para cortar el
// texto (son casi seguro citas, no encabezados de artículo).
//
// Todos los grupos de captura son NOMBRADOS (en vez de posicionales, `m[N]`)
// a propósito: RE_MARCADOR y RE_MARCADOR_TOLERANTE tienen distinta cantidad
// de alternativas (el tolerante suma ordinales en palabras + el fallback
// "articulo-desconocido"), así que la MISMA posición numérica significa cosas
// distintas en cada uno — un error fácil de cometer en silencio si el bucle
// de marcadores (más abajo) leyera `m[4]` sin saber cuál de los dos regex
// generó el match. Con nombres, `m.groups?.artRomano` significa lo mismo
// sin importar cuál de los dos regex matcheó.
const RE_MARCADOR =
  /^[ \t]*(?:T[ÍI]TULO\s+(?<titulo>[IVXLCDM]+)|CAP[ÍI]TULO\s+(?<capitulo>[IVXLCDM]+|\d+)|(?:Art[íi]culo|Art\.)\s+(?:(?<artDigito>\d+)[º°ª]?\.?(?:[º°ª]|o(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ]))?|(?<artRomano>[IVXLCDM]+)(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ]|\.?\d)[º°]?\.?))/gm;

// Mismo regex que RE_MARCADOR, con la alternativa de artículo ampliada para
// aceptar "ARTÍCULO"/"ARTICULO" en mayúsculas (`artDigito`), ordinales en
// palabras conocidos, simples o compuestos (`artPalabra`, resuelto vía
// ORDINALES_EN_PALABRAS/ALTERNATIVA_ORDINAL_PALABRA), numeración romana
// (`artRomano`, ver el comentario de RE_MARCADOR — TAL CUAL, sin convertir)
// y — al final, solo alcanzado cuando ninguna de las anteriores matcheó —
// un ordinal en palabras DESCONOCIDO (`artDesconocido`: una o dos palabras
// en MAYÚSCULAS tras "Artículo", ej. "ARTÍCULO CENTÉSIMO"): no se resuelve a
// ningún número (no está en la tabla), pero SÍ cuenta como marcador — ver el
// bucle de marcadores más abajo, tipo "articulo-desconocido" — para que el
// tramo de texto que sigue no quede tragado por el cuerpo del artículo
// anterior. Solo se usa cuando `marcadoresTolerantes` está activo — ver
// `OpcionesAnexoReglamento`. El grupo de dígitos también tolera
// "1.o"/"1.º"/"1.ª" (ver comentario de RE_MARCADOR); las alternativas de
// ordinales en palabras y de romanos no necesitan ese ajuste.
//
// ORDEN de las alternativas — CRÍTICO (alternancia de regex: gana la
// primera que matchea, aun con grupos nombrados): dígitos y
// ordinales-en-palabras van primero (sin cambios respecto de antes de
// agregar romanos); romanos va DESPUÉS de esas dos, para no competir con
// ellas donde ya ganan (p. ej. "Artículo Vigésimo" lo resuelve la
// alternativa de palabras si "V..." también intentara romanos — en la
// práctica el lookahead de romanos ya lo rechaza solo, pero el orden es la
// red de seguridad); y romanos va ANTES de la alternativa
// "articulo-desconocido" (1-2 palabras en MAYÚSCULAS) porque un romano
// suelto como "V" o "XII" es, sintácticamente, también "1-2 palabras en
// MAYÚSCULAS" — sin este orden, "desconocido" se comería los romanos.
const RE_MARCADOR_TOLERANTE = new RegExp(
  "^[ \\t]*(?:T[ÍI]TULO\\s+(?<titulo>[IVXLCDM]+)|CAP[ÍI]TULO\\s+(?<capitulo>[IVXLCDM]+|\\d+)|" +
    "(?:Art[íi]culo|Art\\.|ART[ÍI]CULO)\\s+(?<artDigito>\\d+)[º°ª]?\\.?(?:[º°ª]|o(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ]))?|" +
    `(?:Art[íi]culo|Art\\.|ART[ÍI]CULO)\\s+(?<artPalabra>${ALTERNATIVA_ORDINAL_PALABRA})[º°]?\\.?|` +
    "(?:Art[íi]culo|Art\\.|ART[ÍI]CULO)\\s+(?<artRomano>[IVXLCDM]+)(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ]|\\.?\\d)[º°]?\\.?|" +
    "(?:Art[íi]culo|Art\\.|ART[ÍI]CULO)\\s+(?<artDesconocido>[A-ZÁÉÍÓÚÜÑ]+(?:[ \\t]+[A-ZÁÉÍÓÚÜÑ]+)?)(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ]))",
  "gm",
);

// Umbral de ocurrencias de "Artículo <romano>" en un mismo documento para
// tratarlas como marcadores de artículo real en vez de CITAS dentro del
// cuerpo de otro artículo (ej. "...conforme al Artículo V del presente
// Acuerdo..."). Medido sobre los 306 documentos con 3+ ocurrencias
// (4.494 artículos): 35 documentos adicionales tienen solo 1-2 ocurrencias
// (45 en total) y son casi con seguridad citas — partir el texto ahí
// rompería un artículo real en dos. Mismo criterio que
// UMBRAL_ENCABEZADOS_ANEXO (más arriba, `esPreDeAnexo`): un puñado de
// menciones sueltas es normal en un documento real; una decena o más solo
// se explica por ser el propio articulado.
const MIN_ARTICULOS_ROMANOS = 3;

interface Marcador {
  inicio: number;
  fin: number;
  tipo: "titulo" | "capitulo" | "articulo" | "articulo-romano" | "articulo-desconocido";
  numeroPalabra?: number;
  numeral?: string;
}

/**
 * Filtra CITAS AISLADAS de artículos romanos dentro de un documento cuyo
 * articulado romano SÍ es real (ya pasó MIN_ARTICULOS_ROMANOS) — el umbral
 * por sí solo no alcanza: distingue "el documento entero son citas" de "hay
 * UNA cita suelta en medio de un articulado romano real" (caso medido:
 * /bases/leyes-internacional/16174-1991, "Artículo II" citado a principio
 * de línea después de haber llegado al "Artículo X").
 *
 * Recorre los marcadores romanos EN ORDEN DE DOCUMENTO llevando el valor
 * del último aceptado. Un romano cuyo valor es MENOR O IGUAL al último
 * aceptado es sospechoso — pero solo se descarta como cita si, además, el
 * SIGUIENTE romano del documento RETOMA (vale más que ese último
 * aceptado): eso es lo que delata que el de en medio es una cita ajena a la
 * secuencia, no un nuevo tramo. Si el siguiente NO retoma (sigue bajo,
 * continuando desde el valor chico), no es una cita sino un REINICIO DE
 * BLOQUE legítimo — un segundo anexo que vuelve a numerar desde I — y el
 * marcador se acepta, pasando a ser el nuevo "último aceptado". Caso
 * testigo de reinicio: /bases/decretos-ley-internacional/14885-1979
 * (MARPOL), con un segundo bloque I..V después de otro I..V — esos 5 tienen
 * que seguir saliendo (hoy como "I bis"…"V bis" vía `desambiguarNumero`, la
 * colisión de número la resuelve esa función, no esta).
 *
 * Medido sobre los 4.494 marcadores romanos de los 306 documentos con 3+
 * ocurrencias: 52 citas aisladas en 31 documentos, contra 104 reinicios de
 * bloque legítimos que este filtro NO debe romper.
 */
function filtrarCitasRomanasAisladas(marcadores: Marcador[]): Marcador[] {
  const romanos = marcadores.filter(mk => mk.tipo === "articulo-romano");
  const descartados = new Set<Marcador>();
  let ultimoAceptado: number | null = null;
  for (let i = 0; i < romanos.length; i++) {
    const actual = romanos[i];
    const valor = romanoANumero(actual.numeral!);
    if (ultimoAceptado === null || valor > ultimoAceptado) {
      ultimoAceptado = valor;
      continue;
    }
    // valor <= ultimoAceptado: cita aislada o reinicio de bloque — decide el
    // SIGUIENTE romano de la secuencia completa (no el próximo aceptado).
    const siguiente = romanos[i + 1];
    const siguienteRetoma = siguiente !== undefined && romanoANumero(siguiente.numeral!) > ultimoAceptado;
    if (siguienteRetoma) {
      descartados.add(actual);
    } else {
      ultimoAceptado = valor;
    }
  }
  return marcadores.filter(mk => !descartados.has(mk));
}

// Umbral (chars, ya pasado por `limpiarTexto` y trimmeado) para que un tramo
// de texto SUELTO — no cubierto por el cuerpo de ningún artículo — se emita
// como artículo "Preámbulo" (tramo antes del primer marcador) o
// "Capítulo <n>"/"Título <n>" (hueco que deja un marcador de sección, con el
// nombre de esa sección — ver agregarHuecoSeccion) en vez de descartarse.
// "Anexo" pelado, en cambio, ya no sale de acá: es el fallback del nivel 4
// de `parsearAnexoEnCualquierFormato` (documento sin NINGÚN marcador
// reconocido) o de `resolverArticulosDeAnexo` (anexo no partible). Medido
// sobre 2.268
// documentos parseados por marcadores: 1.362 tienen preámbulo no vacío y la
// mediana es 410 chars; por debajo de ~120 lo que aparece son rúbricas de
// sección ("I. MISION", "SECCIÓN I - DEFINICIONES GENERALES") que no son
// contenido normativo. Con 200 se conservan 1.257 preámbulos reales y se
// descartan 105 encabezados sueltos.
const UMBRAL_TEXTO_SUELTO = 200;

export function parsearAnexoReglamento(
  html: string,
  opciones?: OpcionesAnexoReglamento,
): { articulos: ArticuloParseado[] } {
  const $ = cheerio.load(html);

  // Todo el articulado vive en <pre> "de cuerpo" (no ".italica", que son
  // notas de vigencia/modificación) — se concatenan en orden de documento.
  const partes: string[] = [];
  $("pre").each((_i, el) => {
    const nodo = $(el);
    if (nodo.hasClass("italica")) return;
    partes.push(nodo.text());
  });
  const texto = partes.join("\n");

  const tolerante = opciones?.marcadoresTolerantes ?? false;
  const re = tolerante ? new RegExp(RE_MARCADOR_TOLERANTE) : new RegExp(RE_MARCADOR);

  const marcadores: Marcador[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(texto)) !== null) {
    const g = m.groups ?? {};
    if (g.titulo !== undefined) {
      // `numeral` conserva el numeral TAL CUAL vino en el documento (romano
      // o dígito, ver RE_MARCADOR) — nunca se convierte; alimenta la
      // etiqueta del hueco que este marcador de sección deja (ver
      // agregarHuecoSeccion).
      marcadores.push({ inicio: m.index, fin: m.index + m[0].length, tipo: "titulo", numeral: g.titulo });
    } else if (g.capitulo !== undefined) {
      marcadores.push({ inicio: m.index, fin: m.index + m[0].length, tipo: "capitulo", numeral: g.capitulo });
    } else if (g.artDigito !== undefined) {
      marcadores.push({ inicio: m.index, fin: m.index + m[0].length, tipo: "articulo" });
    } else if (g.artPalabra !== undefined) {
      // Ordinal en palabras CONOCIDO (`artPalabra` solo matchea si el texto
      // es literalmente una clave de ORDINALES_EN_PALABRAS, ver
      // ALTERNATIVA_ORDINAL_PALABRA) — el lookup nunca da `undefined` acá;
      // se guarda igual con el operador opcional por prolijidad de tipos.
      // Normaliza espacios/tabs internos a un solo espacio (la clave de la
      // tabla usa exactamente un espacio para las formas compuestas) antes
      // de buscar en la tabla.
      const numeroPalabra = ORDINALES_EN_PALABRAS[g.artPalabra.replace(/[ \t]+/g, " ")];
      marcadores.push({ inicio: m.index, fin: m.index + m[0].length, tipo: "articulo", numeroPalabra });
    } else if (g.artRomano !== undefined) {
      // Numeral romano TAL CUAL vino ("I", "XLII" — ver el comentario de
      // RE_MARCADOR): se empuja siempre como marcador acá; el umbral
      // MIN_ARTICULOS_ROMANOS que decide si se usa de verdad para cortar el
      // texto se aplica DESPUÉS, sobre el array completo (ver más abajo) —
      // hace falta ver todas las ocurrencias del documento antes de decidir.
      marcadores.push({ inicio: m.index, fin: m.index + m[0].length, tipo: "articulo-romano", numeral: g.artRomano });
    } else if (g.artDesconocido !== undefined) {
      // Ordinal en palabras DESCONOCIDO (`artDesconocido`, solo alcanzado
      // cuando ninguna alternativa anterior matcheó — ej. "ARTÍCULO
      // CENTÉSIMO"): no se inventa numeración, pero el marcador SE EMPUJA
      // igual, con tipo "articulo-desconocido", para que corte acá el
      // cuerpo del artículo anterior (el corte lo da la sola presencia de
      // un marcador en `marcadores`, sea cual sea su tipo — ver el bucle
      // principal más abajo) en vez de que el tramo siguiente se lo trague
      // el artículo vecino. Ese tramo se emite aparte como artículo suelto
      // "Anexo" (ver `agregarHuecoDesconocido` más abajo).
      marcadores.push({ inicio: m.index, fin: m.index + m[0].length, tipo: "articulo-desconocido" });
    }
  }

  // Umbral anti-citas (ver MIN_ARTICULOS_ROMANOS): un "Artículo <romano>"
  // aislado o repetido solo una vez es casi seguro una CITA dentro del
  // cuerpo de otro artículo, no un encabezado real — partir el texto ahí
  // rompería un artículo real en dos. Se cuenta sobre el documento COMPLETO
  // (no alcanza con mirar de a un marcador) y, si no llega al umbral, esos
  // marcadores se descartan ANTES de armar los tramos — el bucle principal
  // de abajo ni se entera de que existieron, así que el texto de la cita
  // queda pegado al cuerpo que lo contiene, exactamente el comportamiento de
  // antes de este cambio. Si SÍ llega al umbral (el documento tiene
  // articulado romano real), eso NO significa que todas las ocurrencias
  // sean encabezados: puede haber una cita aislada en medio de un
  // articulado real (ver `filtrarCitasRomanasAisladas`), que se aplica
  // recién acá porque necesita ver la secuencia completa de valores.
  const totalRomanos = marcadores.filter(mk => mk.tipo === "articulo-romano").length;
  const marcadoresUsados =
    totalRomanos < MIN_ARTICULOS_ROMANOS
      ? marcadores.filter(mk => mk.tipo !== "articulo-romano")
      : filtrarCitasRomanasAisladas(marcadores);

  const articulos: ArticuloParseado[] = [];
  let tituloOrdinal = 0;
  let capituloOrdinal = 0;
  // Numeral (tal cual vino en el documento, ver el comentario del Marcador
  // "titulo" más arriba) del último TÍTULO visto — null si todavía no
  // apareció ninguno. Se usa para calificar un hueco "Capítulo <n>" que
  // colisiona con otro igual bajo un TÍTULO distinto (ver agregarHuecoSeccion).
  let ultimoTituloNumeral: string | null = null;
  // Desambigua números de artículo repetidos DENTRO del mismo Título/Capítulo
  // (no un reinicio de sección, sino un quirk del propio texto original —
  // ej. el decreto 406/988 repite "Artículo 17" dos veces seguidas dentro
  // del mismo capítulo): sin esto sería ambiguo citarlo por número (ver
  // desambiguarNumero).
  const usados = new Set<string>();

  // Emite el tramo de texto SUELTO previo al primer marcador (el preámbulo
  // del documento) como artículo propio, si supera UMBRAL_TEXTO_SUELTO — ver
  // ese comentario. Pasa por `desambiguarNumero` con el mismo `usados` que
  // el resto, así dos preámbulos del mismo documento (no debería pasar, pero
  // por las dudas) no colisionan. Se agrega en el momento en que se
  // detecta, así el array `articulos` queda en orden de documento.
  function agregarHuecoSuelto(bruto: string): void {
    const cuerpo = limpiarTexto(bruto);
    if (cuerpo.length < UMBRAL_TEXTO_SUELTO) return;
    articulos.push({
      ordinal: articulos.length + 1,
      numero: desambiguarNumero("Preámbulo", usados),
      texto: cuerpo,
      notas: null,
      linkOriginal: null,
      tipoLinkOriginal: null,
      derogadoPor: null,
    });
  }

  // Emite el hueco que deja un marcador de SECCIÓN (TÍTULO/CAPÍTULO) que no
  // consume cuerpo propio — cola tras el último marcador del documento, o
  // tramo entre este marcador de sección y el siguiente (ej. numeración
  // decimal propia de un reglamento técnico, ver decreto 325/997) — si
  // supera UMBRAL_TEXTO_SUELTO. A diferencia del preámbulo, acá el número no
  // es un placeholder genérico: es la etiqueta de la sección que precede al
  // hueco ("Capítulo IX", "Título III"), porque literalmente eso es lo que
  // contiene — capítulos de reglamentos técnicos cuya numeración interna es
  // decimal en vez de "Artículo N" (decisión de Mauro). La palabra se
  // normaliza a Capitalizado con tilde ("Capítulo"/"Título") sin importar
  // cómo venga en el documento (CAPITULO, CAPÍTULO, Capitulo...); el
  // `numeral` se conserva TAL CUAL matcheó el marcador (nunca se convierte
  // de romano a dígito ni viceversa).
  //
  // Colisión (medido: 29% de las etiquetas se repiten dentro de un mismo
  // documento, típicamente el mismo "CAPITULO I" bajo distintos TÍTULOS): si
  // la etiqueta ya está usada Y hay un TÍTULO vigente, se califica con él
  // ("Título II, Capítulo I"); si aun así colisiona (o no hay TÍTULO vigente
  // que calificar — el propio hueco es de un TÍTULO, o el documento no tiene
  // jerarquía de TÍTULOs), `desambiguarNumero` hace de red final (bis/ter/...).
  function agregarHuecoSeccion(bruto: string, tipo: "titulo" | "capitulo", numeral: string): void {
    const cuerpo = limpiarTexto(bruto);
    if (cuerpo.length < UMBRAL_TEXTO_SUELTO) return;
    const etiqueta = tipo === "titulo" ? `Título ${numeral}` : `Capítulo ${numeral}`;
    const candidato =
      tipo === "capitulo" && usados.has(etiqueta) && ultimoTituloNumeral !== null
        ? `Título ${ultimoTituloNumeral}, Capítulo ${numeral}`
        : etiqueta;
    articulos.push({
      ordinal: articulos.length + 1,
      numero: desambiguarNumero(candidato, usados),
      texto: cuerpo,
      notas: null,
      linkOriginal: null,
      tipoLinkOriginal: null,
      derogadoPor: null,
    });
  }

  // Emite el tramo de texto que sigue a un marcador de ordinal-en-palabras
  // NO RECONOCIDO (tipo "articulo-desconocido", ver el bucle de marcadores
  // más arriba) como artículo suelto "Anexo" — mismo umbral y mismo
  // mecanismo de desambiguación que los demás huecos sueltos (ver
  // agregarHuecoSuelto/agregarHuecoSeccion). Deliberadamente NO se inventa
  // un número de artículo (el ordinal no está en ORDINALES_EN_PALABRAS, así
  // que no hay forma confiable de saber qué número le correspondía): el
  // nombre "Anexo" dice explícitamente "esto es contenido preservado, sin
  // numeración reconocida", en vez de mentir con un número inventado.
  function agregarHuecoDesconocido(bruto: string): void {
    const cuerpo = limpiarTexto(bruto);
    if (cuerpo.length < UMBRAL_TEXTO_SUELTO) return;
    articulos.push({
      ordinal: articulos.length + 1,
      numero: desambiguarNumero("Anexo", usados),
      texto: cuerpo,
      notas: null,
      linkOriginal: null,
      tipoLinkOriginal: null,
      derogadoPor: null,
    });
  }

  // Hueco P1: preámbulo del documento, antes del primer marcador. Si no hay
  // NINGÚN marcador, se deja tal cual (articulos queda vacío) para no
  // interferir con la cascada de parsearAnexoEnCualquierFormato, que en ese
  // caso prueba el nivel tolerante y por último el fallback "Anexo" único.
  // Usa `marcadoresUsados` (no `marcadores`): si el documento no llegó al
  // umbral de romanos, esos marcadores ya fueron descartados más arriba.
  if (marcadoresUsados.length > 0) {
    agregarHuecoSuelto(texto.slice(0, marcadoresUsados[0].inicio));
  }

  for (let i = 0; i < marcadoresUsados.length; i++) {
    const marcador = marcadoresUsados[i];
    // Tramo hasta el próximo marcador (de cualquier tipo) o el fin del
    // texto — se usa tanto para el cuerpo de un artículo como para el hueco
    // que deja un marcador de SECCIÓN (TITULO/CAPITULO) que no consume
    // cuerpo propio.
    const finTramo = i + 1 < marcadoresUsados.length ? marcadoresUsados[i + 1].inicio : texto.length;
    if (marcador.tipo === "titulo") {
      tituloOrdinal++;
      capituloOrdinal = 0;
      ultimoTituloNumeral = marcador.numeral!;
      // Huecos P2 (cola final, sin más marcadores después) y P3 (tramo
      // entre este marcador de sección y el siguiente, ej. numeración
      // decimal propia de un reglamento técnico) — heredan la etiqueta de
      // este TÍTULO (ver agregarHuecoSeccion).
      agregarHuecoSeccion(texto.slice(marcador.fin, finTramo), "titulo", marcador.numeral!);
      continue;
    }
    if (marcador.tipo === "capitulo") {
      capituloOrdinal++;
      agregarHuecoSeccion(texto.slice(marcador.fin, finTramo), "capitulo", marcador.numeral!);
      continue;
    }
    if (marcador.tipo === "articulo-desconocido") {
      // Corta acá el cuerpo del artículo anterior (el corte lo da la sola
      // presencia de este marcador en `marcadores`, no su tipo) y emite el
      // tramo siguiente como artículo suelto "Anexo" — ver
      // agregarHuecoDesconocido.
      agregarHuecoDesconocido(texto.slice(marcador.fin, finTramo));
      continue;
    }
    // "articulo": el cuerpo va desde el fin de este marcador hasta el
    // inicio del próximo marcador (de cualquier tipo) o el fin del texto.
    const finCuerpo = finTramo;
    const cuerpo = limpiarTexto(texto.slice(marcador.fin, finCuerpo));
    if (!cuerpo) continue;

    const localNum =
      marcador.numeroPalabra !== undefined
        ? String(marcador.numeroPalabra)
        : marcador.tipo === "articulo-romano"
          // Numeral romano: se conserva TAL CUAL vino (nunca se convierte a
          // arábigo, ver el comentario de RE_MARCADOR), así que no pasa por
          // el regex de dígitos de la rama de abajo.
          ? marcador.numeral!
          : texto.slice(marcador.inicio, marcador.fin).match(/(\d+)/)![1];
    // Sin jerarquía TITULO/CAPITULO (tituloOrdinal === 0, nunca se vio un
    // marcador TITULO) el prefijo "T0-" es ruido puro: nadie busca ni cita
    // "artículo T0-11" (caso real: el Reglamento del decreto 200/022, cuyas
    // secciones son encabezados en mayúsculas sin TITULO/CAPITULO). Se usa
    // el número pelado y `desambiguarNumero` cubre la colisión residual si
    // el mismo número se repite (ej. "1 bis"). Con jerarquía real (ej.
    // decreto 406/988, donde la numeración SÍ reinicia por TITULO y el
    // prefijo desambigua de verdad) el comportamiento no cambia.
    const numeroBase =
      tituloOrdinal === 0 && capituloOrdinal === 0 ? localNum
      : capituloOrdinal > 0 ? `T${tituloOrdinal}C${capituloOrdinal}-${localNum}`
      : `T${tituloOrdinal}-${localNum}`;
    const numero = desambiguarNumero(numeroBase, usados);

    articulos.push({
      ordinal: articulos.length + 1,
      numero,
      texto: cuerpo,
      notas: null,
      linkOriginal: null,
      tipoLinkOriginal: null,
      derogadoPor: null,
    });
  }

  return { articulos };
}

/**
 * Un artículo "(*)" con tipoLinkOriginal "codigo" nunca se inlinea en la ley
 * aprobatoria: el código consolidado vive como norma propia
 * (tipo_norma='codigo', ver puentearCodigosPendientes en normalizar.ts).
 * Función pura (sin DB) para que la regla se pueda testear directamente y
 * quede como única fuente de verdad, usada por rellenarTextosOriginales.
 */
export function esArticuloCodigoSinInlinear(art: Pick<ArticuloParseado, "tipoLinkOriginal">): boolean {
  return art.tipoLinkOriginal === "codigo";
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

const RE_SOLO_ASTERISCO = /^\s*\(\*\)\s*$/;

const RE_INICIO_DEROGACION = /derogad[oa]s?(?:\/[oas]+)?\s+por\s*:\s*/i;

/**
 * Extrae la cita de la norma que declaró derogado un artículo puntual, a
 * partir de sus `notas` (ej. "(*)Notas: Derogado/s por: Ley Nº 13.637 de
 * 21/12/1967 artículo 147." -> "Ley Nº 13.637 de 21/12/1967 artículo 147").
 * Mismo criterio de limpieza que `derogadaPor` a nivel de norma (arriba, en
 * parsearHtmlImpo): se colapsan espacios y se saca el punto final.
 *
 * A diferencia de `derogadaPor`, acá `notas` es la concatenación de TODAS
 * las notas del artículo (TEXTO ORIGINAL, redacciones anteriores, etc. —
 * ver el `.join("\n\n")` de `parsearHtmlImpo`), así que no alcanza con
 * capturar "hasta el final": eso arrastra basura de las notas siguientes
 * (medido: 5.963/5.967 citas con basura, hasta 1489 caracteres). El corte
 * es en el primer punto que NO esté seguido de un dígito — los números de
 * ley/decreto usan el punto como separador de miles ("Ley Nº 13.637") y
 * cortar ahí partiría la cita al medio; en cambio "artículo 225. TEXTO
 * ORIGINAL" sí tiene que cortar ahí. Las fechas ("30/11/1984") usan "/", no
 * molestan. Si no hay ningún punto así (cita sin más notas detrás), se
 * toma el resto completo.
 *
 * OJO: esta función NO distingue derogación total de parcial (ej. "Inciso
 * 2º) derogado/s por: ..." también matchea) — el filtro de parcialidad es
 * ESTRUCTURAL y vive en el llamador (rellenarTextosOriginales), que solo la
 * usa cuando el cuerpo del artículo era literalmente "(*)" (ver
 * RE_SOLO_ASTERISCO): una derogación parcial deja texto real en el
 * artículo, nunca "(*)".
 */
export function extraerDerogacion(notas: string | null): string | null {
  if (!notas) return null;
  const inicio = RE_INICIO_DEROGACION.exec(notas);
  if (!inicio) return null;
  const resto = notas.slice(inicio.index + inicio[0].length);
  const corte = /\.(?!\d)/.exec(resto);
  const cita = corte ? resto.slice(0, corte.index) : resto;
  return cita.replace(/\s+/g, " ").replace(/\.\s*$/, "").trim() || null;
}

/**
 * Separa un href de nota TEXTO ORIGINAL (ej. "/bases/leyes-originales/8569-1929/1")
 * en el path del documento ("/bases/leyes-originales/8569-1929") y el ancla del
 * artículo dentro de ese documento ("1").
 */
function separarPathYAncla(href: string): { path: string; ancla: string } | null {
  const i = href.lastIndexOf("/");
  if (i <= 0) return null;
  return { path: href.slice(0, i), ancla: href.slice(i + 1) };
}

/**
 * Descarta el #fragmento de un href de nota "TEXTO ORIGINAL" (ej.
 * "/bases/decretos-reglamento/929-1988#28" -> ".../929-1988"). El SQL de
 * textos-originales.ts guarda el path SIN fragmento (regex `[^"#]+`), así
 * que buscar con "#28" incluido da 0 filas y la norma queda sin rellenar
 * EN SILENCIO (caso real: /bases/decretos-reglamento/929-1988#28).
 */
export function quitarFragmento(href: string): string {
  return href.split("#")[0];
}

/**
 * Normaliza un href de anexo-reglamento (etiqueta "Texto", ver
 * extraerLinkOriginal) a la clave de documento completo: aplica
 * `quitarFragmento` y además recorta el `/N` final de ancla de artículo, que
 * en la mayoría de los casos SÍ viene presente (medido: 1.010 de 1.416 paths
 * con etiqueta "Texto" traen ancla) y con él IMPO devuelve solo ESE artículo
 * en vez del reglamento entero (verificado con el 200/022: 8,5 KB / 2 <pre>
 * con `/1`, contra 24,4 KB / 20 <pre> sin él).
 *
 * Es la clave compartida entre este archivo (rellenarTextosOriginales, al
 * hacer el lookup) y el SQL de textos-originales.ts (buscarPendientes, al
 * guardar el path a descargar) — si los dos lados normalizan distinto, la
 * norma queda sin rellenar EN SILENCIO (mismo síntoma que el bug ya
 * documentado del `#28` del decreto 929/988 con `quitarFragmento`).
 *
 * OJO al recortar: el patrón `/\/\d+$/` a secas también se comería el año
 * de un path SIN ancla (ej. ".../leyes-internacional/20196-2023" no matchea
 * porque el año no va precedido de "/", pero conviene no confiar en eso a
 * ojo — de ahí el test de paridad que ancla el patrón al segmento final).
 */
export function normalizarPathAnexo(href: string): string {
  return quitarFragmento(href).replace(/\/\d+$/, "");
}

/**
 * Parsea el HTML de un anexo-reglamento probando, en cascada, los formatos
 * en los que IMPO lo puede publicar:
 *   1. Ficha estándar de IMPO (<a name=N><h4>Artículo N</h4><pre>): es el
 *      caso de los códigos (codigo-ninez-adolescencia, codigo-aduanero, …).
 *      parsearHtmlImpo ya lo resuelve.
 *   2. Texto plano con jerarquía TITULO/CAPITULO/Artículo N reconocible por
 *      parsearAnexoReglamento (decretos-reglamento, ej. 406/988, 200/022) con
 *      su regex ESTRICTO (Art[íi]culo/Art. + dígitos, minúscula/capitalizado).
 *   3. Mismo parser que el nivel 2, pero con marcadores "tolerantes"
 *      (`marcadoresTolerantes: true`, ver `OpcionesAnexoReglamento`): acepta
 *      además "ARTÍCULO"/"ARTICULO" en MAYÚSCULAS y ordinales en palabras
 *      ("ARTÍCULO PRIMERO" -> 1). Nivel separado — y no una ampliación del
 *      regex del nivel 2 — porque de los 1.733 tratados reales medidos en
 *      `uruleyes_anexos`, 608 caían antes al nivel 4 (artículo único); de
 *      esos, 169 usan "ARTÍCULO" en mayúsculas y 26 usan ordinales en
 *      palabras. Pero el regex estricto del nivel 2 NO se puede tocar
 *      directamente: hay 166 documentos NO-tratado (reglamentos, códigos)
 *      que también contienen "ARTÍCULO" en mayúsculas, de los cuales 147 YA
 *      parsean bien hoy con el regex estricto y están en producción —
 *      ampliarlo ahí los cambiaría. Insertar el nivel tolerante DESPUÉS del
 *      nivel 2 (solo se prueba si el nivel 2 dio `[]`) garantiza que esos 147
 *      documentos nunca lo alcanzan.
 *   4. Reglamentos técnicos SIN "Artículo N" (numeración decimal propia,
 *      ej. "I.1", "2.2.1" — medido: 603/2008 y 161/1997_MANZANA): ningún
 *      parser de articulado los reconoce, así que se preserva el texto
 *      entero de los <pre> "de cuerpo" (no `.italica`, que son notas) como
 *      un único artículo "Anexo" — mismo criterio que `resolverArticulosDeAnexo`
 *      para anexos pegados sin <h4> propio.
 * Se prueba cada nivel en orden porque son cada vez menos estructurados;
 * solo se cae al siguiente si el anterior no encontró NINGÚN artículo. El
 * nivel 4 solo devuelve `[]` cuando el documento está genuinamente vacío de
 * texto. En los niveles 2 y 3, cualquier tramo de texto que quede fuera del
 * cuerpo de un artículo con número real — preámbulo antes del primer
 * marcador, cola tras el último marcador de sección, hueco entre el fin de
 * una sección y el marcador siguiente — se recupera como artículo
 * "Preámbulo" o "Capítulo <n>"/"Título <n>" (nombre de la sección que
 * precede al hueco, ver `agregarHuecoSeccion`) si supera
 * UMBRAL_TEXTO_SUELTO (ver ese comentario en `parsearAnexoReglamento`); por
 * debajo del umbral (rúbricas de sección sueltas, sin contenido normativo)
 * sí se descarta, a propósito.
 */
// true si `articulos` trae al menos un artículo con número REAL (no un
// hueco suelto, ver `esNumeroSuelto` y UMBRAL_TEXTO_SUELTO en
// parsearAnexoReglamento). Decide el corte de la cascada de
// parsearAnexoEnCualquierFormato: un documento sin NINGÚN "Artículo N" (solo
// TITULO/CAPITULO con texto suelto alrededor) ahora puede dar huecos no
// vacíos en el nivel 2 (estricto) aun cuando el nivel 3 (tolerante) sea el
// que de verdad reconocería su articulado (ordinales en palabras, "ARTÍCULO"
// en mayúsculas) — sin este chequeo, el nivel 2 cortaría la cascada ahí y
// esos artículos numerados nunca se probarían, perdiéndolos de verdad (no
// como hueco, sino descontándolos del conteo total). Medido sobre los 6.650
// documentos de raw_impo_textos_originales: con el chequeo, los artículos con
// número real pasan de 136.441 (baseline) a 136.445 y NINGÚN documento pierde
// artículos; sin él, el nivel 2 se queda con la cascada en documentos como
// /bases/decretos-reglamento/390-2004, cuyos 619 artículos reales caen a 17.
function tieneArticuloNumerado(articulos: ArticuloParseado[]): boolean {
  // OJO: NO comparar con `=== "Anexo"`/`=== "Preámbulo"` a secas — cuando un
  // mismo documento tiene varios huecos, `desambiguarNumero` les agrega
  // sufijo ("Anexo bis", "Capítulo IX ter"...) para no colisionar entre
  // ellos, y una comparación estricta los contaría como "reales" (bug real:
  // un documento con 619 artículos numerados y CERO huecos válidos en el
  // nivel estricto colisionaba de otra forma, dando 17 huecos "Anexo"/"Anexo
  // bis"/... que -mal contados como reales- cortaban la cascada antes de
  // llegar al nivel tolerante, perdiendo los 619 artículos reales). Se
  // delega en `esNumeroSuelto` (prefijo "Preámbulo"/"Anexo"/"Capítulo"/
  // "Título") — un numeroBase real (dígitos, o "T<t>[C<c>]-<n>") nunca
  // arranca así.
  return articulos.some(a => !esNumeroSuelto(a.numero));
}

export function parsearAnexoEnCualquierFormato(html: string): ArticuloParseado[] {
  const ficha = parsearHtmlImpo(html);
  if (ficha.articulos.length > 0) return ficha.articulos;

  const plano = parsearAnexoReglamento(html);
  if (tieneArticuloNumerado(plano.articulos)) return plano.articulos;

  const tolerante = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
  if (tieneArticuloNumerado(tolerante.articulos)) return tolerante.articulos;

  // Ninguno de los dos niveles encontró articulado NUMERADO real — un
  // documento sin ningún "Artículo N" es dominio del nivel 4 (abajo), que
  // preserva el texto entero como un único artículo "Anexo": los huecos que
  // haya podido encontrar `plano`/`tolerante` (ej. entre TITULO/CAPITULO
  // sueltos, sin ningún artículo real) se descartan a propósito acá, para no
  // cambiar el comportamiento de nivel 4 — mismo criterio que antes de este
  // cambio, siguen preservados enteros, solo que sin partir en huecos.
  const $ = cheerio.load(html);
  const partes: string[] = [];
  $("pre").each((_i, el) => {
    const nodo = $(el);
    if (nodo.hasClass("italica")) return;
    const t = limpiarTexto(nodo.text());
    if (t) partes.push(t);
  });
  const texto = partes.join("\n\n");
  if (!texto) return [];

  return [{
    ordinal: 1,
    numero: "Anexo",
    texto,
    notas: null,
    linkOriginal: null,
    tipoLinkOriginal: null,
    derogadoPor: null,
  }];
}

/**
 * Para los artículos "(*)" con linkOriginal, busca el HTML del documento
 * original y reemplaza el texto. Tres casos, distinguidos por
 * `tipoLinkOriginal` (ver extraerLinkOriginal en normalizar-core.ts):
 *   - "original": el link apunta a un artículo puntual dentro de un
 *     documento original (ancla /N) — se extrae solo ese artículo
 *     (extraerArticuloOriginal), 1:1 con el artículo "(*)" de origen.
 *   - "reglamento": el link apunta a un anexo-reglamento completo (sin
 *     ancla de artículo, una vez normalizado con `normalizarPathAnexo`) —
 *     IMPO publicó el articulado entero aparte. Si el artículo de origen
 *     era "(*)" (derogación/sustitución total), se REEMPLAZA por TODOS los
 *     artículos parseados del anexo. Si tenía texto real, el anexo no
 *     reemplaza: el propio decreto dice que "forma parte integrante" —
 *     se AGREGA a continuación del artículo aprobatorio (ver bloqueo B/C
 *     del plan, BUG-anexos-no-scrapeados.md §6 bis).
 *   - "codigo": el artículo nunca se inlinea acá — el código consolidado
 *     se puentea como norma propia aparte (ver esArticuloCodigoSinInlinear
 *     / puentearCodigosPendientes) y el "(*)" queda tal cual.
 * Self-healing: si el documento todavía no se bajó o la extracción falla,
 * deja el artículo tal cual — la próxima corrida de --textos-originales +
 * --normalizar lo rellena. `ordinal` se renumera secuencialmente al final
 * para que quede consistente con la posible expansión de artículos.
 *
 * `buscarHtml` es OBLIGATORIO: función pura (sin DB), así que el lookup de
 * HTML original lo inyecta el llamador. En producción, `normalizar()` (en
 * normalizar.ts) pasa `buscarHtmlOriginal` (la única función que toca
 * `pool`); los tests unitarios inyectan un stub sin DB.
 */
export async function rellenarTextosOriginales(
  articulos: ArticuloParseado[],
  cacheHtml: Map<string, string | null>,
  buscarHtml: (path: string, cache: Map<string, string | null>) => Promise<string | null>
): Promise<Array<ArticuloParseado & { origenTexto: "actualizado" | "original" }>> {
  const resultado: Array<ArticuloParseado & { origenTexto: "actualizado" | "original" }> = [];
  // Contador de anexos distintos vistos en esta norma (compartido entre las
  // tres ramas de abajo que agregan artículos de anexo), para el campo
  // transitorio `anexo.idx` — ver numerarArticulosDeAnexo. Se siembra con el
  // máximo `idx` que YA venga marcado en `articulos` (en vez de arrancar en
  // 0): los anexos pegados sin `<h4>` propio ya fueron numerados por
  // parsearHtmlImpo con su PROPIO contador `idxAnexo`, independiente de
  // este. Si no se siembra, una norma con un anexo pegado (idx 1) y otro
  // por link (que acá también arrancaría en idx 1) produce dos anexos con
  // `idx: 1` — numerarArticulosDeAnexo los cree el mismo anexo, sus números
  // colisionan, y el desempate de desambiguarNumero les agrega " bis" (la
  // convención que se descartó justamente para esto).
  let idxAnexo = Math.max(0, ...articulos.map(a => a.anexo?.idx ?? 0));

  for (const art of articulos) {
    const eraAsterisco = RE_SOLO_ASTERISCO.test(art.texto);
    // Se calcula ANTES de cualquier reemplazo de texto: una vez rellenado
    // el "(*)" con el texto original, ya no queda rastro de que el cuerpo
    // era un asterisco. Este es el discriminador estructural de derogación
    // TOTAL (ver cabecera del archivo/plan): un artículo con texto normal
    // (aunque su nota mencione una derogación PARCIAL de un inciso) nunca
    // pasa por acá con `eraAsterisco = true`.
    const derogadoPor = eraAsterisco ? extraerDerogacion(art.notas) : null;

    // Caso nuevo (bloqueos A/B/C del plan): un artículo con texto REAL cuya
    // nota apunta a un anexo-reglamento aparte (ej. decreto 200/022, art. 2:
    // "Apruébase el Reglamento (*), el que se adjunta como Anexo" — el "(*)"
    // ahí es solo la marca de nota, no el cuerpo del artículo). A diferencia
    // del caso "(*)" de abajo, acá NO hay reemplazo: el artículo aprobatorio
    // se conserva tal cual y los artículos del anexo se agregan DETRÁS. La
    // numeración definitiva (con sufijo "(Anexo)" si corresponde) la decide
    // numerarArticulosDeAnexo al final, sobre la lista completa — acá solo
    // se marcan con el campo transitorio `anexo`. Nunca se marca
    // `derogadoPor` acá: no es una derogación, es un agregado de contenido.
    if (!eraAsterisco && art.tipoLinkOriginal === "reglamento" && art.linkOriginal) {
      resultado.push({ ...art, origenTexto: "actualizado", derogadoPor: null });
      const html = await buscarHtml(normalizarPathAnexo(art.linkOriginal), cacheHtml);
      if (html) {
        const anexo = parsearAnexoEnCualquierFormato(html);
        idxAnexo++;
        for (const a of anexo) {
          resultado.push({
            ...a,
            origenTexto: "original",
            derogadoPor: null,
            anexo: { idx: idxAnexo, numeroCrudo: a.numero },
          });
        }
      }
      continue;
    }

    if (!eraAsterisco || !art.linkOriginal) {
      resultado.push({ ...art, origenTexto: "actualizado", derogadoPor });
      continue;
    }

    // Los códigos consolidados se puentean como NORMA PROPIA (ver
    // puentearCodigosPendientes / tipo_norma='codigo'), no se inlinean en
    // la ley aprobatoria: el artículo "(*)" queda tal cual y NO se marca
    // derogado acá (el código puenteado es una norma aparte con su propio
    // estatus, no una derogación de la ley aprobatoria).
    if (esArticuloCodigoSinInlinear(art)) {
      resultado.push({ ...art, origenTexto: "actualizado", derogadoPor: null });
      continue;
    }

    if (art.tipoLinkOriginal === "reglamento") {
      // Acá el "(*)" no es una derogación del artículo: es un puente hacia
      // el articulado completo de un anexo-reglamento aparte, así que
      // NUNCA se marca `derogadoPor` en esta rama (ni sobre el fallback
      // ni sobre los artículos derivados del anexo). Caso "(*)" + "reglamento"
      // = REEMPLAZO (no-regresión, ver plan §6 bis / Decisión 2): el ÚNICO
      // artículo "(*)" del decreto se sustituye por TODOS los del anexo.
      const html = await buscarHtml(normalizarPathAnexo(art.linkOriginal), cacheHtml);
      const anexo = html ? parsearAnexoEnCualquierFormato(html) : [];
      if (anexo.length > 0) {
        idxAnexo++;
        for (const a of anexo) {
          resultado.push({
            ...a,
            origenTexto: "original",
            derogadoPor: null,
            anexo: { idx: idxAnexo, numeroCrudo: a.numero },
          });
        }
      } else {
        resultado.push({ ...art, origenTexto: "actualizado", derogadoPor: null });
      }
      continue;
    }

    const partes = separarPathYAncla(quitarFragmento(art.linkOriginal));
    if (!partes) {
      resultado.push({ ...art, origenTexto: "actualizado", derogadoPor });
      continue;
    }

    const html = await buscarHtml(partes.path, cacheHtml);
    const original = html ? extraerArticuloOriginal(html, partes.ancla) : null;
    if (original) {
      resultado.push({ ...art, texto: original.texto, origenTexto: "original", derogadoPor });
      // Mismo caso del anexo tragado que en parsearHtmlImpo (ver ley 15684),
      // pero llegado por el camino "original": el <pre> del anexo, sin su
      // propio <h4>, quedó pegado al artículo puntual referenciado por el
      // link. No hay caso "codigo" acá: esos artículos ya se filtraron
      // arriba (esArticuloCodigoSinInlinear) antes de llegar a este branch.
      if (original.anexoTexto) {
        idxAnexo++;
        for (const derivado of resolverArticulosDeAnexo(original.anexoTexto)) {
          resultado.push({
            ...derivado,
            origenTexto: "original",
            derogadoPor: null,
            anexo: { idx: idxAnexo, numeroCrudo: derivado.numero },
          });
        }
      }
    } else {
      // Self-healing: el documento original todavía no se bajó, el "(*)"
      // queda tal cual — se marca igual, porque el criterio es el cuerpo
      // ("(*)") + la nota, no si ya se pudo resolver el texto real.
      resultado.push({ ...art, origenTexto: "actualizado", derogadoPor });
    }
  }

  return numerarArticulosDeAnexo(resultado).map((a, i) => ({ ...a, ordinal: i + 1 }));
}
