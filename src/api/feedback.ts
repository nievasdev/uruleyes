/**
 * feedback.ts
 * ──────────────────────────────────────────────────────────
 * `POST /api/feedback`: un lawyer PROPONE que una norma es la respuesta
 * correcta para una búsqueda. Mudanza pura desde server.ts (Etapa 2 del
 * refactor, ver PLAN-REFACTOR-BACKEND.md) — mismo SQL, mismas validaciones,
 * misma respuesta, solo cambia de archivo. Molde: admin.ts.
 * ──────────────────────────────────────────────────────────
 */
import express from "express";
import { pool } from "../comun/db";
import { normalizarParaFeedback } from "./buscar/interpretar";
import { embeberConsulta, vectorALiteral, semanticaDisponible } from "../comun/embeddings/pool";
import { createCooldownLimiter } from "../comun/cooldown-limiter";
import { ipReal, hashIp } from "./server-comun";

export const routerFeedback = express.Router();

export interface RespuestaFeedback {
  ok: true;
  votos: number;
  yaVotado?: true;
}

/**
 * Cooldown de voto por IP: como mucho un voto cada VENTANA_FEEDBACK_MS,
 * independientemente de la query o el artículo — evita que un cliente
 * infle feedback_relevancia en ráfaga. Extraído a cooldown-limiter.ts (puro,
 * con reloj inyectable) para poder testearlo en unidad sin timers reales.
 */
const VENTANA_FEEDBACK_MS = 90_000;
const limitadorFeedback = createCooldownLimiter({ windowMs: VENTANA_FEEDBACK_MS });

/**
 * POST /api/feedback { q, fuenteId, articuloId? }: un lawyer PROPONE que una
 * norma (opcionalmente un artículo puntual, granularidad futura) es la
 * respuesta correcta para esa búsqueda. El voto SOLO crea/engorda una
 * propuesta 'pendiente' en feedback_relevancia — nunca boostea el ranking
 * por sí solo; boostea recién cuando un admin la aprueba desde el panel
 * (/api/admin/feedback/:id/aprobar en admin.ts, ver buscarFactoresAprobados
 * en server-comun.ts). Nunca confía en nada calculado del lado cliente (ni
 * q_normalizada ni un eventual embedding): todo se recalcula server-side.
 */
routerFeedback.post("/feedback", async (req, res) => {
  const ipHash = hashIp(ipReal(req));

  const cooldown = limitadorFeedback.tryAcquire(ipHash);
  if (!cooldown.allowed) {
    res.set("Retry-After", String(Math.ceil(cooldown.waitMs / 1000)));
    res.status(429).json({ error: "Esperá un momento antes de votar de nuevo" });
    return;
  }

  const q = typeof req.body?.q === "string" ? req.body.q.trim() : "";
  const fuenteId = typeof req.body?.fuenteId === "string" ? req.body.fuenteId.trim() : "";
  const articuloIdRaw = req.body?.articuloId;
  const tieneArticuloId = articuloIdRaw !== undefined && articuloIdRaw !== null;
  const articuloId = tieneArticuloId ? Number(articuloIdRaw) : null;

  if (!q || q.length > 500) {
    res.status(400).json({ error: "q inválido (no vacío, máximo 500 caracteres)" });
    return;
  }
  if (!fuenteId) {
    res.status(400).json({ error: "fuenteId inválido (no vacío)" });
    return;
  }
  if (tieneArticuloId && (!Number.isInteger(articuloId) || (articuloId as number) <= 0)) {
    res.status(400).json({ error: "articuloId inválido (entero positivo)" });
    return;
  }

  const qNormalizada = normalizarParaFeedback(q);
  if (!qNormalizada) {
    res.status(400).json({
      error: "El feedback no aplica a búsquedas por identificador exacto o sin términos conceptuales",
    });
    return;
  }

  const norma = await pool.query("SELECT 1 FROM leyes WHERE fuente_id = $1", [fuenteId]);
  if (norma.rows.length === 0) {
    res.status(404).json({ error: "No existe esa norma" });
    return;
  }

  if (tieneArticuloId) {
    const articulo = await pool.query(
      "SELECT 1 FROM leyes_articulos WHERE id = $1 AND fuente_id = $2",
      [articuloId, fuenteId]
    );
    if (articulo.rows.length === 0) {
      res.status(400).json({ error: "articuloId no existe o no pertenece a esa norma" });
      return;
    }
  }

  const votoPrevio = await pool.query(
    `INSERT INTO feedback_votos (ip_hash, q_normalizada, fuente_id)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING 1`,
    [ipHash, qNormalizada, fuenteId]
  );
  if (votoPrevio.rows.length === 0) {
    // Ya había votado exactamente esto antes: no suma de nuevo.
    const previo = await pool.query<{ votos: number }>(
      `SELECT votos FROM feedback_relevancia
       WHERE q_normalizada = $1 AND fuente_id = $2 AND COALESCE(articulo_id, 0) = COALESCE($3::int, 0)`,
      [qNormalizada, fuenteId, articuloId]
    );
    res.status(200).json({ ok: true, yaVotado: true, votos: previo.rows[0]?.votos ?? 0 });
    return;
  }

  // Voto nuevo: embedding server-side (nunca confiar en uno del cliente),
  // solo si pgvector está operativo (degradación limpia si no).
  let qEmbedding: number[] | null = null;
  if (await semanticaDisponible()) {
    try {
      qEmbedding = await embeberConsulta(qNormalizada);
    } catch (e) {
      console.warn(`⚠ No se pudo embeber la query de feedback: ${(e as Error).message}`);
    }
  }

  // q solo se guarda en el INSERT inicial (la query tal cual la escribió el
  // primer votante, para leerla en el panel) — el DO UPDATE no la toca. El
  // estado tampoco se toca acá: una propuesta rechazada que recibe más votos
  // sigue rechazada; una aprobada sigue aprobada y su factor de boost crece.
  const resultado = await pool.query<{ votos: number }>(
    qEmbedding
      ? `INSERT INTO feedback_relevancia (fuente_id, articulo_id, q, q_normalizada, votos, q_embedding)
         VALUES ($1, $2, $3, $4, 1, $5::vector)
         ON CONFLICT (q_normalizada, fuente_id, (COALESCE(articulo_id, 0)))
         DO UPDATE SET votos = feedback_relevancia.votos + 1, ultima_vez = now(), q_embedding = $5::vector
         RETURNING votos`
      : `INSERT INTO feedback_relevancia (fuente_id, articulo_id, q, q_normalizada, votos)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (q_normalizada, fuente_id, (COALESCE(articulo_id, 0)))
         DO UPDATE SET votos = feedback_relevancia.votos + 1, ultima_vez = now()
         RETURNING votos`,
    qEmbedding
      ? [fuenteId, articuloId, q, qNormalizada, vectorALiteral(qEmbedding)]
      : [fuenteId, articuloId, q, qNormalizada]
  );

  res.status(201).json({ ok: true, votos: resultado.rows[0].votos });
});
