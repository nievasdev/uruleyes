import type { ComponentChildren } from 'preact';
import type { Norma, EstadoNorma } from '../types';
import { IconExternal } from './Icons';
import { AreaIcon, areaMeta } from './Icons';

/**
 * Renderiza un fragmento de ts_headline del backend: los términos
 * macheados (incluidos sinónimos expandidos) vienen entre <b></b>.
 */
function renderFragmento(frag: string): ComponentChildren {
  const parts = frag.split(/<b>|<\/b>/);
  if (parts.length === 1) return frag;
  return <>{parts.map((p, i) => i % 2 === 1 ? <mark key={i} className="ul-highlight">{p}</mark> : p)}</>;
}

function highlight(text: string, query: string): ComponentChildren {
  const terms = query.trim().split(/\s+/).filter(t => t.length > 2);
  if (!terms.length) return text;
  const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(re);
  if (parts.length === 1) return text;
  return <>{parts.map((p, i) => i % 2 === 1 ? <mark key={i} className="ul-highlight">{p}</mark> : p)}</>;
}

function AreaTag({ area }: { area: string }) {
  const m = areaMeta(area);
  const label = area.replace(/^Derecho\s+/i, '');
  return (
    <span className="ul-card__area" style={{ color: m.color }}>
      <AreaIcon kind={m.kind} size={14} />
      <span>{label}</span>
    </span>
  );
}

function CardStatus({ estado }: { estado: EstadoNorma }) {
  const map: Record<EstadoNorma, [string, string]> = {
    vigente: ['ul-status--vigente', 'Vigente'],
    modificada: ['ul-status--modificada', 'Modificada'],
    derogada: ['ul-status--derogada', 'Derogada'],
  };
  const [cls, label] = map[estado];
  return <span className={'ul-status ' + cls}><span className="ul-status__dot"></span>{label}</span>;
}

export function ResultCard({ n, query = '' }: { n: Norma; query?: string }) {
  const isJuris = n.tipo === 'Sentencia';
  const hasRefs = isJuris ? !!n.cita : !!(n.modifica || n.referencias);

  return (
    <article className="ul-card">

      {/* Row 1: rama del derecho + badge de estado */}
      <div className="ul-card__row-area">
        <AreaTag area={n.area} />
        {!isJuris && n.estado && n.estado !== 'vigente' && <CardStatus estado={n.estado} />}
      </div>

      {/* Row 2: tipo · número · fecha · organismo */}
      <div className="ul-card__meta">
        <span>{n.tipo}</span>
        <span className="ul-card__dot">·</span>
        <span>{n.numero}</span>
        <span className="ul-card__dot">·</span>
        <span>{n.fecha}</span>
        <span className="ul-card__dot">·</span>
        <span>{n.organo}</span>
      </div>

      {/* Row 3: título principal */}
      <h2 className="ul-card__title"><a href={'/norma/' + n.id}>{n.titulo}</a></h2>

      {/* Row 4: resumen */}
      <p className="ul-card__claro">{n.fragmento ? renderFragmento(n.fragmento) : highlight(n.resumen, query)}</p>

      {/* Row 5: refs + enlace externo, todo alineado a la izquierda */}
      <div className="ul-card__bottom">
        <div className="ul-card__remisiones">
          {isJuris ? (
            n.cita && <span><span className="ul-card__remi-k">Cita:</span> {n.cita}</span>
          ) : (
            <>
              {n.modifica && <span><span className="ul-card__remi-k">Modifica:</span> {n.modifica}</span>}
              {n.modifica && n.referencias && <span className="ul-card__dot">·</span>}
              {n.referencias && <span><span className="ul-card__remi-k">Ref:</span> {n.referencias}</span>}
            </>
          )}
          {hasRefs && <span className="ul-card__dot">·</span>}
          <a className="ul-card__source-link" href={n.fuenteUrl} target="_blank" rel="noopener noreferrer">
            {isJuris ? 'Ver fallo oficial' : `Ver texto oficial en ${n.fuente}`} <IconExternal size={13} />
          </a>
        </div>
      </div>

    </article>
  );
}

export function SkeletonCard() {
  return (
    <div className="ul-card ul-skel" aria-hidden="true">
      {/* area row */}
      <div className="ul-card__row-area">
        <span className="ul-skel__line" style={{ width: '96px', height: '13px' }} />
      </div>
      {/* fila 2: meta (tipo · numero · fecha · organo) — mb: var(--sp-2)=8px */}
      <span className="ul-skel__line" style={{ width: '58%', height: '12px', marginBottom: '8px' }} />
      {/* fila 3: título — mb: 4px */}
      <span className="ul-skel__line ul-skel__title" style={{ height: '22px', marginBottom: '4px' }} />
      {/* fila 4: resumen 2 líneas — mb: 4px */}
      <span className="ul-skel__line" style={{ width: '97%', height: '14px', marginBottom: '5px' }} />
      <span className="ul-skel__line" style={{ width: '74%', height: '14px', marginBottom: '4px' }} />
      {/* fila 5: remisiones + link en una sola línea */}
      <div className="ul-card__bottom">
        <div className="ul-card__remisiones">
          <span className="ul-skel__line" style={{ width: '210px', height: '12px' }} />
        </div>
      </div>
    </div>
  );
}
