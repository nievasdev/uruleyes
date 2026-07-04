import { IconArrow, IconExternal } from '../components/Icons';
import { fetchRawLeyes } from '../data/raw';
import type { RawLeyRow } from '../data/raw';
import { usePaginado } from '../hooks/usePaginado';

const PAGE_SIZE = 20;

/** Extrae el id numérico del <a href="...ficha-asunto/N">N</a> que viene en Asunto. */
function asuntoUrl(asuntoHtml?: string): string | null {
  if (!asuntoHtml) return null;
  const match = asuntoHtml.match(/href="([^"]+)"/);
  return match ? match[1] : null;
}
function asuntoId(asuntoHtml?: string): string | null {
  if (!asuntoHtml) return null;
  const match = asuntoHtml.match(/>(\d+)</);
  return match ? match[1] : null;
}

const ENTIDADES_HTML: Record<string, string> = {
  '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#39;': "'", '&apos;': "'",
};

/** El Titulo viene con entidades HTML sin escapar (ej. &quot;). Las decodificamos para mostrar. */
function decodeEntidades(texto?: string): string {
  if (!texto) return '';
  return texto.replace(/&quot;|&amp;|&lt;|&gt;|&#39;|&apos;/g, m => ENTIDADES_HTML[m]);
}

function RawFila({ row }: { row: RawLeyRow }) {
  const p = row.payload;
  const asunto = asuntoId(p.Asunto);
  const asuntoHref = asuntoUrl(p.Asunto);

  return (
    <tr>
      <td className="ul-rawtable__num">{p.Numero_de_Ley ?? '—'}</td>
      <td className="ul-rawtable__fecha">{p.Fecha ?? '—'}</td>
      <td className="ul-rawtable__titulo">{decodeEntidades(p.Titulo)}</td>
      <td className="ul-rawtable__centrado">{p.Leyes_Referenciadas ?? '0'}</td>
      <td className="ul-rawtable__centrado">{p.Leyes_que_referencia ?? '0'}</td>
      <td className="ul-rawtable__centrado">
        {asuntoHref
          ? <a href={asuntoHref} target="_blank" rel="noopener noreferrer">{asunto}</a>
          : '—'}
      </td>
      <td className="ul-rawtable__links">
        {p.Texto_Original && (
          <a href={p.Texto_Original} target="_blank" rel="noopener noreferrer" title="Texto original (Parlamento)">
            Original <IconExternal size={12} />
          </a>
        )}
        {p.Texto_Actualizado && (
          <a href={p.Texto_Actualizado} target="_blank" rel="noopener noreferrer" title="Texto actualizado (IMPO)">
            IMPO <IconExternal size={12} />
          </a>
        )}
      </td>
    </tr>
  );
}

export function Raw() {
  const { page, setPage, rows, total, totalPages, loading, error } =
    usePaginado(fetchRawLeyes, PAGE_SIZE);

  const desde = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const hasta = Math.min(page * PAGE_SIZE, total);

  return (
    <main className="ul-main">
      <div className="ul-wrap ul-results ul-raw">
        <a className="ul-textbtn" href="/" style={{ marginBottom: 'var(--sp-4)' }}>
          <IconArrow size={16} /> Volver al buscador
        </a>

        <h1 className="ul-raw__title">Raw: Leyes Promulgadas (Parlamento)</h1>
        <nav className="ul-raw__tabs">
          <a href="/raw" className="ul-raw__tab ul-raw__tab--active">Leyes promulgadas</a>
          <a href="/raw/textos" className="ul-raw__tab">Textos (IMPO)</a>
        </nav>
        <p className="ul-results__count">
          {loading ? 'Cargando…' : `Mostrando ${desde}–${hasta} de ${total}`}
        </p>

        {error && <p className="ul-raw__error">Error consultando la API: {error}</p>}

        {!error && (
          <div className="ul-rawtable__scroll">
            <table className="ul-rawtable">
              <thead>
                <tr>
                  <th>Ley</th>
                  <th>Fecha</th>
                  <th>Título</th>
                  <th>Ref. por</th>
                  <th>Referencia</th>
                  <th>Asunto</th>
                  <th>Fuentes</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => <RawFila key={row.id} row={row} />)}
              </tbody>
            </table>
          </div>
        )}

        <nav className="ul-raw__pager" aria-label="Paginación">
          <button type="button" disabled={page <= 1 || loading} onClick={() => setPage(p => p - 1)}>
            Anterior
          </button>
          <span className="ul-raw__pager-pos">Página {page} de {totalPages}</span>
          <button type="button" disabled={page >= totalPages || loading} onClick={() => setPage(p => p + 1)}>
            Siguiente
          </button>
        </nav>
      </div>
    </main>
  );
}
