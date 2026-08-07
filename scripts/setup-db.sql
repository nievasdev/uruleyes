-- ──────────────────────────────────────────────────────────
-- setup-db.sql
-- Referencia: el código (src/migrations.ts) crea estas tablas
-- automáticamente con CREATE TABLE IF NOT EXISTS al arrancar.
-- Este archivo es solo documentación / para correr a mano si
-- hace falta inspeccionar o recrear el schema manualmente.
-- ──────────────────────────────────────────────────────────

-- Tabla principal: datos crudos del endpoint del Parlamento
CREATE TABLE IF NOT EXISTS raw_parlamento_leyes_promulgadas (
    id              SERIAL PRIMARY KEY,
    fuente_id       TEXT UNIQUE NOT NULL,  -- "parlamento-ley-{N}" para deduplicación
    año_consultado  INT NOT NULL,          -- año del rango con que se pidió
    fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    payload         JSONB NOT NULL         -- el objeto JSON crudo, sin tocar
);

CREATE INDEX IF NOT EXISTS idx_raw_parl_año
    ON raw_parlamento_leyes_promulgadas(año_consultado);

CREATE INDEX IF NOT EXISTS idx_raw_parl_payload
    ON raw_parlamento_leyes_promulgadas USING GIN (payload);

-- Tabla de estado del scraper: para reanudar si se cae
CREATE TABLE IF NOT EXISTS scraper_estado (
    scraper_nombre  TEXT NOT NULL,
    año             INT NOT NULL,
    estado          TEXT NOT NULL,  -- 'pendiente' | 'completado' | 'error'
    filas           INT,
    error_msg       TEXT,
    ultima_corrida  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scraper_nombre, año)
);
