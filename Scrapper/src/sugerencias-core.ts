/**
 * sugerencias-core.ts
 * ──────────────────────────────────────────────────────────
 * Núcleo PURO de la minería de sugerencias de reformulación: reconstruye
 * sesiones a partir del log de búsquedas y extrae los pares
 * (query mal expresada → query bien expresada) que escribieron usuarios
 * reales. Sin DB, sin HTTP — todo entra por parámetro (regla de pureza del
 * suite unit, ver CLAUDE.md).
 *
 * La idea: si alguien busca, no encuentra, reformula y ESA segunda búsqueda
 * sí le sirvió (clic o lectura larga), la segunda query es la traducción
 * humana de la primera. No hace falta ningún modelo para conseguir esos
 * pares — ya están en el log. El LLM (sugerencias-llm.ts) recién entra para
 * las queries fallidas que nadie reformuló, y usa estos pares como ejemplos.
 * ──────────────────────────────────────────────────────────
 */

/** Una fila de busquedas_log, con ts ya en milisegundos. */
export interface FilaLog {
  ipHash: string;
  q: string;
  qNormalizada: string;
  ts: number;
  total: number | null;
}

/** Una búsqueda dentro de una sesión (ya colapsado el fan-out de pestañas). */
export interface Paso {
  q: string;
  qNormalizada: string;
  ts: number;
  total: number | null;
}

export interface Sesion {
  ipHash: string;
  pasos: Paso[];
}

/** Un par minado: la query que falló y la que funcionó, de la misma persona. */
export interface Par {
  ipHash: string;
  qMal: string;
  qMalNormalizada: string;
  totalMal: number | null;
  qBien: string;
  qBienNormalizada: string;
  totalBien: number | null;
  /** Cuántas búsquedas hubo en la cadena (>= 2). */
  pasos: number;
}

/**
 * Corte de sesión. 30 minutos de inactividad = sesión nueva: más corto parte
 * cadenas de alguien que se distrae leyendo una norma larga (el dwell de
 * lectura de una ley entera es de minutos), más largo pega dos consultas de
 * temas distintos del mismo día y produce pares sin sentido.
 */
export const VENTANA_SESION_MS = 30 * 60 * 1000;

/**
 * Dwell mínimo para considerar que la query le sirvió a la persona. 15s es
 * el mismo umbral con el que se descarta el pogo-sticking: menos que eso es
 * abrir, mirar y volver.
 */
export const DWELL_ANCLA_MS = 15_000;

/**
 * Agrupa las filas del log en sesiones por ip_hash, cortando por inactividad
 * y colapsando el fan-out de pestañas.
 *
 * El fan-out: el frontend dispara /leyes, /articulos y /sentencias con la
 * misma q, así que UNA búsqueda son TRES filas casi simultáneas. Se colapsan
 * las repeticiones CONSECUTIVAS de la misma q_normalizada, no todas las del
 * grupo: si alguien hace A → B → A (volvió a la primera porque la segunda no
 * servía), eso son tres pasos de verdad y aplanarlo a dos perdería justo la
 * señal de que B falló.
 *
 * `total` del paso colapsado es el máximo de las filas fundidas: la pestaña
 * que más resultados trajo es la que la persona efectivamente vio.
 */
export function sesionizar(filas: FilaLog[], ventanaMs = VENTANA_SESION_MS): Sesion[] {
  const porIp = new Map<string, FilaLog[]>();
  for (const fila of filas) {
    const lista = porIp.get(fila.ipHash);
    if (lista) lista.push(fila);
    else porIp.set(fila.ipHash, [fila]);
  }

  const sesiones: Sesion[] = [];
  for (const [ipHash, lista] of porIp) {
    lista.sort((a, b) => a.ts - b.ts);
    let pasos: Paso[] = [];
    let tsPrevio: number | null = null;

    const cerrar = () => {
      if (pasos.length > 0) sesiones.push({ ipHash, pasos });
      pasos = [];
    };

    for (const fila of lista) {
      if (tsPrevio !== null && fila.ts - tsPrevio > ventanaMs) cerrar();
      tsPrevio = fila.ts;

      const ultimo = pasos[pasos.length - 1];
      if (ultimo && ultimo.qNormalizada === fila.qNormalizada) {
        // Misma búsqueda en otra pestaña: se funde, no es un paso nuevo.
        ultimo.total = maximo(ultimo.total, fila.total);
        continue;
      }
      pasos.push({ q: fila.q, qNormalizada: fila.qNormalizada, ts: fila.ts, total: fila.total });
    }
    cerrar();
  }
  return sesiones;
}

function maximo(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Solape conceptual entre dos q_normalizada, medido sobre el LADO MÁS CORTO
 * (no Jaccard): `comunes / min(|a|, |b|)`.
 *
 * Elegir el lado más corto es lo que hace que esto funcione. Una
 * reformulación real casi siempre es una precisión o una poda de la misma
 * consulta — un lado está contenido en el otro ("cambio de firma" →
 * "cambio de firma de empresa"), y ahí el cociente da 1 por más desparejos que
 * sean los largos. Un salto de tema, en cambio, tiene tokens propios de LOS
 * DOS lados ("resoluciones generales aduana" → "funcionarios de aduana pueden
 * portar arma": comparten "aduana" y nada más), y el cociente se desploma.
 * Jaccard no distingue esos dos casos: castiga igual al par bueno con largos
 * distintos que al salto de tema.
 */
export function solapeConceptual(a: string, b: string): number {
  const tokensA = new Set(a.split(" ").filter(Boolean));
  const tokensB = new Set(b.split(" ").filter(Boolean));
  const menor = Math.min(tokensA.size, tokensB.size);
  if (menor === 0) return 0;
  const comunes = [...tokensA].filter(t => tokensB.has(t)).length;
  return comunes / menor;
}

/**
 * Solape mínimo para aceptar un par.
 *
 * MEDIDO sobre 25 días de tráfico real (2026-08-15): de 47 pares crudos, la
 * mayoría son saltos de tema — la heurística de sesión no distingue "reformuló
 * lo mismo" de "después buscó otra cosa". Este umbral es lo que los separa.
 *
 * 0.67 y no 1 (contención total) porque `normalizarParaFeedback` NO hace
 * stemming: "Denunciar por acoso sexual sin pruebas" → "Denuncia acoso sexual
 * no pruebas" es una reformulación buena que con 1 se perdía, solo porque
 * "denunciar" y "denuncia" son tokens distintos. A 0.67 entra, y también entra
 * "seguridad aeroportuaria" → "seguridad aeropuertos".
 *
 * Lo que este filtro NO resuelve, a propósito: el par que comparte tema pero
 * ENSANCHA la consulta ("despido indirecto" → "despido", que pasa con solape
 * 1 y es peor consulta que la original). Distinguir "podó palabras de relleno"
 * de "perdió el calificativo que importaba" necesita entender la consulta, no
 * contar tokens — eso queda para el moderador, y la skill lo dice explícito.
 */
export const SOLAPE_MINIMO = 0.67;

/**
 * Extrae los pares (q_mal → q_bien) de las sesiones.
 *
 * Criterio, deliberadamente conservador — un par de más se publica como
 * sugerencia y desvía a un usuario real:
 *
 * - La sesión tiene al menos 2 pasos (hubo reformulación).
 * - El PRIMER paso NO tiene ancla: si la primera búsqueda ya le sirvió, la
 *   persona siguió buscando otra cosa, no reformuló. Eso no es un par.
 * - El ÚLTIMO paso con ancla es el destino. Se toma el último y no el primero
 *   con ancla porque la cadena puede tener paradas intermedias tibias.
 * - Origen y destino tienen que normalizar distinto (si no, no hay nada que
 *   sugerir).
 * - Ninguno de los dos puede tener q_normalizada vacía: eso es una query de
 *   solo identificador ("ley 19.889"), donde las sugerencias no aplican.
 * - **Origen y destino tienen que hablar del mismo tema**, medido con
 *   `solapeConceptual` >= `solapeMinimo`. Sin esto, "buscó A y después buscó B"
 *   se toma como "reformuló A en B", que es lo que efectivamente pasaba con
 *   los datos reales (ver el comentario de SOLAPE_MINIMO).
 */
export function extraerPares(
  sesiones: Sesion[],
  tieneAncla: (ipHash: string, qNormalizada: string) => boolean,
  solapeMinimo = SOLAPE_MINIMO
): Par[] {
  const pares: Par[] = [];
  for (const sesion of sesiones) {
    if (sesion.pasos.length < 2) continue;

    const primero = sesion.pasos[0];
    if (primero.qNormalizada === "") continue;
    if (tieneAncla(sesion.ipHash, primero.qNormalizada)) continue;

    // Se busca de atrás para adelante el último paso anclado QUE ADEMÁS hable
    // del mismo tema: si la persona terminó la sesión buscando otra cosa, el
    // par no es esa última búsqueda sino (si existe) una anterior.
    let destino: Paso | null = null;
    for (let i = sesion.pasos.length - 1; i >= 1; i--) {
      const paso = sesion.pasos[i];
      if (paso.qNormalizada === "" || paso.qNormalizada === primero.qNormalizada) continue;
      if (!tieneAncla(sesion.ipHash, paso.qNormalizada)) continue;
      if (solapeConceptual(primero.qNormalizada, paso.qNormalizada) < solapeMinimo) continue;
      destino = paso;
      break;
    }
    if (!destino) continue;

    pares.push({
      ipHash: sesion.ipHash,
      qMal: primero.q,
      qMalNormalizada: primero.qNormalizada,
      totalMal: primero.total,
      qBien: destino.q,
      qBienNormalizada: destino.qNormalizada,
      totalBien: destino.total,
      pasos: sesion.pasos.length,
    });
  }
  return pares;
}

/** Un par agrupado: el mismo (q_mal → q_bien) visto por N personas distintas. */
export interface PropuestaPar {
  qMalNormalizada: string;
  qEjemplo: string;
  sugerencia: string;
  veces: number;
  personas: number;
  totalMal: number | null;
  totalBien: number | null;
}

/**
 * Agrupa los pares por (q_mal → q_bien) contando personas distintas, y se
 * queda con la variante más votada de cada q_mal.
 *
 * Lo segundo importa: una misma query mal expresada puede haber derivado en
 * destinos distintos según la persona. La tabla tiene UNA sugerencia por
 * q_normalizada, así que hay que elegir — gana la de más personas, y a
 * igualdad de personas la de más ocurrencias. Si aun así hay empate, se
 * descarta el caso entero: no hay un destino claro y adivinar sería peor que
 * no sugerir nada.
 */
export function agruparPares(pares: Par[]): PropuestaPar[] {
  const grupos = new Map<string, { par: Par; personas: Set<string>; veces: number }>();
  for (const par of pares) {
    // Separador NUL escrito como escape (un NUL literal volvería este
    // archivo "binario" para git y el diff del PR sería ilegible). Un
    // espacio no sirve: las dos partes son q_normalizada y llevan espacios,
    // así que ("a b","c") y ("a","b c") colisionarían en la misma clave.
    const clave = `${par.qMalNormalizada}\0${par.qBienNormalizada}`;
    const grupo = grupos.get(clave);
    if (grupo) {
      grupo.veces++;
      grupo.personas.add(par.ipHash);
    } else {
      grupos.set(clave, { par, personas: new Set([par.ipHash]), veces: 1 });
    }
  }

  const porQMal = new Map<string, PropuestaPar[]>();
  for (const grupo of grupos.values()) {
    const propuesta: PropuestaPar = {
      qMalNormalizada: grupo.par.qMalNormalizada,
      qEjemplo: grupo.par.qMal,
      sugerencia: grupo.par.qBien,
      veces: grupo.veces,
      personas: grupo.personas.size,
      totalMal: grupo.par.totalMal,
      totalBien: grupo.par.totalBien,
    };
    const lista = porQMal.get(propuesta.qMalNormalizada);
    if (lista) lista.push(propuesta);
    else porQMal.set(propuesta.qMalNormalizada, [propuesta]);
  }

  const ganadoras: PropuestaPar[] = [];
  for (const lista of porQMal.values()) {
    lista.sort((a, b) => b.personas - a.personas || b.veces - a.veces);
    if (lista.length > 1) {
      const [primera, segunda] = lista;
      // Empate exacto entre dos destinos distintos: sin criterio para elegir.
      if (primera.personas === segunda.personas && primera.veces === segunda.veces) continue;
    }
    ganadoras.push(lista[0]);
  }
  return ganadoras.sort((a, b) => b.personas - a.personas || b.veces - a.veces);
}

/**
 * Queries fallidas que NADIE reformuló con éxito: el material del LLM.
 *
 * Se cuenta una query como fallida cuando no trajo resultados (`total === 0`)
 * o cuando trajo resultados pero la persona no ancló en ninguno. Esa segunda
 * señal es RUIDOSA a propósito y por eso el resultado de esta función no se
 * publica: solo alimenta candidatas que después el modelo reescribe y la
 * validación filtra. Desde que el buscador muestra el fragmento por artículo,
 * mucha gente resuelve la duda leyendo el fragmento y no clickea nunca — sin
 * esa advertencia acá, alguien va a leer estos números como "fracasos".
 *
 * Se excluyen las que ya tienen par real (para eso no hace falta el modelo) y
 * las de q_normalizada vacía (identificadores).
 */
export function extraerFallidas(
  sesiones: Sesion[],
  tieneAncla: (ipHash: string, qNormalizada: string) => boolean,
  yaResueltas: ReadonlySet<string>
): PropuestaFallida[] {
  const grupos = new Map<string, { q: string; personas: Set<string>; veces: number; sinResultados: number }>();
  for (const sesion of sesiones) {
    for (const paso of sesion.pasos) {
      if (paso.qNormalizada === "" || yaResueltas.has(paso.qNormalizada)) continue;
      if (tieneAncla(sesion.ipHash, paso.qNormalizada)) continue;

      const grupo = grupos.get(paso.qNormalizada);
      if (grupo) {
        grupo.veces++;
        grupo.personas.add(sesion.ipHash);
        if (paso.total === 0) grupo.sinResultados++;
      } else {
        grupos.set(paso.qNormalizada, {
          q: paso.q,
          personas: new Set([sesion.ipHash]),
          veces: 1,
          sinResultados: paso.total === 0 ? 1 : 0,
        });
      }
    }
  }

  return [...grupos.entries()]
    .map(([qNormalizada, g]) => ({
      qNormalizada,
      qEjemplo: g.q,
      veces: g.veces,
      personas: g.personas.size,
      sinResultados: g.sinResultados,
    }))
    .sort((a, b) => b.personas - a.personas || b.veces - a.veces);
}

export interface PropuestaFallida {
  qNormalizada: string;
  qEjemplo: string;
  veces: number;
  personas: number;
  /** Cuántas de esas veces devolvió 0 resultados (el resto es fracaso blando). */
  sinResultados: number;
}

/** Largo máximo de una sugerencia. Más que esto no es una query, es un párrafo. */
export const MAX_LARGO_SUGERENCIA = 120;

export type MotivoDescarte =
  | "vacia"
  | "larga"
  | "con_numeros"
  | "igual_a_la_query"
  | "sin_texto_conceptual";

/**
 * Filtro DURO sobre lo que devuelve el modelo, antes de siquiera probar si
 * trae resultados. Puro: el test lo corre sin Ollama ni DB.
 *
 * La regla de los números es la más importante y la más estricta a propósito:
 * **una sugerencia no puede contener ningún dígito**. El principio 3 de
 * docs/decisiones-busqueda.md dice que los identificadores van siempre a match
 * exacto y nunca fuzzy, porque devolver la 19.880 por la 19.889 no es un
 * problema de UX sino un riesgo legal. Un modelo generativo alucinando un
 * número de ley y el buscador ofreciéndolo como "probá con" es la peor versión
 * posible de eso. Se podría intentar verificar el número contra el corpus, pero
 * un número que EXISTE y no es el que corresponde es igual de peligroso — y
 * mucho más difícil de detectar. Como una reformulación conceptual
 * ("echar a un empleado" → "notoria mala conducta") nunca necesita dígitos,
 * el filtro no cuesta nada y cierra la puerta entera.
 *
 * @param normalizar la misma normalizarParaFeedback del buscador, inyectada
 *   para no importar busqueda.ts desde acá (y para poder testear aislado).
 */
export function validarCandidata(
  candidata: string,
  qNormalizada: string,
  normalizar: (q: string) => string
): { ok: true; sugerencia: string } | { ok: false; motivo: MotivoDescarte } {
  const sugerencia = candidata.trim().replace(/\s+/g, " ");
  if (sugerencia === "") return { ok: false, motivo: "vacia" };
  if (sugerencia.length > MAX_LARGO_SUGERENCIA) return { ok: false, motivo: "larga" };
  if (/\d/.test(sugerencia)) return { ok: false, motivo: "con_numeros" };

  const normalizada = normalizar(sugerencia);
  // Vacía tras normalizar = la sugerencia son puras stopwords o filtros: no
  // aporta ningún término conceptual nuevo al buscador.
  if (normalizada === "") return { ok: false, motivo: "sin_texto_conceptual" };
  if (normalizada === qNormalizada) return { ok: false, motivo: "igual_a_la_query" };

  return { ok: true, sugerencia };
}
