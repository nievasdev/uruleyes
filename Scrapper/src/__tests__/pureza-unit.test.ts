/**
 * pureza-unit.test.ts
 * ──────────────────────────────────────────────────────────
 * Protege el suite unit (`npm test`, corrido por el CI SIN Postgres) de que
 * algún test o el código que importa vuelva a arrastrar `db.ts`.
 *
 * Incidente que motiva este test: el suite unit se rompió en CI porque
 * `normalizar.test.ts` importaba `normalizar.ts`, que a su vez importaba
 * `db.ts`. `db.ts` corre `dotenv.config()` y tira error si no encuentra
 * DATABASE_URL al cargarse — cosa que pasa siempre en el CI, que corre sin
 * Postgres. Localmente el problema no se notaba porque `Scrapper/.env` sí
 * tiene DATABASE_URL seteada.
 *
 * Regla que se hace cumplir acá: ningún test unitario (`*.test.ts`, salvo
 * los `*.int.test.ts`, que sí pueden y deben tocar la DB) puede importar
 * `db.ts`, ni directamente ni de forma transitiva a través de los módulos
 * que importa. Si un test necesita la base, va como `*.int.test.ts`.
 *
 * Cómo lo verifica: para cada test unitario, sigue recursivamente los
 * imports relativos (`./` o `../`) del archivo y de todo lo que ese archivo
 * importa a su vez, y falla si en algún punto de esa cadena aparece db.ts.
 *
 * Excepción legítima: un test puede importar (transitivamente) un módulo que
 * a su vez importa `db.ts`, siempre que el propio test lo mockee con
 * `vi.mock("../db", ...)` (patrón ya usado en `decretos.test.ts`) — vitest
 * hoistea ese mock y reemplaza el módulo real en TODO el árbol de imports de
 * ese archivo de test durante su corrida, así que `db.ts` nunca se carga de
 * verdad. Por eso el chequeo escanea primero los `vi.mock(...)` del archivo
 * raíz y, si mockean `db.ts`, no lo considera un import real.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

const DIR_TESTS = __dirname;
const DIR_SRC = resolve(DIR_TESTS, "..");
const DB_TS = resolve(DIR_SRC, "db.ts");

// Regex sobre el código fuente para extraer imports relativos, en vez de un
// parser real (AST). Limitación consciente: no entiende `require()` dinámico,
// re-exports raros (`export * from`) con nombres computados, ni imports
// partidos en múltiples líneas de forma atípica. Alcanza para este repo,
// donde los imports son siempre `import ... from "..."` de una sola línea
// (incluidos los `import type ... from "..."`).
const REGEX_IMPORT = /import\s+(?:type\s+)?(?:[\s\S]*?\bfrom\s+)?["']([^"']+)["']/g;

// Regex para detectar `vi.mock("./db", ...)` / `vi.mock("../db", ...)` en el
// archivo raíz del test — ver nota de "excepción legítima" arriba.
const REGEX_VI_MOCK = /vi\.mock\(\s*["']([^"']+)["']/g;

function listarTestsUnit(): string[] {
  return readdirSync(DIR_TESTS)
    .filter((f) => f.endsWith(".test.ts") && !f.endsWith(".int.test.ts"))
    .map((f) => join(DIR_TESTS, f));
}

/** Resuelve un import relativo (sin extensión, como se usan en este repo) a una ruta .ts absoluta. */
function resolverImportRelativo(desdeArchivo: string, especificador: string): string | null {
  if (!especificador.startsWith("./") && !especificador.startsWith("../")) return null;
  const base = resolve(dirname(desdeArchivo), especificador);
  return base.endsWith(".ts") ? base : `${base}.ts`;
}

function extraerImportsRelativos(archivo: string): string[] {
  let contenido: string;
  try {
    contenido = readFileSync(archivo, "utf-8");
  } catch {
    return [];
  }
  const resultado: string[] = [];
  for (const match of contenido.matchAll(REGEX_IMPORT)) {
    const resuelto = resolverImportRelativo(archivo, match[1]);
    if (resuelto) resultado.push(resuelto);
  }
  return resultado;
}

/** Rutas absolutas que el propio archivo raíz mockea con `vi.mock(...)`. */
function extraerModulosMockeados(archivoRaiz: string): Set<string> {
  const contenido = readFileSync(archivoRaiz, "utf-8");
  const mockeados = new Set<string>();
  for (const match of contenido.matchAll(REGEX_VI_MOCK)) {
    const resuelto = resolverImportRelativo(archivoRaiz, match[1]);
    if (resuelto) mockeados.add(resuelto);
  }
  return mockeados;
}

/**
 * Busca db.ts en el grafo de imports que arranca en `archivo`, siguiendo
 * recursivamente y evitando ciclos. Devuelve la cadena culpable
 * (archivo → … → db.ts) o null si no lo encuentra o si el propio archivo
 * raíz lo mockea (ver "excepción legítima" en el JSDoc del archivo).
 */
function buscarCadenaHaciaDb(archivo: string): string[] | null {
  const mockeados = extraerModulosMockeados(archivo);
  if (mockeados.has(DB_TS)) return null;

  const visitados = new Set<string>();

  function recorrer(actual: string, cadena: string[]): string[] | null {
    if (actual === DB_TS) return [...cadena, actual];
    if (visitados.has(actual)) return null;
    visitados.add(actual);

    for (const importado of extraerImportsRelativos(actual)) {
      const resultado = recorrer(importado, [...cadena, actual]);
      if (resultado) return resultado;
    }
    return null;
  }

  const cadenaSinPrimero = recorrer(archivo, []);
  return cadenaSinPrimero;
}

describe("pureza del suite unit (sin db.ts)", () => {
  const tests = listarTestsUnit();

  it("encuentra al menos un test unitario para analizar", () => {
    expect(tests.length).toBeGreaterThan(0);
  });

  for (const archivo of tests) {
    const nombre = archivo.split("/").pop()!;
    it(`${nombre} no importa db.ts, ni directa ni transitivamente`, () => {
      const cadena = buscarCadenaHaciaDb(archivo);
      if (cadena) {
        const cadenaLegible = cadena.map((p) => p.split("/").pop()).join(" → ");
        throw new Error(
          `${nombre} termina importando db.ts: ${cadenaLegible}\n` +
            "El suite unit no puede importar db.ts (ni directa ni transitivamente): " +
            "db.ts exige DATABASE_URL al cargarse y el CI corre sin Postgres, así que " +
            "un import de más rompe el suite unit completo. " +
            "Si este test necesita la base de datos, movelo a un *.int.test.ts.",
        );
      }
      expect(cadena).toBeNull();
    });
  }
});
