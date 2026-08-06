/**
 * titulo-matching.ts
 * ──────────────────────────────────────────────────────────
 * Reglas de coincidencia de TÍTULO para /api/buscar/leyes. Puro (sin DB
 * ni Express, sin imports de otros módulos del proyecto) para poder
 * testearlo en unidad y para que `pureza-unit.test.ts` no lo marque como
 * sospechoso de arrastrar `db.ts`.
 *
 * POR QUÉ existe esto: la norma CENTRAL sobre un tema queda enterrada bajo
 * las leyes que la MODIFICAN, porque el ranking rankea por texto (FTS +
 * semántica) y una modificatoria puede mencionar el término tanto o más
 * veces que la ley original. La señal que falta está en el TÍTULO, no en
 * el texto. Casos reales que motivaron el diseño:
 *
 * - Buscar "inclusion financiera" enterraba la ley 19210 ("LEY DE
 *   INCLUSION FINANCIERA") bajo 6 modificatorias tituladas "MODIFICACIONES
 *   DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA".
 *
 * - La ley 19580 se titula "LEY DE VIOLENCIA HACIA LAS MUJERES BASADA EN
 *   GENERO. MODIFICACION A DISPOSICIONES DEL CODIGO CIVIL Y CODIGO PENAL.
 *   DEROGACION DE LOS ARTS. 24 A 29 DE LA LEY 17.514" — con CONTENCIÓN
 *   (substring), buscar "codigo civil" la promovería (desastre: es la
 *   norma central de violencia de género, no de código civil). Con
 *   IGUALDAD EXACTA de segmento no pasa, porque el segmento completo es
 *   "modificacion a disposiciones del codigo civil y codigo penal" ≠
 *   "codigo civil". De ahí que `tituloCoincideConQuery` compare por
 *   IGUALDAD EXACTA de segmento, nunca `.includes()`.
 *
 * - "LEY DE MUERTE DIGNA; EUTANASIA" — sin segmentar por `.`/`;`,
 *   "eutanasia" no coincide con nada (el título completo no es igual a
 *   "eutanasia"). De ahí que se segmente el título ANTES de comparar.
 */

/** Minúsculas y sin tildes, conservando puntuación (hace falta para segmentar). */
function normalizarBasico(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

/** Segmentos "temáticos" de un título: cada oración/cláusula separada por `.` o `;`. */
function segmentarTitulo(titulo: string): string[] {
  return normalizarBasico(titulo).split(/[.;]+/);
}

/**
 * Limpia un segmento ya normalizado: saca toda puntuación restante, colapsa
 * espacios y recién DESPUÉS saca el prefijo "ley general de "/"ley de " — en
 * ese orden, porque si se sacara "ley de" primero de un string que empieza
 * "ley general de x" quedaría "general de x", mal.
 */
function limpiarSegmento(seg: string): string {
  let s = seg.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  s = s.replace(/^ley general de /, "").replace(/^ley de /, "");
  return s;
}

/**
 * true si algún segmento del título (separado por `.`/`;`, limpio de
 * puntuación y del prefijo "ley (general) de ") es IGUAL, letra por letra, a
 * `queryNormalizada`. `queryNormalizada` ya viene normalizada por el
 * llamador (minúsculas/sin tildes/sin puntuación/espacios colapsados) —
 * NUNCA se usa `.includes()` acá, ver el caso de la ley 19580 en la
 * cabecera del archivo.
 */
export function tituloCoincideConQuery(titulo: string, queryNormalizada: string): boolean {
  return segmentarTitulo(titulo)
    .map(limpiarSegmento)
    .some(seg => seg.length > 0 && seg === queryNormalizada);
}

/**
 * true si el título completo (normalizado, sin segmentar) ARRANCA con un
 * verbo típico de norma modificatoria/derivada. El ancla `^` es obligatoria:
 * sin ancla, la ley 19580 (que tiene "modificacion" en su SEGUNDO segmento,
 * no al principio) quedaría marcada como modificatoria y penalizada, siendo
 * que es la norma central de violencia de género. Se evalúa sobre el título
 * COMPLETO (no por segmento) porque el ancla ya resuelve el problema de raíz.
 */
export function esModificatoria(titulo: string): boolean {
  const t = normalizarBasico(titulo).trim();
  return /^(modificacion|modificaciones|sustitucion|prorroga|interpretacion)/.test(t);
}
