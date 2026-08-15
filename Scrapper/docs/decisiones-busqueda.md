# Decisiones de arquitectura del buscador

Principios acordados (junio 2026, a partir de evaluar recomendaciones externas
—Elasticsearch, Neo4j, BM25, RAG— contra el contexto real del proyecto: un solo
desarrollador, pocas horas semanales, un solo Postgres). Guían qué implementar
ahora, qué dejar en el horizonte y qué descartar.

## Principios rectores

1. **Un solo Postgres.** No sumar sistemas (Elasticsearch/OpenSearch, Neo4j,
   bases vectoriales externas). Cada sistema extra es superficie operativa que
   mantener, no calidad de búsqueda a esta escala (~5K leyes, 37K artículos;
   incluso con jurisprudencia, decenas/cientos de miles de docs). Postgres FTS
   + extensiones (`unaccent`, `pg_trgm`, eventualmente `pgvector`) cubren todo.

2. **Sin LLM en query-time.** Ningún modelo generativo en el camino caliente de
   la búsqueda: costo marginal cero por consulta, milisegundos, y determinismo
   (misma query → mismo resultado, algo que el abogado valora). La IA, si se usa,
   va en la **ingesta** (clasificación, keywords, resúmenes, embeddings) —
   precomputada, en batch, una vez por documento.

3. **Regla de oro: conceptos difusos, identificadores exactos.** La tolerancia a
   errores (sinónimos, fuzzy, semántica) aplica solo a términos conceptuales.
   Números de ley y de artículo van SIEMPRE a match exacto, nunca fuzzy:
   devolver la 19.880 por la 19.889 "porque se parece" no es un error de UX,
   es un riesgo legal. (Ya implementado: `q` numérico machea `numero_ley`
   exacto y se ordena primero en `/api/buscar/leyes`.)

4. **El producto devuelve fuentes, no conclusiones jurídicas.** Resultados =
   texto de la norma + link a la fuente oficial. NO derivar hacia un RAG que
   "redacta una respuesta fundamentada" (ej. contestar "¿cuál es el plazo del
   recurso de casación?"): eso es asesoramiento jurídico y choca con el diseño
   de responsabilidad del proyecto.

5. **Cada mejora se dispara por una queja real, no por anticipación.**
   En particular embeddings/semántica: recién cuando un usuario real diga
   "busqué un concepto y no encontró la norma que usa otra palabra".

## Qué se descartó y por qué

| Sugerencia externa | Veredicto |
|---|---|
| Elasticsearch / OpenSearch | No: segundo motor que respaldar/monitorear; Postgres FTS sobra a esta escala |
| Neo4j / grafos de conocimiento | No: "deroga/modifica/reglamenta" es una tabla de relaciones en Postgres |
| BM25 como objetivo | No: `ts_rank`/`ts_rank_cd` alcanzan; el caso fuerte (buscar por número) es un `if`, no un algoritmo |
| RAG que redacta respuestas | No: cruza la línea hacia asesoramiento (principio 4) |
| Embeddings ya | Todavía no: es la pieza válida, pero diferida (principio 5), vía `pgvector` sin sistema nuevo |

## Estado actual del pipeline de búsqueda (este repo)

Implementado en `src/server.ts` sobre `leyes` / `leyes_articulos`
(ver CLAUDE.md para el detalle de tablas y endpoints):

- FTS español **insensible a tildes**: configuración propia `spanish_unaccent`
  (extensión `unaccent` + `spanish_stem`, creada idempotentemente en
  `migrations.ts`) usada en las columnas `tsvector` GENERATED (título peso A)
  con índices GIN y en todas las queries (`to_tsquery`/`websearch_to_tsquery`/
  `ts_headline`). "indemnizacion", "regimen", "genero" machean igual que con
  tilde. El diccionario de sinónimos también se indexa sin tildes
  ("jubilacion" encuentra la entrada "jubilación"). Queries con `ts_rank` +
  `ts_headline`.
- **Pre-parser determinista** (`src/busqueda.ts`, `interpretarQuery()`):
  - Identificadores: "ley 19.889" / "ley nº 19889" / `q` numérico puro →
    filtro exacto sobre `numero_ley` (nunca fuzzy).
  - Fechas relativas: "después de 2020", "antes de 1995", "entre 2018 y 2020",
    "desde/hasta 2020", "en/del 2024" → rango sobre `fecha_promulgacion`.
  - Stopwords de dominio: "ley(es)"/"norma(s)" se descartan como término
    conceptual ("leyes del 2024" = solo el filtro de fecha).
  - Lo que queda es texto conceptual que va al FTS.
- **Diccionario de sinónimos coloquial→jurídico** (`SINONIMOS` en
  `src/busqueda.ts`): cada token se expande como OR junto al original en un
  `to_tsquery` (`(inquilino | arrendatario) & paga`). Curado a mano (~25
  entradas: inquilino→arrendatario, campo→rural/agropecuario, sueldo→salario…);
  crece con quejas reales. Si la query trae sintaxis explícita (comillas, OR,
  `-término`) se respeta vía `websearch_to_tsquery` sin sinónimos.
- **Tolerancia a typos con `pg_trgm`** (cascada exacto → sinónimo → fuzzy):
  la tabla `busqueda_vocabulario` guarda las palabras reales del corpus
  (sin tildes, largo 4-30, extraídas de `leyes` y refrescadas incrementalmente
  al final de cada `--normalizar`) con índice GIN trigram. En query-time, solo
  los tokens que NO existen en el vocabulario (y sin entrada de sinónimo, y
  largo >= 4) van a fuzzy: mejor candidato por `%` trigram (umbral 0.3),
  ordenado por igualdad `dmetaphone` (fonético — resuelve "jenero"→genero y no
  enero), `levenshtein`, similitud y largo. El token corregido vuelve a pasar
  por sinónimos ("inqilino"→inquilino→arrendatario). Identificadores jamás
  pasan por acá (se extraen antes — principio 3). Verificado: "despdio"→despido,
  "coletiva"→colectiva; ~25ms con 3 typos en la query.
- **Stopwords del español + de dominio** (`STOPWORDS` en `src/busqueda.ts`):
  además de las de dominio ("ley(es)", "norma(s)"), se filtran palabras-función
  del español (artículos, preposiciones, pronombres, conjunciones, adverbios
  comunes) y verbos de encuadre de la consulta ("buscame", "quiero", "dice",
  "tengo"…) antes de armar el tsquery. Así una query conversacional
  ("mi jefe me despidió y tengo dudas, buscame todo sobre despido en uruguay")
  se reduce a sus términos de contenido (`jefe & despidió & dudas & despido &
  uruguay`) en vez de ensuciar el fallback OR con palabras vacías. **Lista
  curada a mano, NO una estándar tipo NLTK**: se excluyen a propósito formas que
  en derecho son contenido — sobre todo "estado(s)" (el Estado, bienes del
  Estado), que las listas genéricas incluyen como participio de "estar". Regla:
  ante la duda, la palabra NO entra (mejor algo de ruido que perder un término
  jurídico). Comparación sin tildes ("según"→"segun"). Verificado: "el Estado y
  los bienes del Estado" conserva ambos "estado".
- **Resúmenes + temas con Gemini (ingesta, principio 2)**: `--resumenes`
  (`src/resumenes.ts`) precomputa con `gemini-2.5-flash` (free tier) un resumen
  en lenguaje claro DESCRIPTIVO/neutral (principio 4: describe la norma, no
  asesora) y 1-3 `temas` de una **lista controlada** de ramas del derecho
  (`RAMAS`) — no keywords libres, que derivan y meten ruido. `resumen` y los
  temas alimentan `leyes.tsv` con **peso B**: alto valor para queries coloquiales
  (el resumen traduce la jerga a cómo habla la gente) y para desempatar "trata
  sobre" vs "menciona" (el ruido de presupuestos que marcó el revisor). `temas`
  además habilita filtros por rama. La IA va solo en la ingesta, precomputada;
  query-time sigue sin LLM.
- **Sugerencias de reformulación (ingesta, principios 2 y 3)**: `--sugerencias`
  mina del log los pares (query mal expresada → query bien expresada) que
  escribieron usuarios reales — reconstruye sesiones por `ip_hash` y toma las
  cadenas donde la primera búsqueda no ancló y una posterior sí (clic o dwell
  >= 15s). Eso no necesita ningún modelo. `--sugerencias-llm` recién entra para
  las fallidas que nadie reformuló, con esos pares como few-shot y dos filtros
  antes de proponer: sin dígitos (una ley alucinada ofrecida como "probá con"
  es justo el riesgo del principio 3) y validación empírica corriendo la
  búsqueda. **Todo nace `pendiente`**: solo lo aprobado a mano llega a
  query-time, y ahí es un lookup a un mapa en memoria, no una inferencia.
  El rechazo deja lápida para que la minería no vuelva a proponer lo mismo.
  Nunca se sugiere sobre una query con identificador.
  **Medido (2026-08-15, 25 días de tráfico real)**: 13 pares, 0 con dos
  personas distintas. La hipótesis de que el volumen alcanza para minar pares
  repetibles NO se cumple, así que la fuente real de sugerencias es la
  curaduría a mano en el panel — el job queda como generador de candidatas.
  La medición además obligó a sumar un filtro de solape conceptual: la
  heurística de sesión sola confunde "reformuló" con "después buscó otra cosa"
  y daba 47 pares con ~6-8 útiles; con el filtro son 13 con 12 útiles. Ejemplo
  del principio 5 al revés: se construyó la maquinaria antes de medir si había
  señal, y la señal era mucho más débil y más sucia de lo supuesto.
- **Fallback AND→OR**: si la búsqueda AND no machea nada (preguntas largas en
  lenguaje natural), se reintenta con los términos en OR y `ts_rank` ordena.
- **Transparencia en la respuesta**: `modo` (`and`/`or`/`filtros`), `filtros`
  (numero_ley, fecha_desde, fecha_hasta), `sinonimos`, `correcciones` y
  `sugerencia` aplicados — insumo para que el frontend muestre los filtros
  activos, un "buscando también: …", el "¿quisiste decir…?" estilo Google y el
  "probá con: …". La sugerencia se ofrece como link junto a los resultados:
  nunca reemplaza en silencio lo que el usuario buscó.
  Verificado: "inquilino que no paga el alquiler" → arts. de la 19.889 sobre
  arrendatarios; "normas sobre el campo después de 2015" → leyes rurales 2016+.
- **Penalización por derogación (no exclusión)**: las normas con
  `leyes.vigencia = 'derogada'` (extraída del aviso "Derogada/o por:" de la
  ficha de IMPO en la normalización) multiplican su score por
  `PENALIZACION_DEROGADA = 0.5` en las búsquedas conceptuales: en
  `/api/buscar/leyes` directo sobre el `ts_rank`, y en `/api/buscar/articulos`
  sobre el score RRF fusionado (`fusionarRRF` acepta `penalizados` +
  `factorPenalizacion`). Se eligió penalizar y no un `ORDER BY vigencia` duro:
  una derogada muy relevante debe seguir apareciendo (casos históricos), solo
  que debajo de las vigentes comparables — el chip "Derogada" de la UI avisa.
  El modo `filtros` (número de norma o solo fechas) NO penaliza: quien pide
  una norma concreta la quiere aunque esté derogada (principio 3: números
  exactos, nunca degradados).

## Búsqueda semántica (implementada)

Embeddings **locales** por artículo, fieles al principio 2 (la IA va en la
ingesta, precomputada; en query-time solo se vectoriza la consulta, ~10ms en
CPU, sin LLM generativo ni API externa):

- Modelo: `Xenova/multilingual-e5-small` (384 dims, ONNX sobre CPU vía
  transformers.js — corre local, gratis, sin GPU). Convención e5: documentos
  con prefijo `passage:`, consultas con `query:`. Verificado en español:
  "despido indirecto" vs "alteración unilateral de las condiciones de trabajo"
  da 0.836 de similitud coseno — el caso testigo de sinonimia conceptual.
- Columna `embedding vector(384)` en `leyes_articulos` + índice HNSW coseno.
  `--embeddings` (encadenado tras `--normalizar` en `--diario`) calcula los
  faltantes en lotes — incremental y reanudable.
- **Fusión RRF** en la capa de aplicación (`/api/buscar/articulos`): top-50
  candidatos por FTS (con su cascada AND→OR) + top-50 por coseno, fusionados
  con Reciprocal Rank Fusion (k=60). Cada hit declara su `origen`
  (`fts`/`semantica`/`ambos`) y la respuesta dice `semantica: true/false`.
  Los filtros del pre-parser (fecha, número) aplican a ambas ramas.
- **Ajuste anti-ruido de la rama semántica** (jun 2026, tras revisión externa):
  - `UMBRAL_SIM_SEMANTICA = 0.85`: piso de similitud coseno para entrar al
    pool semántico. Limitación medida: e5-small **comprime** las similitudes
    (para "despido indirecto", el hit relevante da 0.863 y el ruido de
    presupuesto 0.858 — 0.005 de diferencia), así que el umbral solo
    descarta candidatos lejanos, no separa fino.
  - `PESO_RAMA_SEMANTICA = 0.5`: la rama semántica pesa la mitad que la FTS
    en el RRF. Efecto: la semántica **complementa** (rellena después de los
    matches por palabras) en vez de competir de igual a igual. Verificado:
    los hits FTS relevantes pasan a encabezar y el mejor semántico queda
    inmediatamente después.
- **Degradación limpia**: si pgvector no está instalado o no hay embeddings,
  todo funciona como FTS puro (la migración avisa y sigue). pgvector se
  compila desde el fuente (no está en los repos de Arch):
  `git clone https://github.com/pgvector/pgvector && make && sudo make install`.

## Log de búsquedas + feedback de relevancia MODERADO (boost)

Espejo, en la dirección contraria, de la penalización por derogación
(`PENALIZACION_DEROGADA`, `promovidos` en `ranking.ts` es simétrico a
`penalizados`): en vez de hundir artículos de normas derogadas, sube
normas que usuarios reales propusieron como la respuesta correcta para
una query (`POST /api/feedback`) — pero MODERADO: el voto de un usuario
solo crea/engorda una PROPUESTA `pendiente`; el boost real solo se activa
cuando un admin la aprueba desde el panel interno (`/api/admin/feedback`).

**Por qué moderado y no auto-aplicado** (como en la primera versión de esta
feature, nunca llegó a producción): sin cuentas de usuario ni ningún costo
por votar, un boost auto-aplicado es trivialmente gameable — cualquiera
puede inflar `votos` para un artículo/norma que no es la respuesta correcta
(spam, competencia entre estudios, broma). La moderación agrega una
revisión humana barata (un admin ve `q`, cuántas veces se buscó esa query
en `busquedas_log`, y la norma propuesta, y aprueba/rechaza) sin necesitar
cuentas ni CAPTCHAs — el control de calidad se mueve del momento del voto
al momento de la aprobación, que es mucho más barato de asegurar (un solo
admin de confianza) que intentar detectar votos falsos en el momento.

- Cada `/api/buscar/*` loguea (fire-and-forget, después de `res.json()`) en
  `busquedas_log`: nunca la IP cruda, solo `sha256(ip + FEEDBACK_SALT)`. El log
  es además la materia prima para engordar `SINONIMOS` con búsquedas reales
  fallidas (punto 1 de la hoja de ruta) y para que el admin vea cuántas veces
  se buscó una query al moderar una propuesta.
- El feedback se agrega por norma (`fuente_id`), no por artículo puntual ni
  por usuario (no hay cuentas en este producto): `articulo_id` es opcional,
  pensado para granularidad futura, pero hoy el boost es siempre a nivel
  norma completa. La clave de agregación es
  `(q_normalizada, fuente_id, COALESCE(articulo_id, 0))` — un índice único
  con expresión (no una `UNIQUE` de tabla, que no puede referenciar
  `COALESCE`) porque `articulo_id` es NULLABLE y `NULL` nunca es igual a sí
  mismo en una `UNIQUE` normal. `normalizarParaFeedback()` en `busqueda.ts`
  reusa el mismo pre-parser que alimenta el `tsquery`, así que la clave es
  estable frente a orden de palabras y tildes, y vacía para queries de
  solo-identificador (no tiene sentido "votar" un lookup exacto por número
  de ley).
- `estado` ∈ `pendiente | aprobada | rechazada` (default `pendiente`). Votar
  de nuevo sobre una propuesta ya moderada NO le toca el `estado` — solo
  suma `votos`: una rechazada que sigue recibiendo votos sigue rechazada
  (visible para el admin como señal de que tal vez merece revisarse de
  nuevo), una aprobada sigue aprobada y su factor de boost sigue creciendo
  con el logaritmo de los votos.
- `buscarFactoresAprobados()` en `server.ts` (compartida por ambos
  endpoints de búsqueda) solo mira `estado = 'aprobada'`: match exacto de
  `q_normalizada` primero; solo si no hay ninguno y hay pgvector operativo,
  cae a similitud coseno del embedding de la query
  (`UMBRAL_SIM_FEEDBACK = 0.92`, más exigente que `UMBRAL_SIM_SEMANTICA`
  porque acá no hay una rama FTS de respaldo si el embedding se equivoca).
- Techo logarítmico (`factorBoost()` en `ranking.ts`: `1 + min(0.5, log(1+votos)*0.35)`
  — escala calibrada para poco tráfico: un voto aprobado ya mueve ×1.24, techo con ~3):
  una norma no puede volverse indestructible a fuerza de votos, solo subir hasta 1.5x.
- Nunca aplica en modo `'filtros'`. En `/api/buscar/articulos` el mapa
  `fuente_id → factor` se traduce a `Map<articulo_id, factor>` acotado a
  los ids YA candidatos de esa búsqueda (unión de los pools FTS y
  semántico) — nunca se traen todos los artículos de la norma completa,
  para no pagar esa query sobre normas grandes. En `/api/buscar/leyes` el
  mapa se calcula UNA sola vez con la `q` ORIGINAL del usuario (la que
  efectivamente se votó, no la reinterpretación "sin comillas" de la
  cascada de abajo) y se inyecta en la query de ranking con un
  `unnest($fuentes::text[], $factores::float[])` parametrizado (nunca
  interpolando strings), multiplicando el `rank` publicado.
- Rate limit de un voto por IP cada 90s (`rate-limit.ts`, cooldown puro con
  reloj inyectable) — más simple que el rate limit por ventana fija de
  `middleware.ts`, porque acá alcanza con "no votes de nuevo tan rápido".
- Moderación: `GET /api/admin/feedback?estado=` lista propuestas (con
  `titulo`/`numero_ley` de la norma y `busquedas` = cuántas veces se
  buscó esa `q_normalizada`, señal para decidir); `POST
  /api/admin/feedback/:id/aprobar|rechazar` cambia el `estado` —
  idempotente y reversible (aprobar una rechazada, o viceversa, revierte
  el efecto sobre el ranking en el próximo request).

## Hoja de ruta

1. Seguir engordando `SINONIMOS` con búsquedas reales fallidas.
2. Ajustar la fusión RRF con uso real (pesos por rama, umbral de distancia
   coseno para descartar candidatos semánticos lejanos si mete ruido).
3. **Cuasi-stopwords de dominio con pesos** (devolución de revisión externa,
   jun 2026): palabras de altísima frecuencia en el corpus legal ("pago",
   "plazo", "contrato", "disposiciones") no deberían pesar igual que
   palabras discriminantes ("arrendamiento", "desalojo"). Hoy el stemmer
   machea morfología, no significado ("paga"→"pago" en cualquier contexto),
   y eso empuja resultados irrelevantes (presupuestos). Opciones cuando
   duela de verdad: lista curada de cuasi-stopwords legales con peso D en
   el tsvector, o `ts_rank_cd` con normalización por densidad. Ningún
   default de Postgres lo resuelve solo.

4. **Artefacto del stemmer en familias léxicas jurídicas** (misma revisión):
   el revisor reportó que buscar "inquilino" resalta también "arrendador"
   (la parte contraria del contrato). Verificado: NO es un problema del
   diccionario `SINONIMOS` (que es direccional: inquilino→arrendatario
   solamente; arrendador solo desde "casero"). Es el stemmer español:
   `arrendador`, `arrendamiento` y `arrendar` comparten la raíz `arrend`
   (mientras `arrendatario` stemmea distinto, `arrendatari`), así que el
   sinónimo "arrendamiento" (de "alquiler") machea "arrendador" por
   morfología. Mitigación posible: quitar "arrendamiento" como sinónimo de
   "alquiler" cuando la query ya tiene una parte del contrato, o un
   diccionario FTS custom que separe esa familia. Regla a futuro al curar
   `SINONIMOS`: distinguir "sinónimo exacto de la misma parte" de "término
   relacionado temático" — las partes opuestas de un vínculo jurídico
   (arrendador/arrendatario, empleador/trabajador) nunca son sinónimos.

5. **Clasificador de intención (no implementado, probablemente nunca).** Las
   stopwords del español (ya implementadas, ver "Estado actual") limpian las
   queries conversacionales pero NO distinguen "esto es una búsqueda" de "esto
   es una pregunta conversacional con ruido" (el ejemplo de los gatitos sigue
   dejando "gatitos" como término). Resolverlo de verdad pediría un clasificador
   de intención, que por el principio 2 (sin LLM en query-time) no va. Se asume
   que el ruido residual lo absorben el fallback OR + la rama semántica. Solo
   reconsiderar si hay quejas reales (principio 5).

## Para estudiar (priorizado)

1. Postgres FTS: `tsvector`, `tsquery`, `ts_rank_cd`, `unaccent`, diccionarios
   de sinónimos/thesaurus en español.
2. Parsing determinista de fechas en español (lógica de `dateparser`).
3. `pgvector` — lectura conceptual, para tenerlo en el radar.
4. Manning, *Introduction to Information Retrieval* — capítulos puntuales
   (inverted index, ranking), no el libro entero.
