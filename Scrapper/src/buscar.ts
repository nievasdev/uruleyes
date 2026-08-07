/**
 * buscar.ts
 * ──────────────────────────────────────────────────────────
 * Router agregador de los tres endpoints públicos de búsqueda
 * (/api/buscar/leyes, /articulos, /sentencias) — Etapa 4 del refactor
 * (ver PLAN-REFACTOR-BACKEND.md §3/§5/§6). Cada handler vive en su propio
 * módulo (buscar-leyes.ts, buscar-articulos.ts, buscar-sentencias.ts);
 * este archivo solo los monta con `registrarLog=true`.
 *
 * Re-exporta las tres factorías porque el canal interno de diagnóstico
 * (/api/admin/buscar/*, montado en server.ts sobre routerAdmin) usa los
 * MISMOS handlers pero con `registrarLog=false` (no ensucia
 * busquedas_log con tráfico de testing) — server.ts las importa de acá
 * en vez de repetir tres imports sueltos.
 * ──────────────────────────────────────────────────────────
 */

import express from "express";
import { crearHandlerBuscarLeyes } from "./buscar-leyes";
import { crearHandlerBuscarArticulos } from "./buscar-articulos";
import { crearHandlerBuscarSentencias } from "./buscar-sentencias";

export const routerBuscar = express.Router();

routerBuscar.get("/leyes", crearHandlerBuscarLeyes(true));
routerBuscar.get("/articulos", crearHandlerBuscarArticulos(true));
routerBuscar.get("/sentencias", crearHandlerBuscarSentencias(true));

export { crearHandlerBuscarLeyes, crearHandlerBuscarArticulos, crearHandlerBuscarSentencias };
