/**
 * Tests del parser de HTML de IMPO (normalizar.ts). Usa fragmentos de HTML
 * con la estructura conocida de IMPO; es puro (no toca la DB).
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { parsearHtmlImpo, extraerArticuloOriginal, parsearAnexoReglamento, esArticuloCodigoSinInlinear, desambiguarNumero, quitarFragmento, normalizarPathAnexo, rellenarTextosOriginales, parsearAnexoEnCualquierFormato, extraerDerogacion, type ArticuloParseado } from "../normalizar-core";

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
    // Los 3 del anexo van detrás, con su propio texto, sin pisar al aprobatorio.
    expect(resultado.slice(1).map(a => a.numero)).toEqual(["10", "11", "12"]);
    for (const a of resultado.slice(1)) {
      expect(a.origenTexto).toBe("original");
      expect(a.derogadoPor).toBeNull();
    }
    expect(resultado[1].texto).toContain("artículo diez");
    // ordinal secuencial sin huecos en toda la norma.
    resultado.forEach((a, i) => expect(a.ordinal).toBe(i + 1));
  });

  // Colisión de número: el anexo trae un artículo "1" que choca con el
  // artículo "1" del propio decreto aprobatorio — desambiguarNumero debe
  // resolverlo (mismo mecanismo que articulosDeAnexoDesambiguados).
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
    expect(numeros).toContain("1 bis"); // el "1" del anexo se desambigua
    expect(numeros).toContain("2");
    // El texto del "1 bis" es el del anexo, no el del decreto.
    const unoBis = resultado.find(a => a.numero === "1 bis");
    expect(unoBis?.texto).toContain("DEL ANEXO");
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
  it("dos artículos con anexo NO parseable cada uno → 'Anexo' y 'Anexo bis'", () => {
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
    expect(numeros).toEqual(["5", "Anexo", "6", "Anexo bis"]);
  });

  it("dos anexos parseables: ningún numero se repite en toda la norma", () => {
    // Encabezados "20"/"21" (no "5"/"6"): desde el fix del bloqueo E,
    // parsearAnexoReglamento ya NO prefija "T0-" cuando el anexo no tiene
    // jerarquía TITULO/CAPITULO (ver normalizar-core.ts), así que sus
    // números locales quedan pelados ("1".."10") y PODRÍAN coincidir por
    // casualidad con encabezados de artículo bajos como "5"/"6". Eso es un
    // choque real de fixture, no del mecanismo bajo prueba acá (que dos
    // ANEXOS entre sí no se pisen) — se corre el encabezado para no
    // contaminar el caso con esa colisión aparte.
    const html = `
    <html><body>
      <h2>Ley con dos anexos parseables</h2>
      <a name="20"></a>
      <h4><a>Artículo 20</a></h4>
      <pre>Comuníquese, etc.</pre>
      <pre>${preConNArticulos(10)}</pre>

      <a name="21"></a>
      <h4><a>Artículo 21</a></h4>
      <pre>Otra disposición.</pre>
      <pre>${preConNArticulos(10)}</pre>
    </body></html>`;
    const r = parsearHtmlImpo(html);
    const numeros = r.articulos.map(a => a.numero);
    expect(new Set(numeros).size).toBe(numeros.length);
  });

  it("tres artículos con anexo NO parseable cada uno → 'Anexo', 'Anexo bis', 'Anexo ter', sin repetidos (caso que hoy falla con 3+ anexos)", () => {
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
    expect(numeros).toEqual(["5", "Anexo", "6", "Anexo bis", "7", "Anexo ter"]);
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
    expect(r.articulos).toHaveLength(13);
    expect(r.articulos.map(a => a.numero)).toEqual(
      Array.from({ length: 13 }, (_, i) => String(i + 1))
    );
  });

  it("el ordinal sigue siendo secuencial global sin huecos", () => {
    const r = parsearAnexoReglamento(html);
    r.articulos.forEach((a, i) => expect(a.ordinal).toBe(i + 1));
  });
});
