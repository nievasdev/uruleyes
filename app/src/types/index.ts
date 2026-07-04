export type EstadoNorma = 'vigente' | 'modificada' | 'derogada';

export interface Norma {
  id: string;
  area: string;
  estado: EstadoNorma | null;
  tipo: string;
  numero: string;
  fecha: string;
  organo: string;
  titulo: string;
  resumen: string;
  /** Fragmento de ts_headline del backend, con términos macheados entre <b></b>. */
  fragmento?: string;
  modifica: string | null;
  referencias: string | null;
  cita?: string | null;
  fuente: string;
  fuenteUrl: string;
  keys: string[];
}

export type DiffTokenType = 'eq' | 'add' | 'del';
export interface DiffToken { t: DiffTokenType; s: string; }

export type ArtChangeType = 'modificado' | 'agregado' | 'derogado';
export interface ArticleChange { art: string; type: ArtChangeType; }

export interface Article {
  num: string;
  title: string;
  text: string;
}

export type VersionKind = 'original' | 'mod' | 'derogacion';

export interface NormaVersion {
  id: string;
  date: string;
  dateLabel: string;
  kind: VersionKind;
  label: string;
  current?: boolean;
  normaId?: string;
  tipoNorma?: string;
  change?: string;
  changed?: ArticleChange[];
  articles: Article[];
}

export type DiffArtType = 'igual' | 'modificado' | 'agregado' | 'derogado';
export interface DiffArticle {
  num: string;
  title: string;
  type: DiffArtType;
  diff: DiffToken[];
  text?: string;
}

export interface Referencia {
  tipo: string;
  numero: string;
  fecha: string;
  titulo: string;
  normaId: string | null;
  nota: string;
}

export interface NormaDerogacion {
  norma: string;
  normaId: string;
  fecha: string;
  dateLabel: string;
  nota: string;
}

export interface NormaDetalle {
  id: string;
  estado: EstadoNorma;
  area: string;
  tipo: string;
  numero: string;
  fecha: string;
  organo: string;
  titulo: string;
  resumen: string;
  fuente: string;
  fuenteUrl: string;
  derogacion?: NormaDerogacion;
  versiones: NormaVersion[];
  referencias?: Referencia[];
}
