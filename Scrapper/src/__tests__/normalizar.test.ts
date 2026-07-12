/**
 * Tests del parser de HTML de IMPO (normalizar.ts). Usa fragmentos de HTML
 * con la estructura conocida de IMPO; es puro (no toca la DB).
 */
import { describe, it, expect } from "vitest";
import { parsearHtmlImpo } from "../normalizar-core";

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
});
