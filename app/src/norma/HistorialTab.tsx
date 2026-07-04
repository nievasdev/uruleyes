import { useState } from 'preact/hooks';
import type { NormaDetalle, NormaVersion } from '../types';
import { IconText } from '../components/Icons';

interface HistorialTabProps {
  norma: NormaDetalle;
  onViewDate: (d: string) => void;
  onViewRedline: (from: NormaVersion, to: NormaVersion) => void;
}

export function HistorialTab({ norma, onViewDate, onViewRedline }: HistorialTabProps) {
  const versions = norma.versiones;
  const hasChanges = versions.length > 1;
  const [cmpFrom, setCmpFrom] = useState(versions[0].id);
  const [cmpTo, setCmpTo] = useState(versions[versions.length - 1].id);
  const [date, setDate] = useState('2024-01-01');

  const verIndex = (id: string) => versions.findIndex(v => v.id === id);

  const openCompare = () => {
    let a = verIndex(cmpFrom), b = verIndex(cmpTo);
    if (a === b) return;
    if (a > b) [a, b] = [b, a];
    onViewRedline(versions[a], versions[b]);
  };

  const ordered = [...versions].reverse();

  return (
    <div className="nm-hist">
      <p className="nm-hist__intro">
        Cada hito es una norma que <strong>modificó</strong> este texto (no las que solo lo mencionan — esas están en Referencias). Abrí "ver cambio" para ver exactamente qué artículos se tocaron.
      </p>

      {hasChanges && (
        <div className="nm-controls">
          <div className="nm-ctrl">
            <label className="nm-ctrl__label" htmlFor="nm-date">Ver el texto a una fecha</label>
            <div className="nm-ctrl__row">
              <input id="nm-date" className="nm-date" type="date" value={date}
                     min={versions[0].date} max={versions[versions.length - 1].date}
                     onInput={(e) => setDate((e.target as HTMLInputElement).value)} />
              <button className="nm-btn" onClick={() => onViewDate(date)}>Ver a esa fecha</button>
            </div>
          </div>
          <div className="nm-ctrl">
            <span className="nm-ctrl__label">Comparar dos versiones</span>
            <div className="nm-ctrl__row">
              <select className="nm-select" value={cmpFrom} onChange={(e) => setCmpFrom((e.target as HTMLSelectElement).value)}>
                {versions.map(v => <option key={v.id} value={v.id}>{v.label} · {v.dateLabel}</option>)}
              </select>
              <span style={{ color: 'var(--color-text-muted)' }}>→</span>
              <select className="nm-select" value={cmpTo} onChange={(e) => setCmpTo((e.target as HTMLSelectElement).value)}>
                {versions.map(v => <option key={v.id} value={v.id}>{v.label} · {v.dateLabel}</option>)}
              </select>
              <button className="nm-btn nm-btn--ghost" onClick={openCompare}>Ver comparación</button>
            </div>
          </div>
        </div>
      )}

      {!hasChanges && (
        <div className="nm-nochange">
          <p className="nm-nochange__title">Sin modificaciones</p>
          <p style={{ margin: 0 }}>Desde su entrada en vigencia, esta norma no registra cambios en su texto.</p>
        </div>
      )}

      <ul className="nm-timeline">
        {ordered.map((v) => {
          const isOrig = v.kind === 'original';
          const isDerog = v.kind === 'derogacion';
          const nodeCls = isOrig ? 'nm-tl__node--orig' : isDerog ? 'nm-tl__node--derog' : 'nm-tl__node--mod';
          const idx = verIndex(v.id);
          return (
            <li key={v.id} className="nm-tl">
              <span className={'nm-tl__node ' + nodeCls}></span>
              <div className="nm-tl__card">
                <div className="nm-tl__date">{v.dateLabel}</div>
                {isOrig ? (
                  <>
                    <div className="nm-tl__norma">Texto original</div>
                    <p className="nm-tl__orig-note">Versión sancionada. Es el punto de partida del historial.</p>
                  </>
                ) : (
                  <>
                    <div className="nm-tl__norma">
                      {v.normaId
                        ? <a href={'/norma/' + v.normaId}>{v.tipoNorma} {v.label.replace(/^(Ley|Decreto)\s*/, '')}</a>
                        : v.label}
                    </div>
                    <p className="nm-tl__change">{v.change}</p>
                    <div className="nm-tl__foot">
                      {v.changed && v.changed.length > 0 && (
                        <span className="nm-chip-arts">
                          {v.changed.map(c => <span key={c.art} className={'nm-abadge nm-abadge--' + c.type}>{c.art} · {c.type}</span>)}
                        </span>
                      )}
                      {!isDerog && idx > 0 && (
                        <button className="nm-link-change" onClick={() => onViewRedline(versions[idx - 1], v)}>
                          <IconText size={14} /> ver cambio
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
