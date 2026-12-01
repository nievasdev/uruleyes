# Ingesting laws

How laws reach the search tables: the Parliament listing (1985 on), their texts from IMPO, the
original texts of repealed or replaced articles, the annexes and treaties that hold the real
articles, the laws before 1985, the Constitution, and the normalization into `leyes` and
`leyes_articulos`. Implementation: `src/ingesta/{scraper,backfill,diario,textos,
textos-originales,leyes-historicas,constitucion,normalizar,normalizar-core}.ts`, run through
`src/ingesta/index.ts`.

Raw first: every source is stored as received (JSON payload or HTML decoded from ISO-8859-1 to
UTF-8, the only transformation), and normalized in a separate step.

Tests named below live in `src/__tests__/normalizar.test.ts` unless another file is given.

## Requirements

### Sources

- **R-103 — Parliament listing, year by year.** `--backfill` asks Parliament's open data
  endpoint for each year from 1985 to the current one (earlier years return nothing), with a
  pause of 5 s between years. Progress is kept per year (`pendiente`, `completado`, `error`):
  completed years are skipped, `--solo-año=AAAA` always reprocesses that year, `--dry-run`
  fetches without writing.
- **R-104 — Idempotent rows keyed by law number.** Each row is stored under
  `parlamento-ley-<Numero_de_Ley>`; reruns update instead of duplicating. Rows without a usable
  law number are skipped and counted, never fatal. Law `0` (a real 1997 pension law) is kept.
  Both response shapes (a bare array or `{ data: [...] }`) are accepted.
- **R-105 — Polite fetching.** Every request has a 30 s timeout. Parliament is asked with a
  browser User-Agent (it rejects anything else since October 2026); IMPO and the Judiciary with
  `Uruleyes/0.1 (+https://uruleyes.uy)`, which must never contain `bot` (Parliament's firewall
  cuts the connection). Network errors, 5xx and 429 are retried up to three times with
  exponential backoff; any other 4xx is a rejection and is not retried.
- **R-106 — Law texts from IMPO.** `--textos` fetches the *updated* text (`Texto_Actualizado`,
  which reflects later amendments; the original-text link redirects to a temporary URL) for
  every law that does not have a completed one, three at a time. Each row has its own status;
  failed rows are retried on the next run. Laws without a link (before ~1985) are not pending.
- **R-107 — Laws not yet released are retried.** IMPO answers "Acceso no válido" for laws it has
  not published yet: the norm is marked `sin_acceso` and its text row goes back to `error`, so a
  later run fetches it again.
- **R-108 — Original texts of repealed or replaced articles.** An article shown as `(*)` points,
  through a `TEXTO ORIGINAL:` note, to an "original" document. `--textos-originales` fetches the
  pending ones, using the link exactly as it appears in the HTML (there are seven different
  "original" bases, so it is never rebuilt from the number), once per document (several
  articles share one), three at a time, with per-row status.
- **R-109 — Annexes and treaties are fetched too.** A norm whose approving article points to a
  regulation annex, or a treaty (through the international laws, decrees or decree-laws bases),
  enters the same queue even without `(*)` articles. Scanned images (`Texto/imagen`) never do.
  Paths are compared without the trailing `/N` article segment.
- **R-110 — Laws before 1985.** `--leyes-historicas` walks law numbers from 1 up, finding each
  one's year with a pointer that only moves forward in blocks; a number not found up to the limit
  year is marked as missing without moving the pointer. A page whose title is "Ingreso - IMPO"
  means the law does not exist (IMPO always answers 200).
- **R-111 — The Constitution.** `--constitucion` stores the single current text of the 1967
  Constitution (with its later amendments) under `impo-constitucion-1967`, and normalization
  treats it like a law.

### Normalization

- **R-112 — One norm, many articles.** `--normalizar` turns each IMPO page into one `leyes` row
  (number, type, year, title, promulgation and publication dates, signatories, full text,
  access) and one `leyes_articulos` row per article (`numero` such as `1` or `Único`,
  `ordinal`, text, notes). Articles are a separate table because they are the right unit of
  search result. The signatories block is not an article. The full text is the concatenation of
  the final articles.
- **R-113 — Incremental by default.** Only norms whose raw rows are newer than their last
  normalization are processed; `--full` reprocesses everything after a parser change.
- **R-114 — Repeal is extracted, never guessed.** A norm with the header notice "Derogada/o
  por: …" is `vigencia = 'derogada'` with the citation in `derogada_por`; otherwise it is current.
  An article whose body is `(*)` and whose note says it was repealed gets its own
  `derogado_por`. A note about a partial repeal, or about another article, does not mark the
  norm. The citation stops before the next note (`TEXTO ORIGINAL:`, `Redacción dada
  anteriormente por:`), and never at the thousands dot of a law number.
- **R-115 — `(*)` articles are filled with their original text.** When the original document is
  downloaded, the `(*)` is replaced by the article's real text (found by its anchor) and
  `origen_texto = 'original'` (default `actualizado`). Until then the `(*)` stays and a later run
  completes it. An article with normal (replaced, not repealed) text keeps its updated text.
  `--solo-vacios` narrows normalization to norms that still have pending `(*)` articles.
- **R-116 — Annexes become articles of the norm.** An annex labelled "Texto" (regulation) or
  "Texto del Código" (code) is parsed and its articles are appended after the approving ones,
  without replacing them; an annex that is the whole norm replaces the `(*)` with plain numbers.
  `--solo-anexos` narrows normalization to norms whose annex document is downloaded.
- **R-117 — The annex parser tolerates IMPO's formats.** With or without TÍTULO/CAPÍTULO
  hierarchy, old ordinal abbreviations (`1.o`), loose markers in capitals, roman numerals
  (`Artículo V`) — ignoring isolated roman citations inside the text — and loose stretches
  (preamble, tail, between sections), which get their own entries without an annex suffix.
- **R-118 — Article numbers never collide.** Annex articles are suffixed `(Anexo)` (or
  `(Anexo 2)` with several annexes); a number already taken gets `bis`, `ter`, … and, past the
  known suffixes, `x<N>`. Normalizing twice never adds a second suffix.
- **R-119 — The search vocabulary follows the corpus.** After each normalization the vocabulary
  used for typo correction is refreshed with the new words (4–30 letters, without accents).
- **R-120 — The three path rules agree.** The SQL that queues annex documents, the JS that
  normalizes annex paths and the JS that extracts repeals give the same result on the same input.
- **R-121 — Daily listing window.** `--diario` asks Parliament for the last 14 days (to catch
  laws published late) and reports how many rows are genuinely new.
- **R-122 — The canonical id.** `parlamento-ley-<N>` is built from `Numero_de_Ley` (string or
  number, trimmed); a missing or empty number gives no id.

## Acceptance criteria

### Sources

- **CA-187** (R-105) — Given a request to Parliament, then it carries the browser User-Agent,
  different from the general one.
  *Covered by:* `scraper.test.ts › ¿con qué User-Agent le pide a parlamento?` (two cases).
- **CA-188** (R-105) — Given a 403 or a 404, then one request only; given a 429, a 500 or a
  network error, then retries up to three times, returning the laws if a retry works.
  *Covered by:* `scraper.test.ts › ¿cuándo reintenta?` (five cases).
- **CA-189** (R-105) — Given the general User-Agent, then it has no `bot` and includes
  `uruleyes.uy`.
  *Covered by:* `http.test.ts › USER_AGENT` (two cases).
- **CA-190** (R-122) — Given `Numero_de_Ley` as a string, a number, with spaces, `0`, missing, empty,
  blank, `NaN` or of another type, then the id is built, trimmed, accepted, or null.
  *Covered by:* `parliament-source-id.test.ts › parliamentSourceId` (nine cases).
- **CA-191** (R-103) — Given a completed year, then the backfill skips it; given `--solo-año`,
  then it reprocesses it; given `--dry-run`, then nothing is written.
  *No test yet.*
- **CA-192** (R-104, R-121) — Given the same row twice, then one row; the daily run reports new
  versus existing.
  *No test yet.*
- **CA-193** (R-106, R-107) — Given an "Acceso no válido" page, then it is detected.
  *Covered by:* `parsearHtmlImpo › detecta la página 'Acceso no válido'`. *The revert of the text
  row to `error`: no test yet.*
- **CA-194** (R-108, R-109) — Given the stored HTML, then the queue has the expected paths
  without duplicates or completed ones, including annex anchors without `(*)` (with the `/N`
  cut), treaties through the three international bases, and no scanned images; with a treaty
  and a scan together, then the treaty.
  *Covered by:* `textos-originales.int.test.ts` (the first nine cases).
- **CA-195** (R-120) — Given the same href or note, then the SQL and the JS give the same path
  and the same repeal.
  *Covered by:* `textos-originales.int.test.ts › da el mismo resultado que normalizarPathAnexo (JS)…`, `› da el mismo resultado que extraerDerogacion (JS)…`.
- **CA-196** (R-110) — Given a law number found in a later block, then the pointer moves forward
  and never back; given a number never found, then it is marked missing.
  *No test yet.*
- **CA-197** (R-111) — Given the Constitution page, then it is normalized with its articles.
  *No test yet.*

### Normalization

- **CA-198** (R-112) — Given an IMPO page, then the title, dates, articles with number, text and
  notes, and the full text are extracted; the signatories block is not an article; a page
  without articles does not fail.
  *Covered by:* `parsearHtmlImpo › extrae título y fechas`, `› extrae los artículos…`, `› no incluye el <pre> de firmantes como artículo`, `› arma el texto_completo…`, `› no rompe ante HTML sin artículos`.
- **CA-199** (R-113) — Given an unchanged norm, then incremental normalization skips it; given
  `--full`, then it is reprocessed.
  *No test yet.*
- **CA-200** (R-114) — Given no notice, then the norm is current; given the header notice of law
  9091, then it is repealed; given a repeal note on one article, then the norm is not.
  *Covered by:* `parsearHtmlImpo › una ley sin aviso de derogación queda vigente`, `› detecta el aviso 'Derogada/o por'…`, `› no confunde una nota de derogación de un artículo con la de la norma`.
- **CA-201** (R-114) — Given typical, partial and absent notes, notes followed by another note,
  and law numbers with thousands dots, then the citation is extracted and cut correctly.
  *Covered by:* `extraerDerogacion` (eight cases).
- **CA-202** (R-114, R-115) — Given a `(*)` body with a repeal note, then `derogadoPor` is set;
  with normal text or in the regulation branch, then it is not.
  *Covered by:* `rellenarTextosOriginales › marca derogadoPor…`, `› NO marca derogadoPor cuando el artículo tenía texto normal…`, `› NO marca derogadoPor en la rama 'reglamento'…`.
- **CA-203** (R-108, R-115) — Given a `(*)` article, then the first "originales" link of its note
  is kept (newest first); without one, then none; an article with normal text keeps it.
  *Covered by:* `parsearHtmlImpo › extrae linkOriginal…`, `› con varias redacciones, toma el PRIMER link…`, `› artículo '(*)' sin ningún link…`, `› un artículo con texto normal (sustituido, no derogado)…`.
- **CA-204** (R-115) — Given an original document, then the article text is found by its anchor
  (null if missing), separating a pasted annex.
  *Covered by:* `extraerArticuloOriginal` (three cases).
- **CA-205** (R-115) — Given a regulation href with `#anchor`, then the path without the anchor is
  requested; the original case still asks anchor `1`.
  *Covered by:* `rellenarTextosOriginales › pide el path SIN fragmento…`, `› caso 'original'…`; `quitarFragmento` (three cases).
- **CA-206** (R-116) — Given an annex labelled "Texto" or "Texto del Código" (also with digits in
  the base), then it is a regulation or a code; a "Derogado por" link is not an annex.
  *Covered by:* `parsearHtmlImpo › acepta un anexo rotulado 'Texto'…`, `› … 'Texto del Código'…`, `› reconoce tipo 'codigo'…`, `› REGRESIÓN: un decreto-reglamento…`, `› no confunde un link de 'Derogado por' con un anexo`.
- **CA-207** (R-116) — Given an approving article with real text and a regulation link, then it
  is kept and the annex articles follow; given decree 200/022, then approving articles 1–5 plus
  13 annex articles, with no duplicates.
  *Covered by:* `rellenarTextosOriginales › artículo con texto real + link 'reglamento'…`, `› 200/022 end-to-end…`.
- **CA-208** (R-116, R-118) — Given an annex that is the whole norm, then plain numbers; with the
  norm's own articles, then suffixed; a pasted and a linked annex in one norm, then indexes 1
  and 2 without collision.
  *Covered by:* `rellenarTextosOriginales › REEMPLAZO '(*)' donde el anexo es TODA la norma…`, `› REEMPLAZO '(*)' conviviendo…`, `› caso mixto…`; `parsearHtmlImpo — dos anexos en la misma norma no colisionan en número`; `parsearHtmlImpo — anexo pegado sin <h4>…`.
- **CA-209** (R-118) — Given a free number, then it is kept; repeated, then `bis`, `ter`; past the
  known suffixes, then `x<N>`; normalizing twice, then no double suffix; the full text uses the
  final numbers.
  *Covered by:* `desambiguarNumero` (five cases), `rellenarTextosOriginales › idempotencia por la cadena real…`, `› textoCompleto usa los números DEFINITIVOS…`.
- **CA-210** (R-117) — Given annexes in each tolerated format, then their articles are parsed.
  *Covered by:* `parsearAnexoReglamento` and its variants (`abreviatura ordinal antigua`, `sin jerarquía TITULO/CAPITULO`, `marcadoresTolerantes`, `numeración romana`, `filtro de citas romanas aisladas`, `huecos sueltos`), `parsearAnexoEnCualquierFormato`, `romanoANumero`, `esNumeroSuelto`, `recolectarCuerpoArticulo`.
- **CA-211** (R-118) — Given loose stretches ("Preámbulo", "Anexo"), then no `(Anexo)` suffix.
  *Covered by:* `numerarArticulosDeAnexo — huecos sueltos…`; `numerarArticulosDeAnexo`.
- **CA-212** (R-116) — Given a code article that is not inlined, then it is detected.
  *Covered by:* `esArticuloCodigoSinInlinear`.
- **CA-213** (R-116) — Given annex articles, then they are stored with their disambiguated
  numbers and without the transient `anexo` field.
  *Covered by:* `normalizar-anexos.int.test.ts › inserta sin fallar…`, `› el campo transitorio 'anexo' no se persiste…`.
- **CA-214** (R-116) — Given `--solo-anexos`, then only norms with an annex or treaty anchor whose
  document is completed are processed (also when only the second anchor is), and nothing else.
  *Covered by:* `normalizar-anexos.int.test.ts` (the other seven cases).
- **CA-215** (R-109, R-120) — Given annex hrefs in their variants, then the normalized path
  drops the `/N` segment.
  *Covered by:* `normalizarPathAnexo`.
- **CA-216** (R-119) — Given new words after a normalization, then they enter the vocabulary.
  *No test yet.*

### Added after the area's range filled up

- **CA-261** (R-105, R-106) — Given an IMPO page, then it is asked for as HTML and decoded with the
  declared charset (ISO-8859-1), or UTF-8 without one or with an unknown one; a failed attempt is
  retried after 1 s and 2 s, and after the third the download fails at once, saying why the last
  attempt failed. Requests abort after 30 s by default and leave no timer behind.
  *Covered by:* `http.test.ts › fetchWithTimeout` and `› downloadHtml` (sixteen cases).
