// norma-historial.jsx — pestaña Historial (timeline + ver a fecha + diff) y Referencias.
const { useState: useStateH } = React;

/* ---------- Render de tokens de diff ---------- */
function DiffText({ tokens }) {
  return (
    <p className="nm-diff__p">
      {tokens.map((tk, i) => {
        if (tk.t === 'add') return <ins key={i}>{tk.s}</ins>;
        if (tk.t === 'del') return <del key={i}>{tk.s}</del>;
        return <span key={i}>{tk.s}</span>;
      })}
    </p>
  );
}

/* ---------- Panel de comparación / diff ---------- */
function DiffPanel({ norma, fromVer, toVer, onClose }) {
  const arts = diffVersions(fromVer, toVer).filter(a => a.type !== 'igual');
  const igualCount = diffVersions(fromVer, toVer).filter(a => a.type === 'igual').length;
  return (
    <div className="nm-diff">
      <div className="nm-diff__bar">
        <span className="nm-diff__title">Cambios · {fromVer.label} ({fromVer.dateLabel}) → {toVer.label} ({toVer.dateLabel})</span>
        <div className="nm-diff__legend">
          <span><span className="nm-diff__sw" style={{ background: 'var(--add-bg)', boxShadow: 'inset 0 0 0 1px var(--add)' }}></span>Agregado</span>
          <span><span className="nm-diff__sw" style={{ background: 'var(--del-bg)', boxShadow: 'inset 0 0 0 1px var(--del)' }}></span>Quitado</span>
          <button className="nm-diff__close" onClick={onClose}>Cerrar ✕</button>
        </div>
      </div>
      <div className="nm-diff__recon">
        <IconAlert size={16} />
        <div>Comparación entre textos reconstruidos. Sirve para entender qué cambió; no reemplaza el texto oficial.{' '}
          <a href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO ↗</a></div>
      </div>
      <div className="nm-diff__body">
        {arts.map(a => (
          <div key={a.num} className="nm-diff__art">
            <div className="nm-diff__art-head">
              <span className="nm-diff__art-num">{a.num}</span>
              <span className="nm-diff__art-title">{a.title}</span>
              <span className={'nm-abadge nm-abadge--' + a.type}>{a.type}</span>
            </div>
            <DiffText tokens={a.diff} />
          </div>
        ))}
        {igualCount > 0 && (
          <p className="nm-tl__orig-note">Los demás {igualCount} artículo{igualCount > 1 ? 's' : ''} no cambiaron entre estas dos versiones.</p>
        )}
      </div>
    </div>
  );
}

/* ---------- Pestaña Historial ---------- */
function HistorialTab({ norma, onViewDate }) {
  const versions = norma.versiones;
  const hasChanges = versions.length > 1;
  const [diff, setDiff] = useStateH(null); // { from, to }
  const [cmpFrom, setCmpFrom] = useStateH(versions[0].id);
  const [cmpTo, setCmpTo] = useStateH(versions[versions.length - 1].id);
  const [date, setDate] = useStateH('2024-01-01');

  const byId = (id) => versions.find(v => v.id === id);
  const verIndex = (id) => versions.findIndex(v => v.id === id);

  const openNodeDiff = (ver) => {
    const idx = verIndex(ver.id);
    if (idx <= 0) return;
    setDiff({ from: versions[idx - 1], to: ver });
  };
  const openCompare = () => {
    let a = verIndex(cmpFrom), b = verIndex(cmpTo);
    if (a === b) return;
    if (a > b) [a, b] = [b, a];
    setDiff({ from: versions[a], to: versions[b] });
  };

  const ordered = [...versions].reverse(); // más reciente primero

  return (
    <div className="nm-hist">
      <p className="nm-hist__intro">
        Cada hito es una norma que <strong>modificó</strong> este texto (no las que solo lo mencionan — esas están en Referencias). Abrí “ver cambio” para ver exactamente qué artículos se tocaron.
      </p>

      {hasChanges && (
        <div className="nm-controls">
          <div className="nm-ctrl">
            <label className="nm-ctrl__label" htmlFor="nm-date">Ver el texto a una fecha</label>
            <div className="nm-ctrl__row">
              <input id="nm-date" className="nm-date" type="date" value={date}
                     min={versions[0].date} max={versions[versions.length - 1].date}
                     onChange={(e) => setDate(e.target.value)} />
              <button className="nm-btn" onClick={() => onViewDate(date)}>Ver a esa fecha</button>
            </div>
          </div>
          <div className="nm-ctrl">
            <span className="nm-ctrl__label">Comparar dos versiones</span>
            <div className="nm-ctrl__row">
              <select className="nm-select" value={cmpFrom} onChange={(e) => setCmpFrom(e.target.value)}>
                {versions.map(v => <option key={v.id} value={v.id}>{v.label} · {v.dateLabel}</option>)}
              </select>
              <span style={{ color: 'var(--color-text-muted)' }}>→</span>
              <select className="nm-select" value={cmpTo} onChange={(e) => setCmpTo(e.target.value)}>
                {versions.map(v => <option key={v.id} value={v.id}>{v.label} · {v.dateLabel}</option>)}
              </select>
              <button className="nm-btn nm-btn--ghost" onClick={openCompare}>Ver comparación</button>
            </div>
          </div>
        </div>
      )}

      {diff && <DiffPanel norma={norma} fromVer={diff.from} toVer={diff.to} onClose={() => setDiff(null)} />}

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
          return (
            <li key={v.id} className="nm-tl">
              <span className={'nm-tl__node ' + nodeCls}></span>
              <div className="nm-tl__card">
                <div className="nm-tl__date">{v.dateLabel}</div>
                {isOrig ? (
                  <React.Fragment>
                    <div className="nm-tl__norma">Texto original</div>
                    <p className="nm-tl__orig-note">Versión sancionada. Es el punto de partida del historial.</p>
                  </React.Fragment>
                ) : (
                  <React.Fragment>
                    <div className="nm-tl__norma">
                      {v.normaId
                        ? <a href={'Norma.html?n=' + v.normaId}>{v.tipoNorma} {v.label.replace(/^(Ley|Decreto)\s*/, '')}</a>
                        : v.label}
                    </div>
                    <p className="nm-tl__change">{v.change}</p>
                    <div className="nm-tl__foot">
                      {v.changed && v.changed.length > 0 && (
                        <span className="nm-chip-arts">
                          {v.changed.map(c => <span key={c.art} className={'nm-abadge nm-abadge--' + c.type}>{c.art} · {c.type}</span>)}
                        </span>
                      )}
                      {!isDerog && (
                        <button className="nm-link-change" onClick={() => openNodeDiff(v)}>
                          <IconText size={14} /> ver cambio
                        </button>
                      )}
                    </div>
                  </React.Fragment>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/* ---------- Pestaña Referencias ---------- */
function ReferenciasTab({ norma }) {
  const refs = norma.referencias || [];
  return (
    <div>
      <div className="nm-refs__note">
        <IconInfo size={18} />
        <div>Estas normas <strong>mencionan o citan</strong> esta ley pero <strong>no modifican su texto</strong>. Se listan aparte para no confundirlas con los cambios del historial.</div>
      </div>
      {refs.length === 0 ? (
        <div className="nm-empty-refs">No registramos normas que citen esta ley sin modificarla.</div>
      ) : (
        <div className="nm-refs__list">
          {refs.map((r, i) => (
            <div key={i} className="nm-ref">
              <div className="nm-ref__meta">{r.tipo} · {r.numero} · {r.fecha}</div>
              <div className="nm-ref__title">
                {r.normaId
                  ? <a href={'Norma.html?n=' + r.normaId} style={{ color: 'var(--navy)', textDecoration: 'none', borderBottom: '1.5px solid color-mix(in srgb, var(--gold) 55%, transparent)' }}>{r.titulo}</a>
                  : r.titulo}
              </div>
              <p className="nm-ref__nota">{r.nota}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

Object.assign(window, { DiffPanel, DiffText, HistorialTab, ReferenciasTab });
