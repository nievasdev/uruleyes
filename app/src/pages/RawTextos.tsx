import { IconArrow, IconExternal } from '../components/Icons';
import { fetchRawTextos } from '../data/raw';
import type { RawTextoRow } from '../data/raw';
import { usePaginado } from '../hooks/usePaginado';

const PAGE_SIZE = 20;

function formatearKb(bytes: number | null): string {
  if (bytes == null) return '—';
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatearFecha(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

function TextoFila({ row }: { row: RawTextoRow }) {
  return (
    <tr>
      <td className="ul-rawtable__num">
        <a href={`/raw/textos/${row.fuente_id}`}>{row.fuente_id.replace('parlamento-ley-', '')}</a>
      </td>
      <td>
        <span
          className={`ul-raw__estado ul-raw__estado--${row.estado}`}
          title={row.error_msg ?? undefined}
        >
          {row.estado}
        </span>
      </td>
      <td className="ul-rawtable__centrado">{formatearKb(row.html_length)}</td>
      <td className="ul-rawtable__fecha">{formatearFecha(row.fecha_scraping)}</td>
      <td className="ul-rawtable__titulo">{row.error_msg ?? ''}</td>
      <td className="ul-rawtable__links">
        {row.estado === 'completado' && (
          <a href={`/raw/textos/${row.fuente_id}`} title="Leer el texto guardado">
            Leer
          </a>
        )}
        <a href={row.url} target="_blank" rel="noopener noreferrer" title="Fuente oficial (IMPO)">
          IMPO <IconExternal size={12} />
        </a>
      </td>
    </tr>
  );
}

export function RawTextos() {
  const { page, setPage, rows, total, totalPages, loading, error } =
    usePaginado(fetchRawTextos, PAGE_SIZE);

  const desde = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const hasta = Math.min(page * PAGE_SIZE, total);

  return (
    <main className="ul-main">
      <div className="ul-wrap ul-results ul-raw">
        <a className="ul-textbtn" href="/" style={{ marginBottom: 'var(--sp-4)' }}>
          <IconArrow size={16} /> Volver al buscador
        </a>

        <h1 className="ul-raw__title">Raw: Textos de Leyes (IMPO)</h1>
        <nav className="ul-raw__tabs">
          <a href="/raw" className="ul-raw__tab">Leyes promulgadas</a>
          <a href="/raw/textos" className="ul-raw__tab ul-raw__tab--active">Textos (IMPO)</a>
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
                  <th>Estado</th>
                  <th>Tamaño</th>
                  <th>Scrapeado</th>
                  <th>Error</th>
                  <th>Fuente</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => <TextoFila key={row.id} row={row} />)}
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
