/**
 * raw.ts
 * ──────────────────────────────────────────────────────────
 * Endpoints de lectura sobre las tablas RAW (payload tal cual scrapeado,
 * sin normalizar): `/api/raw/*`. Mudanza pura desde server.ts (Etapa 2 del
 * refactor, ver PLAN-REFACTOR-BACKEND.md) — mismo SQL, mismas respuestas,
 * solo cambia de archivo. Molde: admin.ts.
 * ──────────────────────────────────────────────────────────
 */
import express from "express";
import { pool } from "../comun/db";
import { parsePaginacion } from "./server-comun";

export const routerRaw = express.Router();

/** Envelope de paginación común a los tres endpoints de este router. */
interface RespuestaPaginadaRaw<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

interface FilaParlamentoLeyPromulgada {
  id: number;
  fuente_id: string;
  año_consultado: number;
  fecha_scraping: string;
  payload: unknown;
}

interface FilaImpoTextoLeyResumen {
  id: number;
  fuente_id: string;
  url: string;
  estado: string;
  error_msg: string | null;
  fecha_scraping: string;
  html_length: number;
}

interface FilaImpoTextoLeyCompleta {
  id: number;
  fuente_id: string;
  url: string;
  estado: string;
  html: string;
  error_msg: string | null;
  fecha_scraping: string;
}

export type RespuestaRawParlamentoLeyesPromulgadas = RespuestaPaginadaRaw<FilaParlamentoLeyPromulgada>;
export type RespuestaRawImpoTextosLeyes = RespuestaPaginadaRaw<FilaImpoTextoLeyResumen>;

/**
 * Lista paginada de raw_parlamento_leyes_promulgadas, ordenada
 * por año descendente y luego por id descendente (más reciente
 * primero). No transforma el payload: lo devuelve tal cual.
 */
routerRaw.get("/parlamento-leyes-promulgadas", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, año_consultado, fecha_scraping, payload
       FROM raw_parlamento_leyes_promulgadas
       ORDER BY año_consultado DESC, id DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM raw_parlamento_leyes_promulgadas`),
  ]);

  const total = totalRes.rows[0].total as number;

  const respuesta: RespuestaRawParlamentoLeyesPromulgadas = {
    data: filasRes.rows,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
  res.json(respuesta);
});

/**
 * Lista paginada de raw_impo_textos_leyes SIN el campo html
 * (puede pesar decenas de KB por fila): devuelve metadata y el
 * largo del html. El texto completo se pide por fuente_id.
 */
routerRaw.get("/impo-textos-leyes", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, url, estado, error_msg, fecha_scraping,
              length(html) AS html_length
       FROM raw_impo_textos_leyes
       ORDER BY id DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM raw_impo_textos_leyes`),
  ]);

  const total = totalRes.rows[0].total as number;

  const respuesta: RespuestaRawImpoTextosLeyes = {
    data: filasRes.rows,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
  res.json(respuesta);
});

/**
 * Texto completo (HTML crudo de IMPO) de una ley, por fuente_id
 * (ej. parlamento-ley-20460). 404 si no fue scrapeado todavía.
 */
routerRaw.get("/impo-textos-leyes/:fuenteId", async (req, res) => {
  const filaRes = await pool.query<FilaImpoTextoLeyCompleta>(
    `SELECT id, fuente_id, url, estado, html, error_msg, fecha_scraping
     FROM raw_impo_textos_leyes
     WHERE fuente_id = $1`,
    [req.params.fuenteId]
  );

  if (filaRes.rows.length === 0) {
    res.status(404).json({ error: "No hay texto scrapeado para ese fuente_id" });
    return;
  }

  res.json(filaRes.rows[0]);
});
