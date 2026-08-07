/**
 * leyes.ts
 * ──────────────────────────────────────────────────────────
 * Endpoints de lectura sobre la tabla normalizada `leyes`: `/api/leyes*`.
 * Mudanza pura desde server.ts (Etapa 2 del refactor, ver
 * PLAN-REFACTOR-BACKEND.md) — mismo SQL, mismas respuestas, solo cambia de
 * archivo. Molde: admin.ts.
 * ──────────────────────────────────────────────────────────
 */
import express from "express";
import { pool } from "../comun/db";
import { crearLimitador } from "./middleware";
import {
  parsePaginacion,
  CACHE_LEY_TTL_MS,
  servirLeyCacheada,
  leyCacheSet,
  limitarSentencia,
  CAMPOS_SENTENCIA_LISTA,
} from "./server-comun";

export const routerLeyes = express.Router();

/**
 * Back-pressure para el detalle de ley (`/api/leyes/:id`): es la otra ruta
 * de alto volumen del frontend y la única que, sin tope, inundaba el pool de
 * Postgres bajo sobrecarga (ver docs/prueba-carga.md). Funciona out-of-the-box
 * con un default razonable; `MAX_INFLIGHT_LEY` solo si se quiere afinar.
 */
const MAX_INFLIGHT_LEY = parseInt(process.env.MAX_INFLIGHT_LEY ?? "200", 10);
const limitarLey = crearLimitador(MAX_INFLIGHT_LEY);

interface RespuestaPaginadaLeyes<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

interface FilaLeyResumen {
  id: number;
  fuente_id: string;
  numero_ley: number | null;
  tipo_norma: string;
  anio_norma: number | null;
  titulo: string;
  resumen: string | null;
  temas: string[] | null;
  fecha_promulgacion: string | null;
  fecha_publicacion: string | null;
  firmantes: string | null;
  acceso: string;
  vigencia: string | null;
  derogada_por: string | null;
  fecha_normalizacion: string | null;
  texto_length: number;
}

export type RespuestaLeyes = RespuestaPaginadaLeyes<FilaLeyResumen>;

interface RespuestaLeyDetalle {
  id: number;
  fuente_id: string;
  numero_ley: number | null;
  tipo_norma: string;
  anio_norma: number | null;
  titulo: string;
  resumen: string | null;
  temas: string[] | null;
  fecha_promulgacion: string | null;
  fecha_publicacion: string | null;
  firmantes: string | null;
  acceso: string;
  vigencia: string | null;
  derogada_por: string | null;
  texto_completo: string | null;
  fecha_normalizacion: string | null;
  articulos: unknown[];
}

export interface RespuestaSentenciasDeNorma {
  fuenteId: string;
  total: number;
  data: unknown[];
}

/**
 * Lista paginada de la tabla normalizada `leyes`, SIN texto_completo
 * (se pide por fuente_id). Más reciente primero.
 */
routerLeyes.get("/", async (req, res) => {
  const { page, pageSize } = parsePaginacion(req.query);
  const offset = (page - 1) * pageSize;

  const [filasRes, totalRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, numero_ley, tipo_norma, anio_norma, titulo, resumen, temas,
              fecha_promulgacion, fecha_publicacion, firmantes, acceso, vigencia,
              derogada_por, fecha_normalizacion,
              length(texto_completo) AS texto_length
       FROM leyes
       ORDER BY numero_ley DESC NULLS LAST
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query(`SELECT count(*)::int AS total FROM leyes`),
  ]);

  const total = totalRes.rows[0].total as number;

  const respuesta: RespuestaLeyes = {
    data: filasRes.rows,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
  res.json(respuesta);
});

/**
 * Una ley completa: metadata + texto_completo + sus artículos.
 * 404 si no existe en la tabla normalizada.
 */
routerLeyes.get("/:fuenteId", servirLeyCacheada, limitarLey, async (req, res) => {
  const fuenteId = String(req.params.fuenteId);
  const [leyRes, artsRes] = await Promise.all([
    pool.query(
      `SELECT id, fuente_id, numero_ley, tipo_norma, anio_norma, titulo, resumen, temas,
              fecha_promulgacion, fecha_publicacion, firmantes, acceso, vigencia,
              derogada_por, texto_completo, fecha_normalizacion
       FROM leyes WHERE fuente_id = $1`,
      [fuenteId]
    ),
    pool.query(
      `SELECT ordinal, numero, texto, notas, origen_texto, derogado_por
       FROM leyes_articulos WHERE fuente_id = $1 ORDER BY ordinal`,
      [fuenteId]
    ),
  ]);

  if (leyRes.rows.length === 0) {
    res.status(404).json({ error: "No existe esa ley en la tabla normalizada" });
    return;
  }

  const cuerpo: RespuestaLeyDetalle = { ...leyRes.rows[0], articulos: artsRes.rows };
  leyCacheSet(fuenteId, cuerpo);
  res.set("Cache-Control", `public, max-age=${Math.floor(CACHE_LEY_TTL_MS / 1000)}`);
  res.set("X-Cache", "MISS");
  res.json(cuerpo);
});

/**
 * Jurisprudencia que cita una norma dada (para la ficha de la ley en el
 * frontend): resuelve la norma por fuente_id y junta las citas por
 * (tipo, número[, año]). El orden por importancia curada y fecha se aplica
 * en el SQL, ANTES de recortar a 50 — así una norma muy citada no pierde
 * las sentencias ALTA en favor del orden arbitrario de scraping.
 */
routerLeyes.get("/:fuenteId/sentencias", limitarSentencia, async (req, res) => {
  try {
    const norma = await pool.query<{ numero_ley: number; tipo_norma: string; anio_norma: number | null }>(
      `SELECT numero_ley, tipo_norma, anio_norma FROM leyes WHERE fuente_id = $1`,
      [req.params.fuenteId]
    );
    if (norma.rows.length === 0) {
      res.status(404).json({ error: "Norma no encontrada" });
      return;
    }
    const { numero_ley, tipo_norma, anio_norma } = norma.rows[0];

    let citaWhere: string;
    const params: unknown[] = [numero_ley];
    if (tipo_norma === "decreto" && anio_norma !== null) {
      params.push(anio_norma);
      citaWhere = `c.tipo_norma = 'decreto' AND c.numero_norma = $1 AND c.anio_norma = $2`;
    } else {
      citaWhere = `c.tipo_norma IN ('ley', 'decreto_ley') AND c.numero_norma = $1`;
    }

    const filas = await pool.query(
      `
      SELECT * FROM (
        SELECT DISTINCT ON (s.id) ${CAMPOS_SENTENCIA_LISTA}, c.articulo AS articulo_citado
        FROM sentencias s JOIN sentencias_citas c ON c.sentencia_id = s.id
        WHERE ${citaWhere}
        ORDER BY s.id DESC, c.articulo NULLS LAST
      ) t
      ORDER BY CASE t.importancia WHEN 'ALTA' THEN 0 WHEN 'MEDIA' THEN 1 WHEN 'BAJA' THEN 2 ELSE 3 END,
               t.fecha_sentencia DESC NULLS LAST
      LIMIT 50
      `,
      params
    );
    const respuesta: RespuestaSentenciasDeNorma = {
      fuenteId: String(req.params.fuenteId),
      total: filas.rows.length,
      data: filas.rows,
    };
    res.json(respuesta);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error consultando jurisprudencia de la norma" });
  }
});
