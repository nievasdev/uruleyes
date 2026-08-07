/**
 * sentencias.ts
 * ──────────────────────────────────────────────────────────
 * Endpoints de lectura sobre jurisprudencia (sentencias BJN: SCJ +
 * Tribunales de Apelaciones) que NO son de búsqueda: `GET /api/sentencias`
 * (listado) y `GET /api/sentencias/:fuenteId` (detalle). La búsqueda
 * (`/api/buscar/sentencias`) queda en server.ts por ahora (Etapa 4 del
 * refactor). Mudanza pura desde server.ts (Etapa 2, ver
 * PLAN-REFACTOR-BACKEND.md) — mismo SQL, mismas respuestas, solo cambia de
 * archivo. Molde: admin.ts.
 * ──────────────────────────────────────────────────────────
 */
import express from "express";
import { pool } from "../comun/db";
import {
  parsePaginacion,
  CACHE_LEY_TTL_MS,
  limitarSentencia,
  CAMPOS_SENTENCIA_LISTA,
  filtrosSentencias,
} from "./server-comun";

export const routerSentencias = express.Router();

export interface RespuestaSentencias {
  data: unknown[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/** Columnas de detalle de sentencia: excluye `tsv` (redundante) y sobre todo
 * `embedding` (vector(384), ~7-8 KB de floats serializados, invisible para el
 * cliente) — nunca usar `s.*` acá. */
const CAMPOS_SENTENCIA_DETALLE = `
  s.id, s.fuente_id, s.numero, s.anio, s.sede, s.tipo, s.importancia,
  s.fecha_sentencia, s.iue, s.procedimiento, s.materias, s.firmantes,
  s.redactores, s.descriptores, s.descriptores_texto, s.resumen, s.texto,
  length(s.texto) AS texto_length, s.fecha_normalizacion`;

/** Listado paginado de sentencias normalizadas, más reciente primero. */
routerSentencias.get("/", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  try {
    const params: unknown[] = [];
    const clausulas = filtrosSentencias(req, res, params);
    if (clausulas === null) return;
    if (req.query.anio !== undefined) {
      const anio = parseInt(String(req.query.anio), 10);
      if (!Number.isInteger(anio)) {
        res.status(400).json({ error: "Parámetro anio inválido" });
        return;
      }
      params.push(anio);
      clausulas.push(`s.anio = $${params.length}`);
    }
    const where = clausulas.length > 0 ? `WHERE ${clausulas.join(" AND ")}` : "";

    const total = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM sentencias s ${where}`,
      params
    );
    params.push(pageSize, (page - 1) * pageSize);
    const filas = await pool.query(
      `
      SELECT ${CAMPOS_SENTENCIA_LISTA}
      FROM sentencias s ${where}
      ORDER BY s.fecha_sentencia DESC NULLS LAST, s.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params
    );
    const n = parseInt(total.rows[0].n, 10);
    const respuesta: RespuestaSentencias = { data: filas.rows, page, pageSize, total: n, totalPages: Math.ceil(n / pageSize) };
    res.json(respuesta);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error consultando sentencias" });
  }
});

/** Una sentencia completa (texto incluido) + sus citas normativas. */
routerSentencias.get("/:fuenteId", limitarSentencia, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT ${CAMPOS_SENTENCIA_DETALLE} FROM sentencias s WHERE s.fuente_id = $1`,
      [req.params.fuenteId]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ error: "Sentencia no encontrada" });
      return;
    }
    const sentencia = r.rows[0] as Record<string, unknown>;
    const citas = await pool.query(
      `
      SELECT c.tipo_norma, c.numero_norma, c.anio_norma, c.codigo, c.articulo, c.cita_texto
      FROM sentencias_citas c
      WHERE c.sentencia_id = $1
      ORDER BY c.id
      `,
      [sentencia.id]
    );
    res.set("Cache-Control", `public, max-age=${Math.floor(CACHE_LEY_TTL_MS / 1000)}`);
    res.json({ ...sentencia, citas: citas.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error consultando la sentencia" });
  }
});
