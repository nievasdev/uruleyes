/**
 * Guardia contra el bug de 2026-08-05: `docker-compose.yml` inyecta al
 * contenedor del API SOLO las variables que su bloque `environment:` lista
 * una por una (el `--env-file` del deploy alimenta la sustitución `${...}`
 * dentro del compose, pero no inyecta nada más al proceso). Si `server.ts`
 * empieza a leer una variable nueva y nadie la agrega al compose, en
 * producción esa variable queda en su default en silencio — sin error, sin
 * warning — porque el proceso ni siquiera la ve.
 *
 * Este test parsea ambos archivos de texto (sin ejecutar ninguno) y falla
 * si `server.ts` lee alguna variable que `docker-compose.yml` no expone.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const SERVER_TS = join(__dirname, "../server.ts");
const DOCKER_COMPOSE = join(__dirname, "../../docker-compose.yml");

/**
 * Variables que server.ts SÍ podría leer pero que están exceptuadas a
 * propósito de exponerse en el compose del API. Cada entrada necesita una
 * razón concreta — si algo termina acá "porque si no el test no pasa", es
 * la señal de que el compose (no la allowlist) es lo que hay que arreglar.
 *
 * Vacía hoy: las 16 variables que server.ts lee (perillas de ranking,
 * límites de carga, FEEDBACK_SALT, PORT, CORS_ORIGIN, CLIENT_SECRET) están
 * todas expuestas en docker-compose.yml.
 */
const ALLOWLIST: string[] = [];

function extraerVariablesLeidas(codigo: string): Set<string> {
  const variables = new Set<string>();
  // process.env.NOMBRE
  for (const m of codigo.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
    variables.add(m[1]);
  }
  // intEnv("NOMBRE", ...) / floatEnv("NOMBRE", ...)
  for (const m of codigo.matchAll(/(?:intEnv|floatEnv)\(\s*"([A-Z][A-Z0-9_]*)"/g)) {
    variables.add(m[1]);
  }
  return variables;
}

function extraerVariablesExpuestas(compose: string): Set<string> {
  const variables = new Set<string>();
  // Bloque `environment:` del service api: líneas "  NOMBRE: ${...}"
  const bloque = compose.match(/environment:\n([\s\S]*?)\n {4}\S/);
  const texto = bloque ? bloque[1] : compose;
  for (const m of texto.matchAll(/^\s*([A-Z][A-Z0-9_]*):\s*\$\{/gm)) {
    variables.add(m[1]);
  }
  return variables;
}

describe("env vars leídas por server.ts vs expuestas en docker-compose.yml", () => {
  it("toda variable que server.ts lee está expuesta en el compose (o en la allowlist)", () => {
    const codigoServer = readFileSync(SERVER_TS, "utf-8");
    const codigoCompose = readFileSync(DOCKER_COMPOSE, "utf-8");

    const leidas = extraerVariablesLeidas(codigoServer);
    const expuestas = extraerVariablesExpuestas(codigoCompose);

    const faltantes = [...leidas]
      .filter((v) => !expuestas.has(v) && !ALLOWLIST.includes(v))
      .sort();

    expect(
      faltantes,
      faltantes.length > 0
        ? `Falta(n) exponer en Scrapper/docker-compose.yml (bloque "environment:" del ` +
          `service "api") la(s) variable(s): ${faltantes.join(", ")}. ` +
          `src/server.ts las lee, pero el compose solo pasa al contenedor las ` +
          `variables que lista explícitamente (el --env-file del deploy solo ` +
          `alimenta la sustitución \${...} dentro del compose, no inyecta nada más). ` +
          `Sin este cambio, en producción esa variable queda en su valor por defecto ` +
          `EN SILENCIO — sin error ni warning. Agregala como \`NOMBRE: \${NOMBRE:-}\` ` +
          `(patrón opcional ya usado en el archivo) o, si es intencional que no llegue ` +
          `al contenedor del API, documentá el motivo y sumala a ALLOWLIST en este test.`
        : undefined,
    ).toEqual([]);
  });
});
