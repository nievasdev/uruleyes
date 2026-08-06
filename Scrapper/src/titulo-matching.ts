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
 *   IGUALDAD EXACTA del título completo no pasa, porque el título entero
 *   no es "codigo civil". De ahí que `tituloPromovible` compare por
 *   IGUALDAD EXACTA del título COMPLETO, nunca `.includes()` ni por
 *   segmento (ver por qué se descartó comparar por segmento más abajo).
 *
 * POR QUÉ NO SE COMPARA POR SEGMENTO (probado y descartado, no reintroducir):
 * hubo una versión que, además de la igualdad del título completo, promovía
 * también cuando algún segmento del título (separado por `.`/`;`) coincidía
 * exacto con la query — para rescatar casos como "LEY DE MUERTE DIGNA;
 * EUTANASIA" con q="eutanasia". Medida después contra 120 queries reales del
 * log de producción (busquedas_log, 2.404 búsquedas de 623 usuarios,
 * comparando el top-5 con la promoción por segmento encendida vs apagada),
 * esa promoción por segmento tocó 3 queries y EMPEORÓ las 3:
 * - "libertad" → promovía "DENOMINACION DE LICEO PUBLICO. LIBERTAD. SAN
 *   JOSE" y "DECLARACION DE FERIADO DEPARTAMENTAL. LIBERTAD. SAN JOSE"
 *   (Libertad es una CIUDAD de San José), desplazando las normas de
 *   libertad provisional y sistema carcelario.
 * - "Trabajo" → promovía "TRABAJO. PANADERIAS Y CONFITERIAS. REGULACION"
 *   al puesto 1.
 * - "regimen jubilatorio" → promovía "SEGURIDAD SOCIAL. SUELDO FICTO
 *   PATRONAL. REGIMEN JUBILATORIO" y "ACTIVIDAD HIPICA. REGIMEN
 *   JUBILATORIO", desplazando la Ley de Reforma de la Seguridad Social.
 * La causa: los títulos uruguayos usan el primer segmento como RÚBRICA
 * TEMÁTICA, así que coincidir por segmento es señal débil (la comparten
 * cientos de normas). Además se verificó que la promoción por segmento NO
 * aportaba nada al golden dataset: los dos casos que parecían justificarla
 * ("eutanasia" y "semana inglesa") ya salían PRIMEROS por FTS sin ninguna
 * promoción. Con sólo la igualdad de título completo el golden se mantiene
 * en 12/14 y de 120 queries reales cambian 4, tres para mejor (sociedades
 * comerciales, ley organica policial, relaciones exteriores). Si en el
 * futuro alguien propone "match por segmento" de nuevo pensando que es una
 * mejora obvia: ya se probó, y estos son los números que lo tumbaron.
 */

/** Minúsculas y sin tildes, conservando puntuación. */
function normalizarBasico(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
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

/**
 * Única regla de promoción por título que consume server.ts (REGLA 1):
 * true si la norma NO es modificatoria (`esModificatoria`, nunca promovible
 * aunque su título coincida) Y el título COMPLETO, normalizado y limpio
 * (`limpiarSegmento(normalizarBasico(titulo))` — sin puntuación, espacios
 * colapsados, sin el prefijo "ley (general) de "), es IGUAL, letra por
 * letra, a `queryNormalizada` (que el llamador ya normalizó con el mismo
 * criterio). NUNCA `.includes()` — ver el caso de la ley 19580 en la
 * cabecera del archivo — y NUNCA por segmento — ver "POR QUÉ NO SE COMPARA
 * POR SEGMENTO" en la cabecera, con los tres casos reales medidos
 * (libertad/San José, trabajo/panaderías, régimen jubilatorio) que hicieron
 * descartar esa variante. Antes de tocar esta función, leer esa sección.
 *
 * Motivo del bug que esto arregla: el título de una modificatoria contiene
 * como segmento el título de la norma que modifica. Ejemplo real: "LEY DE
 * INCLUSION FINANCIERA" (ley 19210) tiene 6 modificatorias tituladas
 * "MODIFICACIONES DE LA LEY 19.210. LEY DE INCLUSION FINANCIERA" — el
 * título COMPLETO de esas modificatorias no es igual a "inclusion
 * financiera" (por eso ya no matchean con esta regla), y además
 * `esModificatoria` las excluye igual si alguna vez volvieran a coincidir.
 */
export function tituloPromovible(titulo: string, queryNormalizada: string): boolean {
  if (esModificatoria(titulo)) return false;
  const tituloCompletoLimpio = limpiarSegmento(normalizarBasico(titulo));
  return tituloCompletoLimpio.length > 0 && tituloCompletoLimpio === queryNormalizada;
}
