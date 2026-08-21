/**
 * migrations.ts
 * ──────────────────────────────────────────────────────────
 * Crea las tablas necesarias si no existen. Idempotente:
 * se ejecuta al arrancar cualquier modo del scraper.
 * ──────────────────────────────────────────────────────────
 */

import { pool } from "./db";

/**
 * Extensión unaccent + configuración FTS 'spanish_unaccent'
 * (unaccent antes del stemmer español): "publicacion" machea
 * "publicación". Va antes de las tablas porque las columnas
 * tsv generadas la referencian. El segundo DO reconstruye las
 * columnas tsv viejas que quedaron creadas con 'spanish'.
 */
const SQL_FTS_CONFIG = `
  CREATE EXTENSION IF NOT EXISTS unaccent;
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;

  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'spanish_unaccent') THEN
      CREATE TEXT SEARCH CONFIGURATION spanish_unaccent (COPY = spanish);
      ALTER TEXT SEARCH CONFIGURATION spanish_unaccent
        ALTER MAPPING FOR hword, hword_part, word
        WITH unaccent, spanish_stem;
    END IF;
  END
  $$;

  DO $$
  BEGIN
    -- Reconstruir el tsv de leyes si quedó con 'spanish' (pre-unaccent)
    -- o si todavía no incluye el resumen en lenguaje claro (peso B).
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'leyes' AND column_name = 'tsv'
                 AND (generation_expression NOT LIKE '%spanish_unaccent%'
                      OR generation_expression NOT LIKE '%resumen%')) THEN
      ALTER TABLE leyes DROP COLUMN tsv;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'leyes_articulos' AND column_name = 'tsv'
                 AND generation_expression NOT LIKE '%spanish_unaccent%') THEN
      ALTER TABLE leyes_articulos DROP COLUMN tsv;
    END IF;
  END
  $$;
`;

/**
 * Autocuración de feedback_relevancia/feedback_votos: esta feature nunca
 * llegó a producción (rama feat/feedback-y-log-busquedas, sin merge), así
 * que no hay datos reales que preservar al pasar del modelo auto-aplicado
 * (agregado por articulo_id) al moderado (agregado por fuente_id + estado).
 * Si la tabla existe pero le falta la columna fuente_id (esquema viejo), se
 * DROPea y se recrea abajo con CREATE TABLE IF NOT EXISTS — mismo patrón
 * autocurativo que el de los tsv viejos más arriba. Debe correr ANTES de
 * SQL_TABLAS para que el IF NOT EXISTS de ahí vuelva a crearlas.
 */
const SQL_FEEDBACK_AUTOCURA = `
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'feedback_relevancia')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name = 'feedback_relevancia' AND column_name = 'fuente_id') THEN
      DROP TABLE feedback_relevancia CASCADE;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'feedback_votos')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name = 'feedback_votos' AND column_name = 'fuente_id') THEN
      DROP TABLE feedback_votos CASCADE;
    END IF;
  END
  $$;
`;

/**
 * Autocuración de alias_leyes: la tabla en prod ya existe con los alias de la
 * LUC (numero_ley NOT NULL, sin columna fuente_id) — a diferencia de
 * SQL_FEEDBACK_AUTOCURA de arriba, acá SÍ hay datos reales que preservar, así
 * que en vez de DROPear se relaja la NOT NULL y se agrega la columna nueva.
 * Un CHECK constraint no soporta ADD CONSTRAINT IF NOT EXISTS en Postgres, así
 * que se chequea contra pg_constraint antes de agregarlo (mismo patrón de
 * "chequear antes de actuar" que el resto de este archivo). Debe correr ANTES
 * de SQL_TABLAS: si la tabla no existe todavía, el IF EXISTS de acá es un
 * no-op y CREATE TABLE IF NOT EXISTS de abajo la crea directo con el esquema
 * final (numero_ley/fuente_id nullable + CHECK).
 */
const SQL_ALIAS_LEYES_AUTOCURA = `
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'alias_leyes') THEN
      ALTER TABLE alias_leyes ALTER COLUMN numero_ley DROP NOT NULL;
      ALTER TABLE alias_leyes ADD COLUMN IF NOT EXISTS fuente_id TEXT;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'alias_leyes_un_solo_destino') THEN
        ALTER TABLE alias_leyes ADD CONSTRAINT alias_leyes_un_solo_destino
          CHECK (num_nonnulls(numero_ley, fuente_id) = 1);
      END IF;
    END IF;
  END
  $$;
`;

/**
 * Autocuración de eventos_navegacion (feature "Informe" del frontend): la
 * tabla ya existe en PRODUCCIÓN con datos reales, así que el CREATE TABLE IF
 * NOT EXISTS de SQL_TABLAS no alcanza para sumar 'informe' a los CHECK de
 * tipo/endpoint — hay que ALTERarlos. Postgres nombró las constraints solas
 * al crear la tabla (`eventos_navegacion_<columna>_check`), así que se
 * DROPean por ese nombre (IF EXISTS: no-op en un entorno nuevo, donde
 * SQL_TABLAS ya las crea con la lista final de una) y se recrean con el
 * CHECK ampliado. Seguro y rápido: las filas existentes ya cumplen el CHECK
 * nuevo (mismo tipo/endpoint de antes, más una opción) por lo que el escaneo
 * de validación de Postgres no puede fallar. Debe correr ANTES de SQL_TABLAS,
 * mismo orden que el resto de las autocuras de este archivo.
 */
const SQL_EVENTOS_NAVEGACION_AUTOCURA = `
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'eventos_navegacion') THEN
      ALTER TABLE eventos_navegacion DROP CONSTRAINT IF EXISTS eventos_navegacion_tipo_check;
      ALTER TABLE eventos_navegacion ADD CONSTRAINT eventos_navegacion_tipo_check
        CHECK (tipo IN ('click', 'dwell', 'informe'));
      ALTER TABLE eventos_navegacion DROP CONSTRAINT IF EXISTS eventos_navegacion_endpoint_check;
      ALTER TABLE eventos_navegacion ADD CONSTRAINT eventos_navegacion_endpoint_check
        CHECK (endpoint IN ('leyes', 'articulos', 'informe'));
    END IF;
  END
  $$;
`;

const SQL_TABLAS = `
  CREATE TABLE IF NOT EXISTS raw_parlamento_leyes_promulgadas (
      id              SERIAL PRIMARY KEY,
      fuente_id       TEXT UNIQUE NOT NULL,
      año_consultado  INT NOT NULL,
      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      payload         JSONB NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_raw_parl_año
      ON raw_parlamento_leyes_promulgadas(año_consultado);

  CREATE INDEX IF NOT EXISTS idx_raw_parl_payload
      ON raw_parlamento_leyes_promulgadas USING GIN (payload);

  CREATE TABLE IF NOT EXISTS raw_impo_textos_leyes (
      id              SERIAL PRIMARY KEY,
      fuente_id       TEXT UNIQUE NOT NULL,
      url             TEXT NOT NULL,
      estado          TEXT NOT NULL,
      html            TEXT,
      error_msg       TEXT,
      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_raw_impo_estado
      ON raw_impo_textos_leyes(estado);

  -- Constitución (1967, texto vigente con actualizaciones): documento único
  -- de IMPO, sin listado ni numeración que enumerar (a diferencia de leyes/
  -- decretos). fuente_id fijo 'impo-constitucion-1967'. Misma filosofía que
  -- las demás raw: HTML crudo (ISO-8859-1 -> UTF-8), upsert idempotente.
  CREATE TABLE IF NOT EXISTS raw_impo_constitucion (
      id              SERIAL PRIMARY KEY,
      fuente_id       TEXT UNIQUE NOT NULL,
      url             TEXT NOT NULL,
      estado          TEXT NOT NULL,
      html            TEXT,
      error_msg       TEXT,
      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS raw_impo_decretos (
      id              SERIAL PRIMARY KEY,
      fuente_id       TEXT UNIQUE NOT NULL,
      numero          INT NOT NULL,
      anio            INT NOT NULL,
      url             TEXT NOT NULL,
      estado          TEXT NOT NULL,
      html            TEXT,
      error_msg       TEXT,
      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_raw_decretos_estado
      ON raw_impo_decretos(estado);
  CREATE INDEX IF NOT EXISTS idx_raw_decretos_anio
      ON raw_impo_decretos(anio);

  -- Jurisprudencia cruda de la BJN (sentencias-bjn.ts): ficha HTML completa
  -- de hojaInsumo2.seam tal cual (metadata curada + texto de la sentencia).
  -- periodo = año*100+mes de la partición mensual que la bajó (ver
  -- scraper_estado con scraper_nombre='sentencias-bjn'). numero/sede/tipo/
  -- fecha_sentencia se copian de la grilla para poder reanudar y auditar
  -- sin parsear html; la normalización real va a la tabla sentencias.
  CREATE TABLE IF NOT EXISTS raw_bjn_sentencias (
      id              SERIAL PRIMARY KEY,
      fuente_id       TEXT UNIQUE NOT NULL,
      numero          TEXT NOT NULL,
      sede            TEXT NOT NULL,
      tipo            TEXT,
      fecha_sentencia DATE,
      periodo         INT,
      estado          TEXT NOT NULL,
      html            TEXT,
      error_msg       TEXT,
      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_raw_bjn_estado
      ON raw_bjn_sentencias(estado);
  CREATE INDEX IF NOT EXISTS idx_raw_bjn_periodo
      ON raw_bjn_sentencias(periodo);

  -- Jurisprudencia normalizada (normalizar-sentencias.ts, desde
  -- raw_bjn_sentencias). Tabla SEPARADA de leyes: otra fuente, otro ciclo
  -- de vida, otra granularidad de resultado. resumen/descriptores vienen
  -- CURADOS por el Depto. de Jurisprudencia del PJ (no hay LLM acá).
  -- descriptores_texto es la copia plana para el tsv (array_to_string no
  -- es IMMUTABLE — mismo patrón que leyes.temas_texto).
  CREATE TABLE IF NOT EXISTS sentencias (
      id                  SERIAL PRIMARY KEY,
      fuente_id           TEXT UNIQUE NOT NULL,
      numero              TEXT NOT NULL,
      anio                INT,
      sede                TEXT NOT NULL,
      tipo                TEXT,
      importancia         TEXT,
      fecha_sentencia     DATE,
      iue                 TEXT,
      procedimiento       TEXT,
      materias            TEXT[] NOT NULL DEFAULT '{}',
      firmantes           TEXT[] NOT NULL DEFAULT '{}',
      redactores          TEXT[] NOT NULL DEFAULT '{}',
      descriptores        TEXT[] NOT NULL DEFAULT '{}',
      descriptores_texto  TEXT,
      resumen             TEXT,
      texto               TEXT,
      fecha_normalizacion TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tsv tsvector GENERATED ALWAYS AS (
          setweight(to_tsvector('spanish_unaccent', coalesce(resumen, '')), 'A') ||
          setweight(to_tsvector('spanish_unaccent', coalesce(descriptores_texto, '')), 'A') ||
          setweight(to_tsvector('spanish_unaccent', coalesce(procedimiento, '')), 'B') ||
          setweight(to_tsvector('spanish_unaccent', coalesce(texto, '')), 'C')
      ) STORED
  );

  CREATE INDEX IF NOT EXISTS idx_sentencias_tsv ON sentencias USING GIN (tsv);
  CREATE INDEX IF NOT EXISTS idx_sentencias_fecha ON sentencias(fecha_sentencia);
  CREATE INDEX IF NOT EXISTS idx_sentencias_sede ON sentencias(sede);
  CREATE INDEX IF NOT EXISTS idx_sentencias_importancia ON sentencias(importancia);

  -- Citas normativas extraídas del texto de cada sentencia ("ley 19.889",
  -- "decreto 324/007", "art. 1595 del Código Civil"): el puente
  -- jurisprudencia ↔ legislación. numero_norma es NULL para normas sin
  -- número (códigos, constitución); articulo solo si la cita lo adjunta.
  CREATE TABLE IF NOT EXISTS sentencias_citas (
      id            SERIAL PRIMARY KEY,
      sentencia_id  INT NOT NULL REFERENCES sentencias(id) ON DELETE CASCADE,
      tipo_norma    TEXT NOT NULL,
      numero_norma  INT,
      anio_norma    INT,
      codigo        TEXT,
      articulo      TEXT,
      cita_texto    TEXT
  );

  -- La unicidad se garantiza en el normalizador (delete+insert por
  -- sentencia, citas deduplicadas en memoria): un UNIQUE con columnas
  -- NULLables no deduplica en Postgres (NULL != NULL).
  CREATE INDEX IF NOT EXISTS idx_sentencias_citas_norma
      ON sentencias_citas(tipo_norma, numero_norma);
  CREATE INDEX IF NOT EXISTS idx_sentencias_citas_sentencia
      ON sentencias_citas(sentencia_id);

  -- Chunks de texto de cada sentencia (embeddings-sentencias.ts): a
  -- diferencia de los articulos de ley, las sentencias son documentos
  -- largos (2k-30k chars) que no entran en la ventana del modelo de
  -- embeddings, asi que se parten con partirEnChunks (chunking.ts) y se
  -- embebe cada chunk por separado. ordinal = posicion del chunk dentro
  -- de la sentencia (0-based). Se regeneran con delete+insert por
  -- sentencia cuando el texto cambia (ver embeddings-sentencias.ts).
  CREATE TABLE IF NOT EXISTS sentencias_chunks (
      id              SERIAL PRIMARY KEY,
      sentencia_id    INT NOT NULL REFERENCES sentencias(id) ON DELETE CASCADE,
      ordinal         INT NOT NULL,
      texto           TEXT NOT NULL,
      fecha_calculo   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (sentencia_id, ordinal)
  );

  CREATE INDEX IF NOT EXISTS idx_sentencias_chunks_sentencia
      ON sentencias_chunks(sentencia_id);

  -- Bookkeeping del barrido número→año de leyes pre-1985 (leyes-historicas.ts).
  -- estado: 'completado' (html guardado) | 'no_existe' (no se halló en la ventana).
  -- Las 'completado' también se puentean a raw_parlamento_leyes_promulgadas +
  -- raw_impo_textos_leyes para que --normalizar las procese sin cambios.
  CREATE TABLE IF NOT EXISTS raw_impo_leyes_historicas (
      id              SERIAL PRIMARY KEY,
      fuente_id       TEXT UNIQUE NOT NULL,
      numero          INT NOT NULL,
      anio            INT NOT NULL,
      url             TEXT NOT NULL,
      estado          TEXT NOT NULL,
      html            TEXT,
      error_msg       TEXT,
      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_leyes_hist_numero
      ON raw_impo_leyes_historicas(numero);
  CREATE INDEX IF NOT EXISTS idx_raw_leyes_hist_estado
      ON raw_impo_leyes_historicas(estado);

  CREATE TABLE IF NOT EXISTS leyes (
      id                  SERIAL PRIMARY KEY,
      fuente_id           TEXT UNIQUE NOT NULL,
      numero_ley          INT,
      titulo              TEXT,
      fecha_promulgacion  DATE,
      fecha_publicacion   DATE,
      firmantes           TEXT,
      texto_completo      TEXT,
      acceso              TEXT NOT NULL,
      fecha_normalizacion TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  -- Resumen en lenguaje claro + temas (rama del derecho, lista
  -- controlada), generados por Gemini en la ingesta (--resumenes).
  -- temas_texto es la versión plana de temas (array_to_string no es
  -- inmutable, así que no se puede usar el array directo en el tsv
  -- GENERATED); lo rellena el job junto con temas.
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS resumen TEXT;
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS temas TEXT[];
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS temas_texto TEXT;
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS fecha_resumen TIMESTAMPTZ;

  -- Decretos del Poder Ejecutivo (puenteados desde raw_impo_decretos):
  -- mismo esquema que las leyes, pero numero_ley no es un identificador
  -- global (la numeración de decretos reinicia cada año) y la URL de
  -- IMPO usa /bases/decretos/ en vez de /bases/leyes/. anio_norma guarda
  -- el año de esa numeración para reconstruir la URL.
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS tipo_norma TEXT NOT NULL DEFAULT 'ley';
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS anio_norma INT;

  CREATE INDEX IF NOT EXISTS idx_leyes_tipo_norma ON leyes(tipo_norma);

  -- Vigencia a nivel de norma, extraída en la normalización del aviso
  -- "Derogada/o por:" que IMPO pone en el encabezado de la ficha.
  -- vigencia: 'vigente' | 'derogada'. derogada_por guarda la referencia
  -- textual ("Decreto Ley Nº 10.174 de 23/06/1942 artículo 6").
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS vigencia TEXT NOT NULL DEFAULT 'vigente';
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS derogada_por TEXT;

  -- tsv: título (A) + resumen en lenguaje claro y temas (B, alto
  -- valor para queries coloquiales y "about-ness") + texto (C).
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS tsv tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('spanish_unaccent', coalesce(titulo, '')), 'A') ||
      setweight(to_tsvector('spanish_unaccent', coalesce(resumen, '')), 'B') ||
      setweight(to_tsvector('spanish_unaccent', coalesce(temas_texto, '')), 'B') ||
      setweight(to_tsvector('spanish_unaccent', coalesce(texto_completo, '')), 'C')
  ) STORED;

  CREATE INDEX IF NOT EXISTS idx_leyes_tsv ON leyes USING GIN (tsv);
  CREATE INDEX IF NOT EXISTS idx_leyes_numero ON leyes(numero_ley);

  CREATE TABLE IF NOT EXISTS leyes_articulos (
      id         SERIAL PRIMARY KEY,
      fuente_id  TEXT NOT NULL REFERENCES leyes(fuente_id) ON DELETE CASCADE,
      ordinal    INT NOT NULL,
      numero     TEXT NOT NULL,
      texto      TEXT NOT NULL,
      notas      TEXT,
      UNIQUE (fuente_id, ordinal)
  );

  ALTER TABLE leyes_articulos ADD COLUMN IF NOT EXISTS tsv tsvector GENERATED ALWAYS AS (
      to_tsvector('spanish_unaccent', coalesce(texto, ''))
  ) STORED;

  CREATE INDEX IF NOT EXISTS idx_leyes_articulos_tsv ON leyes_articulos USING GIN (tsv);
  CREATE INDEX IF NOT EXISTS idx_leyes_articulos_fuente ON leyes_articulos(fuente_id);

  -- Textos originales de IMPO (leyes-originales, decretos-originales, etc.):
  -- documentos completos bajados aparte para rellenar artículos derogados/
  -- sustituidos, que en el texto "actualizado" solo traen "(*)" como
  -- cuerpo. Clave: path del documento (sin el /N final de artículo), tal
  -- cual viene en el href de la nota "TEXTO ORIGINAL" — nunca se
  -- reconstruye desde el número. Mismo patrón que raw_impo_textos_leyes.
  CREATE TABLE IF NOT EXISTS raw_impo_textos_originales (
      id              SERIAL PRIMARY KEY,
      path            TEXT UNIQUE NOT NULL,
      url             TEXT NOT NULL,
      estado          TEXT NOT NULL CHECK (estado IN ('completado', 'error')),
      html            TEXT,
      error_msg       TEXT,
      fecha_scraping  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_raw_impo_originales_estado
      ON raw_impo_textos_originales(estado);

  -- Marca si el texto de un artículo vino del HTML "actualizado" (default)
  -- o fue rellenado desde el documento original (artículo derogado/
  -- sustituido que en el actualizado solo trae "(*)"). Ver normalizar.ts.
  ALTER TABLE leyes_articulos ADD COLUMN IF NOT EXISTS origen_texto TEXT
      NOT NULL DEFAULT 'actualizado'
      CHECK (origen_texto IN ('actualizado', 'original'));

  -- Cita de la norma que IMPO declaró que derogó ESTE artículo puntual
  -- (ver extraerDerogacion en normalizar-core.ts), NULL cuando IMPO no
  -- declara derogación. OJO: NULL no implica vigencia — la vigencia la
  -- decide el profesional, no esta columna (ver decisión "solo derogación
  -- expresa"). Distinto de leyes.derogada_por, que es a nivel de NORMA
  -- completa: acá se captura la derogación TOTAL de un artículo puntual
  -- dentro de una norma que puede seguir vigente en el resto de su
  -- articulado (ej. Ley Orgánica Militar, con casi todo su articulado
  -- derogado artículo por artículo).
  ALTER TABLE leyes_articulos ADD COLUMN IF NOT EXISTS derogado_por TEXT;

  CREATE TABLE IF NOT EXISTS busqueda_vocabulario (
      palabra TEXT PRIMARY KEY
  );

  CREATE INDEX IF NOT EXISTS idx_vocab_trgm
      ON busqueda_vocabulario USING GIN (palabra gin_trgm_ops);

  CREATE TABLE IF NOT EXISTS scraper_estado (
      scraper_nombre  TEXT NOT NULL,
      año             INT NOT NULL,
      estado          TEXT NOT NULL,
      filas           INT,
      error_msg       TEXT,
      ultima_corrida  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (scraper_nombre, año)
  );

  -- Log de búsquedas (fire-and-forget desde server.ts, ver docs/decisiones-busqueda.md):
  -- una fila por request a /api/buscar/*, sin bloquear la respuesta al cliente.
  -- ip_hash: sha256(ip real + FEEDBACK_SALT), NUNCA la IP cruda. q_normalizada
  -- reusa el mismo pipeline que el boost de feedback (normalizarParaFeedback en
  -- busqueda.ts) para poder cruzar ambas tablas por esa columna a futuro.
  CREATE TABLE IF NOT EXISTS busquedas_log (
      id              BIGSERIAL PRIMARY KEY,
      ts              TIMESTAMPTZ NOT NULL DEFAULT now(),
      ip_hash         TEXT NOT NULL,
      q               TEXT NOT NULL,
      q_normalizada   TEXT NOT NULL,
      endpoint        TEXT NOT NULL,
      modo            TEXT,
      total           INT
  );

  CREATE INDEX IF NOT EXISTS idx_busquedas_log_ts ON busquedas_log (ts);

  -- Eventos de navegación post-búsqueda (POST /api/eventos, fire-and-forget):
  -- 'click' al entrar a una norma DESDE resultados de búsqueda; 'dwell' al
  -- salir, con el tiempo VISIBLE acumulado (Page Visibility API en el
  -- frontend, cap 30 min server-side); 'informe' al copiar el informe armado
  -- por el abogado, una fila POR NORMA incluida (endpoint 'informe', q es la
  -- pregunta escrita y puede venir vacía — copiar sin pregunta es válido; sin
  -- articulo_id/posicion/dwell_ms, la granularidad útil ahí es la norma, no
  -- el artículo ni el clic). Eventos independientes, sin correlación por id:
  -- se cruzan estadísticamente por (q_normalizada, fuente_id) en los
  -- agregados del panel. ip_hash: mismo sha256(ip + FEEDBACK_SALT) que
  -- busquedas_log, NUNCA la IP cruda. Sin FK a leyes: es un log, no datos
  -- maestros — filas huérfanas no matchean en los JOINs.
  CREATE TABLE IF NOT EXISTS eventos_navegacion (
      id              BIGSERIAL PRIMARY KEY,
      ts              TIMESTAMPTZ NOT NULL DEFAULT now(),
      ip_hash         TEXT NOT NULL,
      tipo            TEXT NOT NULL CHECK (tipo IN ('click', 'dwell', 'informe')),
      q               TEXT NOT NULL,
      q_normalizada   TEXT NOT NULL,
      endpoint        TEXT NOT NULL CHECK (endpoint IN ('leyes', 'articulos', 'informe')),
      fuente_id       TEXT NOT NULL,
      articulo_id     INT,
      posicion        INT,
      dwell_ms        INT
  );

  CREATE INDEX IF NOT EXISTS idx_eventos_navegacion_ts ON eventos_navegacion (ts);
  CREATE INDEX IF NOT EXISTS idx_eventos_navegacion_fuente ON eventos_navegacion (fuente_id);

  -- Feedback de relevancia (POST /api/feedback): un lawyer propone que una
  -- NORMA (fuente_id) es la respuesta correcta para una query; articulo_id
  -- es opcional (granularidad futura, no usada aún para boostear). MODERADO:
  -- el voto solo crea/engorda una propuesta 'pendiente' — únicamente boostea
  -- el ranking si un admin la pasa a 'aprobada' (ver /api/admin/feedback en
  -- admin.ts y buscarFactoresAprobados en server.ts). q guarda la query tal
  -- cual la escribió el primer votante (para leerla en el panel); q_normalizada
  -- es la clave de agregación real. Unicidad vía índice único con COALESCE
  -- (no UNIQUE de tabla: necesita la expresión) porque articulo_id es NULLABLE
  -- y NULL nunca es igual a NULL en una UNIQUE constraint normal.
  CREATE TABLE IF NOT EXISTS feedback_relevancia (
      id              BIGSERIAL PRIMARY KEY,
      fuente_id       TEXT NOT NULL REFERENCES leyes(fuente_id) ON DELETE CASCADE,
      articulo_id     INT REFERENCES leyes_articulos(id) ON DELETE CASCADE,
      q               TEXT NOT NULL,
      q_normalizada   TEXT NOT NULL,
      estado          TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'aprobada', 'rechazada')),
      votos           INT NOT NULL DEFAULT 1,
      primera_vez     TIMESTAMPTZ NOT NULL DEFAULT now(),
      ultima_vez      TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_relevancia_clave
      ON feedback_relevancia (q_normalizada, fuente_id, (COALESCE(articulo_id, 0)));

  CREATE INDEX IF NOT EXISTS idx_feedback_relevancia_estado ON feedback_relevancia(estado);

  -- Diccionario de sinónimos coloquial→jurídico editable desde el panel
  -- interno (/api/admin/sinonimos). Se siembra desde el mapa hardcodeado de
  -- busqueda.ts la primera vez que el server lo carga vacío (sinonimos-db.ts);
  -- desde entonces la tabla es la fuente de verdad en query-time. Solo la usa
  -- el server (búsqueda) — el pipeline del scraper no la toca.
  CREATE TABLE IF NOT EXISTS sinonimos (
      termino     TEXT PRIMARY KEY,
      sinonimos   TEXT[] NOT NULL,
      actualizado TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- Diccionario de alias de leyes (apodo→numero_ley O apodo→fuente_id) editable
  -- desde el panel interno (/api/admin/alias). Se siembra desde el mapa
  -- hardcodeado ALIAS_LEYES de migrations.ts la primera vez que el server lo
  -- carga vacío (alias-leyes-db.ts); desde entonces la tabla es la fuente de
  -- verdad en query-time. Solo la usa el server (búsqueda, aplicarAliasLeyes)
  -- — el pipeline del scraper no la toca. Un alias apunta a UNA de las dos
  -- columnas: numero_ley (reescribe la query como "ley N", camino de match
  -- exacto) o fuente_id (promueve esa norma al primer puesto del ORDER BY —
  -- pensado para los códigos, que no tienen numero_ley por no ser tipo 'ley').
  -- El CHECK exige exactamente una de las dos no nula.
  CREATE TABLE IF NOT EXISTS alias_leyes (
      termino     TEXT PRIMARY KEY,
      numero_ley  INTEGER,
      fuente_id   TEXT,
      actualizado TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT alias_leyes_un_solo_destino CHECK (num_nonnulls(numero_ley, fuente_id) = 1)
  );

  -- Sugerencias de reformulación de query ("probá con: …"), editables desde el
  -- panel interno (/api/admin/sugerencias). A diferencia de sinonimos y
  -- alias_leyes NO tiene semilla hardcodeada: se puebla desde el log de
  -- búsquedas con --sugerencias (minería de pares reales) y --sugerencias-llm.
  --
  -- La clave es q_normalizada (normalizarParaFeedback de busqueda.ts), la misma
  -- que usan busquedas_log, eventos_navegacion y feedback_relevancia — así una
  -- sugerencia es insensible al orden de las palabras y se puede cruzar con las
  -- otras tres tablas. Nunca hay fila con q_normalizada = '' (una query que es
  -- solo un identificador no se sugiere jamás — principio 3 de
  -- docs/decisiones-busqueda.md).
  --
  -- estado: TODA candidata nace 'pendiente' y solo un humano (o Claude vía la
  -- skill revisar-sugerencias) la pasa a 'aprobada'. Solo las aprobadas llegan
  -- a query-time. 'rechazada' es una lápida deliberada: la minería no vuelve a
  -- proponer lo mismo en la próxima corrida, así que la baja se hace cambiando
  -- el estado y NUNCA borrando la fila.
  --
  -- evidencia (jsonb): por qué se propuso — señal que la disparó, personas
  -- distintas, totales de la query mala y de la sugerida. Es lo que se le
  -- muestra al moderador; sin esto no hay forma de decidir sin adivinar.
  --
  -- OJO con la columna personas: significa cosas DISTINTAS según el origen,
  -- y de ahí sale la mitad de la confusión posible al moderar.
  --   · origen='par_real': personas que hicieron ESA reformulación. Es
  --     evidencia A FAVOR de la sugerencia.
  --   · origen='llm': personas que hicieron la consulta fallida. Es evidencia
  --     de que el PROBLEMA existe, y no dice absolutamente nada sobre si la
  --     reescritura que propuso el modelo es buena.
  --   · origen='manual': sin significado (queda en su default).
  CREATE TABLE IF NOT EXISTS sugerencias_query (
      id              BIGSERIAL PRIMARY KEY,
      q_normalizada   TEXT NOT NULL UNIQUE,
      q_ejemplo       TEXT NOT NULL,
      sugerencia      TEXT NOT NULL,
      origen          TEXT NOT NULL CHECK (origen IN ('par_real', 'llm', 'manual')),
      estado          TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'aprobada', 'rechazada')),
      personas        INT NOT NULL DEFAULT 1,
      evidencia       JSONB,
      primera_vez     TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado     TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- El único acceso de query-time es "dame las aprobadas" (una vez por arranque
  -- y por mutación admin, no por búsqueda), y el del panel es por estado.
  CREATE INDEX IF NOT EXISTS idx_sugerencias_query_estado ON sugerencias_query(estado);

  -- Norma DESTACADA para una consulta: la respuesta curada a mano que va al
  -- primer puesto y que el frontend muestra aparte de la lista. Es la única
  -- palanca de moderación que fija una posición en vez de empujar un score
  -- (feedback_relevancia boostea, alias_leyes promueve un apodo exacto).
  --
  -- Existe porque hay consultas donde NINGUNA reformulación salva el ranking:
  -- la norma central no repite el término en el título (peso A) y queda
  -- sepultada por cientos de normas sectoriales que sí lo repiten. El caso
  -- que la originó: "recibo de sueldo" → decreto 278/2017 (Planilla de
  -- Trabajo Unificada, art. 19), enterrado bajo los Consejos de Salarios.
  --
  -- El disparo NO es solo por clave exacta: q_embedding permite que una
  -- paráfrasis ("no me entregan recibos") caiga en el mismo destacado por
  -- similitud coseno (>= UMBRAL_SIM_DESTACADO, ver destacados-db.ts). Sin
  -- eso el mecanismo heredaría el defecto de sugerencias_query, que solo
  -- cubre el conjunto EXACTO de tokens conceptuales.
  --
  -- activo (no un estado de 3 valores como sugerencias_query): acá no hay
  -- flujo de propuestas: toda fila la carga un humano desde el panel, así
  -- que solo hace falta poder apagarla sin perder la curación.
  CREATE TABLE IF NOT EXISTS destacados (
      id              BIGSERIAL PRIMARY KEY,
      q_normalizada   TEXT NOT NULL UNIQUE,
      q_ejemplo       TEXT NOT NULL,
      fuente_id       TEXT NOT NULL REFERENCES leyes(fuente_id) ON DELETE CASCADE,
      nota            TEXT,
      activo          BOOLEAN NOT NULL DEFAULT true,
      creado          TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado     TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- Query-time filtra siempre por activo; el panel lista por creado.
  CREATE INDEX IF NOT EXISTS idx_destacados_activo ON destacados(activo);

  -- Un voto por (ip_hash, q_normalizada, fuente_id): evita que la misma IP
  -- infle el contador de feedback_relevancia votando repetido la misma query
  -- sobre la misma norma (independiente del articulo_id puntual).
  CREATE TABLE IF NOT EXISTS feedback_votos (
      ip_hash         TEXT NOT NULL,
      q_normalizada   TEXT NOT NULL,
      fuente_id       TEXT NOT NULL,
      ts              TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (ip_hash, q_normalizada, fuente_id)
  );
`;

/**
 * pgvector (búsqueda semántica): columna de embeddings por artículo
 * (384 dims, Xenova/multilingual-e5-small) + índice HNSW coseno.
 * Es opcional: si la extensión no está instalada en el servidor
 * (compilar pgvector y 'make install'), se avisa y todo lo demás
 * funciona igual — el buscador degrada a FTS puro.
 */
const SQL_VECTOR = `
  CREATE EXTENSION IF NOT EXISTS vector;

  ALTER TABLE leyes_articulos ADD COLUMN IF NOT EXISTS embedding vector(384);

  CREATE INDEX IF NOT EXISTS idx_articulos_embedding
      ON leyes_articulos USING hnsw (embedding vector_cosine_ops);

  -- Embedding del resumen (título + resumen en lenguaje claro) a nivel
  -- ley, para búsqueda semántica de la ley completa. Se calcula tras
  -- generar el resumen (--resumenes encadena el embedding).
  ALTER TABLE leyes ADD COLUMN IF NOT EXISTS embedding vector(384);

  CREATE INDEX IF NOT EXISTS idx_leyes_embedding
      ON leyes USING hnsw (embedding vector_cosine_ops);

  -- Embedding de la query que originó cada feedback_relevancia, para el
  -- boost de ranking cuando la query actual no matchea EXACTO ninguna
  -- q_normalizada previa (ver /api/feedback en server.ts): similitud coseno
  -- >= UMBRAL_SIM_FEEDBACK contra queries pasadas con votos. Igual criterio
  -- de degradación que el resto: si pgvector no está, el boost solo usa
  -- match exacto de q_normalizada.
  ALTER TABLE feedback_relevancia ADD COLUMN IF NOT EXISTS q_embedding vector(384);

  CREATE INDEX IF NOT EXISTS idx_feedback_relevancia_embedding
      ON feedback_relevancia USING hnsw (q_embedding vector_cosine_ops);

  -- Embedding de la consulta canónica de cada destacado, para que una
  -- PARÁFRASIS dispare el mismo destacado (similitud coseno >=
  -- UMBRAL_SIM_DESTACADO, ver destacados-db.ts). Sin pgvector el destacado
  -- sigue funcionando, pero solo por match exacto de q_normalizada — misma
  -- degradación que el boost de feedback.
  ALTER TABLE destacados ADD COLUMN IF NOT EXISTS q_embedding vector(384);

  CREATE INDEX IF NOT EXISTS idx_destacados_embedding
      ON destacados USING hnsw (q_embedding vector_cosine_ops);

  -- Embeddings de jurisprudencia (embeddings-sentencias.ts): uno por chunk
  -- (busqueda semantica fina dentro de sentencias largas) y uno a nivel
  -- sentencia completa (embebiendo "Sentencia N sede: resumen", para
  -- busqueda semantica de la sentencia como unidad, igual criterio que
  -- leyes.embedding).
  ALTER TABLE sentencias_chunks ADD COLUMN IF NOT EXISTS embedding vector(384);

  CREATE INDEX IF NOT EXISTS idx_sentencias_chunks_embedding
      ON sentencias_chunks USING hnsw (embedding vector_cosine_ops);

  ALTER TABLE sentencias ADD COLUMN IF NOT EXISTS embedding vector(384);

  CREATE INDEX IF NOT EXISTS idx_sentencias_embedding
      ON sentencias USING hnsw (embedding vector_cosine_ops);
`;

/**
 * Alias de leyes hardcodeados: apodo → numero_ley (identificador exacto,
 * reescribe la query como "ley N") o apodo → fuente_id (sin numero_ley, caso
 * de los códigos; ver el comentario de fuenteIdPromovido en busqueda.ts para
 * el detalle de cómo se resuelve cada tipo de destino).
 *
 * Vive ACÁ, no en busqueda.ts, porque este es el ÚNICO lugar que lo usa: en
 * runtime el diccionario de alias sale de la TABLA `alias_leyes`
 * (alias-leyes-db.ts → setAliasLeyes, cargada al arrancar el server y tras
 * cada mutación de /api/admin/alias), no de este mapa. Este literal solo
 * sirve para sembrar esa tabla la primera vez.
 */
export const ALIAS_LEYES: Record<string, number | string> = {
  "luc": 19889,
  "ley de urgente consideracion": 19889,

  // Códigos (tipo_norma='codigo', sin numero_ley) — 2 a 4 variantes por
  // código: forma canónica sin tilde, variantes de fraseo usuales y el
  // nombre largo. Sin siglas de 2 letras ("cc", "cp", "ct" — ambiguas,
  // pisarían búsquedas legítimas); siglas de 3+ letras sí ("cgp", "cpp", "cna").
  "codigo civil": "impo-codigo-codigo-civil",
  "codigo civil uruguayo": "impo-codigo-codigo-civil",

  "codigo penal": "impo-codigo-codigo-penal",
  "codigo penal uruguayo": "impo-codigo-codigo-penal",

  "codigo de comercio": "impo-codigo-codigo-comercio",
  "codigo comercial": "impo-codigo-codigo-comercio",

  "codigo general del proceso": "impo-codigo-codigo-general-proceso",
  "cgp": "impo-codigo-codigo-general-proceso",

  "codigo del proceso penal 2017": "impo-codigo-codigo-proceso-penal-2017",
  "cpp 2017": "impo-codigo-codigo-proceso-penal-2017",
  "nuevo codigo del proceso penal": "impo-codigo-codigo-proceso-penal-2017",

  "codigo del proceso penal": "impo-codigo-codigo-proceso-penal",
  "cpp": "impo-codigo-codigo-proceso-penal",

  "codigo tributario": "impo-codigo-codigo-tributario",

  "codigo aduanero": "impo-codigo-codigo-aduanero",

  "codigo de la ninez y la adolescencia": "impo-codigo-codigo-ninez-adolescencia",
  "codigo de la ninez": "impo-codigo-codigo-ninez-adolescencia",
  "codigo del nino": "impo-codigo-codigo-ninez-adolescencia",
  "cna": "impo-codigo-codigo-ninez-adolescencia",

  "codigo aeronautico": "impo-codigo-codigo-aeronautico",

  "codigo de lo contencioso administrativo": "impo-codigo-codigo-contencioso-administrativo",
  "codigo contencioso administrativo": "impo-codigo-codigo-contencioso-administrativo",

  "codigo de aguas": "impo-codigo-codigo-aguas",

  "codigo de mineria": "impo-codigo-codigo-mineria",
  "codigo minero": "impo-codigo-codigo-mineria",

  "codigo rural actualizado": "impo-codigo-codigo-rural",
  "codigo rural": "impo-codigo-codigo-rural",
};

/**
 * Siembra `alias_leyes` desde el mapa hardcodeado ALIAS_LEYES (de este mismo
 * archivo — ver arriba). Va ACÁ y no en alias-leyes-db.ts (que antes tenía
 * esta misma lógica con una guarda `WHERE NOT EXISTS (SELECT 1 FROM
 * alias_leyes)`) porque esa guarda solo sembraba con la tabla TOTALMENTE
 * vacía: en prod la tabla ya tenía 6 filas (los alias de la LUC) desde antes
 * de que existiera esta siembra, así que nunca corría — el feature quedaba
 * muerto en silencio salvo que alguien corriera un script a mano contra
 * prod. Las migraciones, en cambio, corren en TODO arranque del server, en
 * cualquier entorno, sin pasos manuales: así la lista base queda garantizada
 * siempre.
 *
 * Semántica (decidida explícitamente, no un efecto colateral): ALIAS_LEYES
 * es la lista base gestionada por código; el panel interno agrega y edita
 * ENCIMA vía /api/admin/alias. El ON CONFLICT DO NOTHING hace que un alias
 * de la lista base editado a mano NO se pise en el próximo arranque — pero
 * si se BORRA desde el panel, vuelve a aparecer en el próximo arranque
 * (la migración no sabe que fue borrado, solo que falta). Eso es aceptado:
 * son alias ya probados, no algo que tenga sentido borrar permanentemente.
 * Cada entrada va a numero_ley o a fuente_id según typeof, nunca las dos
 * (mismo CHECK alias_leyes_un_solo_destino de SQL_ALIAS_LEYES_AUTOCURA).
 */
async function sembrarAliasLeyes(): Promise<void> {
  const terminos = Object.keys(ALIAS_LEYES);
  if (terminos.length === 0) return;
  const numerosLey = terminos.map(t => {
    const v = ALIAS_LEYES[t];
    return typeof v === "number" ? v : null;
  });
  const fuenteIds = terminos.map(t => {
    const v = ALIAS_LEYES[t];
    return typeof v === "string" ? v : null;
  });
  await pool.query(
    `INSERT INTO alias_leyes (termino, numero_ley, fuente_id)
     SELECT * FROM unnest($1::text[], $2::int[], $3::text[])
     ON CONFLICT (termino) DO NOTHING`,
    [terminos, numerosLey, fuenteIds]
  );
}

export async function ejecutarMigraciones(): Promise<void> {
  await pool.query(SQL_FTS_CONFIG);
  await pool.query(SQL_FEEDBACK_AUTOCURA);
  await pool.query(SQL_ALIAS_LEYES_AUTOCURA);
  await pool.query(SQL_EVENTOS_NAVEGACION_AUTOCURA);
  await pool.query(SQL_TABLAS);
  await sembrarAliasLeyes();
  try {
    await pool.query(SQL_VECTOR);
  } catch (err) {
    console.warn(
      `⚠ pgvector no disponible (${err instanceof Error ? err.message : err}). ` +
      `Búsqueda semántica deshabilitada; el resto funciona normal.`
    );
  }
}
