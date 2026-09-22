/**
 * middleware.ts
 * ──────────────────────────────────────────────────────────
 * Middleware HTTP transversal del API, SIN dependencias de la base de
 * datos (no importa ./db), para poder testearlo en unidad sin levantar
 * el pool de Postgres. Lo consume server.ts.
 *
 *  - crearLimitador:              back-pressure por cupo de requests en vuelo.
 *  - crearRateLimitPorIp:         tope de requests por IP en una ventana de tiempo.
 *  - cacheBusquedaMw:             caché de respuestas de búsqueda + coalescing
 *                                 (single-flight) de requests idénticas concurrentes.
 *  - crearVerificadorSecretCliente: header compartido con el frontend, ver más abajo.
 * ──────────────────────────────────────────────────────────
 */

import type { Request, Response, NextFunction } from "express";
import * as crypto from "node:crypto";

/**
 * Back-pressure: limita los requests en vuelo de las rutas pesadas
 * (búsqueda, detalle de ley). En sobrecarga responde 503 + Retry-After al
 * instante, en vez de encolar todo hasta el timeout y degradar la latencia
 * de todos (ver docs/prueba-carga.md). El cap se ajusta a la capacidad real
 * del hardware desde server.ts (por env).
 */
export function crearLimitador(max: number) {
  let enVuelo = 0;
  return (_req: Request, res: Response, next: NextFunction) => {
    if (enVuelo >= max) {
      res.set("Retry-After", "1");
      res.status(503).json({ error: "Servidor saturado, reintentá en un momento" });
      return;
    }
    enVuelo++;
    let liberado = false;
    const liberar = () => { if (!liberado) { liberado = true; enVuelo--; } };
    res.on("finish", liberar);
    res.on("close", liberar);
    next();
  };
}

/**
 * Rate limit por IP (ventana fija): tope de requests por origen en el tiempo,
 * segunda capa además del rate limiting a nivel de Cloudflare — corre incluso
 * si el túnel/proxy cambia, y da control fino por endpoint dentro del propio
 * código. Identifica la IP real por `CF-Connecting-IP` (header que Cloudflare
 * siempre agrega, incluso detrás del Tunnel) con fallback a `req.ip` para
 * correr local sin pasar por Cloudflare.
 */
// IPs distintas antes de barrer entradas vencidas. No se importa intEnv de
// server-comun.ts acá para evitar un ciclo (server-comun.ts ya importa
// crearLimitador de este archivo) — mismo patrón directo que CACHE_LEY_TTL_MS.
const LIMPIEZA_CADA = parseInt(process.env.RATE_LIMIT_LIMPIEZA_CADA ?? "5000", 10);

export function crearRateLimitPorIp(maxPorVentana: number, ventanaMs: number) {
  const contadores = new Map<string, { cuenta: number; reinicioEn: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = (req.headers["cf-connecting-ip"] as string | undefined) ?? req.ip ?? "desconocida";
    const ahora = Date.now();
    let entrada = contadores.get(ip);
    if (!entrada || ahora >= entrada.reinicioEn) {
      entrada = { cuenta: 0, reinicioEn: ahora + ventanaMs };
      contadores.set(ip, entrada);
      // Barrido perezoso: evita que IPs que no vuelven queden para siempre en memoria.
      if (contadores.size > LIMPIEZA_CADA) {
        for (const [k, v] of contadores) {
          if (ahora >= v.reinicioEn) contadores.delete(k);
        }
      }
    }
    entrada.cuenta++;
    if (entrada.cuenta > maxPorVentana) {
      res.set("Retry-After", String(Math.ceil((entrada.reinicioEn - ahora) / 1000)));
      res.status(429).json({ error: "Demasiadas solicitudes, reintentá en un momento" });
      return;
    }
    next();
  };
}

/**
 * Caché de respuestas de búsqueda + coalescing (single-flight a nivel
 * request). Resuelve la "cola con caché fría" de la rama semántica:
 *  - misma query repetida → se sirve de caché (incluye FTS + pgvector + RRF,
 *    no solo el embedding), TTL corto porque el corpus cambia a diario;
 *  - N requests idénticas concurrentes (thundering herd) → comparten UN solo
 *    cómputo en vez de correr N veces la query pgvector.
 * Va ANTES del back-pressure: un hit/coalesced no consume cupo de in-flight.
 * Clave = URL completa (path + querystring). Solo cachea respuestas 200.
 */
const CACHE_BUSQUEDA_TTL_MS = parseInt(process.env.CACHE_BUSQUEDA_TTL_MS ?? "60000", 10);
const CACHE_BUSQUEDA_MAX = parseInt(process.env.CACHE_BUSQUEDA_MAX ?? "1000", 10);

// Cache-Control para que cachés HTTP externos (Cloudflare edge, navegador)
// guarden las respuestas de búsqueda además del cache en memoria de acá.
// max-age = navegador (corto); s-maxage = CDN/Cloudflare (el plan free tiene
// mínimo 2h de edge TTL, así que 7200 es el piso útil). El corpus cambia a
// diario, se puede purgar el cache de CF tras la ingesta si hace falta.
const CACHE_BUSQUEDA_MAXAGE_S = parseInt(process.env.CACHE_BUSQUEDA_MAXAGE_S ?? "60", 10);
const CACHE_BUSQUEDA_SMAXAGE_S = parseInt(process.env.CACHE_BUSQUEDA_SMAXAGE_S ?? "7200", 10);
const CACHE_CONTROL_BUSQUEDA = `public, max-age=${CACHE_BUSQUEDA_MAXAGE_S}, s-maxage=${CACHE_BUSQUEDA_SMAXAGE_S}`;
const cacheBusqueda = new Map<string, { hasta: number; valor: unknown }>();
const busquedaEnVuelo = new Map<string, Promise<unknown>>();

export function cacheBusquedaMw(req: Request, res: Response, next: NextFunction) {
  const clave = req.originalUrl;

  const e = cacheBusqueda.get(clave);
  if (e && Date.now() < e.hasta) {
    cacheBusqueda.delete(clave); cacheBusqueda.set(clave, e); // MRU
    res.set("Cache-Control", CACHE_CONTROL_BUSQUEDA);
    res.set("X-Cache", "HIT");
    res.json(e.valor);
    return;
  }

  const enVuelo = busquedaEnVuelo.get(clave);
  if (enVuelo) {
    // Otra request idéntica ya está computando: esperamos su resultado.
    enVuelo.then(
      valor => { res.set("Cache-Control", CACHE_CONTROL_BUSQUEDA); res.set("X-Cache", "COALESCED"); res.json(valor); },
      () => next() // si la original falló, computamos por las nuestras
    );
    return;
  }

  // Somos la primera: interceptamos res.json para publicar el resultado.
  let resolver!: (v: unknown) => void;
  let rechazar!: (e: Error) => void;
  const p = new Promise<unknown>((rs, rj) => { resolver = rs; rechazar = rj; });
  busquedaEnVuelo.set(clave, p);
  p.catch(() => {}); // evita unhandledRejection si nadie está esperando

  const jsonOriginal = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.statusCode === 200) {
      cacheBusqueda.set(clave, { hasta: Date.now() + CACHE_BUSQUEDA_TTL_MS, valor: body });
      if (cacheBusqueda.size > CACHE_BUSQUEDA_MAX) {
        cacheBusqueda.delete(cacheBusqueda.keys().next().value as string);
      }
      resolver(body);
      res.set("Cache-Control", CACHE_CONTROL_BUSQUEDA);
    } else {
      rechazar(new Error(`status ${res.statusCode}`));
      // Nunca dejamos que un CDN cachee un error (400/503/…).
      res.set("Cache-Control", "no-store");
    }
    busquedaEnVuelo.delete(clave);
    res.set("X-Cache", "MISS");
    return jsonOriginal(body);
  };
  res.on("close", () => {
    if (busquedaEnVuelo.get(clave) === p) { busquedaEnVuelo.delete(clave); rechazar(new Error("cerrado")); }
  });
  next();
}

/**
 * Vacía el cache de búsquedas (y el registro de requests en vuelo). Existe
 * para los tests de integración: `cacheBusquedaMw` cachea por URL completa
 * durante CACHE_BUSQUEDA_TTL_MS (60s), así que un test que siembra datos
 * nuevos y repite una URL de búsqueda ya pedida por un test anterior recibe
 * la respuesta vieja (pasó en api.semantica.int.test.ts). No se usa en
 * producción.
 */
export function limpiarCacheBusqueda(): void {
  cacheBusqueda.clear();
  busquedaEnVuelo.clear();
}

/**
 * "Secret de cliente": header (`X-Client-Secret`) que el frontend (la SPA de
 * uruleyes-frontend, en Vercel) manda en CADA request y acá se compara contra
 * `CLIENT_SECRET`. NO es autenticación de usuarios ni seguridad dura — es un
 * DETERRENTE: el secret viaja embebido en el bundle de una Single Page App,
 * así que cualquiera con devtools puede extraerlo e imitar el header. Lo que
 * sí corta es el uso trivial/automatizado de la API pública por fuera del
 * frontend (scraping casual, bots pegándole directo al endpoint). No
 * reemplaza el rate limiting ni el resto de las defensas — es una capa más.
 *
 * Off por defecto: sin `CLIENT_SECRET` seteada (o vacía tras trim), el
 * middleware es un no-op (deja pasar todo), igual que hoy sin esta feature.
 * Así el orden de deploy backend/frontend no importa — el backend puede salir
 * primero sin romper el frontend viejo (que todavía no manda el header), y
 * recién cuando el frontend en Vercel también tenga el secret configurado
 * (`VITE_API_CLIENT_SECRET`) se activa la verificación en el backend.
 *
 * Excepciones (pasan sin chequear el header):
 *  - `OPTIONS`: preflight de CORS. El paquete `cors` ya lo responde antes de
 *    llegar acá, pero se guarda la excepción igual por las dudas.
 *  - `/health`: healthcheck de Docker/monitoreo, no lo llama el frontend.
 *  - `/api/admin/*`: panel interno, usa su propia auth (`X-Admin-Key`, ver
 *    admin.ts) — no tiene sentido pedirle el secret de la SPA pública.
 *
 * Mismo patrón de comparación en tiempo constante que `authAdmin` en
 * admin.ts: `crypto.timingSafeEqual` exige buffers del MISMO largo (si no,
 * tira una excepción), así que un largo distinto es 401 directo sin llamarla.
 */
export function crearVerificadorSecretCliente(secret: string | undefined) {
  const claveEsperada = secret?.trim();
  if (!claveEsperada) {
    return (_req: Request, _res: Response, next: NextFunction) => next();
  }
  const bufEsperado = Buffer.from(claveEsperada);
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === "OPTIONS" || req.path === "/health" || req.path.startsWith("/api/admin")) {
      next();
      return;
    }
    const claveRecibida = String(req.header("X-Client-Secret") ?? "");
    const bufRecibido = Buffer.from(claveRecibida);
    if (bufEsperado.length !== bufRecibido.length || !crypto.timingSafeEqual(bufEsperado, bufRecibido)) {
      res.set("Cache-Control", "no-store"); // que ningún CDN cachee el 401
      res.status(401).json({ error: "No autorizado" });
      return;
    }
    next();
  };
}
