/**
 * Tests del intérprete de queries (busqueda.ts) — el corazón del buscador.
 * Todo puro: no toca la DB. El corrector de typos se inyecta como mock.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  interpretarQuery,
  normalizarParaFeedback,
  tieneIdentificador,
  debeAplicarSemantica,
  SINONIMOS,
  setSinonimos,
  setAliasLeyes,
  type CorrectorTypos,
} from "../api/buscar/interpretar";

/**
 * Fixture local de alias de leyes para estos tests. El diccionario real vive
 * en la tabla `alias_leyes` (sembrada desde el mapa hardcodeado de
 * migrations.ts) y busqueda.ts arranca con el diccionario VACÍO — no hay
 * fallback en memoria. Como es estado de módulo compartido, se resetea con
 * este fixture antes de cada test para que no haya fugas entre tests.
 */
const ALIAS_FIXTURE: Record<string, number | string> = {
  luc: 19889,
  "ley de urgente consideracion": 19889,
  "codigo civil": "impo-codigo-codigo-civil",
  cgp: "impo-codigo-codigo-general-proceso",
};

beforeEach(() => {
  setAliasLeyes(ALIAS_FIXTURE);
});

describe("interpretarQuery — número de ley (exacto, nunca fuzzy)", () => {
  it("extrae 'ley 19.889' como numeroLey y deja el texto vacío", async () => {
    const r = await interpretarQuery("ley 19.889");
    expect(r.numeroLey).toBe(19889);
    expect(r.textoConceptual).toBe("");
    expect(r.tsquery).toBeNull();
  });

  it("acepta un q puramente numérico", async () => {
    const r = await interpretarQuery("19889");
    expect(r.numeroLey).toBe(19889);
  });

  it("acepta 'ley nº 18.331'", async () => {
    const r = await interpretarQuery("ley nº 18.331");
    expect(r.numeroLey).toBe(18331);
  });

  it("no inventa número cuando no hay ley", async () => {
    const r = await interpretarQuery("despido injustificado");
    expect(r.numeroLey).toBeNull();
  });
});

describe("interpretarQuery — alias de leyes conocidas", () => {
  it("'luc articulo 150' resuelve numeroLey 19889 + numeroArticulo 150, sin FTS", async () => {
    const r = await interpretarQuery("luc articulo 150");
    expect(r.numeroLey).toBe(19889);
    expect(r.numeroArticulo).toBe("150");
    expect(r.textoConceptual).toBe("");
    expect(r.tsquery).toBeNull();
  });

  it("acepta la sigla sola, en mayúsculas y con artículo delante", async () => {
    expect((await interpretarQuery("LUC")).numeroLey).toBe(19889);
    expect((await interpretarQuery("la luc")).numeroLey).toBe(19889);
  });

  it("acepta la frase 'ley de urgente consideración', con o sin tilde", async () => {
    const r = await interpretarQuery("ley de urgente consideración artículo 150");
    expect(r.numeroLey).toBe(19889);
    expect(r.numeroArticulo).toBe("150");
    expect(r.textoConceptual).toBe("");
    expect((await interpretarQuery("ley de urgente consideracion")).numeroLey).toBe(19889);
  });

  it("no confunde palabras que contienen la sigla ('lucha')", async () => {
    const r = await interpretarQuery("lucha contra el narcotráfico");
    expect(r.numeroLey).toBeNull();
  });

  it("normalizarParaFeedback trata el alias como identificador (clave vacía)", () => {
    expect(normalizarParaFeedback("luc articulo 150")).toBe("");
  });

  it("setAliasLeyes reemplaza el diccionario activo (config desde el panel)", async () => {
    setAliasLeyes({ cdpd: 18418 });
    try {
      const r = await interpretarQuery("cdpd");
      expect(r.numeroLey).toBe(18418);
    } finally {
      setAliasLeyes(ALIAS_FIXTURE);
    }
    expect((await interpretarQuery("luc")).numeroLey).toBe(19889);
  });

  it("un alias numérico (destino number) no toca fuenteIdPromovido — no-regresión", async () => {
    const r = await interpretarQuery("luc articulo 150");
    expect(r.fuenteIdPromovido).toBeNull();
    expect(r.numeroLey).toBe(19889);
    expect(r.numeroArticulo).toBe("150");
    expect(r.textoConceptual).toBe("");
    expect(r.soloAlias).toBe(false);
  });

  it("un alias numérico pelado ('luc') tampoco activa soloAlias — ya se resuelve solo por numeroLey", async () => {
    const r = await interpretarQuery("luc");
    expect(r.numeroLey).toBe(19889);
    expect(r.soloAlias).toBe(false);
  });

  it("una query sin ningún alias deja fuenteIdPromovido en null", async () => {
    const r = await interpretarQuery("despido injustificado");
    expect(r.fuenteIdPromovido).toBeNull();
    expect(r.soloAlias).toBe(false);
  });
});

describe("interpretarQuery — alias de fuente_id (códigos, sin numero_ley)", () => {
  afterEach(() => {
    setAliasLeyes(ALIAS_FIXTURE);
  });

  it("si la query es SOLO el alias (multi-palabra), no vacía el texto: fuenteIdPromovido queda seteado y el texto conceptual se conserva", async () => {
    setAliasLeyes({ "codigo civil": "impo-codigo-codigo-civil" });
    const r = await interpretarQuery("codigo civil");
    expect(r.fuenteIdPromovido).toBe("impo-codigo-codigo-civil");
    expect(r.numeroLey).toBeNull();
    expect(r.textoConceptual).not.toBe("");
    expect(r.textoConceptual).toBe("codigo civil");
    expect(r.tsquery).not.toBeNull();
    expect(r.soloAlias).toBe(true);
  });

  it("si la query es SOLO el alias (una palabra), no vacía el texto: fuenteIdPromovido queda seteado y el texto conceptual se conserva", async () => {
    setAliasLeyes({ cgp: "impo-codigo-codigo-proceso-civil" });
    const r = await interpretarQuery("cgp");
    expect(r.fuenteIdPromovido).toBe("impo-codigo-codigo-proceso-civil");
    expect(r.textoConceptual).not.toBe("");
    expect(r.textoConceptual).toBe("cgp");
    expect(r.tsquery).not.toBeNull();
    expect(r.soloAlias).toBe(true);
  });

  it("saca solo el término matcheado, dejando el resto como texto conceptual (no-regresión del fix)", async () => {
    setAliasLeyes({ "codigo civil": "impo-codigo-codigo-civil" });
    const r = await interpretarQuery("codigo civil arrendamiento");
    expect(r.fuenteIdPromovido).toBe("impo-codigo-codigo-civil");
    expect(r.textoConceptual).toBe("arrendamiento");
    expect(r.soloAlias).toBe(false);
  });

  it("el alias más largo gana: 'codigo del proceso penal 2017' no matchea como 'codigo del proceso penal'", async () => {
    setAliasLeyes({
      "codigo del proceso penal": "impo-codigo-codigo-proceso-penal",
      "codigo del proceso penal 2017": "impo-codigo-codigo-proceso-penal-2017",
    });
    const conAnio = await interpretarQuery("codigo del proceso penal 2017");
    expect(conAnio.fuenteIdPromovido).toBe("impo-codigo-codigo-proceso-penal-2017");
    expect(conAnio.soloAlias).toBe(true);

    const sinAnio = await interpretarQuery("codigo del proceso penal");
    expect(sinAnio.fuenteIdPromovido).toBe("impo-codigo-codigo-proceso-penal");
    expect(sinAnio.soloAlias).toBe(true);
  });

  it.each([
    "responsabilidad civil",
    "estado civil",
    "union civil",
    "codigo de barras",
    "registro civil",
  ])(
    "no matchea alias dentro de frases más largas (falsos positivos): %s",
    async (q) => {
      setAliasLeyes({
        "codigo civil": "impo-codigo-codigo-civil",
        "codigo penal": "impo-codigo-codigo-penal",
      });
      const r = await interpretarQuery(q);
      // Ojo: acá NO se afirma nada sobre qué ley trae la búsqueda por FTS
      // ("union civil" bien puede terminar trayendo el Código Civil por
      // relevancia semántica/textual legítima, eso no es un falso
      // positivo). Lo que se testea es que el REGEX del alias (que exige
      // "codigo civil"/"codigo penal" como frase, con \b) no matcheó
      // dentro de una frase más larga que no contiene esas dos palabras
      // juntas — así que no debe promover nada ni vaciar el texto.
      expect(r.fuenteIdPromovido).toBeNull();
      expect(r.textoConceptual).not.toBe("");
      expect(r.soloAlias).toBe(false);
    }
  );
});

describe("interpretarQuery — segunda pasada de soloAlias (bug real: alias de código + filtro que se come todo el residuo)", () => {
  afterEach(() => {
    setAliasLeyes(ALIAS_FIXTURE);
  });

  it("'codigo civil despues de 2020': el residuo tras sacar el apodo es SOLO un filtro de fecha → se recomputa con el apodo adentro (soloAlias true, texto conceptual conserva el apodo)", async () => {
    setAliasLeyes({ "codigo civil": "impo-codigo-codigo-civil" });
    const r = await interpretarQuery("codigo civil despues de 2020");
    expect(r.fuenteIdPromovido).toBe("impo-codigo-codigo-civil");
    expect(r.soloAlias).toBe(true);
    expect(r.fechaDesde).toBe("2021-01-01");
    expect(r.textoConceptual).not.toBe("");
    expect(r.textoConceptual).toContain("codigo civil");
  });

  it("'codigo civil arrendamiento': sin cambios — queda 'arrendamiento' como texto real, no dispara la segunda pasada", async () => {
    setAliasLeyes({ "codigo civil": "impo-codigo-codigo-civil" });
    const r = await interpretarQuery("codigo civil arrendamiento");
    expect(r.fuenteIdPromovido).toBe("impo-codigo-codigo-civil");
    expect(r.soloAlias).toBe(false);
    expect(r.textoConceptual).toBe("arrendamiento");
  });

  it("'codigo civil': sin cambios — ya era soloAlias desde la primera pasada", async () => {
    setAliasLeyes({ "codigo civil": "impo-codigo-codigo-civil" });
    const r = await interpretarQuery("codigo civil");
    expect(r.soloAlias).toBe(true);
    expect(r.textoConceptual).toBe("codigo civil");
  });

  it("'luc despues de 2020': sin cambios — alias numérico, no pasa por aplicarAliasLeyes con fuenteIdPromovido", async () => {
    const r = await interpretarQuery("luc despues de 2020");
    expect(r.fuenteIdPromovido).toBeNull();
    expect(r.numeroLey).toBe(19889);
    expect(r.fechaDesde).toBe("2021-01-01");
    expect(r.soloAlias).toBe(false);
  });

  it("no es específico de fechas: 'codigo civil articulo 5' — el residuo es SOLO un filtro de artículo, también dispara la segunda pasada", async () => {
    setAliasLeyes({ "codigo civil": "impo-codigo-codigo-civil" });
    const r = await interpretarQuery("codigo civil articulo 5");
    expect(r.fuenteIdPromovido).toBe("impo-codigo-codigo-civil");
    expect(r.soloAlias).toBe(true);
    expect(r.numeroArticulo).toBe("5");
    expect(r.textoConceptual).not.toBe("");
    expect(r.textoConceptual).toContain("codigo civil");
  });
});

describe("interpretarQuery — número de artículo y Constitución (exacto, nunca fuzzy)", () => {
  it("extrae 'articulo 26' como numeroArticulo, sin numeroLey ni constitución", async () => {
    const r = await interpretarQuery("articulo 26");
    expect(r.numeroArticulo).toBe("26");
    expect(r.numeroLey).toBeNull();
    expect(r.soloConstitucion).toBe(false);
    expect(r.textoConceptual).toBe("");
  });

  it("acepta 'artículo 26' (con tilde)", async () => {
    const r = await interpretarQuery("artículo 26");
    expect(r.numeroArticulo).toBe("26");
  });

  it("acepta 'art. 26'", async () => {
    const r = await interpretarQuery("art. 26");
    expect(r.numeroArticulo).toBe("26");
  });

  it("acepta 'art 26' (sin punto)", async () => {
    const r = await interpretarQuery("art 26");
    expect(r.numeroArticulo).toBe("26");
  });

  it("acepta mayúsculas ('ARTICULO 26', 'Art. 26')", async () => {
    expect((await interpretarQuery("ARTICULO 26")).numeroArticulo).toBe("26");
    expect((await interpretarQuery("Art. 26")).numeroArticulo).toBe("26");
  });

  it("no confunde una palabra que empieza con 'art' con el prefijo ('artesanal 5')", async () => {
    const r = await interpretarQuery("artesanal 5");
    expect(r.numeroArticulo).toBeNull();
  });

  it("'articulo III de la ley 16174' extrae numeroArticulo romano + numeroLey", async () => {
    const r = await interpretarQuery("articulo III de la ley 16174");
    expect(r.numeroArticulo).toBe("III");
    expect(r.numeroLey).toBe(16174);
  });

  it("acepta romanos en minúsculas ('articulo iii')", async () => {
    const r = await interpretarQuery("articulo iii");
    expect(r.numeroArticulo).toBe("III");
  });

  it("'art. XI' extrae numeroArticulo romano", async () => {
    const r = await interpretarQuery("art. XI");
    expect(r.numeroArticulo).toBe("XI");
  });

  it("'articulo 5' sigue extrayendo dígitos (no rompe con la guarda de romanos)", async () => {
    const r = await interpretarQuery("articulo 5");
    expect(r.numeroArticulo).toBe("5");
  });

  it("'articulo mil' NO es un romano válido (guarda canónica): numeroArticulo null y el texto no se consume", async () => {
    const r = await interpretarQuery("articulo mil");
    expect(r.numeroArticulo).toBeNull();
    expect(r.textoConceptual).toContain("mil");
  });

  it("'articulo vil' NO es un romano válido (guarda canónica)", async () => {
    const r = await interpretarQuery("articulo vil");
    expect(r.numeroArticulo).toBeNull();
    expect(r.textoConceptual).toContain("vil");
  });

  it("'articulo 26 de la constitucion' filtra numeroArticulo + soloConstitucion y deja texto vacío", async () => {
    const r = await interpretarQuery("articulo 26 de la constitucion");
    expect(r.numeroArticulo).toBe("26");
    expect(r.soloConstitucion).toBe(true);
    expect(r.numeroLey).toBeNull();
    // "de la" queda en el texto crudo (son stopwords, se filtran al
    // tokenizar) — lo que importa es que no arman tsquery.
    expect(r.tsquery).toBeNull();
  });

  it("acepta 'constitución' con tilde", async () => {
    const r = await interpretarQuery("artículo 26 de la constitución");
    expect(r.numeroArticulo).toBe("26");
    expect(r.soloConstitucion).toBe(true);
  });

  it("'ley 19889 articulo 5' combina numeroLey + numeroArticulo", async () => {
    const r = await interpretarQuery("ley 19889 articulo 5");
    expect(r.numeroLey).toBe(19889);
    expect(r.numeroArticulo).toBe("5");
    expect(r.soloConstitucion).toBe(false);
  });

  it("'la constitucion' sola activa soloConstitucion sin numeroArticulo", async () => {
    const r = await interpretarQuery("la constitucion");
    expect(r.soloConstitucion).toBe(true);
    expect(r.numeroArticulo).toBeNull();
  });

  it("no inventa numeroArticulo ni soloConstitucion en una query sin ninguno de los dos", async () => {
    const r = await interpretarQuery("despido injustificado");
    expect(r.numeroArticulo).toBeNull();
    expect(r.soloConstitucion).toBe(false);
  });
});

describe("interpretarQuery — número de decreto (exacto, nunca fuzzy)", () => {
  it("extrae 'decreto 242/2019' como numeroDecreto + anioDecreto", async () => {
    const r = await interpretarQuery("decreto 242/2019");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBe(2019);
    expect(r.textoConceptual).toBe("");
  });

  it("acepta 'decreto 242-2019' (guión)", async () => {
    const r = await interpretarQuery("decreto 242-2019");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBe(2019);
  });

  it("acepta 'decreto 242 de 2019'", async () => {
    const r = await interpretarQuery("decreto 242 de 2019");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBe(2019);
  });

  it("acepta 'decreto 242 del 2019'", async () => {
    const r = await interpretarQuery("decreto 242 del 2019");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBe(2019);
  });

  it("acepta 'decreto 242 del año 2019'", async () => {
    const r = await interpretarQuery("decreto 242 del año 2019");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBe(2019);
  });

  it("acepta 'decreto nº 242/2019'", async () => {
    const r = await interpretarQuery("decreto nº 242/2019");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBe(2019);
  });

  it("acepta 'decreto n° 242' sin año", async () => {
    const r = await interpretarQuery("decreto n° 242");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBeNull();
  });

  it("acepta 'decreto n. 242'", async () => {
    const r = await interpretarQuery("decreto n. 242");
    expect(r.numeroDecreto).toBe(242);
  });

  it("'decreto 242' sin año deja anioDecreto en null (la numeración reinicia por año)", async () => {
    const r = await interpretarQuery("decreto 242");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBeNull();
  });

  it("acepta el plural 'decretos 242'", async () => {
    const r = await interpretarQuery("decretos 242");
    expect(r.numeroDecreto).toBe(242);
  });

  it("'decreto' solo (sin número) no activa el filtro", async () => {
    const r = await interpretarQuery("decreto reglamentario");
    expect(r.numeroDecreto).toBeNull();
    expect(r.anioDecreto).toBeNull();
  });

  it("'decreto 242 de 2019' no genera filtro de fechas (se extrae antes que extraerFechas)", async () => {
    const r = await interpretarQuery("decreto 242 de 2019");
    expect(r.fechaDesde).toBeNull();
    expect(r.fechaHasta).toBeNull();
  });

  it("'artículo 3 del decreto 242/2019' combina numeroArticulo + numeroDecreto + anioDecreto", async () => {
    const r = await interpretarQuery("artículo 3 del decreto 242/2019");
    expect(r.numeroArticulo).toBe("3");
    expect(r.numeroDecreto).toBe(242);
    expect(r.anioDecreto).toBe(2019);
  });

  it("no rompe la extracción de numeroLey cuando no hay decreto en la query", async () => {
    const r = await interpretarQuery("ley 19.889");
    expect(r.numeroLey).toBe(19889);
    expect(r.numeroDecreto).toBeNull();
  });

  it("acepta 'decreto 324/007' con año recortado al estilo IMPO (3 dígitos → 2000s)", async () => {
    const r = await interpretarQuery("decreto 324/007");
    expect(r.numeroDecreto).toBe(324);
    expect(r.anioDecreto).toBe(2007);
    expect(r.textoConceptual).toBe("");
  });

  it("acepta 'decreto 324/988' (3 dígitos >= 900 → 1900s)", async () => {
    const r = await interpretarQuery("decreto 324/988");
    expect(r.numeroDecreto).toBe(324);
    expect(r.anioDecreto).toBe(1988);
  });

  it("acepta 'decreto 324-007' (guión con año recortado)", async () => {
    const r = await interpretarQuery("decreto 324-007");
    expect(r.numeroDecreto).toBe(324);
    expect(r.anioDecreto).toBe(2007);
  });

  it("acepta 'decreto 324/07' (2 dígitos <= año actual → 2000s)", async () => {
    const r = await interpretarQuery("decreto 324/07");
    expect(r.numeroDecreto).toBe(324);
    expect(r.anioDecreto).toBe(2007);
  });

  it("acepta 'decreto 324/88' (2 dígitos > año actual → 1900s)", async () => {
    const r = await interpretarQuery("decreto 324/88");
    expect(r.numeroDecreto).toBe(324);
    expect(r.anioDecreto).toBe(1988);
  });

  it("'decreto 324/1500' (4 dígitos fuera de rango plausible) → numeroDecreto se conserva, anioDecreto null", async () => {
    // normalizarAnioDecreto descarta el año (no el número de decreto) cuando
    // el valor de 4 dígitos cae fuera de [1900, año actual + 1] — nunca es
    // un decreto uruguayo real, pero el identificador de número sigue siendo
    // válido para no contaminar el texto conceptual con basura.
    const r = await interpretarQuery("decreto 324/1500");
    expect(r.numeroDecreto).toBe(324);
    expect(r.anioDecreto).toBeNull();
  });

  it("'decreto 324/007' no genera filtro de fechas ni deja el año como texto residual", async () => {
    const r = await interpretarQuery("decreto 324/007");
    expect(r.fechaDesde).toBeNull();
    expect(r.fechaHasta).toBeNull();
    expect(r.textoConceptual).toBe("");
  });

  it("'decreto 324 del 07' NO extrae año (la forma textual exige 4 dígitos por ambigua)", async () => {
    const r = await interpretarQuery("decreto 324 del 07");
    expect(r.numeroDecreto).toBe(324);
    expect(r.anioDecreto).toBeNull();
  });
});

describe("interpretarQuery — rangos de fecha relativos", () => {
  it("'después de 2020' → desde el año siguiente", async () => {
    const r = await interpretarQuery("teletrabajo después de 2020");
    expect(r.fechaDesde).toBe("2021-01-01");
    expect(r.fechaHasta).toBeNull();
  });

  it("'entre 2018 y 2020' → rango cerrado", async () => {
    const r = await interpretarQuery("normas entre 2018 y 2020");
    expect(r.fechaDesde).toBe("2018-01-01");
    expect(r.fechaHasta).toBe("2020-12-31");
  });

  it("'antes de 1995' → hasta el año anterior", async () => {
    const r = await interpretarQuery("algo antes de 1995");
    expect(r.fechaHasta).toBe("1994-12-31");
  });

  it("'en 2019' → un único año", async () => {
    const r = await interpretarQuery("leyes en 2019");
    expect(r.fechaDesde).toBe("2019-01-01");
    expect(r.fechaHasta).toBe("2019-12-31");
  });

  it("'leyes del 2024' → solo filtro de fecha, sin término conceptual", async () => {
    const r = await interpretarQuery("leyes del 2024");
    expect(r.fechaDesde).toBe("2024-01-01");
    expect(r.fechaHasta).toBe("2024-12-31");
    expect(r.tsquery).toBeNull(); // "leyes" es stopword de dominio
  });
});

describe("interpretarQuery — sinónimos coloquial→jurídico", () => {
  it("expande 'inquilino' con su sinónimo jurídico", async () => {
    const r = await interpretarQuery("inquilino");
    expect(r.sinonimosAplicados).toHaveProperty("inquilino");
    expect(r.sinonimosAplicados.inquilino).toContain("arrendatario");
    expect(r.tsquery).toContain("arrendatario");
    expect(r.tsquery).toContain("|"); // término | sinónimo
  });

  it("arma un AND entre tokens distintos", async () => {
    const r = await interpretarQuery("despido indirecto");
    expect(r.tsquery).toContain("&");
    expect(r.tsqueryOr).toContain("|"); // variante OR para el fallback
  });

  it("no aplica sinónimos cuando hay sintaxis explícita de buscador", async () => {
    const r = await interpretarQuery('"despido indirecto" OR licencia');
    expect(r.usarWebsearch).toBe(true);
    expect(r.tsquery).toBeNull();
    expect(Object.keys(r.sinonimosAplicados)).toHaveLength(0);
  });

  it("setSinonimos reemplaza el diccionario activo (config desde el panel)", async () => {
    setSinonimos({ bici: ["bicicleta"] });
    try {
      const r = await interpretarQuery("bici");
      expect(r.sinonimosAplicados.bici).toContain("bicicleta");
      const r2 = await interpretarQuery("inquilino");
      expect(Object.keys(r2.sinonimosAplicados)).toHaveLength(0);
    } finally {
      setSinonimos(SINONIMOS);
    }
  });

  it("expande 'estafaron' con sus sinónimos jurídicos", async () => {
    const r = await interpretarQuery("me estafaron por internet");
    expect(r.sinonimosAplicados).toHaveProperty("estafaron");
    expect(r.sinonimosAplicados.estafaron).toContain("estafa");
    expect(r.sinonimosAplicados.estafaron).toContain("defraudación");
    expect(r.tsquery).toContain("defraudación");
  });

  it("expande 'seña' a 'arras'", async () => {
    const r = await interpretarQuery("seña");
    expect(r.sinonimosAplicados).toHaveProperty("seña");
    expect(r.sinonimosAplicados.seña).toContain("arras");
    expect(r.tsquery).toContain("arras");
  });

  it("expande 'whatsapp' hacia la frase genérica 'redes sociales'", async () => {
    const r = await interpretarQuery("whatsapp");
    expect(r.sinonimosAplicados).toHaveProperty("whatsapp");
    expect(r.sinonimosAplicados.whatsapp).toContain("redes sociales");
    expect(r.tsquery).toContain("<->"); // sinónimo multi-palabra como frase
  });

  it("matchea 'usucapion' sin tilde vía SINONIMOS_SIN_TILDES", async () => {
    const r = await interpretarQuery("usucapion");
    expect(r.sinonimosAplicados).toHaveProperty("usucapion");
    expect(r.sinonimosAplicados.usucapion).toContain("prescripción adquisitiva");
    expect(r.tsquery).toContain("prescripción");
  });

  it("expande 'mascotas' (plural) con sus sinónimos", async () => {
    const r = await interpretarQuery("mascotas");
    expect(r.sinonimosAplicados).toHaveProperty("mascotas");
    expect(r.sinonimosAplicados.mascotas).toContain("animal");
  });
});

describe("interpretarQuery — corrección de typos (corrector inyectado)", () => {
  it("corrige un token que no existe en el corpus y lo reporta", async () => {
    const corrector: CorrectorTypos = vi.fn(async (tokens: string[]) => {
      expect(tokens).toContain("despdio");
      return { despdio: "despido" };
    });
    const r = await interpretarQuery("despdio", corrector);
    expect(r.correcciones).toEqual({ despdio: "despido" });
    expect(r.tsquery).toContain("despido");
    expect(corrector).toHaveBeenCalledOnce();
  });

  it("no manda a corregir tokens cortos (<4) ni con sinónimo", async () => {
    const corrector: CorrectorTypos = vi.fn(async () => ({}));
    await interpretarQuery("casa", corrector); // 'casa' tiene sinónimo → no es candidato
    const candidatos = (corrector as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] ?? [];
    expect(candidatos).not.toContain("casa");
  });
});

describe("normalizarParaFeedback", () => {
  it("mismos conceptos en distinto orden mapean a la misma clave", () => {
    expect(normalizarParaFeedback("despido indirecto")).toBe(normalizarParaFeedback("indirecto despido"));
  });

  it("quita tildes", () => {
    expect(normalizarParaFeedback("jubilación")).toBe(normalizarParaFeedback("jubilacion"));
  });

  it("deduplica tokens repetidos", () => {
    expect(normalizarParaFeedback("despido despido")).toBe(normalizarParaFeedback("despido"));
  });

  it("ignora filtros de identificador y fecha: query solo numérica → clave vacía", () => {
    expect(normalizarParaFeedback("ley 19.889")).toBe("");
    expect(normalizarParaFeedback("19889")).toBe("");
  });

  it("una query con filtro + texto conceptual conserva solo el texto conceptual", () => {
    expect(normalizarParaFeedback("ley 19.889 despido")).toBe(normalizarParaFeedback("despido"));
  });

  it("stopwords no dejan clave (queda vacía)", () => {
    expect(normalizarParaFeedback("de la el")).toBe("");
  });
});

describe("tieneIdentificador — guarda de PASO 1 (migración de clave en la minería)", () => {
  it.each([
    ["Código Civil (Art 1324)", true], // el caso real que destapó el bug
    ["ley 19889", true],
    ["decreto 242/2019", true],
    ["codigo civil", false],
    ["despido indirecto", false],
  ])("%s → %s", (q, esperado) => {
    expect(tieneIdentificador(q)).toBe(esperado);
  });

  it("documenta la razón de ser del filtro: la misma clave que 'codigo civil'", () => {
    // Sin alias en juego (el caso general del bug, no el atajo de "codigo
    // civil" como alias de fuente_id): "Código Civil (Art 1324)" trae un
    // identificador (el artículo) y por eso tieneIdentificador() lo excluye
    // de la minería — pero su q_normalizada colapsa a la MISMA clave que
    // "codigo civil" (sin identificador), que es justamente la consulta que
    // terminaría recibiendo la sugerencia si no se filtrara en la entrada.
    setAliasLeyes({});
    expect(normalizarParaFeedback("Código Civil (Art 1324)")).toBe(normalizarParaFeedback("codigo civil"));
  });
});

describe("debeAplicarSemantica — mismo criterio que /api/buscar/articulos", () => {
  it("con texto conceptual y semántica operativa → true", () => {
    expect(debeAplicarSemantica("despido & trabajador", true)).toBe(true);
  });

  it("sin texto conceptual (modo 'filtros', ej. solo numero_ley) → false aunque haya semántica operativa", () => {
    expect(debeAplicarSemantica(null, true)).toBe(false);
  });

  it("con texto conceptual pero semántica no operativa (sin pgvector/embeddings) → false", () => {
    expect(debeAplicarSemantica("despido & trabajador", false)).toBe(false);
  });

  it("sin texto y sin semántica operativa → false", () => {
    expect(debeAplicarSemantica(null, false)).toBe(false);
  });

  it("no se apaga por frase entre comillas: el texto sigue siendo texto conceptual", () => {
    expect(debeAplicarSemantica('"frase exacta"', true)).toBe(true);
  });
});

describe("SINONIMOS", () => {
  it("es un diccionario no vacío de arrays de strings", () => {
    expect(Object.keys(SINONIMOS).length).toBeGreaterThan(0);
    for (const v of Object.values(SINONIMOS)) {
      expect(Array.isArray(v)).toBe(true);
      expect(v.every((s) => typeof s === "string")).toBe(true);
    }
  });
});
