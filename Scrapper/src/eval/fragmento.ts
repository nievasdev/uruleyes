/**
 * fragmento.ts
 * ──────────────────────────────────────────────────────────
 * Núcleo puro del harness A/B de `fragmento` (rama fix/fragmento-
 * articulo): corre un set de consultas contra una función de
 * búsqueda inyectada y mide qué porcentaje de resultados del top-K
 * trae el término resaltado (contiene `<b>`) en su `fragmento`.
 *
 * No importa nada de HTTP ni DB: el mismo núcleo lo reusan el
 * script de terminal (scripts/eval-fragmento.ts) y los tests (con
 * una `buscar` falsa). Espejo de evaluar.ts, que mide el ranking
 * en vez del resaltado.
 * ──────────────────────────────────────────────────────────
 */
import type { ConsultaFragmento } from "./consultas-fragmento.js";

/** Un resultado de /api/buscar/leyes, en el orden en que lo devolvió la API. */
export type ResultadoBusqueda = { fuente_id: string; fragmento: string | null; articulo: string | null };

export type BuscarFragmentosFn = (q: string) => Promise<ResultadoBusqueda[]>;

// `<b>` es el StartSel default de `ts_headline`, pero un `<b>` suelto dentro
// del texto legal (no viene de ts_headline) no es un resaltado — hay que
// exigir el PAR de tags.
const REGEX_RESALTADO = /<b>[\s\S]*?<\/b>/;

export type MedicionConsulta = {
  q: string;
  /** Cuántos de los primeros topK traen el término resaltado (<b>) en el fragmento. */
  resaltados: number;
  /** Cuántos resultados se consideraron (min(topK, cantidad devuelta)). */
  considerados: number;
  /** Cuántos de los considerados salieron de un artículo (campo `articulo` no nulo NI
   *  undefined — `origin/main` no manda ese campo, así que un `!== null` a secas contaría
   *  como "con artículo" resultados que ni siquiera lo tienen). */
  conArticulo: number;
  /** fuente_ids TODOS los devueltos (no solo el top-K), en orden. Sirve para
   *  verificar que los dos lados del A/B rankearon igual. */
  ids: string[];
};

export type Medicion = {
  porConsulta: MedicionConsulta[];
  resaltados: number; // suma
  considerados: number; // suma
  porcentaje: number; // resaltados/considerados, 0 si considerados===0
};

export async function medirResaltado(
  consultas: ConsultaFragmento[],
  buscar: BuscarFragmentosFn,
  topK = 5,
): Promise<Medicion> {
  const porConsulta: MedicionConsulta[] = [];

  // Secuencial a propósito (mismo motivo que evaluarGolden: en el runner
  // real esto pega contra la API y no queremos martillarla con requests en
  // paralelo).
  for (const consulta of consultas) {
    const resultados = await buscar(consulta.q);
    const top = resultados.slice(0, topK);
    const resaltados = top.filter((r) => typeof r.fragmento === "string" && REGEX_RESALTADO.test(r.fragmento)).length;
    // `!= null` (no `!==`) a propósito: descarta tanto `null` como `undefined`. Con `!==`,
    // un resultado de `origin/main` (que no manda el campo `articulo`) da `undefined !== null`
    // → true, así que `conArticulo` mentiría contando como "con artículo" resultados de un
    // server que ni siquiera tiene ese campo.
    const conArticulo = top.filter((r) => r.articulo != null).length;
    // `ids` guarda TODOS los resultados devueltos, no solo el top-K: así una
    // alteración de orden en la posición 9 también se detecta en compararAB,
    // aunque el resaltado se siga midiendo sobre el top-K.
    const ids = resultados.map((r) => r.fuente_id);
    porConsulta.push({ q: consulta.q, resaltados, considerados: top.length, conArticulo, ids });
  }

  const resaltados = porConsulta.reduce((acc, m) => acc + m.resaltados, 0);
  const considerados = porConsulta.reduce((acc, m) => acc + m.considerados, 0);
  const porcentaje = considerados === 0 ? 0 : resaltados / considerados;

  return { porConsulta, resaltados, considerados, porcentaje };
}

export type ComparacionConsulta = {
  q: string;
  resaltadosA: number;
  resaltadosB: number;
  consideradosA: number;
  consideradosB: number;
  /** true si los `ids` de ambos lados coinciden posición a posición (mismo
   *  largo y mismo elemento en cada índice) — no alcanza con comparar
   *  conjuntos, una permutación tiene que dar false. */
  mismoOrden: boolean;
  estado: "mejoro" | "empeoro" | "igual";
};

export type ComparacionAB = {
  porConsulta: ComparacionConsulta[];
  mejoraron: number;
  empeoraron: number;
  iguales: number;
  /** Cuántas consultas dieron mismoOrden: false. */
  distintoOrden: number;
};

/**
 * Compara dos mediciones (misma lista de consultas, en principio dos ramas
 * distintas de la API). `a` es el lado NUEVO (la rama en evaluación) y `b`
 * el lado VIEJO (origin/main) — "mejoro" significa que A resaltó MÁS que B
 * para esa consulta.
 *
 * CRITERIO DE ACEPTACIÓN DEL CAMBIO (es la métrica que decide el deploy):
 * "ninguna consulta empeoró", no el promedio. Una mejora grande en algunas
 * consultas no compensa una regresión en otra — ver scripts/eval-fragmento.ts,
 * que sale con exit code 1 si `empeoraron > 0`.
 */
export function compararAB(a: Medicion, b: Medicion): ComparacionAB {
  // Se indexa por `q`, así que una `q` duplicada en el set de consultas
  // colapsaría las dos entradas en una sola en el Map — y el guard de tamaños
  // de más abajo no lo detecta si el duplicado está en ambos lados por igual
  // (los dos Map quedan del mismo tamaño). Esa consulta desaparecería del
  // reporte en silencio, así que se verifica unicidad ANTES de indexar.
  const duplicadas = a.porConsulta.map((m) => m.q).filter((q, i, todas) => todas.indexOf(q) !== i);
  if (duplicadas.length > 0) {
    throw new Error(
      `compararAB: el set de consultas tiene q duplicadas (${[...new Set(duplicadas)].join(", ")}). Se indexa por q, así que una duplicada se colapsaría y desaparecería del reporte sin aviso.`,
    );
  }

  const porQA = new Map(a.porConsulta.map((m) => [m.q, m]));
  const porQB = new Map(b.porConsulta.map((m) => [m.q, m]));

  if (porQA.size !== porQB.size || [...porQA.keys()].some((q) => !porQB.has(q))) {
    throw new Error(
      "compararAB: los sets de consultas de las dos mediciones no coinciden — tienen que venir del mismo set de consultas.",
    );
  }

  const porConsulta: ComparacionConsulta[] = [];
  for (const [q, mA] of porQA) {
    const mB = porQB.get(q)!;
    // Las bases (considerados) se reportan SEPARADAS por lado en vez de
    // reducirlas a un mínimo común: es mismoOrden el que garantiza que sean
    // comparables — si los dos lados difieren en qué devolvieron, eso ya
    // salta como orden distinto, así que no hace falta (ni conviene)
    // fabricar una base artificial acá.
    const mismoOrden = mA.ids.length === mB.ids.length && mA.ids.every((id, i) => id === mB.ids[i]);
    let estado: ComparacionConsulta["estado"];
    if (mA.resaltados > mB.resaltados) estado = "mejoro";
    else if (mA.resaltados < mB.resaltados) estado = "empeoro";
    else estado = "igual";
    porConsulta.push({
      q,
      resaltadosA: mA.resaltados,
      resaltadosB: mB.resaltados,
      consideradosA: mA.considerados,
      consideradosB: mB.considerados,
      mismoOrden,
      estado,
    });
  }

  return {
    porConsulta,
    mejoraron: porConsulta.filter((c) => c.estado === "mejoro").length,
    empeoraron: porConsulta.filter((c) => c.estado === "empeoro").length,
    iguales: porConsulta.filter((c) => c.estado === "igual").length,
    distintoOrden: porConsulta.filter((c) => !c.mismoOrden).length,
  };
}
