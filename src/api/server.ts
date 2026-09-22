/**
 * server.ts
 * ──────────────────────────────────────────────────────────
 * Servidor HTTP (Express) que expone la tabla raw vía API REST
 * paginada, para que el frontend (uruleyes-frontend, repo aparte)
 * pueda consultarla sin acceso directo a PostgreSQL.
 *
 * Pensado para correr como servicio independiente: no comparte
 * proceso ni imports con el scraper (backfill/diario), solo la
 * conexión a la misma base de datos.
 * ──────────────────────────────────────────────────────────
 */

import type http from "node:http";
import express from "express";
import cors from "cors";
import * as dotenv from "dotenv";
import { ejecutarMigraciones } from "../comun/migrations";
import { recargarSinonimosSeguro } from "../comun/sinonimos-db";
import { recargarAliasLeyesSeguro } from "../comun/alias-leyes-db";
import { recargarSugerenciasSeguro } from "../comun/sugerencias-db";
import { interpretarQuery, normalizarParaFeedback } from "./buscar/interpretar";
import { semanticaDisponible, precalentarConsultas, estadoPool } from "../comun/embeddings/pool";
import { crearLimitador, crearRateLimitPorIp, cacheBusquedaMw, crearVerificadorSecretCliente } from "./middleware";
import { routerAdmin } from "./admin";
import { routerEventos } from "./eventos";
import { routerRaw } from "./raw";
import { routerLeyes } from "./leyes";
import { routerSentencias } from "./sentencias";
import { routerFeedback } from "./feedback";
import {
  routerBuscar,
  crearHandlerBuscarLeyes,
  crearHandlerBuscarArticulos,
  crearHandlerBuscarSentencias,
} from "./buscar/router";
import { intEnv, corregirTypos } from "./server-comun";

dotenv.config();

const app = express();

const corsOrigin = process.env.CORS_ORIGIN?.trim();
app.use(
  cors({
    origin: corsOrigin ? corsOrigin.split(",").map(o => o.trim()) : true,
  })
);

// Detrás del Cloudflare Tunnel el request llega vía un proxy local: sin esto,
// req.ip devuelve la IP del proxy (siempre la misma) en vez de la del
// cliente. `trust proxy = 1` confía en el primer hop (el túnel local) y hace
// que Express derive req.ip de X-Forwarded-For. Igual criterio que
// middleware.ts (que además prioriza CF-Connecting-IP, el header que
// Cloudflare siempre agrega).
app.set("trust proxy", 1);

// Secret de cliente (deterrente, no auth de usuarios — ver comentario en
// middleware.ts): va ANTES de los rate limiters y el caché de búsqueda, así
// un request sin secret no consume cupo de in-flight ni llena ninguna caché.
// Se lee process.env.CLIENT_SECRET acá (no una vez al importar el módulo)
// por consistencia con el resto del archivo; off por defecto sin la env var.
app.use(crearVerificadorSecretCliente(process.env.CLIENT_SECRET));

// Solo POST /api/feedback manda body JSON; un límite chico evita que un
// cliente mande payloads gigantes a un endpoint pensado para {q, articuloId}.
app.use(express.json({ limit: "10kb" }));

/**
 * Back-pressure: limita los requests en vuelo de las rutas pesadas
 * (búsqueda). En sobrecarga responde 503 + Retry-After al instante, en
 * vez de encolar todo hasta el timeout y degradar la latencia de todos
 * (ver docs/prueba-carga.md). El cap por env permite ajustarlo a la
 * capacidad real del hardware.
 */
const MAX_INFLIGHT_BUSQUEDA = parseInt(process.env.MAX_INFLIGHT_BUSQUEDA ?? "150", 10);

/**
 * Rate limit por IP en /api/buscar: además de la limitación a nivel de
 * Cloudflare (edge), esta es una segunda capa que no depende de un servicio
 * externo. Una búsqueda real de un usuario no dispara más de un puñado de
 * requests por minuto (autocompletado + resultado), así que el tope es
 * generoso para uso legítimo pero corta un cliente scrapeando en loop.
 */
const MAX_BUSQUEDAS_POR_MINUTO = parseInt(process.env.MAX_BUSQUEDAS_POR_MINUTO ?? "30", 10);

// crearLimitador (back-pressure), crearRateLimitPorIp y cacheBusquedaMw viven
// en ./middleware (sin dependencias de DB) para poder testearlos en unidad.

// Orden en /api/buscar: rate limit por IP (barato, corta abuso antes que nada)
// → caché+coalescing (sirve hits sin gastar cupo) → back-pressure → handler.
// `limitarBusqueda` se guarda en una variable (en vez de crearLimitador(...)
// inline) porque el canal interno /api/admin/buscar/* reusa esta MISMA
// instancia — misma protección de cupo en vuelo para Postgres sin importar
// si la búsqueda viene del público o de un curl de testing (ver más abajo,
// donde se montan las rutas de routerAdmin).
const limitarBusqueda = crearLimitador(MAX_INFLIGHT_BUSQUEDA);
app.use("/api/buscar", crearRateLimitPorIp(MAX_BUSQUEDAS_POR_MINUTO, 60_000));
app.use("/api/buscar", cacheBusquedaMw);
app.use("/api/buscar", limitarBusqueda);

/**
 * `/health` y `POST /api/eventos` (beacon de analítica de navegación):
 * router aparte, ver src/eventos.ts — rutas absolutas, montado sin prefijo.
 */
app.use(routerEventos);

/**
 * Endpoints de administración interna (panel interno, no públicos):
 * lectura + agregados de busquedas_log, protegidos por X-Admin-Key
 * (ver src/admin.ts). Módulo aparte porque este archivo ya es grande.
 */
app.use("/api/admin", routerAdmin);

/**
 * Endpoints de lectura de las tablas raw / normalizada `leyes` / sentencias
 * (no-búsqueda) / feedback: cada uno en su propio router hermano (ver
 * src/raw.ts, src/leyes.ts, src/sentencias.ts, src/feedback.ts). Montados
 * ANTES de las rutas de búsqueda que quedan más abajo en este archivo (no
 * hay solapamiento de paths, así que el orden entre ellos es indiferente).
 */
app.use("/api/raw", routerRaw);
app.use("/api/leyes", routerLeyes);
app.use("/api/sentencias", routerSentencias);
app.use("/api", routerFeedback);

/**
 * Endpoints públicos de búsqueda (/api/buscar/leyes|articulos|sentencias):
 * cada handler vive en su propio módulo (buscar-leyes.ts/buscar-articulos.ts/
 * buscar-sentencias.ts, Etapa 4 del refactor); `routerBuscar` (buscar.ts)
 * solo los monta con registrarLog=true. Se cuelga del mismo prefijo
 * "/api/buscar" que ya tiene el rate limit por IP + caché + back-pressure
 * de arriba (montados por path, no por instancia de router, así que el
 * orden de aplicación no cambia).
 */
app.use("/api/buscar", routerBuscar);

/**
 * Canal interno de búsqueda (/api/admin/buscar/*): MISMA lógica que los
 * endpoints públicos de arriba (crearHandlerBuscarX(false) — no duplica
 * nada), solo que no registra nada en busquedas_log, para que las búsquedas
 * internas de testing/diagnóstico (vía curl o el panel) no contaminen las
 * métricas de uso real. Autenticación (X-Admin-Key) y rate limit por IP ya
 * quedan aplicados por routerAdmin.use(authAdmin)/crearRateLimitPorIp en
 * admin.ts (se registran al importar ese módulo, ANTES de estas rutas).
 * Mismo limitador de concurrencia (in-flight) que /api/buscar: protege a
 * Postgres sin importar quién busca. Sin cacheBusquedaMw ni Cache-Control
 * público: son datos que deben verse siempre frescos (igual que el resto de
 * /api/admin, ver admin.ts) — cachear acá escondería resultados de testing
 * bajo una entrada de caché pensada para tráfico público.
 */
routerAdmin.get("/buscar/leyes", limitarBusqueda, crearHandlerBuscarLeyes(false));
routerAdmin.get("/buscar/articulos", limitarBusqueda, crearHandlerBuscarArticulos(false));
routerAdmin.get("/buscar/sentencias", limitarBusqueda, crearHandlerBuscarSentencias(false));

/**
 * Middleware de error central: cualquier excepción no atrapada en un handler
 * async (p. ej. un error de Postgres o un statement_timeout) cae acá. Express 5
 * reenvía las promesas rechazadas a este handler. Logueamos server-side y
 * respondemos un 500 genérico — nunca filtramos el stack al cliente.
 * Debe ir DESPUÉS de todas las rutas (firma de 4 args = error handler).
 */
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("Error no manejado:", err);
  if (!res.headersSent) res.status(500).json({ error: "Error interno" });
});

/**
 * Devuelve la app Express ya configurada (CORS + rutas + middleware de error)
 * SIN ponerla a escuchar. Desacoplar la configuración del `listen()` permite
 * testear la API de integración con supertest (sin abrir un puerto). La
 * instancia se arma una vez al importar el módulo.
 */
export function crearApp(): express.Express {
  return app;
}

const PORT = intEnv("PORT", 4000);

/**
 * Consultas frecuentes para pre-calentar la caché de embeddings al arrancar:
 * carga el modelo en los workers y deja cacheadas las búsquedas más comunes,
 * para que el primer usuario no pague la carga perezosa (~2 s) ni el miss.
 * Se pasan por interpretarQuery para cachear la MISMA clave (texto conceptual)
 * que usarán los requests reales, y ADEMÁS su clave normalizada: desde que el
 * boost de feedback y el destacado comparan sobre `normalizarParaFeedback(q)`,
 * una búsqueda paga DOS embeddings distintos, y sin precalentar los dos el
 * primer usuario de cada query popular paga el miss del segundo.
 */
const QUERIES_POPULARES = [
  "despido", "despido indirecto", "indemnización por despido", "licencia por maternidad",
  "accidente de trabajo", "horas extras", "aguinaldo", "seguro de paro", "acoso laboral",
  "teletrabajo", "arrendamiento de vivienda", "desalojo", "pensión alimenticia", "divorcio",
  "tenencia de menores", "violencia doméstica", "herencia", "impuesto a la renta", "IVA",
  "defensa del consumidor", "protección de datos personales", "jubilación", "daños y perjuicios",
];

export async function precalentar() {
  try {
    if (!(await semanticaDisponible())) return; // sin pgvector no se usan embeddings
    const conceptuales: string[] = [];
    for (const q of QUERIES_POPULARES) {
      const interp = await interpretarQuery(q, corregirTypos);
      if (interp.textoConceptual) conceptuales.push(interp.textoConceptual);
      const clave = normalizarParaFeedback(q);
      if (clave && clave !== interp.textoConceptual) conceptuales.push(clave);
    }
    await precalentarConsultas(conceptuales);
    if (estadoPool() !== "activo") {
      console.warn(
        `  ✗ Pool de embeddings NO ACTIVO (estado: ${estadoPool()}) — la inferencia de` +
          ` embeddings está corriendo en el proceso principal del API, no en workers.` +
          ` Bajo ráfaga eso carga el event loop y puede degradar la latencia de` +
          ` /api/buscar/*. Es un problema de CONFIGURACIÓN del worker (revisar` +
          ` execArgv en src/embeddings.ts), no una falla puntual — no se va a` +
          ` autorresolver reintentando.`
      );
    }
  } catch (e) {
    console.warn(`  ⚠ Pre-calentamiento omitido: ${(e as Error).message}`);
  }
}

/** Arranca el servidor HTTP. Solo se llama cuando este archivo es el entry point. */
export function iniciarServidor(port = PORT) {
  return app.listen(port, () => {
    console.log(`API escuchando en http://localhost:${port}`);
    precalentar(); // en segundo plano: no bloquea el arranque
  });
}

/**
 * Arranque real del API: migraciones → recarga de diccionarios → listen.
 * Vive acá (y no suelto en el entry point) para poder testearlo en proceso,
 * incluido el camino de error que termina el proceso. El entry point es
 * main.ts, que solo llama a esta función.
 *
 * Las migraciones corren acá porque server.ts (vía main.ts) es el único
 * entry point en el container Docker: a diferencia del scraper (index.ts),
 * nadie más las dispara en ese entorno, así que una DB nueva (prep/prod) se
 * auto-provisiona al arrancar. No corre cuando el módulo se importa desde un
 * test de integración (que corre sus propias migraciones contra la base
 * efímera antes de usar crearApp()) porque nada llama a arrancar() ahí.
 */
export function arrancar(): Promise<http.Server | undefined> {
  return ejecutarMigraciones()
    .then(() => recargarSinonimosSeguro())
    .then(() => recargarAliasLeyesSeguro())
    .then(() => recargarSugerenciasSeguro())
    .then(() => iniciarServidor())
    .catch(e => {
      console.error("Error fatal corriendo migraciones:", e);
      process.exit(1);
      return undefined;
    });
}
