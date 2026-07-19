/**
 * chunking.ts
 * ──────────────────────────────────────────────────────────
 * Función pura de chunking de texto largo (sentencias, 2k-30k
 * chars) para embeddings semánticos. A diferencia de los
 * artículos de ley (que ya son unidades chicas), una sentencia
 * completa no entra en la ventana del modelo (e5-small, ~512
 * tokens / MAX_CHARS=1200) — hay que partirla en fragmentos
 * más chicos y embeber cada uno por separado.
 *
 * Estrategia: acumula párrafos (separador "\n") consecutivos
 * hasta el límite; un párrafo individual que ya excede el
 * límite se parte por oraciones (". "), y si una oración sigue
 * excediendo, se corta duro por caracteres. Al final, chunks
 * chicos (cola de un párrafo corto) se fusionan con el anterior
 * para no desperdiciar embeddings en fragmentos poco informativos.
 * ──────────────────────────────────────────────────────────
 */

/** Chunks finales de menos de este tamaño se fusionan con el anterior. */
const MIN_CHARS_CHUNK = 200;

/** Corta un texto largo (sin párrafos) duro por maxChars, sin dejar pedazos vacíos. */
function partirDuro(texto: string, maxChars: number): string[] {
  const partes: string[] = [];
  for (let i = 0; i < texto.length; i += maxChars) {
    const parte = texto.slice(i, i + maxChars).trim();
    if (parte) partes.push(parte);
  }
  return partes;
}

/** Parte una oración/fragmento largo por oraciones (". "); si una oración sigue
 *  excediendo maxChars, la corta duro. */
function partirOracion(parrafo: string, maxChars: number): string[] {
  const oraciones = parrafo.split(". ");
  const partes: string[] = [];
  let actual = "";

  for (const oracionCruda of oraciones) {
    const oracion = oracionCruda.trim();
    if (!oracion) continue;

    if (oracion.length > maxChars) {
      if (actual) {
        partes.push(actual);
        actual = "";
      }
      partes.push(...partirDuro(oracion, maxChars));
      continue;
    }

    const candidato = actual ? `${actual}. ${oracion}` : oracion;
    if (candidato.length > maxChars) {
      if (actual) partes.push(actual);
      actual = oracion;
    } else {
      actual = candidato;
    }
  }
  if (actual) partes.push(actual);
  return partes;
}

/**
 * Parte un texto largo en chunks de hasta maxChars, por párrafos ("\n"),
 * fusionando párrafos consecutivos hasta llenar el límite. Un párrafo
 * individual más largo que maxChars se parte por oraciones (". "), y si
 * una oración sigue excediendo, se corta duro. Los chunks finales chicos
 * (< ~200 chars) se fusionan con el anterior si existe. Nunca devuelve
 * chunks vacíos. Texto vacío → [].
 */
export function partirEnChunks(texto: string, maxChars = 1200): string[] {
  if (!texto || !texto.trim()) return [];

  const parrafos = texto
    .split("\n")
    .map(p => p.trim())
    .filter(p => p.length > 0);

  if (parrafos.length === 0) return [];

  const chunks: string[] = [];
  let actual = "";

  for (const parrafo of parrafos) {
    if (parrafo.length > maxChars) {
      if (actual) {
        chunks.push(actual);
        actual = "";
      }
      chunks.push(...partirOracion(parrafo, maxChars));
      continue;
    }

    const candidato = actual ? `${actual}\n${parrafo}` : parrafo;
    if (candidato.length > maxChars) {
      if (actual) chunks.push(actual);
      actual = parrafo;
    } else {
      actual = candidato;
    }
  }
  if (actual) chunks.push(actual);

  // Fusiona el/los chunk(s) FINAL(ES) chicos con el anterior — no todo
  // chunk chico: los chunks intermedios pueden ser legítimamente cortos
  // (p.ej. una oración corta que ya llenaba el chunk anterior), solo la
  // cola de menos de ~200 chars no aporta suficiente contexto como para
  // justificar su propio embedding. Solo se fusiona si entra en maxChars
  // (mantiene el invariante "ningún chunk excede maxChars", salvo la
  // excepción documentada del corte duro de una palabra gigante).
  while (
    chunks.length > 1 &&
    chunks[chunks.length - 1].length < MIN_CHARS_CHUNK &&
    chunks[chunks.length - 2].length + 1 + chunks[chunks.length - 1].length <= maxChars
  ) {
    const cola = chunks.pop() as string;
    chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n${cola}`;
  }

  return chunks;
}
