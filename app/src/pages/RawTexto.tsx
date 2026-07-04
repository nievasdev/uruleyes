import { useEffect, useState } from 'preact/hooks';
import { useRoute } from 'preact-iso';
import { IconArrow, IconExternal } from '../components/Icons';
import { fetchRawTexto } from '../data/raw';
import type { RawTextoDetalle } from '../data/raw';

/**
 * Inserta un <base> apuntando a IMPO para que los recursos
 * relativos del HTML guardado (CSS, imágenes) resuelvan contra
 * el sitio original al renderizarlo en el iframe.
 */
function conBaseImpo(html: string): string {
  return html.replace(/<head([^>]*)>/i, '<head$1><base href="https://www.impo.com.uy/" target="_blank">');
}

export function RawTexto() {
  const { params } = useRoute();
  const fuenteId = params.fuenteId;

  const [detalle, setDetalle] = useState<RawTextoDetalle | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetchRawTexto(fuenteId)
      .then(res => { if (!cancelled) setDetalle(res); })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });

    return () => { cancelled = true; };
  }, [fuenteId]);

  return (
    <main className="ul-main">
      <div className="ul-wrap ul-results ul-raw">
        <a className="ul-textbtn" href="/raw/textos" style={{ marginBottom: 'var(--sp-4)' }}>
          <IconArrow size={16} /> Volver al listado
        </a>

        <h1 className="ul-raw__title">Texto: {fuenteId}</h1>

        {detalle && (
          <p className="ul-results__count">
            <span
              className={`ul-raw__estado ul-raw__estado--${detalle.estado}`}
              title={detalle.error_msg ?? undefined}
            >
              {detalle.estado}
            </span>
            {' '}· scrapeado {detalle.fecha_scraping.slice(0, 16).replace('T', ' ')}
            {' '}·{' '}
            <a className="ul-raw__fuente-link" href={detalle.url} target="_blank" rel="noopener noreferrer">
              Ver en IMPO <IconExternal size={12} />
            </a>
          </p>
        )}

        {loading && <p className="ul-results__count">Cargando…</p>}
        {error && <p className="ul-raw__error">Error consultando la API: {error}</p>}

        {detalle?.estado === 'error' && (
          <p className="ul-raw__error">
            El scraping de este texto falló: {detalle.error_msg ?? '(sin detalle)'}.
            Se reintenta automáticamente en la próxima corrida.
          </p>
        )}

        {detalle?.html && (
          <iframe
            className="ul-raw__visor"
            title={`Texto de ${fuenteId} (IMPO)`}
            sandbox="allow-popups"
            srcDoc={conBaseImpo(detalle.html)}
          />
        )}
      </div>
    </main>
  );
}
