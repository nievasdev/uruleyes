/**
 * buscar-sentencias.ts
 * ──────────────────────────────────────────────────────────
 * Cáscara de /api/buscar/sentencias — cáscara FINA sin núcleo puro
 * aparte. Extraído de `crearHandlerBuscarSentencias` (server.ts) en la
 * Etapa 4 del refactor (ver PLAN-REFACTOR-BACKEND.md §3/§5/§6) — misma
 * lógica, cero cambios de comportamiento.
 *
 * NO se creó un buscar-sentencias-core.ts: a diferencia de leyes/artículos,
 * este handler no tiene una etapa de ranking en memoria que fusionar (RRF,
 * promociones, penalizados) — cada uno de sus tres modos (citas/filtros/FTS
 * and→or) resuelve el orden y el rank ENTERAMENTE en SQL (ORDER BY, o
 * ts_rank * CASE importancia) y las filas vuelven listas para responder.
 * El único armado de SQL no trivial (filtrosSentencias/CAMPOS_SENTENCIA_LISTA)
 * ya vive en server-comun.ts, compartido — no hay lógica pura propia de este
 * handler que justifique una capa nueva (ver PLAN-REFACTOR-BACKEND.md §3:
 * el núcleo se extrae solo donde hay una etapa pura que lo justifique).
 * ──────────────────────────────────────────────────────────
 */

import express from "express";
import { pool } from "../../comun/db";
import { interpretarQuery } from "./interpretar";
import {
  parsePaginacion,
  registrarBusqueda,
  parseQ,
  CAMPOS_SENTENCIA_LISTA,
  filtrosSentencias,
  corregirTypos,
  planificarTsquery,
  metaBusqueda,
} from "../server-comun";

/**
 * Búsqueda de jurisprudencia. Determinista, sobre sentencias.tsv
 * (resumen y descriptores curados en peso A, procedimiento B, texto C):
 *   - pasa por el mismo intérprete de query que las leyes (fechas
 *     relativas, sinónimos coloquial→legal, corrección de typos);
 *   - "ley 19.889" o q numérico puro NO se busca como texto: devuelve
 *     las sentencias que CITAN esa norma (sentencias_citas) — modo='citas';
 *   - texto conceptual: cascada AND→OR igual que /api/buscar/leyes;
 *   - el rank multiplica por la importancia curada de la BJN
 *     (ALTA ×1.15, BAJA ×0.9) — señal editorial, no mágica.
 * Filtros extra por query param: sede, importancia, tipo, y los de
 * fecha que el intérprete saque de la q ("después de 2020"...).
 */
/**
 * Factoría del handler de /api/buscar/sentencias — mismo motivo que
 * crearHandlerBuscarLeyes/crearHandlerBuscarArticulos: `registrarLog`
 * condiciona la única llamada a registrarBusqueda, centralizada en el
 * closure `responder` de más abajo (todos los modos — citas/filtros/and/or —
 * pasan por ahí), sin duplicar la lógica de búsqueda de sentencias.
 */
export function crearHandlerBuscarSentencias(registrarLog: boolean) {
  return async (req: express.Request, res: express.Response) => {
  const q = parseQ(req, res);
  if (q === null) return;
  const { page, pageSize } = parsePaginacion(req.query);

  try {
    const interp = await interpretarQuery(q, corregirTypos);
    const params: unknown[] = [];
    const clausulas = filtrosSentencias(req, res, params);
    if (clausulas === null) return;

    if (interp.fechaDesde) {
      params.push(interp.fechaDesde);
      clausulas.push(`s.fecha_sentencia >= $${params.length}`);
    }
    if (interp.fechaHasta) {
      params.push(interp.fechaHasta);
      clausulas.push(`s.fecha_sentencia <= $${params.length}`);
    }

    const responder = async (
      modo: "and" | "or" | "filtros" | "sin_comillas" | "citas",
      total: number,
      data: unknown[]
    ) => {
      res.json({
        ...(await metaBusqueda(q, interp, modo, false)),
        data,
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      });
      if (registrarLog) registrarBusqueda(req, "sentencias", q, modo, total);
    };

    // ── Identificador de norma → sentencias que la citan ──
    if (interp.numeroLey !== null || (interp.numeroDecreto !== null && interp.anioDecreto !== null)) {
      const esLey = interp.numeroLey !== null;
      params.push(esLey ? interp.numeroLey : interp.numeroDecreto);
      const idxNum = params.length;
      let citaWhere: string;
      if (esLey) {
        citaWhere = `c.tipo_norma IN ('ley', 'decreto_ley') AND c.numero_norma = $${idxNum}`;
      } else {
        params.push(interp.anioDecreto);
        citaWhere = `c.tipo_norma = 'decreto' AND c.numero_norma = $${idxNum} AND c.anio_norma = $${params.length}`;
      }
      const where = ["TRUE", ...clausulas].join(" AND ");
      const total = await pool.query<{ n: string }>(
        `
        SELECT count(DISTINCT s.id) AS n
        FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id
        WHERE ${citaWhere} AND ${where}
        `,
        params
      );
      params.push(pageSize, (page - 1) * pageSize);
      const filas = await pool.query(
        `
        -- DISTINCT ON (s.id) exige que el ORDER BY interno arranque por s.id,
        -- así que el orden real (importancia/fecha) se aplica afuera, en subquery.
        SELECT * FROM (
          SELECT DISTINCT ON (s.id) ${CAMPOS_SENTENCIA_LISTA}, c.articulo AS articulo_citado
          FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id
          WHERE ${citaWhere} AND ${where}
          ORDER BY s.id DESC, c.articulo NULLS LAST
        ) t
        ORDER BY CASE t.importancia WHEN 'ALTA' THEN 0 WHEN 'MEDIA' THEN 1 WHEN 'BAJA' THEN 2 ELSE 3 END,
                 t.fecha_sentencia DESC NULLS LAST
        LIMIT $${params.length - 1} OFFSET $${params.length}
        `,
        params
      );
      responder("citas", parseInt(total.rows[0].n, 10), filas.rows);
      return;
    }

    // ── Texto conceptual → FTS con cascada AND→OR ──
    const plan = planificarTsquery(interp);
    if (!plan.fn || !plan.texto) {
      // Solo filtros (fechas/sede): listado ordenado por fecha.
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
      responder("filtros", parseInt(total.rows[0].n, 10), filas.rows);
      return;
    }

    const ejecutarFts = async (texto: string) => {
      const paramsFts = [...params, texto];
      const idxTsq = paramsFts.length;
      const where = [`s.tsv @@ ${plan.fn}('spanish_unaccent', $${idxTsq})`, ...clausulas].join(" AND ");
      const total = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM sentencias s WHERE ${where}`,
        paramsFts
      );
      const n = parseInt(total.rows[0].n, 10);
      if (n === 0) return { n, filas: [] as unknown[] };
      paramsFts.push(pageSize, (page - 1) * pageSize);
      const filas = await pool.query(
        `
        SELECT ${CAMPOS_SENTENCIA_LISTA},
               ts_rank(s.tsv, ${plan.fn}('spanish_unaccent', $${idxTsq})) *
                 CASE s.importancia WHEN 'ALTA' THEN 1.15 WHEN 'BAJA' THEN 0.9 ELSE 1.0 END AS rank,
               ts_headline('spanish_unaccent', left(coalesce(s.texto, s.resumen, ''), 15000),
                           ${plan.fn}('spanish_unaccent', $${idxTsq}),
                           'MaxFragments=2, MaxWords=25, MinWords=10') AS fragmento
        FROM sentencias s
        WHERE ${where}
        ORDER BY rank DESC, s.fecha_sentencia DESC NULLS LAST
        LIMIT $${paramsFts.length - 1} OFFSET $${paramsFts.length}
        `,
        paramsFts
      );
      return { n, filas: filas.rows };
    };

    let modo: "and" | "or" = "and";
    let resultado = await ejecutarFts(plan.texto);
    if (resultado.n === 0 && plan.textoOr) {
      modo = "or";
      resultado = await ejecutarFts(plan.textoOr);
    }
    responder(modo, resultado.n, resultado.filas);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error buscando sentencias" });
  }
  };
}
