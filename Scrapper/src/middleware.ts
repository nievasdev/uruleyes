/**
 * middleware.ts
 * ──────────────────────────────────────────────────────────
 * Middleware HTTP transversal del API, SIN dependencias de la base de
 * datos (no importa ./db), para poder testearlo en unidad sin levantar
 * el pool de Postgres. Lo consume server.ts.
 *
 *  - crearLimitador:  back-pressure por cupo de requests en vuelo.
 *  - cacheBusquedaMw: caché de respuestas de búsqueda + coalescing
 *                     (single-flight) de requests idénticas concurrentes.
 * ──────────────────────────────────────────────────────────
 */

import type { Request, Response, NextFunction } from "express";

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
const CACHE_BUSQUEDA_MAX = 1000;
const cacheBusqueda = new Map<string, { hasta: number; valor: unknown }>();
const busquedaEnVuelo = new Map<string, Promise<unknown>>();

export function cacheBusquedaMw(req: Request, res: Response, next: NextFunction) {
  const clave = req.originalUrl;

  const e = cacheBusqueda.get(clave);
  if (e && Date.now() < e.hasta) {
    cacheBusqueda.delete(clave); cacheBusqueda.set(clave, e); // MRU
    res.set("X-Cache", "HIT");
    res.json(e.valor);
    return;
  }

  const enVuelo = busquedaEnVuelo.get(clave);
  if (enVuelo) {
    // Otra request idéntica ya está computando: esperamos su resultado.
    enVuelo.then(
      valor => { res.set("X-Cache", "COALESCED"); res.json(valor); },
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
    } else {
      rechazar(new Error(`status ${res.statusCode}`));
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
