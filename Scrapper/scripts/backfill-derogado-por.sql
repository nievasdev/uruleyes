-- Backfill de leyes_articulos.derogado_por para filas ya normalizadas,
-- sin tener que correr `--normalizar --full` sobre ~42k normas (ver
-- migrations.ts para el ALTER que agrega la columna).
--
-- Aplica el MISMO criterio ESTRUCTURAL que normalizar-core.ts
-- (extraerDerogacion / rellenarTextosOriginales): una derogación TOTAL de
-- artículo se detecta por el cuerpo del HTML actualizado, no por la prosa
-- de la nota (hay notas de derogación PARCIAL de un inciso, ej. "Inciso 2º)
-- derogado/s por: ...", que dejan texto real en el artículo — esas NO se
-- marcan). El discriminador es que el cuerpo era literalmente "(*)":
--   - origen_texto = 'original': el "(*)" ya se rellenó con el texto real
--     del documento original, pero llegó siendo "(*)" en el actualizado.
--   - texto ~ '^\s*\(\*\)\s*$': el "(*)" sigue sin rellenar (self-healing
--     pendiente, o casos que nunca se inlinean como código/reglamento).
-- En la copia local (228.723 artículos) este criterio afecta 5.967 filas
-- (las 387 derogaciones PARCIALES quedan afuera porque nunca tienen el
-- cuerpo en "(*)").
--
-- La extracción de la cita corta en el primer punto que NO esté seguido de
-- un dígito (mismo criterio que extraerDerogacion en normalizar-core.ts):
-- `notas` es la concatenación de TODAS las notas del artículo (TEXTO
-- ORIGINAL, redacciones anteriores, etc.), así que capturar "hasta el
-- final" arrastra basura de las notas siguientes. Los números de ley/
-- decreto usan el punto como separador de miles ("Ley Nº 13.637") y no
-- deben cortarse ahí; "artículo 225. TEXTO ORIGINAL" sí debe cortar.
-- OJO Postgres: NO se puede usar un cuantificador no-codicioso con
-- lookahead (`(.+?)\.(?!\d)`, o esa alternancia con `$`) como en JS — el
-- motor ARE de Postgres sigue la regla POSIX de "leftmost-longest" para el
-- match COMPLETO, incluso con cuantificadores marcados "non-greedy": si
-- extender la subcaptura permite encontrar el mismo terminador más
-- adelante (ej. otro ". " en una nota siguiente), Postgres extiende el
-- match igual, ignorando la pereza (verificado con `notas` reales, que
-- traen saltos de línea entre notas y `.` matchea salto de línea acá).
-- Por eso, a diferencia de `extraerDerogacion` en normalizar-core.ts (que
-- sí puede usar el lookahead porque el motor de JS no tiene esa regla), acá
-- se arma la cita como una repetición explícita de "cualquier carácter que
-- no sea punto, O un punto seguido de un dígito" — sin lookahead, así no
-- hay ambigüedad de match más largo que resolver.
--
-- OJO 2 (el que se me pasó en la primera vuelta): esa clase NO puede excluir
-- también el salto de línea (`[^.\n]`) — las notas reales traen saltos de
-- línea DENTRO de una misma cita (ej. "Decreto Ley Nº\n15.688 de...", el
-- HTML de IMPO corta la línea ahí), así que excluir `\n` cortaba la cita
-- ahí mismo (medido: 128 citas truncadas, 102 terminando en "Nº" sin
-- ningún dígito). `extraerDerogacion` en JS no tiene este problema porque
-- corre sobre el string completo (con `[\s\S]`/cualquier char) y después
-- colapsa TODO whitespace —incluidos los saltos de línea internos— con
-- `.replace(/\s+/g, " ")`; acá alcanza con dejar pasar el salto de línea en
-- la clase (se colapsa igual en el `regexp_replace(...,'\s+',' ','g')` de
-- abajo) y seguir cortando solo en el punto real de fin de cita.
UPDATE leyes_articulos
SET derogado_por = trim(both '.' from trim(regexp_replace(
      substring(notas from '(?i)derogad[oa]s?(?:/[oas]+)?\s+por\s*:\s*((?:[^.]|\.[0-9])*)'),
      '\s+', ' ', 'g'
    )))
WHERE (
    origen_texto = 'original'
    OR texto ~ '^\s*\(\*\)\s*$'
  )
  AND notas ~* 'derogad[oa]s?(?:/[oas]+)?\s+por\s*:';
