/**
 * Tests del parser de HTML de IMPO (normalizar.ts). Usa fragmentos de HTML
 * con la estructura conocida de IMPO; es puro (no toca la DB).
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { parsearHtmlImpo, extraerArticuloOriginal, parsearAnexoReglamento, esArticuloCodigoSinInlinear, desambiguarNumero, quitarFragmento, normalizarPathAnexo, rellenarTextosOriginales, parsearAnexoEnCualquierFormato, extraerDerogacion, numerarArticulosDeAnexo, romanoANumero, esNumeroSuelto, type ArticuloParseado } from "../ingesta/normalizar-core";

/** Genera un <pre> con N encabezados "Artículo K" (K=1..n), para simular un anexo. */
function preConNArticulos(n: number): string {
  return Array.from({ length: n }, (_, i) => `Artículo ${i + 1}. Texto del artículo ${i + 1}.`).join("\n");
}

const HTML_LEY = `
<html><body>
  <h2>Ley de Prueba sobre Arrendamientos</h2>
  <h5>Promulgación: 15/03/2021</h5>
  <h5>Publicación: 20/03/2021</h5>

  <a name="1"></a>
  <h4><a>Artículo 1</a></h4>
  <pre>(Objeto).- La presente ley regula el arrendamiento de inmuebles.</pre>
  <pre class="italica">Nota: ver decreto reglamentario.</pre>

  <a name="2"></a>
  <h4><a>Artículo 2</a></h4>
  <pre>El arrendatario tiene derecho al uso pacífico del bien.</pre>

  <br class="limpiar">
  <pre>LACALLE POU - Firmante</pre>
</body></html>`;

describe("parsearHtmlImpo", () => {
  it("extrae título y fechas", () => {
    const r = parsearHtmlImpo(HTML_LEY);
    expect(r.titulo).toBe("Ley de Prueba sobre Arrendamientos");
    expect(r.fechaPromulgacion).toBe("2021-03-15");
    expect(r.fechaPublicacion).toBe("2021-03-20");
    expect(r.sinAcceso).toBe(false);
  });

  it("extrae los artículos con su número, texto y notas", () => {
    const r = parsearHtmlImpo(HTML_LEY);
    expect(r.articulos).toHaveLength(2);
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[0].ordinal).toBe(1);
    expect(r.articulos[0].texto).toContain("regula el arrendamiento");
    expect(r.articulos[0].notas).toContain("decreto reglamentario");
    expect(r.articulos[1].numero).toBe("2");
    expect(r.articulos[1].notas).toBeNull();
  });

  it("no incluye el <pre> de firmantes como artículo", () => {
    const r = parsearHtmlImpo(HTML_LEY);
    expect(r.firmantes).toContain("LACALLE POU");
    expect(r.articulos.every((a) => !a.texto.includes("Firmante"))).toBe(true);
  });

  it("arma el texto_completo concatenando los artículos", () => {
    const r = parsearHtmlImpo(HTML_LEY);
    expect(r.textoCompleto).toContain("Artículo 1");
    expect(r.textoCompleto).toContain("Artículo 2");
  });

  it("detecta la página 'Acceso no válido'", () => {
    const r = parsearHtmlImpo("<html><body>Acceso no válido</body></html>");
    expect(r.sinAcceso).toBe(true);
    expect(r.articulos).toHaveLength(0);
  });

  it("una ley sin aviso de derogación queda vigente", () => {
    const r = parsearHtmlImpo(HTML_LEY);
    expect(r.vigencia).toBe("vigente");
    expect(r.derogadaPor).toBeNull();
  });

  it("detecta el aviso 'Derogada/o por' del encabezado (estructura real de ley 9091)", () => {
    const html = `
    <html><body>
      <h2>BIENES INMUEBLES. CERCOS Y ALAMBRADOS</h2>
      <h5>Promulgación: 09/09/1933</h5>
      <pre class="italica"><b><font color="#FF0000">Derogada/o por:</font></b> Decreto Ley Nº 10.174 de 23/06/1942 artículo <a class="linkFicha" href="/bases/decretos-ley/10174-1942/6">6</a>.
</pre><pre></pre>
      <a name="1"></a>
      <h4><a>Artículo 1</a></h4>
      <pre>   (*)</pre>
      <pre class="italica">(*)Notas: TEXTO ORIGINAL: Ley Nº 9.091 de 09/09/1933 artículo 1.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.vigencia).toBe("derogada");
    expect(r.derogadaPor).toBe("Decreto Ley Nº 10.174 de 23/06/1942 artículo 6");
  });

  it("no confunde una nota de derogación de un artículo con la de la norma", () => {
    const html = `
    <html><body>
      <h2>Ley parcialmente modificada</h2>
      <a name="1"></a>
      <h4><a>Artículo 1</a></h4>
      <pre>Texto vigente del artículo.</pre>
      <a name="2"></a>
      <h4><a>Artículo 2</a></h4>
      <pre>   (*)</pre>
      <pre class="italica">Derogado por: Ley Nº 19.999 de 01/01/2020 artículo 3.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.vigencia).toBe("vigente");
    expect(r.derogadaPor).toBeNull();
  });

  it("no rompe ante HTML sin artículos", () => {
    const r = parsearHtmlImpo("<html><body><h2>Solo título</h2></body></html>");
    expect(r.titulo).toBe("Solo título");
    expect(r.articulos).toHaveLength(0);
    expect(r.textoCompleto).toBeNull();
  });

  it("extrae linkOriginal del primer link 'originales' en la nota TEXTO ORIGINAL (artículo '(*)')", () => {
    const html = `
    <html><body>
      <h2>Ley con artículo derogado</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/leyes/15739-1985/1"> Artículo 1</a></h4>
      <pre> (*)</pre>
      <pre class="italica"><b><font color="#FF0000">Derogado/s por:</font></b> Ley Nº 18.437 de 12/12/2008 artículo <a class="linkFicha" href="/bases/leyes/18437-2008/120">120</a>.
<br><b><font color="#008200">TEXTO ORIGINAL:</font></b> Ley Nº 15.739 de 28/03/1985 artículo <a class="linkFicha" href="/bases/leyes-originales/15739-1985/1">1</a>.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos).toHaveLength(1);
    expect(r.articulos[0].texto).toMatch(/^\(\*\)$/);
    expect(r.articulos[0].linkOriginal).toBe("/bases/leyes-originales/15739-1985/1");
    expect(r.articulos[0].tipoLinkOriginal).toBe("original");
  });

  // Markup real de IMPO (verificado contra impo.com.uy/bases/decretos/406-1988):
  // la nota dice "Ver: Texto (…)" y el ancla se rotula "Texto". El anexo NO se
  // reconoce por su base — son muchas (decretos-reglamento, codigo-*, …) — sino
  // por esa etiqueta.
  it("acepta un anexo rotulado 'Texto' y lo marca tipo 'reglamento'", () => {
    const html = `
    <html><body>
      <h2>Decreto con reglamento en anexo</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/decretos/406-1988/1"> Artículo 1</a></h4>
      <pre>(*)</pre>
      <pre class="italica">(*)Notas: Ver: <a class="linkFicha" href="/bases/decretos-reglamento/406-1988">Texto</a> (Reglamento de Seguridad e Higiene Ocupacional).</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].linkOriginal).toBe("/bases/decretos-reglamento/406-1988");
    expect(r.articulos[0].tipoLinkOriginal).toBe("reglamento");
  });

  // Los códigos usan su propia base y rotulan "Texto del Código" (verificado
  // contra la ficha de la ley 17823, Código de la Niñez y la Adolescencia).
  // A diferencia de los reglamentos (decretos-reglamento), un código se
  // reconoce por su base (contiene "codigo") y se marca tipo "codigo": se
  // puentea como norma propia en vez de inlinearse (ver
  // puentearCodigosPendientes / esArticuloCodigoSinInlinear).
  it("acepta un anexo de código rotulado 'Texto del Código' y lo marca tipo 'codigo'", () => {
    const html = `
    <html><body>
      <h2>Codigo de la Niñez</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/leyes/17823-2004/1"> Artículo Unico</a></h4>
      <pre>(*)</pre>
      <pre class="italica">(*)Notas: Ver: <a class="linkFicha" href="/bases/codigo-ninez-adolescencia/17823-2004">Texto del Código</a> (Código de la Niñez y la Adolescencia).</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].linkOriginal).toBe("/bases/codigo-ninez-adolescencia/17823-2004");
    expect(r.articulos[0].tipoLinkOriginal).toBe("codigo");
  });

  // El regex de detección de "codigo" DEBE incluir dígitos: existe la base
  // /bases/codigo-proceso-penal-2017/.
  it("reconoce tipo 'codigo' aunque la base tenga dígitos (codigo-proceso-penal-2017)", () => {
    const html = `
    <html><body>
      <h2>Código del Proceso Penal</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/leyes/19293-2014/1"> Artículo 1</a></h4>
      <pre>(*)</pre>
      <pre class="italica">(*)Notas: Ver: <a class="linkFicha" href="/bases/codigo-proceso-penal-2017/19293-2014">Texto del Código</a> (Código del Proceso Penal).</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].linkOriginal).toBe("/bases/codigo-proceso-penal-2017/19293-2014");
    expect(r.articulos[0].tipoLinkOriginal).toBe("codigo");
  });

  // REGRESIÓN: un anexo tipo "reglamento" (decretos-reglamento) sigue
  // marcándose "reglamento" (no "codigo") — se sigue inlineando en
  // rellenarTextosOriginales, mecanismo ya validado para ~67 decretos.
  it("REGRESIÓN: un decreto-reglamento sigue marcándose tipo 'reglamento'", () => {
    const html = `
    <html><body>
      <h2>Decreto con reglamento en anexo</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/decretos/406-1988/1"> Artículo 1</a></h4>
      <pre>(*)</pre>
      <pre class="italica">(*)Notas: Ver: <a class="linkFicha" href="/bases/decretos-reglamento/406-1988">Texto</a> (Reglamento de Seguridad e Higiene Ocupacional).</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].linkOriginal).toBe("/bases/decretos-reglamento/406-1988");
    expect(r.articulos[0].tipoLinkOriginal).toBe("reglamento");
  });

  // Los links de "Derogada/o por" apuntan a /bases/leyes/… y NO deben tomarse
  // como anexo: su ancla se rotula con el nombre de la norma, no con "Texto".
  it("no confunde un link de 'Derogado por' con un anexo", () => {
    const html = `
    <html><body>
      <h2>Norma derogada</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/leyes/1234-1990/1"> Artículo 1</a></h4>
      <pre>(*)</pre>
      <pre class="italica">(*)Notas: Derogado/a por: <a class="linkFicha" href="/bases/leyes/5678-2000">Ley Nº 5.678</a> artículo 3.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].linkOriginal).toBeNull();
  });

  it("con varias redacciones, toma el PRIMER link 'originales' de la nota (más nuevo a más viejo)", () => {
    const html = `
    <html><body>
      <h2>Ley con artículo re-redactado varias veces</h2>
      <a name="8" id="8"></a>
      <h4><a href="/bases/leyes/15739-1985/8"> Artículo 8</a></h4>
      <pre>(*)</pre>
      <pre class="italica"><b><font color="#FF0000">Derogado/s por:</font></b> Ley Nº 18.437 de 12/12/2008 artículo <a class="linkFicha" href="/bases/leyes/18437-2008/120">120</a>.
<b><font color="#0000FF">Redacción dada anteriormente por:</font></b> Ley Nº 16.115 de 03/07/1990 artículo <a class="linkFicha" href="/bases/leyes/16115-1990/1">1</a>.
<br><b><font color="#008200">TEXTO ORIGINAL:</font></b>
      Ley Nº 16.115 de 03/07/1990 artículo <a class="linkFicha" href="/bases/leyes-originales/16115-1990/1">1</a>,
      Ley Nº 15.739 de 28/03/1985 artículo <a class="linkFicha" href="/bases/leyes-originales/15739-1985/8">8</a>.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].linkOriginal).toBe("/bases/leyes-originales/16115-1990/1");
  });

  it("artículo '(*)' sin ningún link 'originales' en su nota queda con linkOriginal null", () => {
    const html = `
    <html><body>
      <h2>Ley sin nota de texto original</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/leyes/1-2000/1"> Artículo 1</a></h4>
      <pre>(*)</pre>
      <pre class="italica"><b><font color="#FF0000">Derogado/s por:</font></b> Ley Nº 2 de 01/01/2001 artículo <a class="linkFicha" href="/bases/leyes/2-2001/1">1</a>.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].texto).toMatch(/^\(\*\)$/);
    expect(r.articulos[0].linkOriginal).toBeNull();
  });

  it("un artículo con texto normal (sustituido, no derogado) conserva su texto actualizado aunque tenga nota TEXTO ORIGINAL", () => {
    const html = `
    <html><body>
      <h2>Ley con artículo sustituido</h2>
      <a name="1" id="1"></a>
      <h4><a href="/bases/leyes/1-2000/1"> Artículo 1</a></h4>
      <pre>Texto vigente y actual del artículo, ya sustituido.</pre>
      <pre class="italica"><b><font color="#008200">TEXTO ORIGINAL:</font></b> Ley Nº 1 de 01/01/2000 artículo <a class="linkFicha" href="/bases/leyes-originales/1-2000/1">1</a>.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos[0].texto).toBe("Texto vigente y actual del artículo, ya sustituido.");
    expect(r.articulos[0].linkOriginal).toBe("/bases/leyes-originales/1-2000/1");
  });
});

describe("extraerArticuloOriginal", () => {
  const HTML_ORIGINAL = `
  <html><body>
    <h4><pre>MINISTERIO DE EJEMPLO</pre></h4><pre>Ley 1-2000</pre>
    <a name="1" id="1"></a><h4><a href="/bases/leyes-originales/1-2000/1"> Artículo 1</a></h4>
    <pre>Texto original del artículo primero, tal como fue promulgado.</pre>
    <a name="2" id="2"></a><h4><a href="/bases/leyes-originales/1-2000/2"> Artículo 2</a></h4>
    <pre>Texto original del artículo segundo.</pre>
    <br class="limpiar">
    <pre>FIRMANTE</pre>
  </body></html>`;

  it("devuelve el texto del artículo por ancla, sin anexo", () => {
    expect(extraerArticuloOriginal(HTML_ORIGINAL, "1")).toEqual({
      texto: "Texto original del artículo primero, tal como fue promulgado.",
      anexoTexto: null,
    });
    expect(extraerArticuloOriginal(HTML_ORIGINAL, "2")).toEqual({
      texto: "Texto original del artículo segundo.",
      anexoTexto: null,
    });
  });

  it("devuelve null si el ancla no existe en el documento", () => {
    expect(extraerArticuloOriginal(HTML_ORIGINAL, "99")).toBeNull();
  });

  it("separa texto y anexoTexto cuando el artículo original trae un anexo pegado (caso 15684)", () => {
    const html = `
    <html><body>
      <a name="5" id="5"></a><h4><a href="/x">Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const r = extraerArticuloOriginal(html, "5");
    expect(r).not.toBeNull();
    expect(r!.texto).toBe("Comuníquese, publíquese, etc.");
    expect(r!.anexoTexto).toContain("Artículo 10");
  });
});

describe("parsearAnexoReglamento", () => {
  // Anexo real del decreto 406/988 (Reglamento de Seguridad e Higiene
  // Ocupacional) — el articulado no vive en <h4>s como una ficha de ley,
  // sino como texto plano dentro de <pre>s, con TITULO/CAPITULO/Artículo N
  // mezclados en el propio texto. La numeración de artículos se reinicia
  // en cada TITULO.
  const html = readFileSync(join(__dirname, "fixtures/decretos-reglamento/anexo406.html"), "utf-8");

  it("extrae del orden de ~345 artículos", () => {
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.length).toBeGreaterThan(300);
    expect(r.articulos.length).toBeLessThan(400);
  });

  it("no colisiona numero pese a los reinicios de numeración por TITULO", () => {
    const r = parsearAnexoReglamento(html);
    const numeros = r.articulos.map(a => a.numero);
    expect(new Set(numeros).size).toBe(numeros.length);
  });

  it("el ordinal es secuencial global sin huecos", () => {
    const r = parsearAnexoReglamento(html);
    r.articulos.forEach((a, i) => expect(a.ordinal).toBe(i + 1));
  });

  it("el primer artículo es el de ámbito de aplicación (TITULO I)", () => {
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("T1-1");
    expect(r.articulos[0].texto).toContain("Esta reglamentación se aplicará a todo establecimiento");
  });

  it("preserva la jerarquía TITULO/CAPITULO en el numero compuesto", () => {
    const r = parsearAnexoReglamento(html);
    // TITULO II, CAPITULO I, artículo 1 (segundo TITULO del documento).
    const art = r.articulos.find(a => a.numero === "T2C1-1");
    expect(art).toBeDefined();
    // TITULO VI no tiene capítulos: sin "C" en el numero.
    const sinCapitulo = r.articulos.find(a => a.numero === "T6-1");
    expect(sinCapitulo).toBeDefined();
  });
});

describe("parsearAnexoReglamento — abreviatura ordinal antigua de IMPO ('1.o')", () => {
  // IMPO usa a veces "Artículo 1.o" (por "1.º" = primero, abreviatura
  // ordinal antigua). El regex se comía la "o" suelta como primer carácter
  // del cuerpo del artículo ("o El Río de la Plata..."). Medido: 93
  // artículos afectados en la base local, 15 ya en producción.
  it("'Artículo 1.o' da numero '1' sin residuo 'o ' al inicio del cuerpo", () => {
    const html = `<pre>
Artículo 1.o El Río de la Plata se extiende desde la línea de Punta del Este.
Artículo 2. Otra disposición.
Artículo 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[0].texto.startsWith("o ")).toBe(false);
    expect(r.articulos[0].texto).toContain("El Río de la Plata se extiende");
  });

  it("'Artículo 1.º' (carácter ordinal masculino real) no deja residuo 'º' en el cuerpo", () => {
    const html = `<pre>
Artículo 1.º El Río de la Plata se extiende desde la línea de Punta del Este.
Artículo 2. Otra disposición.
Artículo 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("1");
    // Se compara el ARRANQUE exacto del cuerpo, no `startsWith("o ")`: esa
    // aserción daba verde con el residuo "º " (otro carácter) todavía adentro.
    expect(r.articulos[0].texto.trim().startsWith("El Río de la Plata")).toBe(true);
  });

  it("'Artículo 1.ª' (ordinal femenino) tampoco deja residuo", () => {
    const html = `<pre>
Artículo 1.ª Otorgamiento de licencias sindicales para los dirigentes.
Artículo 2. Otra disposición.
Artículo 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[0].texto.trim().startsWith("Otorgamiento de licencias")).toBe(true);
  });

  it("no-regresión: 'Artículo 118 a 120' (rango) conserva la 'a' — el ordinal femenino ASCII NO se tolera", () => {
    // Caso real del decreto 130/998: la "a" ASCII es texto legítimo (rango de
    // artículos), no una abreviatura ordinal. Ver el comentario de RE_MARCADOR.
    const html = `<pre>
Artículo 118 a 120 Reservado a determinar por la autoridad competente.
Artículo 121. Otra disposición.
Artículo 122. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("118");
    expect(r.articulos[0].texto.trim().startsWith("a 120 Reservado")).toBe(true);
  });

  it("no-regresión: 'Artículo 1 o 2' (con espacios) no pierde la 'o'", () => {
    const html = `<pre>
Artículo 1 o 2, a elección del interesado, deberán presentarse ante la autoridad.
Artículo 2. Otra disposición.
Artículo 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[0].texto).toContain("o 2, a elección del interesado");
  });

  it("no-regresión: 'Artículo 1.obligaciones' conserva la palabra 'obligaciones' entera", () => {
    const html = `<pre>
Artículo 1.obligaciones de las partes contratantes se rigen por este reglamento.
Artículo 2. Otra disposición.
Artículo 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[0].texto).toContain("obligaciones de las partes contratantes");
  });

  it("con marcadoresTolerantes, 'ARTICULO 1.o' (mayúsculas, tratado) tampoco deja residuo — mismo arreglo duplicado en RE_MARCADOR_TOLERANTE", () => {
    // RE_MARCADOR_TOLERANTE tiene el mismo ajuste de la abreviatura ordinal
    // que RE_MARCADOR, pero como un string con doble escapado — los tests de
    // arriba llaman a parsearAnexoReglamento(html) SIN opciones, así que solo
    // ejercitan RE_MARCADOR y nunca cubren esta copia.
    const html = `<pre>
ARTICULO 1.o El Río de la Plata se extiende desde el paralelo de Punta Gorda.
ARTICULO 2. Otra disposición.
ARTICULO 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[0].texto.trim().startsWith("El Río de la Plata")).toBe(true);
  });

  it("'Artículo 1º.'/'Artículo 2°.' (ordinal tipográfico pegado al número, con el punto después) no deja el símbolo ni el punto en el cuerpo", () => {
    // El regex acepta (\d+)[º°ª]?\.? — el ordinal pegado directamente al
    // número (sin punto entre medio) y LUEGO el punto final del marcador.
    // "º" (U+00BA, ordinal masculino) y "°" (U+00B0, grado) son dos
    // caracteres distintos y IMPO usa los dos indistintamente. Si se saca el
    // [º°ª]? completo, el punto que sigue al ordinal ("1º.") ya no forma
    // parte del marcador y queda pegado como residuo al inicio del cuerpo.
    const html = `<pre>
Artículo 1º. Primera disposición sin espacio antes del punto.
Artículo 2°. Segunda disposición sin espacio antes del punto.
Artículo 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[1].numero).toBe("2");
    expect(r.articulos[0].texto.trim().startsWith("Primera disposición")).toBe(true);
    expect(r.articulos[1].texto.trim().startsWith("Segunda disposición")).toBe(true);
  });
});

describe("esArticuloCodigoSinInlinear", () => {
  it("un artículo con link tipo 'codigo' NO se inlinea (queda como estaba)", () => {
    expect(esArticuloCodigoSinInlinear({ tipoLinkOriginal: "codigo" })).toBe(true);
  });

  it("un artículo con link tipo 'reglamento' u 'original' sí puede inlinearse", () => {
    expect(esArticuloCodigoSinInlinear({ tipoLinkOriginal: "reglamento" })).toBe(false);
    expect(esArticuloCodigoSinInlinear({ tipoLinkOriginal: "original" })).toBe(false);
    expect(esArticuloCodigoSinInlinear({ tipoLinkOriginal: null })).toBe(false);
  });
});

describe("parsearHtmlImpo — anexo pegado sin <h4> (bug del anexo tragado)", () => {
  it("el artículo NO se traga el anexo: queda solo con el <pre> corto que sí es suyo", () => {
    const html = `
    <html><body>
      <h2>Ley con anexo pegado</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    const art5 = r.articulos.find(a => a.numero === "5");
    expect(art5).toBeDefined();
    expect(art5!.texto).toBe("Comuníquese, publíquese, etc.");
    expect(art5!.texto).not.toContain("Artículo 10");
  });

  it("anexo PARSEABLE: sus artículos se agregan a la norma, ordinal secuencial sin huecos", () => {
    const html = `
    <html><body>
      <h2>Ley con anexo-reglamento parseable</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    // Más de un artículo resultante: el original + los del anexo.
    expect(r.articulos.length).toBeGreaterThan(1);
    // Contenido preservado: los 10 artículos del anexo están, en algún lado.
    const textoTotal = r.articulos.map(a => a.texto).join("\n");
    for (let i = 1; i <= 10; i++) {
      expect(textoTotal).toContain(`Texto del artículo ${i}`);
    }
    // ordinal secuencial y sin huecos en toda la norma.
    r.articulos.forEach((a, i) => expect(a.ordinal).toBe(i + 1));
  });

  it("anexo NO parseable (sin encabezados de artículo, ej. tabla/baremo): un solo artículo 'Anexo' con el texto íntegro", () => {
    const textoTabla = "Fila 1: 10%\n".repeat(500) + "FIN DE TABLA MARCADOR ÚNICO";
    const html = `
    <html><body>
      <h2>Ley con baremo pegado</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${preConNArticulos(6)}${textoTabla}</pre>
    </body></html>`;
    // Nota: usamos preConNArticulos(6) para pasar el umbral de detección de
    // "es un anexo" (>=5 encabezados), pero el contenido real (la tabla) no
    // tiene articulado partible por parsearAnexoReglamento salvo esos 6
    // artículos triviales de una línea — igual verificamos que no se pierde
    // NADA del texto original, esté donde esté.
    const r = parsearHtmlImpo(html);
    const textoTotal = r.articulos.map(a => a.texto).join("\n");
    expect(textoTotal).toContain("FIN DE TABLA MARCADOR ÚNICO");
  });

  it("anexo NO parseable puro (texto largo sin ningún encabezado de artículo real): un solo artículo 'Anexo'", () => {
    // Para que el helper esPreDeAnexo lo detecte como anexo necesita >=5
    // encabezados "Artículo N", pero para que parsearAnexoReglamento NO
    // logre partirlo en articulos.length >= 3 hace falta que esos
    // encabezados no formen un patrón de inicio de línea reconocible por
    // RE_MARCADOR salvo unos pocos. Construimos un caso claro: 5 menciones
    // de "Artículo" en medio de texto corrido (no al inicio de línea), que
    // dispara esPreDeAnexo pero no arma marcadores válidos para parsearAnexoReglamento.
    const menciones = "conforme al Artículo 1 y también el Artículo 2, el Artículo 3, el Artículo 4 y el Artículo 5 de la norma citada. ";
    const textoLargo = menciones.repeat(3) + "TABLA DE VALORES: " + "10% 20% 30%\n".repeat(300) + "CONTENIDO_UNICO_A_PRESERVAR";
    const html = `
    <html><body>
      <h2>Ley con anexo tabla</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${textoLargo}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    const anexo = r.articulos.find(a => a.numero === "Anexo");
    expect(anexo).toBeDefined();
    expect(anexo!.texto).toContain("CONTENIDO_UNICO_A_PRESERVAR");
    expect(anexo!.notas).toBeNull();
    expect(anexo!.linkOriginal).toBeNull();
    expect(anexo!.tipoLinkOriginal).toBeNull();
  });

  it("anexo con tipoLinkOriginal 'codigo': se descarta (el código va como norma propia)", () => {
    const html = `
    <html><body>
      <h2>Ley aprobatoria de un código</h2>
      <a name="1"></a>
      <h4><a>Artículo 1</a></h4>
      <pre>(*)</pre>
      <pre class="italica">(*)Notas: Ver: <a class="linkFicha" href="/bases/codigo-ninez-adolescencia/17823-2004">Texto del Código</a> (Código de la Niñez y la Adolescencia).</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    // Solo el artículo 1 original — el anexo NO generó artículos extra.
    expect(r.articulos).toHaveLength(1);
    expect(r.articulos[0].numero).toBe("1");
    expect(r.articulos[0].tipoLinkOriginal).toBe("codigo");
  });
});

describe("quitarFragmento", () => {
  it("recorta el #ancla de un href", () => {
    expect(quitarFragmento("/bases/decretos-reglamento/929-1988#28")).toBe("/bases/decretos-reglamento/929-1988");
  });

  it("deja igual un href sin fragmento", () => {
    expect(quitarFragmento("/bases/decretos-reglamento/929-1988")).toBe("/bases/decretos-reglamento/929-1988");
  });

  it("recorta un '#' al final sin nada después", () => {
    expect(quitarFragmento("/bases/decretos-reglamento/929-1988#")).toBe("/bases/decretos-reglamento/929-1988");
  });
});

describe("rellenarTextosOriginales", () => {
  function art(overrides: Partial<ArticuloParseado>): ArticuloParseado {
    return {
      ordinal: 1, numero: "1", texto: "(*)", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
      ...overrides,
    };
  }

  it("pide el path SIN fragmento para un artículo 'reglamento' con href #ancla, y lo rellena", async () => {
    const buscarHtmlEspia = vi.fn(async (path: string) => {
      expect(path).not.toContain("#");
      expect(path).toBe("/bases/decretos-reglamento/929-1988");
      return `<html><body>
        <a name="1"></a><h4><a>Artículo 1</a></h4><pre>Texto del reglamento rellenado.</pre>
      </body></html>`;
    });

    const articulos = [
      art({ texto: "(*)", tipoLinkOriginal: "reglamento", linkOriginal: "/bases/decretos-reglamento/929-1988#28" }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    expect(buscarHtmlEspia).toHaveBeenCalledTimes(1);
    expect(resultado).toHaveLength(1);
    expect(resultado[0].origenTexto).toBe("original");
    expect(resultado[0].texto).toBe("Texto del reglamento rellenado.");
  });

  it("caso 'original': sigue pidiendo el path correcto y ancla '1' (no-regresión)", async () => {
    const buscarHtmlEspia = vi.fn(async (path: string) => {
      expect(path).toBe("/bases/leyes-originales/8569-1929");
      return `<html><body>
        <a name="1"></a><h4><a>Artículo 1</a></h4><pre>Texto original del artículo primero.</pre>
      </body></html>`;
    });

    const articulos = [
      art({ texto: "(*)", tipoLinkOriginal: "original", linkOriginal: "/bases/leyes-originales/8569-1929/1" }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    expect(buscarHtmlEspia).toHaveBeenCalledTimes(1);
    expect(resultado[0].origenTexto).toBe("original");
    expect(resultado[0].texto).toBe("Texto original del artículo primero.");
  });

  it("marca derogadoPor cuando el cuerpo era '(*)' y hay nota de derogación", async () => {
    const buscarHtmlEspia = vi.fn(async () => `<html><body>
        <a name="1"></a><h4><a>Artículo 1</a></h4><pre>Texto original del artículo.</pre>
      </body></html>`);

    const articulos = [
      art({
        texto: "(*)",
        notas: "(*)Notas: Derogado/s por: Ley Nº 13.637 de 21/12/1967 artículo 147.",
        tipoLinkOriginal: "original",
        linkOriginal: "/bases/leyes-originales/8569-1929/1",
      }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    expect(resultado[0].origenTexto).toBe("original");
    expect(resultado[0].derogadoPor).toBe("Ley Nº 13.637 de 21/12/1967 artículo 147");
  });

  it("NO marca derogadoPor cuando el artículo tenía texto normal aunque la nota mencione una derogación parcial", async () => {
    const articulos = [
      art({
        texto: "Texto vigente del artículo, con un inciso derogado.",
        notas: "Inciso 2º) derogado/s por: Ley Nº 19.000 de 01/01/2000 artículo 1.",
        linkOriginal: null,
        tipoLinkOriginal: null,
      }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), vi.fn());

    expect(resultado[0].origenTexto).toBe("actualizado");
    expect(resultado[0].derogadoPor).toBeNull();
  });

  it("NO marca derogadoPor en la rama 'reglamento' aunque el cuerpo era '(*)' y haya nota de derogación", async () => {
    const buscarHtmlEspia = vi.fn(async () => `<html><body>
        <a name="1"></a><h4><a>Artículo 1</a></h4><pre>Texto del reglamento rellenado.</pre>
      </body></html>`);

    const articulos = [
      art({
        texto: "(*)",
        notas: "(*)Notas: Derogado/s por: Ley Nº 13.637 de 21/12/1967 artículo 147.",
        tipoLinkOriginal: "reglamento",
        linkOriginal: "/bases/decretos-reglamento/929-1988#28",
      }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    for (const a of resultado) expect(a.derogadoPor).toBeNull();
  });

  // Caso nuevo del fix (BUG-anexos-no-scrapeados.md §6 bis, bloqueos B/C):
  // artículo con TEXTO REAL (no "(*)") cuya nota apunta a un anexo-reglamento
  // aparte — caso real: decreto 200/022, art. 2 ("Apruébase el Reglamento
  // (*), el que se adjunta como Anexo"). A diferencia del caso "(*)" de
  // arriba (que REEMPLAZA), acá el artículo aprobatorio se conserva y los
  // artículos del anexo se agregan detrás.
  it("artículo con texto real + link 'reglamento': conserva el aprobatorio y agrega los del anexo detrás, sin pisarlo", async () => {
    const buscarHtmlEspia = vi.fn(async (path: string) => {
      expect(path).toBe("/bases/decretos-reglamento/200-2022");
      return `<html><body><pre>
Artículo 10. Texto del artículo diez del reglamento.
Artículo 11. Texto del artículo once del reglamento.
Artículo 12. Texto del artículo doce del reglamento.
</pre></body></html>`;
    });

    const articulos = [
      art({
        numero: "2",
        texto: "Apruébase el Reglamento (*), el que se adjunta como Anexo.",
        tipoLinkOriginal: "reglamento",
        linkOriginal: "/bases/decretos-reglamento/200-2022/1",
      }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    expect(buscarHtmlEspia).toHaveBeenCalledTimes(1);
    // El artículo aprobatorio sigue primero, intacto.
    expect(resultado).toHaveLength(4);
    expect(resultado[0].numero).toBe("2");
    expect(resultado[0].texto).toBe("Apruébase el Reglamento (*), el que se adjunta como Anexo.");
    expect(resultado[0].origenTexto).toBe("actualizado");
    // Los 3 del anexo van detrás, con su propio texto, sin pisar al aprobatorio
    // — como la norma conserva artículos propios (el "2" aprobatorio), los
    // del anexo llevan el sufijo "(Anexo)" (convención de §6 ter).
    expect(resultado.slice(1).map(a => a.numero)).toEqual(["10 (Anexo)", "11 (Anexo)", "12 (Anexo)"]);
    for (const a of resultado.slice(1)) {
      expect(a.origenTexto).toBe("original");
      expect(a.derogadoPor).toBeNull();
    }
    expect(resultado[1].texto).toContain("artículo diez");
    // ordinal secuencial sin huecos en toda la norma.
    resultado.forEach((a, i) => expect(a.ordinal).toBe(i + 1));
  });

  // Colisión de número: el anexo trae un artículo "1" que choca con el
  // artículo "1" del propio decreto aprobatorio — se resuelve con el sufijo
  // "(Anexo)" (convención de §6 ter): la norma conserva un artículo propio
  // ("1"), así que TODO lo que venga del anexo lleva el sufijo, choque o no.
  it("colisión de número entre el aprobatorio y el anexo: se desambigua, sin duplicados", async () => {
    const buscarHtmlEspia = vi.fn(async () => `<html><body><pre>
Artículo 1. Texto del artículo uno DEL ANEXO (no del decreto).
Artículo 2. Texto del artículo dos del anexo.
</pre></body></html>`);

    const articulos = [
      art({
        numero: "1",
        texto: "Apruébase el Reglamento (*), el que se adjunta como Anexo.",
        tipoLinkOriginal: "reglamento",
        linkOriginal: "/bases/decretos-reglamento/200-2022",
      }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    const numeros = resultado.map(a => a.numero);
    expect(new Set(numeros).size).toBe(numeros.length); // sin duplicados
    expect(numeros[0]).toBe("1"); // el aprobatorio conserva su número tal cual
    expect(numeros).toContain("1 (Anexo)"); // el "1" del anexo se desambigua
    expect(numeros).toContain("2 (Anexo)");
    // El texto del "1 (Anexo)" es el del anexo, no el del decreto.
    const unoAnexo = resultado.find(a => a.numero === "1 (Anexo)");
    expect(unoAnexo?.texto).toContain("DEL ANEXO");
  });

  // Caso emblemático real (decreto 200/022, ver BUG-anexos-no-scrapeados.md
  // §6 ter): 5 artículos aprobatorios (1..5), el art. 2 con texto real +
  // link a un anexo-reglamento de 13 artículos. Antes del fix, los
  // artículos 3/4/5 del anexo (insertados en la posición del art. 2, antes
  // de que los aprobatorios 3-5 se procesaran) colisionaban con los propios
  // 3/4/5 aprobatorios. Con numerarArticulosDeAnexo aplicado al final sobre
  // la lista COMPLETA, el resultado queda 1,2,3,4,5 + 1 (Anexo)..13 (Anexo),
  // cero duplicados.
  it("200/022 end-to-end: aprobatorios 1..5 + anexo de 13 artículos, cero duplicados", async () => {
    const cuerpoAnexo = Array.from({ length: 13 }, (_, i) => `Artículo ${i + 1}. Texto del artículo ${i + 1} del reglamento.`).join("\n");
    const buscarHtmlEspia = vi.fn(async (path: string) => {
      expect(path).toBe("/bases/decretos-reglamento/200-2022");
      return `<html><body><pre>\n${cuerpoAnexo}\n</pre></body></html>`;
    });

    const articulos = [
      art({ numero: "1", texto: "Cúmplase, publíquese, etc." }),
      art({
        numero: "2",
        texto: "Apruébase el Reglamento (*), el que se adjunta como Anexo.",
        tipoLinkOriginal: "reglamento",
        linkOriginal: "/bases/decretos-reglamento/200-2022/1",
      }),
      art({ numero: "3", texto: "Texto del artículo 3 aprobatorio." }),
      art({ numero: "4", texto: "Texto del artículo 4 aprobatorio." }),
      art({ numero: "5", texto: "Texto del artículo 5 aprobatorio." }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    const numeros = resultado.map(a => a.numero);
    // Orden real (ver BUG-anexos-no-scrapeados.md §6 ter, "MEDIDO EN DATOS
    // REALES"): los artículos del anexo se insertan en la posición del
    // art. 2 (donde está el link), ANTES de que los aprobatorios 3-5 se
    // procesen — 1, 2, [anexo 1..13], 3, 4, 5. Antes del fix eso producía
    // duplicados (3, 4 y 5 del anexo pisaban a los aprobatorios reales); con
    // el sufijo "(Anexo)" el orden se preserva pero ya no colisiona.
    expect(numeros).toEqual([
      "1", "2",
      "1 (Anexo)", "2 (Anexo)", "3 (Anexo)", "4 (Anexo)", "5 (Anexo)",
      "6 (Anexo)", "7 (Anexo)", "8 (Anexo)", "9 (Anexo)", "10 (Anexo)",
      "11 (Anexo)", "12 (Anexo)", "13 (Anexo)",
      "3", "4", "5",
    ]);
    expect(new Set(numeros).size).toBe(numeros.length); // cero duplicados
    // ordinal secuencial sin huecos en toda la norma.
    resultado.forEach((a, i) => expect(a.ordinal).toBe(i + 1));
  });

  // Rama 3 (REEMPLAZO): no-regresión de las 63 normas donde el anexo ES
  // todo el articulado — el "(*)" es el único artículo de la norma, así que
  // tras el reemplazo no quedan artículos "propios" y numerarArticulosDeAnexo
  // no toca ningún número.
  it("REEMPLAZO '(*)' donde el anexo es TODA la norma: números pelados, sin sufijo", async () => {
    const buscarHtmlEspia = vi.fn(async () => `<html><body><pre>
Artículo 1. Texto uno del anexo.
Artículo 2. Texto dos del anexo.
Artículo 3. Texto tres del anexo.
</pre></body></html>`);

    const articulos = [
      art({
        texto: "(*)",
        notas: "(*)Notas: Derogado/s por: Ley Nº 1 de 01/01/2000 artículo 1.",
        tipoLinkOriginal: "reglamento",
        linkOriginal: "/bases/decretos-reglamento/1-2000",
      }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    expect(resultado.map(a => a.numero)).toEqual(["1", "2", "3"]);
  });

  // Rama 3 (REEMPLAZO) conviviendo con artículos propios: el "(*)" que se
  // reemplaza no es el único artículo de la norma, así que SÍ hay
  // artículos propios y los del anexo llevan el sufijo "(Anexo)".
  it("REEMPLAZO '(*)' conviviendo con artículos propios: sí sufija", async () => {
    const buscarHtmlEspia = vi.fn(async () => `<html><body><pre>
Artículo 1. Texto uno del anexo.
Artículo 2. Texto dos del anexo.
</pre></body></html>`);

    const articulos = [
      art({
        numero: "1",
        texto: "(*)",
        tipoLinkOriginal: "reglamento",
        linkOriginal: "/bases/decretos-reglamento/1-2000",
      }),
      art({ numero: "2", texto: "Texto propio del artículo 2, no derogado." }),
    ];
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    const numeros = resultado.map(a => a.numero);
    expect(numeros).toContain("2"); // el propio conserva su número
    expect(numeros).toContain("1 (Anexo)");
    expect(numeros).toContain("2 (Anexo)");
    expect(new Set(numeros).size).toBe(numeros.length);
  });

  // Bug real: DOS contadores idxAnexo independientes (uno en parsearHtmlImpo
  // para anexos PEGADOS, otro acá para anexos por LINK), ambos arrancando en
  // 1. Si una norma tiene uno de cada tipo, los dos idx quedaban en 1,
  // numerarArticulosDeAnexo los creía el MISMO anexo (varios=false), sus
  // números colisionaban ("5 (Anexo)" de ambos lados) y desambiguarNumero
  // los desempataba con " bis" — la convención que se descartó justamente
  // para esto (ver cabecera de numerarArticulosDeAnexo). El fix siembra el
  // contador de acá con el máximo idx que YA venga marcado (los pegados,
  // numerados por parsearHtmlImpo).
  it("caso mixto (anexo PEGADO + anexo por LINK en la misma norma): idx 1 y 2 sin colisión, sin sufijo bis", async () => {
    const htmlPegado = `
    <html><body>
      <h2>Ley con anexo pegado y anexo por link</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const { articulos: articulosPegado } = parsearHtmlImpo(htmlPegado);

    const buscarHtmlEspia = vi.fn(async () => `<html><body><pre>
Artículo 1. Texto del artículo uno del anexo por link.
Artículo 2. Texto del artículo dos del anexo por link.
Artículo 3. Texto del artículo tres del anexo por link.
</pre></body></html>`);

    const articulos: ArticuloParseado[] = [
      ...articulosPegado,
      {
        ordinal: articulosPegado.length + 1,
        numero: "6",
        texto: "Apruébase el Reglamento (*), el que se adjunta como Anexo.",
        notas: null,
        linkOriginal: "/bases/decretos-reglamento/300-2020",
        tipoLinkOriginal: "reglamento",
        derogadoPor: null,
      },
    ];

    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);
    const numeros = resultado.map(a => a.numero);

    // Ningún número termina en " bis" — el desempate por colisión de idx
    // nunca debió dispararse.
    expect(numeros.some(n => / bis$/.test(n))).toBe(false);
    // Los 10 del anexo pegado (idx 1) llevan "(Anexo 1)".
    for (let i = 1; i <= 10; i++) expect(numeros).toContain(`${i} (Anexo 1)`);
    // Los 3 del anexo por link (idx 2) llevan "(Anexo 2)".
    for (let i = 1; i <= 3; i++) expect(numeros).toContain(`${i} (Anexo 2)`);
    expect(new Set(numeros).size).toBe(numeros.length); // sin duplicados
  });

  // El texto_completo de leyes se arma con `Artículo ${a.numero}` sobre la
  // lista ya numerada (articulosNumerados) — no sobre la lista cruda, que
  // todavía no tiene el sufijo "(Anexo)". Importa porque leyes.texto_completo
  // alimenta el tsv de búsqueda.
  it("textoCompleto usa los números DEFINITIVOS (con sufijo de anexo), no los crudos", () => {
    const html = `
    <html><body>
      <h2>Ley con anexo pegado</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);

    // El artículo propio "5" conserva su número pelado y su propio texto.
    expect(r.textoCompleto).toContain("Artículo 5\nComuníquese, publíquese, etc.");
    // El "5" del anexo (numeroCrudo coincide por casualidad con el propio)
    // aparece con el sufijo "(Anexo)" y el texto del anexo, no pelado.
    expect(r.textoCompleto).toContain("Artículo 5 (Anexo)\nTexto del artículo 5.");
  });

  // Idempotencia por la cadena REAL (distinto del test de idempotencia de
  // numerarArticulosDeAnexo, que llama la función pura dos veces): acá se
  // ejercita el escenario que se rompería si alguien dejara de recomponer
  // el número desde `anexo.numeroCrudo` — pasar la salida YA numerada de
  // parsearHtmlImpo (con un anexo pegado) por rellenarTextosOriginales no
  // debe agregar un segundo sufijo.
  it("idempotencia por la cadena real: parsearHtmlImpo -> rellenarTextosOriginales no duplica el sufijo", async () => {
    const html = `
    <html><body>
      <h2>Ley con anexo pegado</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, publíquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const { articulos } = parsearHtmlImpo(html);
    const numerosAntes = articulos.map(a => a.numero);

    // Ningún artículo de esta norma tiene linkOriginal, así que buscarHtml
    // nunca debería llamarse — no hay nada nuevo que resolver.
    const buscarHtmlEspia = vi.fn();
    const resultado = await rellenarTextosOriginales(articulos, new Map(), buscarHtmlEspia);

    expect(buscarHtmlEspia).not.toHaveBeenCalled();
    expect(resultado.map(a => a.numero)).toEqual(numerosAntes);
    expect(resultado.some(a => a.numero.includes("(Anexo) (Anexo)"))).toBe(false);
  });
});

describe("numerarArticulosDeAnexo", () => {
  function propio(numero: string): ArticuloParseado {
    return { ordinal: 0, numero, texto: `Texto propio ${numero}.`, notas: null, linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null };
  }
  function deAnexo(numeroCrudo: string, idx: number): ArticuloParseado {
    return {
      ordinal: 0, numero: numeroCrudo, texto: `Texto del anexo ${numeroCrudo}.`, notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
      anexo: { idx, numeroCrudo },
    };
  }

  it("dos anexos en la misma norma → sufijo '(Anexo 1)' / '(Anexo 2)'", () => {
    const articulos = [
      propio("1"),
      deAnexo("1", 1),
      deAnexo("2", 1),
      propio("2"),
      deAnexo("1", 2),
      deAnexo("2", 2),
    ];
    const r = numerarArticulosDeAnexo(articulos);
    expect(r.map(a => a.numero)).toEqual([
      "1", "1 (Anexo 1)", "2 (Anexo 1)", "2", "1 (Anexo 2)", "2 (Anexo 2)",
    ]);
  });

  it("fallback no parseable: numeroCrudo 'Anexo' con un solo anexo queda 'Anexo', no 'Anexo (Anexo)'", () => {
    const articulos = [propio("1"), deAnexo("Anexo", 1)];
    const r = numerarArticulosDeAnexo(articulos);
    expect(r.map(a => a.numero)).toEqual(["1", "Anexo"]);
  });

  it("fallback no parseable + otro anexo SÍ parseable: 'Anexo 1' (nunca 'Anexo (Anexo 1)') y '<n> (Anexo 2)'", () => {
    const articulos = [propio("1"), deAnexo("Anexo", 1), deAnexo("2", 2)];
    const r = numerarArticulosDeAnexo(articulos);
    const numeros = r.map(a => a.numero);
    expect(numeros).toContain("Anexo 1");
    expect(numeros).not.toContain("Anexo (Anexo 1)");
    expect(numeros).toContain("2 (Anexo 2)");
  });

  it("idempotencia: correr dos veces sobre la misma lista da exactamente lo mismo", () => {
    const articulos = [propio("1"), deAnexo("1", 1), deAnexo("2", 1), propio("2")];
    const r1 = numerarArticulosDeAnexo(articulos);
    const r2 = numerarArticulosDeAnexo(r1);
    expect(r2).toEqual(r1);
  });

  it("red de seguridad: el anexo aporta un número que ya existe incluso CON sufijo, se desambigua igual", () => {
    // Dos artículos de anexo del MISMO idx con el mismo numeroCrudo "5":
    // ambos recomponen a la base "5 (Anexo)" — el segundo debe desambiguarse
    // (nunca queda un numero duplicado, aunque el choque sea DESPUÉS de
    // aplicar el sufijo, no en el numeroCrudo original).
    const articulos = [propio("1"), deAnexo("5", 1), deAnexo("5", 1)];
    const r = numerarArticulosDeAnexo(articulos);
    const numeros = r.map(a => a.numero);
    expect(new Set(numeros).size).toBe(numeros.length);
    expect(numeros).toContain("5 (Anexo)");
    expect(numeros).toContain("5 (Anexo) bis");
  });

  it("código como norma propia: sin artículos de anexo, no toca la numeración T<n>/T<n>C<c>-<n>", () => {
    const articulos = [propio("T1-1"), propio("T1-2"), propio("T2C1-1")];
    const r = numerarArticulosDeAnexo(articulos);
    expect(r).toEqual(articulos);
  });

  it("anexo que es TODA la norma (sin artículos propios): no toca ningún número", () => {
    const articulos = [deAnexo("1", 1), deAnexo("2", 1), deAnexo("3", 1)];
    const r = numerarArticulosDeAnexo(articulos);
    expect(r.map(a => a.numero)).toEqual(["1", "2", "3"]);
  });

  it("sin ningún artículo de anexo: devuelve la lista tal cual", () => {
    const articulos = [propio("1"), propio("2")];
    const r = numerarArticulosDeAnexo(articulos);
    expect(r).toEqual(articulos);
  });
});

describe("normalizarPathAnexo", () => {
  it("recorta el /N final de ancla de artículo", () => {
    expect(normalizarPathAnexo("/bases/decretos-reglamento/200-2022/1"))
      .toBe("/bases/decretos-reglamento/200-2022");
  });

  it("deja igual un path sin ancla de artículo (sufijo no numérico)", () => {
    expect(normalizarPathAnexo("/bases/decretos-reglamento/161-1997_MANZANA"))
      .toBe("/bases/decretos-reglamento/161-1997_MANZANA");
  });

  it("no se come el año cuando el path no trae ancla de artículo", () => {
    expect(normalizarPathAnexo("/bases/leyes-internacional/20196-2023"))
      .toBe("/bases/leyes-internacional/20196-2023");
  });

  it("recorta el #fragmento Y el /N final juntos", () => {
    expect(normalizarPathAnexo("/bases/decretos-reglamento/929-1988#28"))
      .toBe("/bases/decretos-reglamento/929-1988");
  });
});

describe("extraerDerogacion", () => {
  it("nota total típica", () => {
    expect(extraerDerogacion("(*)Notas: Derogado/s por: Ley Nº 13.637 de 21/12/1967 artículo 147."))
      .toBe("Ley Nº 13.637 de 21/12/1967 artículo 147");
  });

  it("nota total con sujeto propio antes de 'derogado/s por'", () => {
    expect(extraerDerogacion("Impuesto de Sobretasa Inmobiliaria derogado/s por: Ley Nº 13.695 de 24/10/1968 artículo 1."))
      .toBe("Ley Nº 13.695 de 24/10/1968 artículo 1");
  });

  it("nota parcial ('Inciso 2º) derogado/s por: ...') igual devuelve la cita — el filtro de parcialidad no vive acá", () => {
    expect(extraerDerogacion("Inciso 2º) derogado/s por: Ley Nº 19.000 de 01/01/2000 artículo 1."))
      .toBe("Ley Nº 19.000 de 01/01/2000 artículo 1");
  });

  it("nota sin derogación devuelve null", () => {
    expect(extraerDerogacion("TEXTO ORIGINAL: ver documento original.")).toBeNull();
  });

  it("null devuelve null", () => {
    expect(extraerDerogacion(null)).toBeNull();
  });

  it("corta la cita antes de una nota siguiente 'TEXTO ORIGINAL:' pegada en el mismo campo notas", () => {
    expect(extraerDerogacion(
      "Derogado/s por: Decreto Ley Nº 15.688 de 30/11/1984 artículo 225. TEXTO ORIGINAL: Ley Nº 10.050 de 18/09/1941 artículo 126"
    )).toBe("Decreto Ley Nº 15.688 de 30/11/1984 artículo 225");
  });

  it("corta la cita antes de una nota siguiente 'Redacción dada anteriormente por:'", () => {
    expect(extraerDerogacion(
      "Derogado/s por: Decreto Nº 411/992 de 31/08/1992 artículo 1. Redacción dada anteriormente por: Decreto Nº 577/991 de 28/10/1991 artículo 1."
    )).toBe("Decreto Nº 411/992 de 31/08/1992 artículo 1");
  });

  it("NO corta en el punto de miles de un número de ley/decreto", () => {
    expect(extraerDerogacion("Derogado/s por: Ley Nº 15.688 de 30/11/1984 artículo 225."))
      .toBe("Ley Nº 15.688 de 30/11/1984 artículo 225");
  });
});

describe("desambiguarNumero", () => {
  it("un número libre se devuelve tal cual y queda registrado en el Set", () => {
    const usados = new Set<string>();
    expect(desambiguarNumero("Anexo", usados)).toBe("Anexo");
    expect(usados.has("Anexo")).toBe(true);
  });

  it("la segunda y tercera vez agrega sufijos bis/ter", () => {
    const usados = new Set<string>();
    expect(desambiguarNumero("Anexo", usados)).toBe("Anexo");
    expect(desambiguarNumero("Anexo", usados)).toBe("Anexo bis");
    expect(desambiguarNumero("Anexo", usados)).toBe("Anexo ter");
  });

  it("caso que hoy falla: tres llamadas sobre el MISMO Set dan tres números distintos", () => {
    const usados = new Set<string>();
    const resultados = [
      desambiguarNumero("Anexo", usados),
      desambiguarNumero("Anexo", usados),
      desambiguarNumero("Anexo", usados),
    ];
    expect(resultados).toEqual(["Anexo", "Anexo bis", "Anexo ter"]);
  });

  it("colisión con un sufijado preexistente: salta al primer sufijo realmente libre", () => {
    const usados = new Set<string>(["T0-727", "T0-727 bis"]);
    expect(desambiguarNumero("T0-727", usados)).toBe("T0-727 ter");
    // Nunca un engendro tipo "bis bis".
    expect(usados.has("T0-727 bis bis")).toBe(false);
  });

  it("agotados los sufijos conocidos, cae al esquema x<N> y sigue devolviendo números libres", () => {
    const usados = new Set<string>();
    // bis, ter, quater, quinquies, sexies, septies, octies = 7 sufijos.
    for (let i = 0; i < 8; i++) desambiguarNumero("Anexo", usados);
    const siguiente = desambiguarNumero("Anexo", usados);
    expect(siguiente).toBe("Anexo x8");
    expect(usados.has(siguiente)).toBe(true);
  });
});

describe("parsearHtmlImpo — dos anexos en la misma norma no colisionan en número", () => {
  it("dos artículos con anexo NO parseable cada uno → 'Anexo 1' y 'Anexo 2'", () => {
    // Desde la convención "<n> (Anexo)" (§6 ter), el desempate entre varios
    // anexos de la misma norma usa el idx posicional del anexo ("Anexo 1"/
    // "Anexo 2"), no más el sufijo "bis" (reservado en técnica legislativa
    // para artículos intercalados por una norma modificativa posterior).
    const menciones = "conforme al Artículo 1 y también el Artículo 2, el Artículo 3, el Artículo 4 y el Artículo 5 de la norma citada. ";
    const textoNoParseable = menciones.repeat(3) + "TABLA_A";
    const textoNoParseable2 = menciones.repeat(3) + "TABLA_B";
    const html = `
    <html><body>
      <h2>Ley con dos anexos no parseables</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, etc.</pre>
      <pre>${textoNoParseable}</pre>

      <a name="6"></a>
      <h4><a>Artículo 6</a></h4>
      <pre>Otra disposición.</pre>
      <pre>${textoNoParseable2}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    const numeros = r.articulos.map(a => a.numero);
    expect(numeros).toEqual(["5", "Anexo 1", "6", "Anexo 2"]);
  });

  it("dos anexos parseables: ningún numero se repite en toda la norma", () => {
    // Encabezados "5"/"6": ejercita el caso real — anexo pegado con
    // números locales pelados ("1".."10", desde el fix del bloqueo E) que
    // colisionan por casualidad con el <h4>Artículo 6</h4> real que viene
    // DESPUÉS del anexo del artículo 5. numerarArticulosDeAnexo resuelve
    // esto operando sobre la lista COMPLETA (ver §6 ter): el "6" del anexo
    // del artículo 5 NO pisa el <h4>Artículo 6</h4> real.
    const html = `
    <html><body>
      <h2>Ley con dos anexos parseables</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>

      <a name="6"></a>
      <h4><a>Artículo 6</a></h4>
      <pre>Otra disposición.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    const numeros = r.articulos.map(a => a.numero);
    expect(new Set(numeros).size).toBe(numeros.length);
    // El <h4>Artículo 6</h4> real (propio, con su texto "Otra disposición")
    // conserva el número pelado "6"; el artículo derivado del anexo del
    // artículo 5 cuyo texto es "Texto del artículo 6" (numeroCrudo "6") NO
    // pisa al real — queda desambiguado con el sufijo de anexo.
    const real6 = r.articulos.find(a => a.texto === "Otra disposición.");
    expect(real6?.numero).toBe("6");
    const delAnexo6 = r.articulos.find(a => a.texto.includes("Texto del artículo 6"));
    expect(delAnexo6?.numero).not.toBe("6");
  });

  it("tres artículos con anexo NO parseable cada uno → 'Anexo 1', 'Anexo 2', 'Anexo 3', sin repetidos", () => {
    const menciones = "conforme al Artículo 1 y también el Artículo 2, el Artículo 3, el Artículo 4 y el Artículo 5 de la norma citada. ";
    const textoNoParseableA = menciones.repeat(3) + "TABLA_A";
    const textoNoParseableB = menciones.repeat(3) + "TABLA_B";
    const textoNoParseableC = menciones.repeat(3) + "TABLA_C";
    const html = `
    <html><body>
      <h2>Ley con tres anexos no parseables</h2>
      <a name="5"></a>
      <h4><a>Artículo 5</a></h4>
      <pre>Comuníquese, etc.</pre>
      <pre>${textoNoParseableA}</pre>

      <a name="6"></a>
      <h4><a>Artículo 6</a></h4>
      <pre>Otra disposición.</pre>
      <pre>${textoNoParseableB}</pre>

      <a name="7"></a>
      <h4><a>Artículo 7</a></h4>
      <pre>Otra disposición más.</pre>
      <pre>${textoNoParseableC}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    const numeros = r.articulos.map(a => a.numero);
    expect(numeros).toEqual(["5", "Anexo 1", "6", "Anexo 2", "7", "Anexo 3"]);
    expect(new Set(numeros).size).toBe(numeros.length);
  });
});

describe("recolectarCuerpoArticulo", () => {
  // Un artículo legítimo puede venir partido en varios <pre>: se concatenan.
  // Fijado como test para que el fix pendiente del "anexo tragado" (ver el
  // comentario en recolectarCuerpoArticulo) no rompa este caso al implementarse.
  it("un artículo con varios <pre> normales sigue concatenándolos", () => {
    const html = `
    <html><body>
      <h2>Ley con artículo de varios párrafos</h2>
      <a name="1"></a>
      <h4><a>Artículo 1</a></h4>
      <pre>Primer párrafo del artículo.</pre>
      <pre>Segundo párrafo del artículo, que menciona el Artículo 2 de otra ley.</pre>
      <pre>Tercer párrafo final.</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    expect(r.articulos).toHaveLength(1);
    expect(r.articulos[0].texto).toContain("Primer párrafo");
    expect(r.articulos[0].texto).toContain("Segundo párrafo");
    expect(r.articulos[0].texto).toContain("Tercer párrafo final");
  });
});

describe("parsearAnexoEnCualquierFormato", () => {
  it("con ficha estándar de IMPO (con <h4>), delega en parsearHtmlImpo", () => {
    const r = parsearAnexoEnCualquierFormato(HTML_LEY);
    expect(r).toEqual(parsearHtmlImpo(HTML_LEY).articulos);
    expect(r).toHaveLength(2);
  });

  it("sin ningún <h4> (texto plano estilo decretos-reglamento), cae a parsearAnexoReglamento", () => {
    const html = readFileSync(join(__dirname, "fixtures/decretos-reglamento/anexo406.html"), "utf-8");
    const r = parsearAnexoEnCualquierFormato(html);
    expect(r).toEqual(parsearAnexoReglamento(html).articulos);
    expect(r.length).toBeGreaterThan(300);
    expect(r[0].numero).toBe("T1-1");
  });

  // Bloqueo D del plan (BUG-anexos-no-scrapeados.md §6 bis): reglamentos
  // técnicos SIN "Artículo N" (numeración decimal propia, ej. "I.1", "2.2.1")
  // no matchean ni la ficha estándar ni parsearAnexoReglamento — antes de
  // este fix se devolvía [] y el contenido se perdía en silencio. Ahora cae
  // al tercer nivel: un único artículo "Anexo" con el texto entero.
  it("anexo técnico sin 'Artículo N' (numeración decimal, ej. decreto 603/008): un solo artículo 'Anexo' con el texto íntegro", () => {
    const html = readFileSync(join(__dirname, "fixtures/decretos-reglamento/anexo603-2008.html"), "utf-8");
    const r = parsearAnexoEnCualquierFormato(html);
    expect(r).toHaveLength(1);
    expect(r[0].numero).toBe("Anexo");
    expect(r[0].texto).toContain("MARCADOR_FIN_FIXTURE_603");
    expect(r[0].texto).toContain("Vehículo");
  });

  // Nivel 3, nuevo: un anexo (típicamente un tratado) con "ARTÍCULO N" en
  // mayúsculas hoy caía al artículo único (nivel 4); el nivel 2 no lo
  // reconoce (regex estricto), así que la cascada prueba el nivel 3
  // tolerante y SÍ lo parsea en artículos numerados.
  it("anexo con 'ARTÍCULO N' en mayúsculas (típico de tratados) se parsea en artículos numerados, no cae a 'Anexo' único", () => {
    const html = `<pre>
ARTÍCULO 1. Los Estados Parte se comprometen a cooperar.
ARTÍCULO 2. El presente convenio entrará en vigor a los 30 días.
ARTÍCULO 3. Disposición final.
</pre>`;
    const r = parsearAnexoEnCualquierFormato(html);
    expect(r.map(a => a.numero)).toEqual(["1", "2", "3"]);
    expect(r[0].texto).toContain("cooperar");
  });

  it("anexo con ordinales en palabras ('ARTÍCULO PRIMERO'...) se parsea como 1, 2, 3, no cae a 'Anexo' único", () => {
    const html = `<pre>
ARTÍCULO PRIMERO. Los Estados Parte se comprometen a cooperar.
ARTÍCULO SEGUNDO. El presente convenio entrará en vigor a los 30 días.
ARTÍCULO TERCERO. Disposición final.
</pre>`;
    const r = parsearAnexoEnCualquierFormato(html);
    expect(r.map(a => a.numero)).toEqual(["1", "2", "3"]);
  });

  // tieneArticuloNumerado (el chequeo que decide el corte de la cascada)
  // tiene que seguir usando esNumeroSuelto, no un `=== "Anexo"` a secas: con
  // los nombres de sección nuevos, el nivel estricto de un documento como
  // este produce ÚNICAMENTE huecos "Capítulo I" (ningún "Artículo N" real,
  // porque "ARTÍCULO" en mayúsculas solo lo reconoce el nivel tolerante) —
  // si se los contara como "reales" la cascada cortaría ahí y nunca
  // probaría el nivel tolerante, perdiendo los artículos de verdad.
  it("nivel estricto que solo produce huecos con nombre de sección (Capítulo/Título) no corta la cascada — sigue al nivel tolerante", () => {
    // El texto de los "ARTÍCULO" en mayúsculas tiene que superar
    // UMBRAL_TEXTO_SUELTO (200 chars): si fuera corto, el nivel estricto ni
    // siquiera emitiría el hueco "Capítulo I" (se descartaría por chico) y
    // el test pasaría igual sin ejercitar la predicado esNumeroSuelto.
    const html = `<pre>
TÍTULO I
CAPÍTULO I
ARTÍCULO PRIMERO. Los Estados Parte se comprometen a cooperar de buena fe en
todas las materias reguladas por el presente convenio, garantizando su
cumplimiento efectivo en el territorio de ambos Estados.
ARTÍCULO SEGUNDO. El presente convenio entrará en vigor a los 30 días de su
ratificación por ambas partes, salvo denuncia expresa comunicada con
antelación suficiente por la vía diplomática correspondiente.
</pre>`;
    const r = parsearAnexoEnCualquierFormato(html);
    // El TÍTULO I/CAPÍTULO I reales hacen que el nivel tolerante numere
    // compuesto ("T1C1-1"/"T1C1-2", misma jerarquía que el nivel estricto) —
    // lo que importa acá no es el formato del número sino que la cascada SÍ
    // llegó al nivel tolerante y recuperó los 2 artículos reales, en vez de
    // cortarse en el nivel estricto con sus huecos "Capítulo I".
    expect(r.map(a => a.numero)).toEqual(["T1C1-1", "T1C1-2"]);
  });
});

describe("parsearAnexoReglamento — sin jerarquía TITULO/CAPITULO (bloqueo E)", () => {
  // Reglamento real del decreto 200/022 (requisitos y plazos para
  // revalidar/reconocer títulos extranjeros): a diferencia del 406/988, sus
  // secciones son encabezados en mayúsculas ("DEFINICIONES BÁSICAS",
  // "PROCEDIMIENTO"), no TITULO/CAPITULO — así que el prefijo "T0-" sería
  // ruido puro (ver Decisión 1 bis del plan). Los 13 artículos van con
  // número pelado.
  const html = readFileSync(join(__dirname, "fixtures/decretos-reglamento/anexo200-2022.html"), "utf-8");

  it("numera 1..13 con número pelado, no T0-1..T0-13", () => {
    const r = parsearAnexoReglamento(html);
    // El documento trae un preámbulo real (>= UMBRAL_TEXTO_SUELTO) antes del
    // primer marcador, así que sale primero como artículo "Preámbulo" — ver
    // describe("parsearAnexoReglamento — huecos sueltos..."). Los 13
    // artículos numerados que importan a este test siguen pelados 1..13.
    const numerados = r.articulos.filter(a => a.numero !== "Preámbulo");
    expect(numerados).toHaveLength(13);
    expect(numerados.map(a => a.numero)).toEqual(
      Array.from({ length: 13 }, (_, i) => String(i + 1))
    );
  });

  it("el ordinal sigue siendo secuencial global sin huecos", () => {
    const r = parsearAnexoReglamento(html);
    r.articulos.forEach((a, i) => expect(a.ordinal).toBe(i + 1));
  });
});

describe("parsearAnexoReglamento — marcadoresTolerantes (nivel 3 de la cascada)", () => {
  // Medido sobre los 1.733 tratados reales en uruleyes_anexos: de los 608
  // que caían al artículo único, 169 usan "ARTÍCULO" en mayúsculas y 26
  // ordinales en palabras — este nivel los recupera SIN tocar el regex
  // estricto del nivel 2 (147 documentos no-tratado en producción dependen
  // de que ese regex no cambie).
  it("con el parámetro apagado (default), 'ARTÍCULO' en mayúsculas NO se reconoce", () => {
    const html = `<pre>
ARTÍCULO 1. Disposición inicial.
ARTÍCULO 2. Otra disposición.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos).toHaveLength(0);
  });

  it("con marcadoresTolerantes, 'ARTÍCULO N' en mayúsculas se parsea en artículos numerados", () => {
    const html = `<pre>
ARTÍCULO 1. Disposición inicial.
ARTÍCULO 2. Otra disposición.
ARTÍCULO 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "2", "3"]);
    expect(r.articulos[0].texto).toContain("Disposición inicial");
    expect(r.articulos[2].texto).toContain("Disposición final");
  });

  it("con marcadoresTolerantes, ordinales en palabras ('ARTÍCULO PRIMERO'...) se numeran 1, 2, 3", () => {
    const html = `<pre>
ARTÍCULO PRIMERO. Disposición inicial.
ARTÍCULO SEGUNDO. Otra disposición.
ARTÍCULO TERCERO. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "2", "3"]);
  });

  it("con marcadoresTolerantes, 'ARTÍCULO CUADRAGÉSIMO' da el artículo 40", () => {
    const html = `<pre>
ARTÍCULO CUADRAGÉSIMO. Disposición cualquiera.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["40"]);
  });

  it("con marcadoresTolerantes, 'ARTÍCULO NONAGÉSIMO NOVENO' da el artículo 99", () => {
    const html = `<pre>
ARTÍCULO NONAGÉSIMO NOVENO. Disposición cualquiera.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["99"]);
  });

  it("un ordinal REALMENTE fuera de la tabla (ej. 'ARTÍCULO CENTÉSIMO', 100) no inventa numeración: el artículo anterior conserva solo SU texto, y el tramo siguiente sale como artículo suelto 'Anexo' en vez de tragado", () => {
    // Relleno >= UMBRAL_TEXTO_SUELTO (200 chars) para que el tramo posterior
    // al marcador no reconocido supere el umbral y se emita como "Anexo" en
    // vez de descartarse.
    const relleno =
      "Disposición cualquiera que sigue al ordinal no reconocido, con texto de " +
      "relleno suficiente para superar el umbral de artículo suelto y así poder " +
      "verificar que no quedó pegada al artículo anterior ni se perdió en silencio.";
    const html = `<pre>
ARTÍCULO TRIGÉSIMO NOVENO Treinta y nueve.
ARTÍCULO CENTÉSIMO ${relleno}
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["39", "Anexo"]);
    expect(r.articulos[0].texto).toBe("Treinta y nueve.");
    expect(r.articulos[0].texto).not.toContain("Disposición cualquiera");
    expect(r.articulos[1].texto).toContain("Disposición cualquiera");
  });

  it("caso real del review: 39, 40 y 41 en palabras ya NO colapsan en un solo artículo — CUADRAGÉSIMO y CUADRAGÉSIMO PRIMERO ahora están en la tabla", () => {
    const html = `<pre>
ARTÍCULO TRIGÉSIMO NOVENO Treinta y nueve.
ARTÍCULO CUADRAGÉSIMO Cuarenta.
ARTÍCULO CUADRAGÉSIMO PRIMERO Cuarenta y uno.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["39", "40", "41"]);
    expect(r.articulos[0].texto).toBe("Treinta y nueve.");
    expect(r.articulos[1].texto).toBe("Cuarenta.");
    expect(r.articulos[2].texto).toBe("Cuarenta y uno.");
  });

  it("no-regresión: un anexo que YA parsea en el nivel 2 (Artículo capitalizado) da el mismo resultado por parsearAnexoEnCualquierFormato aunque contenga 'ARTÍCULO' en mayúsculas en otra parte del texto (nunca llega al nivel 3)", () => {
    // Caso real de los 147 documentos no-tratado en producción: el regex
    // estricto del nivel 2 ya reconoce "Artículo 1"/"Artículo 2" y arma 2
    // artículos; el texto también menciona "ARTÍCULO" en mayúsculas (una
    // cita a otra norma dentro del cuerpo) — eso NO debe alterar el
    // resultado porque el nivel 2 devuelve >0 y la cascada nunca prueba el
    // nivel 3 tolerante.
    const html = `<pre>
Artículo 1. Esta reglamentación deroga el ARTÍCULO 5 de la norma anterior.
Artículo 2. Disposición final.
</pre>`;
    const antesDelCambio = parsearAnexoReglamento(html).articulos;
    const r = parsearAnexoEnCualquierFormato(html);
    expect(r).toEqual(antesDelCambio);
    expect(r.map(a => a.numero)).toEqual(["1", "2"]);
    expect(r[0].texto).toContain("ARTÍCULO 5");
  });

  // Caso real: el Acuerdo Marco del MERCOSUR (ley 20.196) usa ordinales
  // compuestos ("ARTÍCULO DÉCIMO PRIMERO", "ARTÍCULO DÉCIMO SEGUNDO"). Antes
  // del soporte de compuestos, el regex solo matcheaba "DÉCIMO" (10) y
  // dejaba "PRIMERO"/"SEGUNDO" colgando al principio del cuerpo del
  // artículo vecino, que además terminaba desambiguado como "10 bis"/
  // "10 ter" en vez de 11/12 — un abogado no cita "artículo 10 bis".
  it("con marcadoresTolerantes, 'ARTÍCULO DÉCIMO PRIMERO'/'DÉCIMO SEGUNDO' dan los artículos 11 y 12, sin arrastrar 'PRIMERO'/'SEGUNDO' al cuerpo", () => {
    const html = `<pre>
ARTÍCULO DÉCIMO PRIMERO. Revisión. El presente Acuerdo podrá ser revisado.
ARTÍCULO DÉCIMO SEGUNDO. Denuncia. Las Partes podrán denunciar.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["11", "12"]);
    // La mitad del bug: el cuerpo del artículo 11 NO puede arrancar con la
    // palabra "PRIMERO" (que antes quedaba colgada del ordinal compuesto sin
    // reconocer), ni el del 12 con "SEGUNDO".
    expect(r.articulos[0].texto.startsWith("PRIMERO")).toBe(false);
    expect(r.articulos[1].texto.startsWith("SEGUNDO")).toBe(false);
    expect(r.articulos[0].texto).toContain("Revisión");
    expect(r.articulos[1].texto).toContain("Denuncia");
  });

  it("con marcadoresTolerantes, una secuencia realista de tratado (DÉCIMO, DÉCIMO PRIMERO, DÉCIMO SEGUNDO) da 10, 11, 12 sin ningún 'bis'", () => {
    const html = `<pre>
ARTÍCULO DÉCIMO. Entrada en vigor. El presente Acuerdo entrará en vigor.
ARTÍCULO DÉCIMO PRIMERO. Revisión. El presente Acuerdo podrá ser revisado.
ARTÍCULO DÉCIMO SEGUNDO. Denuncia. Las Partes podrán denunciar.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["10", "11", "12"]);
    expect(r.articulos.some(a => a.numero.includes("bis"))).toBe(false);
  });

  it("con marcadoresTolerantes, 'ARTÍCULO VIGÉSIMO PRIMERO' da el artículo 21", () => {
    const html = `<pre>
ARTÍCULO VIGÉSIMO PRIMERO. Disposición cualquiera.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["21"]);
  });

  it("con marcadoresTolerantes, la variante sin tilde ('DECIMO PRIMERO') y la pegada ('DECIMOPRIMERO') dan ambas el artículo 11", () => {
    const htmlSinTilde = `<pre>
ARTICULO DECIMO PRIMERO. Disposición cualquiera.
</pre>`;
    const htmlPegado = `<pre>
ARTICULO DECIMOPRIMERO. Disposición cualquiera.
</pre>`;
    expect(parsearAnexoReglamento(htmlSinTilde, { marcadoresTolerantes: true }).articulos.map(a => a.numero)).toEqual(["11"]);
    expect(parsearAnexoReglamento(htmlPegado, { marcadoresTolerantes: true }).articulos.map(a => a.numero)).toEqual(["11"]);
  });

  it("no-regresión: 'UNDÉCIMO' sigue dando 11 y los ordinales simples (PRIMERO..DÉCIMO) siguen igual", () => {
    const html = `<pre>
ARTÍCULO PRIMERO. Uno.
ARTÍCULO DÉCIMO. Diez.
ARTÍCULO UNDÉCIMO. Once, forma alternativa.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "10", "11"]);
  });

  it("no-regresión del nivel 2: un anexo con 'Artículo 1'/'Artículo 2' en minúscula da exactamente lo mismo que antes del soporte de compuestos", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
Artículo 2. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "2"]);
    expect(r.articulos[0].texto).toContain("Disposición inicial");
    expect(r.articulos[1].texto).toContain("Disposición final");
  });

  it("con marcadoresTolerantes, un ordinal compuesto separado por TAB o por dos espacios se normaliza igual que uno separado por un solo espacio", () => {
    // El regex acepta [ \t]+ entre decena y unidad, y el código normaliza con
    // m[4].replace(/[ \t]+/g, " ") antes de buscar en ORDINALES_EN_PALABRAS
    // (la tabla usa un solo espacio como clave). Sin ese replace, "DÉCIMO\tPRIMERO"
    // o "DÉCIMO  SEGUNDO" no matchean ninguna entrada de la tabla.
    const html = `<pre>
ARTÍCULO DÉCIMO\tPRIMERO Contenido del artículo once.
ARTÍCULO DÉCIMO  SEGUNDO Contenido del artículo doce.
ARTÍCULO DÉCIMO TERCERO Contenido del artículo trece.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["11", "12", "13"]);
    expect(r.articulos[0].texto.trim().startsWith("PRIMERO")).toBe(false);
    expect(r.articulos[1].texto.trim().startsWith("SEGUNDO")).toBe(false);
    expect(r.articulos[2].texto.trim().startsWith("TERCERO")).toBe(false);
    expect(r.articulos[0].texto).toContain("Contenido del artículo once");
    expect(r.articulos[1].texto).toContain("Contenido del artículo doce");
    expect(r.articulos[2].texto).toContain("Contenido del artículo trece");
  });
});

describe("parsearAnexoReglamento — numeración romana ('Artículo V', tratados y leyes viejas)", () => {
  // Medido sobre los 6.650 documentos de raw_impo_textos_originales
  // (uruleyes_anexos): 306 documentos tienen 3+ ocurrencias de "Artículo
  // <romano>" (4.494 artículos hoy no reconocidos), mitad en MAYÚSCULAS y
  // mitad capitalizado — de ahí MIN_ARTICULOS_ROMANOS = 3 y que la
  // alternativa se agregue en los dos regex (estricto y tolerante).
  it("'Artículo I'/'Artículo II'/'Artículo III' (capitalizado, regex estricto) da los artículos 'I', 'II', 'III'", () => {
    const html = `<pre>
Artículo I. Objeto del presente Acuerdo.
Artículo II. Definiciones.
Artículo III. Ámbito de aplicación.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["I", "II", "III"]);
    expect(r.articulos[0].texto).toContain("Objeto del presente Acuerdo");
    expect(r.articulos[2].texto).toContain("Ámbito de aplicación");
  });

  it("con marcadoresTolerantes, 'ARTICULO I'/'ARTICULO II'/'ARTICULO III' en MAYÚSCULAS da los mismos artículos 'I', 'II', 'III'", () => {
    const html = `<pre>
ARTICULO I. Objeto del presente Acuerdo.
ARTICULO II. Definiciones.
ARTICULO III. Ámbito de aplicación.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["I", "II", "III"]);
  });

  it("umbral anti-citas: UNA sola mención 'Artículo V' a principio de línea dentro del cuerpo de otro artículo NO parte el documento — queda pegada al artículo que la contiene", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
Artículo 2. Esta disposición deroga lo dispuesto por el
Artículo V
del convenio anterior, que queda sin efecto.
Artículo 3. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "2", "3"]);
    expect(r.articulos[1].texto).toContain("Artículo V");
    expect(r.articulos[1].texto).toContain("del convenio anterior");
  });

  it("'Artículo I.1' (numeración decimal) NO se toma como artículo romano 'I' — el lookahead lo descarta", () => {
    // Tres ocurrencias (no una o dos) a propósito: por encima de
    // MIN_ARTICULOS_ROMANOS, así que si el lookahead NO descartara la
    // numeración decimal, "I" pasaría el umbral y SÍ partiría el documento
    // (en vez de que el resultado coincida por casualidad con el umbral
    // anti-citas, que es lo que ejercita el test anterior).
    const html = `<pre>
Artículo I.1 Disposición con numeración decimal.
Artículo I.2 Otra disposición decimal.
Artículo I.3 Otra disposición decimal más.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).not.toContain("I");
    // Sin ningún marcador reconocido (ni dígito puro ni romano válido), el
    // documento entero queda sin partir en este nivel — la cascada de
    // parsearAnexoEnCualquierFormato es quien decide qué hacer con eso, no
    // es objeto de este test.
    expect(r.articulos).toHaveLength(0);
  });

  it("un documento que mezcla 'Artículo 1' (dígito) y 'Artículo I' (romano) da ambos, con números '1' y 'I', sin colisionar", () => {
    const html = `<pre>
Artículo 1. Disposición con numeración arábiga.
Artículo I. Disposición con numeración romana.
Artículo II. Otra disposición romana.
Artículo III. Otra disposición romana más.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "I", "II", "III"]);
  });

  it("no-regresión: 'ARTÍCULO DÉCIMO PRIMERO' sigue dando 11 — la alternativa de ordinales en palabras no fue desplazada por la de romanos", () => {
    const html = `<pre>
ARTÍCULO DÉCIMO PRIMERO. Revisión. El presente Acuerdo podrá ser revisado.
</pre>`;
    const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
    expect(r.articulos.map(a => a.numero)).toEqual(["11"]);
  });
});

describe("romanoANumero", () => {
  it("casos simples", () => {
    expect(romanoANumero("I")).toBe(1);
    expect(romanoANumero("V")).toBe(5);
    expect(romanoANumero("X")).toBe(10);
    expect(romanoANumero("L")).toBe(50);
    expect(romanoANumero("C")).toBe(100);
    expect(romanoANumero("D")).toBe(500);
    expect(romanoANumero("M")).toBe(1000);
  });

  it("casos sustractivos", () => {
    expect(romanoANumero("IV")).toBe(4);
    expect(romanoANumero("IX")).toBe(9);
    expect(romanoANumero("XL")).toBe(40);
    expect(romanoANumero("XC")).toBe(90);
    expect(romanoANumero("CD")).toBe(400);
    expect(romanoANumero("CM")).toBe(900);
  });

  it("casos compuestos", () => {
    expect(romanoANumero("XIII")).toBe(13);
    expect(romanoANumero("XLII")).toBe(42);
    expect(romanoANumero("MCMXCIV")).toBe(1994);
  });
});

describe("parsearAnexoReglamento — filtro de citas romanas aisladas (vs. reinicio de bloque legítimo)", () => {
  // Medido sobre los 4.494 marcadores romanos de los 306 documentos con 3+
  // ocurrencias: 52 citas aisladas en 31 documentos contra 104 reinicios de
  // bloque legítimos — el filtro tiene que distinguir ambos casos, no
  // simplemente rechazar cualquier romano que "retroceda".
  it("cita aislada: 'Artículo II' repetido después de llegar a X, con XI retomando después, se descarta — su texto queda en el cuerpo del artículo X", () => {
    // Caso real: /bases/leyes-internacional/16174-1991.
    const html = `<pre>
Artículo I. Primero.
Artículo II. Segundo.
Artículo III. Tercero.
Artículo IV. Cuarto.
Artículo V. Quinto.
Artículo VI. Sexto.
Artículo VII. Séptimo.
Artículo VIII. Octavo.
Artículo IX. Noveno.
Artículo X. Décimo, que cita en su propio texto lo dispuesto por el
Artículo II
de este mismo acuerdo, sin que eso reabra un artículo nuevo.
Artículo XI. Décimo primero.
Artículo XII. Décimo segundo.
Artículo XIII. Décimo tercero.
</pre>`;
    const r = parsearAnexoReglamento(html);
    const numeros = r.articulos.map(a => a.numero);
    expect(numeros).not.toContain("II bis");
    expect(numeros).toEqual(["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII", "XIII"]);
    const articuloX = r.articulos.find(a => a.numero === "X")!;
    expect(articuloX.texto).toContain("Artículo II");
    expect(articuloX.texto).toContain("de este mismo acuerdo");
  });

  it("reinicio de bloque: un segundo 'Artículo I, II, III' después del primero NO se descarta — salen los seis, los tres segundos desambiguados", () => {
    // Caso real: /bases/decretos-ley-internacional/14885-1979 (MARPOL), con
    // un segundo bloque I..V después de otro I..V — acá con I..III para que
    // el test sea corto, misma forma.
    const html = `<pre>
Artículo I. Primer bloque, primero.
Artículo II. Primer bloque, segundo.
Artículo III. Primer bloque, tercero.
Artículo I. Segundo bloque, primero.
Artículo II. Segundo bloque, segundo.
Artículo III. Segundo bloque, tercero.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos).toHaveLength(6);
    expect(r.articulos.map(a => a.numero)).toEqual(["I", "II", "III", "I bis", "II bis", "III bis"]);
    expect(r.articulos[3].texto).toContain("Segundo bloque, primero");
  });

  it("no-regresión: romanos estrictamente crecientes no cambian en nada", () => {
    const html = `<pre>
Artículo I. Primero.
Artículo II. Segundo.
Artículo III. Tercero.
Artículo IV. Cuarto.
Artículo V. Quinto.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["I", "II", "III", "IV", "V"]);
  });
});

describe("parsearAnexoReglamento — huecos sueltos (preámbulo, cola, tramos entre secciones)", () => {
  // Texto de relleno >= UMBRAL_TEXTO_SUELTO (200 chars) para simular un
  // preámbulo/cola real (ej. la fórmula de estilo de un tratado), en vez de
  // una rúbrica de sección corta.
  const PREAMBULO_LARGO =
    "Las Altas Partes Contratantes, conscientes de la necesidad de establecer un " +
    "marco de cooperación mutua en las materias reguladas por el presente acuerdo, " +
    "y deseando garantizar su cumplimiento efectivo en el territorio de ambos " +
    "Estados, convienen lo siguiente:";

  it("preámbulo largo (>200 chars) antes del primer Artículo 1 aparece como artículo 'Preámbulo' primero, sin tocar los numerados", () => {
    const html = `<pre>
${PREAMBULO_LARGO}
Artículo 1. Disposición inicial.
Artículo 2. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["Preámbulo", "1", "2"]);
    expect(r.articulos[0].texto).toContain("Las Altas Partes Contratantes");
    expect(r.articulos[1].texto).toContain("Disposición inicial");
    expect(r.articulos[2].texto).toContain("Disposición final");
  });

  it("preámbulo corto (rúbrica de sección, < 200 chars) NO se emite como artículo", () => {
    const html = `<pre>
SECCIÓN I - DEFINICIONES
Artículo 1. Disposición inicial.
Artículo 2. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "2"]);
  });

  it("cola tras el último marcador de sección (CAPÍTULO I sin más artículos después, caso MARPOL) se emite como artículo 'Capítulo I' (nombre de la sección) con el texto completo", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
CAPÍTULO I
${PREAMBULO_LARGO}
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "Capítulo I"]);
    expect(r.articulos[1].texto).toContain("Las Altas Partes Contratantes");
    expect(r.articulos[1].texto).toContain("convienen lo siguiente");
  });

  it("hueco intermedio (Artículo 1 / CAPÍTULO II / texto suelto / Artículo 2) se emite en orden de documento, con ordinales correlativos y el nombre de la sección ('Capítulo II')", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
CAPÍTULO II
${PREAMBULO_LARGO}
Artículo 2. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    // El CAPÍTULO II (sin TÍTULO previo) hace que el artículo 2 quede
    // numerado "T0C1-2" por la jerarquía normal (ver comentario de
    // numeroBase en parsearAnexoReglamento) — no es parte de lo que este
    // test cubre, solo importa el ORDEN y que el hueco se intercale bien.
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "Capítulo II", "T0C1-2"]);
    expect(r.articulos.map(a => a.ordinal)).toEqual([1, 2, 3]);
    expect(r.articulos[1].texto).toContain("Las Altas Partes Contratantes");
  });

  it("sin preámbulo, sin huecos ni cola: resultado idéntico al de siempre", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
Artículo 2. Disposición final.
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "2"]);
    expect(r.articulos).toHaveLength(2);
  });

  it("preámbulo Y cola a la vez: ambos se emiten, ordinales correlativos", () => {
    const html = `<pre>
${PREAMBULO_LARGO}
Artículo 1. Disposición inicial.
CAPÍTULO I
${PREAMBULO_LARGO}
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["Preámbulo", "1", "Capítulo I"]);
    expect(r.articulos.map(a => a.ordinal)).toEqual([1, 2, 3]);
  });

  it("hueco tras CAPÍTULO IX (>200 chars) se emite como artículo 'Capítulo IX'", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
CAPÍTULO IX
${PREAMBULO_LARGO}
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "Capítulo IX"]);
  });

  it("hueco tras TÍTULO III se emite como artículo 'Título III'", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
TÍTULO III
${PREAMBULO_LARGO}
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "Título III"]);
  });

  it("el documento trae 'CAPITULO I' sin tilde y en mayúsculas: igual se emite 'Capítulo I' (se normaliza la palabra, el numeral queda intacto)", () => {
    const html = `<pre>
Artículo 1. Disposición inicial.
CAPITULO I
${PREAMBULO_LARGO}
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["1", "Capítulo I"]);
  });

  it("colisión: dos CAPÍTULO I bajo TÍTULO I y TÍTULO II — el segundo se califica con el TÍTULO vigente ('Título II, Capítulo I')", () => {
    const html = `<pre>
TÍTULO I
CAPÍTULO I
${PREAMBULO_LARGO}
TÍTULO II
CAPÍTULO I
${PREAMBULO_LARGO}
</pre>`;
    const r = parsearAnexoReglamento(html);
    expect(r.articulos.map(a => a.numero)).toEqual(["Capítulo I", "Título II, Capítulo I"]);
  });
});

describe("numerarArticulosDeAnexo — huecos sueltos ('Preámbulo'/'Anexo' no llevan sufijo '(Anexo)')", () => {
  it("un artículo con anexo.numeroCrudo 'Preámbulo' conviviendo con artículos propios queda con numero 'Preámbulo', NO 'Preámbulo (Anexo)'", () => {
    const propio: ArticuloParseado = {
      ordinal: 0, numero: "1", texto: "Texto propio 1.", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
    };
    const deAnexoPreambulo: ArticuloParseado = {
      ordinal: 0, numero: "Preámbulo", texto: "Texto del preámbulo del anexo.", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
      anexo: { idx: 1, numeroCrudo: "Preámbulo" },
    };
    const r = numerarArticulosDeAnexo([propio, deAnexoPreambulo]);
    expect(r.map(a => a.numero)).toEqual(["1", "Preámbulo"]);
  });

  it("un artículo con anexo.numeroCrudo 'Capítulo IX' conviviendo con artículos propios queda con numero 'Capítulo IX', NO 'Capítulo IX (Anexo)'", () => {
    const propio: ArticuloParseado = {
      ordinal: 0, numero: "1", texto: "Texto propio 1.", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
    };
    const deAnexoCapitulo: ArticuloParseado = {
      ordinal: 0, numero: "Capítulo IX", texto: "Texto del capítulo IX del anexo.", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
      anexo: { idx: 1, numeroCrudo: "Capítulo IX" },
    };
    const r = numerarArticulosDeAnexo([propio, deAnexoCapitulo]);
    expect(r.map(a => a.numero)).toEqual(["1", "Capítulo IX"]);
  });

  it("varios anexos con el mismo hueco 'Capítulo IX': sufijo ENVUELTO ('Capítulo IX (Anexo 2)'), no pegado ('Capítulo IX 2') — se leería mal", () => {
    const propio: ArticuloParseado = {
      ordinal: 0, numero: "1", texto: "Texto propio 1.", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
    };
    const deAnexo1: ArticuloParseado = {
      ordinal: 0, numero: "Capítulo IX", texto: "Texto del capítulo IX del anexo 1.", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
      anexo: { idx: 1, numeroCrudo: "Capítulo IX" },
    };
    const deAnexo2: ArticuloParseado = {
      ordinal: 0, numero: "Capítulo IX", texto: "Texto del capítulo IX del anexo 2.", notas: null,
      linkOriginal: null, tipoLinkOriginal: null, derogadoPor: null,
      anexo: { idx: 2, numeroCrudo: "Capítulo IX" },
    };
    const r = numerarArticulosDeAnexo([propio, deAnexo1, deAnexo2]);
    const numeros = r.map(a => a.numero);
    expect(numeros).toContain("Capítulo IX (Anexo 1)");
    expect(numeros).toContain("Capítulo IX (Anexo 2)");
  });
});

/**
 * Cobertura por mutación (arreglo 3, detectada corriendo mutantes a mano):
 * hasta acá ningún test fallaba si se sacaba una decena puntual de
 * ORDINALES_SIMPLES o de DECENAS_ORDINALES por separado — los tests
 * existentes de marcadoresTolerantes solo ejercitan un puñado de decenas
 * (CUADRAGÉSIMO, VIGÉSIMO, DÉCIMO, NONAGÉSIMO en el caso "NOVENO"...) pero
 * ninguno recorre las 9 sistemáticamente. Después del arreglo 2
 * (deduplicación: ORDINALES_SIMPLES deriva su parte de decenas de
 * DECENAS_ORDINALES, ver normalizar-core.ts), una decena que falte en
 * cualquiera de las dos tablas ahora es UNA sola falla — antes hubiera sido
 * dos oportunidades de arreglarlo en silencio.
 */
const DECENAS_PARA_TEST: Array<[sinTilde: string, conTilde: string, valor: number]> = [
  ["DECIMO", "DÉCIMO", 10],
  ["VIGESIMO", "VIGÉSIMO", 20],
  ["TRIGESIMO", "TRIGÉSIMO", 30],
  ["CUADRAGESIMO", "CUADRAGÉSIMO", 40],
  ["QUINCUAGESIMO", "QUINCUAGÉSIMO", 50],
  ["SEXAGESIMO", "SEXAGÉSIMO", 60],
  ["SEPTUAGESIMO", "SEPTUAGÉSIMO", 70],
  ["OCTOGESIMO", "OCTOGÉSIMO", 80],
  ["NONAGESIMO", "NONAGÉSIMO", 90],
];

describe.each(DECENAS_PARA_TEST)(
  "marcadoresTolerantes — decena %s/%s (%i), cobertura sistemática de las 9 decenas",
  (sinTilde, conTilde, valor) => {
    it(`"ARTÍCULO ${sinTilde}" sola da ${valor} (sin tilde)`, () => {
      const html = `<pre>\nARTÍCULO ${sinTilde}. Disposición cualquiera.\n</pre>`;
      const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
      expect(r.articulos.map(a => a.numero)).toEqual([String(valor)]);
    });

    it(`"ARTÍCULO ${conTilde}" sola da ${valor} (con tilde)`, () => {
      const html = `<pre>\nARTÍCULO ${conTilde}. Disposición cualquiera.\n</pre>`;
      const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
      expect(r.articulos.map(a => a.numero)).toEqual([String(valor)]);
    });

    it(`"ARTÍCULO ${sinTilde} PRIMERO" da ${valor + 1} (decena+1, sin tilde)`, () => {
      const html = `<pre>\nARTÍCULO ${sinTilde} PRIMERO. Disposición cualquiera.\n</pre>`;
      const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
      expect(r.articulos.map(a => a.numero)).toEqual([String(valor + 1)]);
    });

    it(`"ARTÍCULO ${conTilde} PRIMERO" da ${valor + 1} (decena+1, con tilde)`, () => {
      const html = `<pre>\nARTÍCULO ${conTilde} PRIMERO. Disposición cualquiera.\n</pre>`;
      const r = parsearAnexoReglamento(html, { marcadoresTolerantes: true });
      expect(r.articulos.map(a => a.numero)).toEqual([String(valor + 1)]);
    });
  }
);

describe("esNumeroSuelto", () => {
  it("'Título III' es un hueco suelto (empieza con 'Título')", () => {
    expect(esNumeroSuelto("Título III")).toBe(true);
  });

  it("'Preámbulo'/'Anexo'/'Capítulo <n>' también son huecos sueltos", () => {
    expect(esNumeroSuelto("Preámbulo")).toBe(true);
    expect(esNumeroSuelto("Anexo")).toBe(true);
    expect(esNumeroSuelto("Anexo 2")).toBe(true);
    expect(esNumeroSuelto("Capítulo IX")).toBe(true);
  });

  it("un número de artículo real ('5', 'III', '2 bis') NO es un hueco suelto", () => {
    expect(esNumeroSuelto("5")).toBe(false);
    expect(esNumeroSuelto("III")).toBe(false);
    expect(esNumeroSuelto("2 bis")).toBe(false);
  });
});
