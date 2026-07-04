/**
 * Cliente para los endpoints de búsqueda de la API del scraper
 * (../Scrapper/src/server.ts): /api/buscar/leyes.
 * La query pasa por el pre-parser determinista del backend
 * (números de ley exactos, fechas relativas, sinónimos, typos),
 * que devuelve además metadatos de transparencia (modo, filtros,
 * sinonimos, correcciones) para mostrar en la UI.
 */

import type { Norma, NormaDetalle, Article } from '../types';

const API_URL = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';

export type TipoNorma = 'ley' | 'decreto';

export interface BusquedaLeyHit {
  fuente_id: string;
  numero_ley: number;
  tipo_norma: TipoNorma;
  anio_norma: number | null;
  titulo: string;
  resumen: string | null;
  temas: string[] | null;
  fecha_promulgacion: string | null;
  fecha_publicacion: string | null;
  acceso: 'completo' | 'sin_acceso' | 'sin_texto';
  rank: number | null;
  fragmento: string | null;
}

/** Campos comunes a las respuestas de /api/buscar/leyes y /api/buscar/articulos. */
export interface BusquedaEnvelope {
  q: string;
  modo: 'and' | 'or' | 'filtros';
  filtros: {
    numero_ley: number | null;
    fecha_desde: string | null;
    fecha_hasta: string | null;
  };
  sinonimos: Record<string, string[]>;
  correcciones: Record<string, string>;
  page: number;
  pageSize: number;
  /** Resultados navegables (toda página es alcanzable). */
  total: number;
  /**
   * Conteo honesto de coincidencias. Para /api/buscar/articulos puede superar
   * a `total` cuando la ventana de ranking FTS se truncó: ahí se muestran solo
   * los `total` más relevantes. Ausente en respuestas que no lo informan.
   */
  totalCoincidencias?: number;
  totalPages: number;
}

export interface BusquedaLeyesResponse extends BusquedaEnvelope {
  data: BusquedaLeyHit[];
}

export async function buscarLeyes(
  q: string,
  page = 1,
  pageSize = 20,
  signal?: AbortSignal,
): Promise<BusquedaLeyesResponse> {
  const url = `${API_URL}/api/buscar/leyes?q=${encodeURIComponent(q)}&page=${page}&pageSize=${pageSize}`;
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Error ${res.status} al consultar ${url}`);
  }
  return res.json();
}

/** Ejemplos que funcionan contra el corpus real (leyes 1985→hoy). */
export const EJEMPLOS = [
  'inquilino que no paga el alquiler',
  'violencia de género medidas cautelares',
  'normas sobre el campo después de 2015',
  'ley 19.889',
];

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'set', 'oct', 'nov', 'dic'];

function formatearFecha(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getUTCDate()} ${MESES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function formatearNumeroLey(n: number): string {
  return `N° ${n.toLocaleString('es-UY')}`;
}

/** "N° 19.889" para leyes, "N° 7/25" para decretos (numeración reinicia cada año). */
function formatearNumeroNorma(tipoNorma: TipoNorma, numero: number, anioNorma: number | null): string {
  if (tipoNorma === 'decreto') {
    const anioCorto = anioNorma != null ? String(anioNorma).slice(-2) : '';
    return `N° ${numero}${anioCorto ? `/${anioCorto}` : ''}`;
  }
  return formatearNumeroLey(numero);
}

/** Título por defecto cuando IMPO no trae uno: "Ley 19.889" / "Decreto 7/2025". */
function tituloPorDefecto(tipoNorma: TipoNorma, numero: number, anioNorma: number | null): string {
  return tipoNorma === 'decreto' ? `Decreto ${numero}/${anioNorma ?? ''}` : `Ley ${numero}`;
}

/** Link a la ficha de IMPO: /bases/leyes/ para leyes, /bases/decretos/ para decretos. */
function urlImpo(tipoNorma: TipoNorma, numero: number, anio: number | null, anioNorma: number | null): string {
  if (tipoNorma === 'decreto') {
    const año = anioNorma ?? anio;
    return año ? `https://www.impo.com.uy/bases/decretos/${numero}-${año}` : 'https://www.impo.com.uy/';
  }
  return anio ? `https://www.impo.com.uy/bases/leyes/${numero}-${anio}` : 'https://www.impo.com.uy/';
}

// ── Búsqueda de artículos: GET /api/buscar/articulos ────────
// Híbrida en el backend: FTS + semántica (pgvector) fusionadas
// con RRF; cada hit declara su origen (fts/semantica/ambos).

export interface BusquedaArticuloHit {
  id: number;
  fuente_id: string;
  ordinal: number;
  numero: string;
  texto: string;
  notas: string | null;
  numero_ley: number;
  tipo_norma: TipoNorma;
  anio_norma: number | null;
  titulo: string | null;
  fecha_promulgacion: string | null;
  rank: number | null;
  fragmento: string | null;
  origen: 'fts' | 'semantica' | 'ambos';
}

export interface BusquedaArticulosResponse extends BusquedaEnvelope {
  semantica: boolean;
  data: BusquedaArticuloHit[];
}

export async function buscarArticulos(
  q: string,
  page = 1,
  pageSize = 20,
  signal?: AbortSignal,
): Promise<BusquedaArticulosResponse> {
  const url = `${API_URL}/api/buscar/articulos?q=${encodeURIComponent(q)}&page=${page}&pageSize=${pageSize}`;
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Error ${res.status} al consultar ${url}`);
  }
  return res.json();
}

/** Adapta un hit de artículo al shape Norma que consumen las cards. */
export function articuloHitANorma(hit: BusquedaArticuloHit): Norma {
  const año = hit.fecha_promulgacion ? new Date(hit.fecha_promulgacion).getUTCFullYear() : null;
  const fragmento = hit.fragmento ?? hit.texto.slice(0, 280);
  const esDecreto = hit.tipo_norma === 'decreto';
  return {
    id: `${hit.fuente_id}#art-art-${hit.numero.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    area: hit.origen === 'semantica' ? 'Relacionado por significado' : (esDecreto ? 'Artículo de decreto' : 'Artículo de ley'),
    estado: null,
    tipo: esDecreto ? 'Decreto' : 'Ley',
    numero: `${formatearNumeroNorma(hit.tipo_norma, hit.numero_ley, hit.anio_norma)} · Art. ${hit.numero}`,
    fecha: formatearFecha(hit.fecha_promulgacion),
    organo: esDecreto ? 'Poder Ejecutivo' : 'Poder Legislativo',
    titulo: `Artículo ${hit.numero} — ${hit.titulo || tituloPorDefecto(hit.tipo_norma, hit.numero_ley, hit.anio_norma)}`,
    resumen: fragmento.replace(/<\/?b>/g, ''),
    fragmento,
    modifica: null,
    referencias: null,
    fuente: 'IMPO',
    fuenteUrl: urlImpo(hit.tipo_norma, hit.numero_ley, año, hit.anio_norma),
    keys: [],
  };
}

// ── Detalle de una ley: GET /api/leyes/:fuenteId ────────────

export interface LeyArticulo {
  ordinal: number;
  numero: string;
  texto: string;
  notas: string | null;
}

export interface LeyDetalleResponse {
  id: number;
  fuente_id: string;
  numero_ley: number;
  tipo_norma: TipoNorma;
  anio_norma: number | null;
  titulo: string | null;
  resumen: string | null;
  temas: string[] | null;
  fecha_promulgacion: string | null;
  fecha_publicacion: string | null;
  firmantes: string | null;
  acceso: 'completo' | 'sin_acceso' | 'sin_texto';
  texto_completo: string | null;
  fecha_normalizacion: string;
  articulos: LeyArticulo[];
}

/** null si la ley no está normalizada todavía (404). */
export async function fetchLeyDetalle(fuenteId: string): Promise<LeyDetalleResponse | null> {
  const url = `${API_URL}/api/leyes/${encodeURIComponent(fuenteId)}`;
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Error ${res.status} al consultar ${url}`);
  }
  return res.json();
}

/**
 * Los textos de IMPO suelen abrir cada artículo con su título entre
 * paréntesis: "(Legítima Defensa).-\n\n...". Lo extraemos como título
 * de la card del artículo y lo quitamos del cuerpo.
 */
function separarTituloArticulo(texto: string): { title: string; text: string } {
  const m = texto.match(/^\(([^)]{1,120})\)\.?-?\s*/);
  if (m) {
    return { title: m[1].trim(), text: texto.slice(m[0].length).trim() };
  }
  return { title: '', text: texto };
}

function articuloAArticle(a: LeyArticulo): Article {
  const { title, text } = separarTituloArticulo(a.texto);
  return {
    num: `Art. ${a.numero}`,
    title,
    text: a.notas ? `${text}\n\n${a.notas}` : text,
  };
}

/** Adapta el detalle del backend al shape NormaDetalle de la página de norma. */
export function detalleANorma(d: LeyDetalleResponse): NormaDetalle {
  const año = d.fecha_promulgacion ? new Date(d.fecha_promulgacion).getUTCFullYear() : null;
  const esDecreto = d.tipo_norma === 'decreto';
  let articles: Article[] = d.articulos.map(articuloAArticle);
  if (!articles.length && d.texto_completo) {
    articles = [{ num: 'Texto', title: '', text: d.texto_completo }];
  }
  return {
    id: d.fuente_id,
    estado: 'vigente',
    area: temaComoArea(d.temas),
    tipo: esDecreto ? 'Decreto' : 'Ley',
    numero: formatearNumeroNorma(d.tipo_norma, d.numero_ley, d.anio_norma),
    fecha: formatearFecha(d.fecha_promulgacion),
    organo: esDecreto ? 'Poder Ejecutivo' : 'Poder Legislativo',
    titulo: d.titulo || tituloPorDefecto(d.tipo_norma, d.numero_ley, d.anio_norma),
    resumen: d.resumen || (d.firmantes ? `Firmantes: ${d.firmantes}` : ''),
    fuente: 'IMPO',
    fuenteUrl: urlImpo(d.tipo_norma, d.numero_ley, año, d.anio_norma),
    versiones: [{
      id: 'consolidado',
      date: (d.fecha_promulgacion ?? d.fecha_normalizacion).slice(0, 10),
      dateLabel: formatearFecha(d.fecha_normalizacion),
      kind: 'original',
      label: 'Texto consolidado',
      current: true,
      articles,
    }],
  };
}

/** Capitaliza una rama del derecho para mostrarla como área ("laboral" → "Laboral"). */
function temaComoArea(temas: string[] | null): string {
  const t = temas?.[0];
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Ley nacional';
}

/** Adapta un hit del backend al shape Norma que consumen las cards.
 * Si la ley ya tiene resumen en lenguaje claro (Gemini), se muestra
 * ese; si no, se cae al fragmento resaltado del FTS. */
export function hitANorma(hit: BusquedaLeyHit): Norma {
  const año = hit.fecha_promulgacion ? new Date(hit.fecha_promulgacion).getUTCFullYear() : null;
  const tieneResumen = !!hit.resumen;
  const esDecreto = hit.tipo_norma === 'decreto';
  return {
    id: hit.fuente_id,
    area: temaComoArea(hit.temas),
    estado: null,
    tipo: esDecreto ? 'Decreto' : 'Ley',
    numero: formatearNumeroNorma(hit.tipo_norma, hit.numero_ley, hit.anio_norma),
    fecha: formatearFecha(hit.fecha_promulgacion),
    organo: esDecreto ? 'Poder Ejecutivo' : 'Poder Legislativo',
    titulo: hit.titulo || tituloPorDefecto(hit.tipo_norma, hit.numero_ley, hit.anio_norma),
    resumen: tieneResumen ? hit.resumen! : (hit.fragmento ? hit.fragmento.replace(/<\/?b>/g, '') : ''),
    // Con resumen mostramos el texto claro sin marcas; sin él, el snippet resaltado.
    fragmento: tieneResumen ? undefined : (hit.fragmento ?? undefined),
    modifica: null,
    referencias: null,
    fuente: 'IMPO',
    fuenteUrl: urlImpo(hit.tipo_norma, hit.numero_ley, año, hit.anio_norma),
    keys: hit.temas ?? [],
  };
}
