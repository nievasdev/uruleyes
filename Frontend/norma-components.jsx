// norma-components.jsx — piezas de la página de la norma.
// Reutiliza iconos y LogoUL de components.jsx.
const { useState, useEffect, useRef } = React;

/* ---------- Iconos extra ---------- */
function IconInfo({ size = 16 }) {
  return (<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><line x1="12" y1="11" x2="12" y2="16" /><circle cx="12" cy="7.6" r="0.6" fill="currentColor" stroke="none" /></svg>);
}
function IconAlert({ size = 18 }) {
  return (<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10.3 3.3 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.3a2 2 0 0 0-3.4 0z" /><line x1="12" y1="9" x2="12" y2="13.5" /><circle cx="12" cy="17" r="0.6" fill="currentColor" stroke="none" /></svg>);
}
function IconHistory({ size = 18 }) {
  return (<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4v5h5" /><path d="M3.5 9a9 9 0 1 1-.6 5" /><polyline points="12 7 12 12 16 14" /></svg>);
}
function IconText({ size = 18 }) {
  return (<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="5" y1="7" x2="19" y2="7" /><line x1="5" y1="12" x2="19" y2="12" /><line x1="5" y1="17" x2="13" y2="17" /></svg>);
}
function IconLink({ size = 18 }) {
  return (<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1" /><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1" /></svg>);
}

/* ---------- Badge de estado ---------- */
function StatusBadge({ estado }) {
  const map = {
    vigente: ['nm-badge--vigente', 'Vigente'],
    modificada: ['nm-badge--modificada', 'Modificada'],
    derogada: ['nm-badge--derogada', 'Derogada'],
  };
  const [cls, label] = map[estado] || map.vigente;
  return (<span className={'nm-badge ' + cls}><span className="nm-badge__dot"></span>{label}</span>);
}

/* ---------- Banner derogada ---------- */
function DerogadaBanner({ d, fuenteUrl }) {
  return (
    <div className="nm-banner" role="alert">
      <span className="nm-banner__icon"><IconAlert size={20} /></span>
      <div>
        <p className="nm-banner__title">Esta norma fue derogada</p>
        <div className="nm-banner__body">
          Derogada por la <strong>{d.norma}</strong> el {d.dateLabel}. {d.nota} Se conserva por su valor histórico.{' '}
          <a href={fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO ↗</a>
        </div>
      </div>
    </div>
  );
}

/* ---------- Encabezado ---------- */
function NormaHeader({ norma }) {
  return (
    <header className="nm-head">
      <div className="nm-head__top">
        <StatusBadge estado={norma.estado} />
        <span className="nm-head__area">{norma.area}</span>
      </div>
      <div className="nm-head__meta">
        <span>{norma.tipo}</span><span className="ul-card__dot">·</span>
        <span>{norma.numero}</span><span className="ul-card__dot">·</span>
        <span>{norma.fecha}</span><span className="ul-card__dot">·</span>
        <span>{norma.organo}</span>
      </div>
      <h1 className="nm-head__title">{norma.titulo}</h1>
      <div className="nm-head__claro-label">En lenguaje claro</div>
      <p className="nm-head__claro">{norma.resumen}</p>
      <div className="nm-source">
        <a className="nm-source__link" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">
          <IconArrow size={16} /> {`Ver texto oficial en ${norma.fuente}`} <IconExternal size={14} />
        </a>
        <span className="ul-seal" title="Enlace verificable a la fuente oficial"><IconSeal size={14} /> Fuente oficial</span>
        <span className="nm-source__note">El texto en plataforma es para lectura cómoda; la fuente oficial es la versión que prevalece.</span>
      </div>
    </header>
  );
}

/* ---------- Tabs ---------- */
function Tabs({ tab, onTab, counts }) {
  const items = [
    ['texto', 'Texto', <IconText size={17} />, null],
    ['historial', 'Historial de cambios', <IconHistory size={17} />, counts.historial],
    ['referencias', 'Referencias', <IconLink size={17} />, counts.referencias],
  ];
  return (
    <div className="nm-tabs" role="tablist">
      {items.map(([k, label, icon, count]) => (
        <button key={k} role="tab" aria-selected={tab === k} className="nm-tab" onClick={() => onTab(k)}>
          {icon}{label}
          {count != null && <span className="nm-tab__count">{count}</span>}
        </button>
      ))}
    </div>
  );
}

/* ---------- TEXTO ---------- */
function TextTab({ norma, shown, isVigente, onClearDate, onVerifyDate }) {
  const [active, setActive] = useState(shown.articles[0] ? slug(shown.articles[0].num) : null);
  const obsRef = useRef(null);

  useEffect(() => {
    const els = [...document.querySelectorAll('.nm-article')];
    if (!els.length) return;
    const obs = new IntersectionObserver((entries) => {
      entries.forEach(e => { if (e.isIntersecting) setActive(e.target.id); });
    }, { rootMargin: '-140px 0px -65% 0px', threshold: 0 });
    els.forEach(el => obs.observe(el));
    obsRef.current = obs;
    return () => obs.disconnect();
  }, [shown]);

  // badges por artículo según la versión mostrada
  const changedMap = {};
  if (shown.changed) shown.changed.forEach(c => changedMap[c.art] = c.type);

  if (!shown.articles.length) {
    return (
      <div className="nm-nochange">
        <p className="nm-nochange__title">Sin texto vigente</p>
        <p style={{ margin: 0 }}>Esta norma fue derogada y no tiene texto en vigor. Podés consultar el último texto reconstruido desde el control “ver a fecha”, o verificar en la fuente oficial.</p>
      </div>
    );
  }

  return (
    <div className="nm-text-layout">
      <aside className="nm-toc">
        <div className="nm-toc__label">Artículos</div>
        <nav className="nm-toc__list">
          {shown.articles.map(a => (
            <a key={a.num} href={'#' + slug(a.num)}
               className={'nm-toc__item' + (active === slug(a.num) ? ' nm-toc__item--active' : '')}>
              <span className="nm-toc__num">{a.num}</span>
              <span>{a.title}</span>
            </a>
          ))}
        </nav>
      </aside>

      <div>
        {isVigente ? (
          <div className="nm-textflag nm-textflag--vigente">
            <span className="nm-textflag__k"><IconSeal size={13} /> Texto vigente</span>
            <span className="nm-textflag__body">Versión consolidada en plataforma, al {shown.dateLabel}. Para uso oficial, contrastá con IMPO.</span>
            <a className="nm-textflag__verify" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO <IconExternal size={13} /></a>
          </div>
        ) : (
          <div className="nm-textflag nm-textflag--recon">
            <span className="nm-textflag__k"><IconAlert size={13} /> Texto reconstruido</span>
            <span className="nm-textflag__body">Así se veía esta norma al <strong>{shown.dateLabel}</strong>. Es una reconstrucción y puede tener diferencias con el original — no es texto oficial certificado.</span>
            <a className="nm-textflag__verify" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO <IconExternal size={13} /></a>
          </div>
        )}
        {!isVigente && (
          <button className="nm-btn nm-btn--ghost" style={{ marginBottom: 'var(--sp-5)' }} onClick={onClearDate}>← Volver al texto vigente</button>
        )}

        <div className="nm-articles">
          {shown.articles.map(a => (
            <article key={a.num} id={slug(a.num)} className="nm-article">
              <div className="nm-article__head">
                <span className="nm-article__num">{a.num}</span>
                <h3 className="nm-article__title">{a.title}</h3>
                {changedMap[a.num] && (<span className={'nm-abadge nm-abadge--' + changedMap[a.num]}>{changedMap[a.num]}</span>)}
              </div>
              <p className="nm-article__text">{a.text}</p>
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}

function slug(num) { return 'art-' + num.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

Object.assign(window, {
  IconInfo, IconAlert, IconHistory, IconText, IconLink,
  StatusBadge, DerogadaBanner, NormaHeader, Tabs, TextTab, slug,
});
