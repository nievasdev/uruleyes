/**
 * Cliente para la API del scraper (../Scrapper/src/server.ts).
 * Consulta la tabla raw_parlamento_leyes_promulgadas, paginada.
 * El payload no está normalizado: viene tal cual lo entrega el
 * endpoint del Parlamento.
 */

const API_URL = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';

export interface RawLeyPayload {
  Fecha?: string;
  Numero_de_Ley?: string;
  Titulo?: string;
  Asunto?: string;
  Texto_Original?: string;
  Texto_Actualizado?: string;
  Leyes_Referenciadas?: string;
  Leyes_que_referencia?: string;
  [key: string]: unknown;
}

export interface RawLeyRow {
  id: number;
  fuente_id: string;
  año_consultado: number;
  fecha_scraping: string;
  payload: RawLeyPayload;
}

export interface RawLeyesResponse {
  data: RawLeyRow[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export async function fetchRawLeyes(page: number, pageSize = 20): Promise<RawLeyesResponse> {
  const url = `${API_URL}/api/raw/parlamento-leyes-promulgadas?page=${page}&pageSize=${pageSize}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Error ${res.status} al consultar ${url}`);
  }
  return res.json();
}

/**
 * Filas de raw_impo_textos_leyes (textos de leyes scrapeados de
 * IMPO). El listado viene sin el campo html (pesa decenas de KB
 * por fila); solo metadata + html_length.
 */
export interface RawTextoRow {
  id: number;
  fuente_id: string;
  url: string;
  estado: 'completado' | 'error';
  error_msg: string | null;
  fecha_scraping: string;
  html_length: number | null;
}

export interface RawTextosResponse {
  data: RawTextoRow[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export async function fetchRawTextos(page: number, pageSize = 20): Promise<RawTextosResponse> {
  const url = `${API_URL}/api/raw/impo-textos-leyes?page=${page}&pageSize=${pageSize}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Error ${res.status} al consultar ${url}`);
  }
  return res.json();
}

/** Detalle de un texto: la misma fila pero con el html completo. */
export interface RawTextoDetalle {
  id: number;
  fuente_id: string;
  url: string;
  estado: 'completado' | 'error';
  html: string | null;
  error_msg: string | null;
  fecha_scraping: string;
}

export async function fetchRawTexto(fuenteId: string): Promise<RawTextoDetalle> {
  const url = `${API_URL}/api/raw/impo-textos-leyes/${encodeURIComponent(fuenteId)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Error ${res.status} al consultar ${url}`);
  }
  return res.json();
}
