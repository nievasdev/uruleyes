/**
 * Test de INTEGRACIÓN de BUSCAR_PROMOVER_TITULO_EXACTO (server.ts:
 * PROMOVER_TITULO_EXACTO_LEYES, leída una sola vez al importar `../server`
 * como constante de módulo). Cubre la REGLA 1 de /api/buscar/leyes: la
 * promoción por coincidencia EXACTA del título COMPLETO, EXCLUYENDO
 * modificatorias (`tituloPromovible` en `../titulo-matching.ts`, usada
 * dentro de `computarLeyes()` en `../server.ts`).
 *
 * Va en un archivo APARTE de api.perillas.int.test.ts, mismo motivo que
 * api.perillas.peso-leyes.int.test.ts: para comparar los dos valores de
 * BUSCAR_PROMOVER_TITULO_EXACTO (0 y 1) dentro del MISMO proceso hace falta
 * `vi.resetModules()` + reimport dinámico de `../server` entre los dos
 * casos — aislarlo evita interferir con las perillas que sí se fijan una
 * sola vez para todo un archivo compartido.
 *
 * Mismo patrón de seed/mock/migraciones/supertest que
 * api.perillas.peso-leyes.int.test.ts, con una diferencia: acá la rama
 * semántica va APAGADA (`semanticaDisponible` mockeada a `false`). La
 * Regla 1 actúa DESPUÉS de la fusión RRF (reordena `fusionados`, ver
 * comentario de `computarLeyes` en server.ts) y no necesita la rama
 * semántica para nada — con la semántica apagada el test queda FTS puro y
 * determinista, y no se carga el modelo ONNX de embeddings. Por eso no
 * hace falta VECTOR_FIJO ni columnas `embedding` en el seed, pero el mock
 * de `../embeddings` igual expone `embeberConsulta`/`precalentarConsultas`/
 * `vectorALiteral` para que el módulo mockeado quede completo (server.ts
 * los importa igual, aunque no lleguen a usarse en este camino).
 *
 * BUSCAR_PENALIZACION_MODIFICATORIA se deja en su default (1.0 = apagada)
 * a propósito: lo único bajo prueba acá es la PROMOCIÓN por título (Regla
 * 1), no la penalización de modificatorias (otra perilla, otro archivo).
 */
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { pool } from "../comun/db";
import { ejecutarMigraciones } from "../comun/migrations";
import { toVectorLiteral as vectorALiteral } from "../comun/embeddings/embedding-model";
import { limpiarCacheBusqueda } from "../api/middleware";

const HAY_DB = !!process.env.TEST_DATABASE_URL;
const suite = HAY_DB ? describe : describe.skip;

vi.mock("../comun/embeddings/pool", () => ({
  semanticaDisponible: vi.fn(async () => false),
  embeberConsulta: vi.fn(async () => []),
  precalentarConsultas: vi.fn(async () => {}),
  vectorALiteral: (v: number[]) => vectorALiteral(v),
}));

/**
 * Siembra 3 leyes en el rango 79xxx (evita chocar con el rango 70xxx de
 * otros archivos *.int.test.ts). Las tres con acceso='completo',
 * fecha_promulgacion seteada y vigencia NULL (para que no se cuele la
 * penalización por derogada, fuera del alcance de este test).
 */
async function sembrar(): Promise<void> {
  await pool.query(`TRUNCATE leyes, leyes_articulos RESTART IDENTITY CASCADE`);

  // LA CENTRAL: título corto, texto corto (una sola mención del término) —
  // caso real que motivó titulo-matching.ts (ver su JSDoc de cabecera):
  // ley 19210 "LEY DE INCLUSION FINANCIERA".
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-79210', 79210, 'LEY DE INCLUSION FINANCIERA', '2014-04-29',
     'La presente ley regula el sistema de inclusion financiera.', 'completo')`,
  );

  // LA MODIFICATORIA: título con dos segmentos, el segundo repite el título
  // de la central ("LEY DE INCLUSION FINANCIERA") — el caso real de
  // titulo-matching.ts. Texto LARGO que repite varias veces "inclusion
  // financiera" y términos afines: imita la condición real (una
  // modificatoria puede mencionar el término tanto o más que la norma
  // central) para que por ts_rank le GANE a la central en la línea base
  // (perilla en 0) — si el texto fuera corto, la central ganaría por FTS
  // sola y el test de línea base (ver test 1) no probaría nada.
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-79478', 79478,
     'MODIFICACIONES DE LA LEY 79.210. LEY DE INCLUSION FINANCIERA', '2017-01-10',
     'La presente ley modifica el regimen de inclusion financiera establecido por la ley de inclusion financiera. ' ||
     'Se amplian las disposiciones de inclusion financiera para nuevos medios de pago electronico. ' ||
     'La inclusion financiera de la poblacion no bancarizada es el objetivo central de esta reforma sobre inclusion financiera. ' ||
     'Toda referencia a inclusion financiera en la ley 79.210 se entendera modificada conforme a esta ley de inclusion financiera.',
     'completo')`,
  );

  // EL RESTO: matchea la query por texto pero su título NO coincide por
  // segmento con "inclusion financiera" — sirve de control para el test de
  // invariante (conjunto de resultados no cambia, solo el orden).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-79999', 79999, 'NORMAS SOBRE PAGOS ELECTRONICOS EN COMERCIOS', '2019-08-15',
     'Esta ley regula los pagos electronicos en comercios y su relacion con la inclusion financiera del pais.',
     'completo')`,
  );

  // COINCIDE SOLO POR SEGMENTO (ya NO se promueve): el primer segmento del
  // título ("inclusion financiera") coincide con la query, pero el título
  // COMPLETO ("inclusion financiera. pagos electronicos. regulacion") no es
  // igual a la query, así que `tituloPromovible` da false (ver la cabecera
  // de titulo-matching.ts: promover por segmento se probó contra 120 queries
  // reales y se descartó). Texto LARGO que repite "inclusion financiera"
  // varias veces para que por ts_rank le gane a la central (79210, texto
  // corto): sirve para probar que la promoción NO reordena entre sí a los
  // no promovidos (ver el 4º test).
  await pool.query(
    `INSERT INTO leyes (fuente_id, numero_ley, titulo, fecha_promulgacion, texto_completo, acceso)
     VALUES ('parlamento-ley-79600', 79600,
     'INCLUSION FINANCIERA. PAGOS ELECTRONICOS. REGULACION', '2018-05-20',
     'La presente ley regula los medios de pago vinculados a la inclusion financiera. ' ||
     'Se establecen mecanismos de inclusion financiera para comercios y usuarios. ' ||
     'La inclusion financiera de sectores no bancarizados es objeto de esta regulacion de inclusion financiera. ' ||
     'Toda operacion de pago electronico alcanzada por la inclusion financiera debera cumplir esta ley de inclusion financiera.',
     'completo')`,
  );
}

suite("API de integración — perilla BUSCAR_PROMOVER_TITULO_EXACTO", () => {
  afterAll(async () => {
    await pool.end();
  });

  beforeEach(() => limpiarCacheBusqueda());

  beforeAll(async () => {
    await ejecutarMigraciones();
    await sembrar();
  });

  /** Importa `../server` con la perilla fijada por env, en un módulo fresco. */
  async function crearAppConPerilla(valor: string): Promise<Express> {
    vi.resetModules();
    process.env.BUSCAR_PROMOVER_TITULO_EXACTO = valor;
    const { crearApp } = await import("../api/server.js");
    return crearApp();
  }

  const Q = "inclusion financiera";

  it("BUSCAR_PROMOVER_TITULO_EXACTO=0: la modificatoria (79478) queda antes que la central (79210) — línea base del bug", async () => {
    // Este test fija la LÍNEA BASE DEL BUG (sin la Regla 1, gana ts_rank
    // puro) y es imprescindible: si el ranking cambiara y esto dejara de
    // reproducirse, los otros dos tests pasarían trivialmente sin probar
    // nada (la promoción no tendría nada que corregir).
    const app = await crearAppConPerilla("0");
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(r.status).toBe(200);
    const idxCentral = r.body.data.findIndex((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-79210");
    const idxModif = r.body.data.findIndex((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-79478");
    expect(idxCentral).toBeGreaterThanOrEqual(0);
    expect(idxModif).toBeGreaterThanOrEqual(0);
    expect(idxModif).toBeLessThan(idxCentral);
  });

  it("BUSCAR_PROMOVER_TITULO_EXACTO=1: la central (79210) queda primera y por delante de la modificatoria (79478) — el fix", async () => {
    const app = await crearAppConPerilla("1");
    const r = await request(app).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(r.status).toBe(200);
    expect(r.body.data[0].fuente_id).toBe("parlamento-ley-79210");
    const idxCentral = r.body.data.findIndex((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-79210");
    const idxModif = r.body.data.findIndex((l: { fuente_id: string }) => l.fuente_id === "parlamento-ley-79478");
    expect(idxCentral).toBeLessThan(idxModif);
  });

  it("invariante: la promoción reordena, nunca inserta — el conjunto de fuente_id es el mismo con la perilla en 0 o en 1", async () => {
    // Fija por test la invariante que hoy solo vive en un comentario de
    // server.ts (computarLeyes: "Reordena candidatos ya presentes en
    // `fusionados`, nunca inserta ids nuevos").
    const appApagada = await crearAppConPerilla("0");
    const rApagada = await request(appApagada).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(rApagada.status).toBe(200);

    const appPrendida = await crearAppConPerilla("1");
    const rPrendida = await request(appPrendida).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(rPrendida.status).toBe(200);

    const fuentesApagada: string[] = rApagada.body.data.map((l: { fuente_id: string }) => l.fuente_id).sort();
    const fuentesPrendida: string[] = rPrendida.body.data.map((l: { fuente_id: string }) => l.fuente_id).sort();
    expect(fuentesPrendida).toEqual(fuentesApagada);

    // El orden sí difiere (si no difiriera, la Regla 1 no estaría haciendo nada).
    const ordenApagada = rApagada.body.data.map((l: { fuente_id: string }) => l.fuente_id);
    const ordenPrendida = rPrendida.body.data.map((l: { fuente_id: string }) => l.fuente_id);
    expect(ordenPrendida).not.toEqual(ordenApagada);
  });

  it("las normas que sólo coinciden por segmento NO se promueven: conservan su orden relativo", async () => {
    // Fija que la promoción NO reordena entre sí a los no promovidos: la
    // Regla 1 solo puede mover a los promovidos al frente, nunca tocar el
    // orden relativo del resto. 79600 ("INCLUSION FINANCIERA. PAGOS
    // ELECTRONICOS. REGULACION") es justamente uno de los no promovidos —
    // coincide con la query solo por segmento, y esa señal ya NO promueve
    // (ver la cabecera de titulo-matching.ts). Se compara filtrando de cada
    // corrida los ids != 79210 (el único promovido con la perilla en 1): esa
    // sublista tiene que ser IDÉNTICA con la perilla en 0 y en 1.
    const appApagada = await crearAppConPerilla("0");
    const rApagada = await request(appApagada).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(rApagada.status).toBe(200);

    const appPrendida = await crearAppConPerilla("1");
    const rPrendida = await request(appPrendida).get("/api/buscar/leyes?q=" + encodeURIComponent(Q));
    expect(rPrendida.status).toBe(200);

    const noPromovidos = (body: { data: { fuente_id: string }[] }): string[] =>
      body.data.map(l => l.fuente_id).filter(id => id !== "parlamento-ley-79210");

    expect(noPromovidos(rPrendida.body)).toEqual(noPromovidos(rApagada.body));

    // Y aparte, con la perilla en 1, la central (79210) va primera.
    expect(rPrendida.body.data[0].fuente_id).toBe("parlamento-ley-79210");
  });
});
