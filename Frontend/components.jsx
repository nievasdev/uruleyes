// components.jsx — piezas de UI del buscador Uruleyes.

/* ---------- Iconos funcionales (stroke, currentColor) ---------- */
function IconSearch({ size = 22 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <line x1="16.5" y1="16.5" x2="21" y2="21" />
    </svg>
  );
}
function IconArrow({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="4" y1="12" x2="19" y2="12" />
      <polyline points="13 6 19 12 13 18" />
    </svg>
  );
}
function IconExternal({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 4h6v6" />
      <line x1="20" y1="4" x2="11" y2="13" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </svg>
  );
}
// Sello de fuente oficial: roseta sobria (no es escudo nacional)
function IconSeal({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2.6l2.3 1.5 2.7-.4 1 2.6 2.3 1.5-.8 2.6.8 2.6-2.3 1.5-1 2.6-2.7-.4L12 21.4 9.7 19.9l-2.7.4-1-2.6-2.3-1.5.8-2.6-.8-2.6 2.3-1.5 1-2.6 2.7.4z" />
      <polyline points="9 12 11.2 14.2 15.4 9.6" />
    </svg>
  );
}

/* ---------- Logo: monograma UL con edificio implícito ---------- */
function LogoUL({ h = 36 }) {
  // Navy, base dorada PLANA. Columnas = institución, sin escudo nacional.
  return (
    <svg width={h} height={h} viewBox="0 0 48 48" aria-hidden="true">
      <rect x="2" y="2" width="44" height="44" rx="9" fill="var(--navy)" />
      {/* columnas (edificio implícito) */}
      <g fill="var(--paper)" opacity="0.9">
        <rect x="12" y="17" width="3.4" height="16" rx="1" />
        <rect x="18.5" y="17" width="3.4" height="16" rx="1" />
        <rect x="25" y="17" width="3.4" height="16" rx="1" />
        <rect x="31.6" y="17" width="3.4" height="16" rx="1" />
      </g>
      {/* frontón */}
      <path d="M9 16 L24 9 L39 16 Z" fill="var(--paper)" opacity="0.9" />
      {/* base dorada plana */}
      <rect x="9" y="35" width="30" height="3.6" rx="1.4" fill="var(--gold)" />
    </svg>
  );
}

/* ---------- Header ---------- */
// variant: 'home' (marca + disclaimer) | 'results' (barra compacta tipo Google)
function Header({ variant = 'home', search = null, onHome }) {
  if (variant === 'results') {
    return (
      <header className="ul-header ul-header--results">
        <div className="ul-header__inner ul-header__inner--results">
          <a className="ul-brand" href="#" onClick={(e) => { e.preventDefault(); onHome && onHome(); }}>
            <LogoUL h={34} />
            <span className="ul-brand__name ul-brand__name--sm">Uruleyes</span>
          </a>
          <div className="ul-header__search">{search}</div>
          <span className="ul-header__spacer" aria-hidden="true"></span>
        </div>
      </header>
    );
  }
  return (
    <header className="ul-header">
      <div className="ul-header__inner">
        <a className="ul-brand" href="#" onClick={(e) => e.preventDefault()}>
          <LogoUL h={38} />
          <span className="ul-brand__name">Uruleyes</span>
        </a>
      </div>
    </header>
  );
}

/* ---------- Barra de búsqueda (héroe / compacta) ---------- */
function SearchBar({ value, onChange, onSubmit, hero, inputRef }) {
  return (
    <form
      className={'ul-search' + (hero ? ' ul-search--hero' : '')}
      onSubmit={(e) => { e.preventDefault(); onSubmit(value); }}
      role="search"
    >
      <span className="ul-search__icon" aria-hidden="true"><IconSearch size={hero ? 24 : 21} /></span>
      <input
        ref={inputRef}
        className="ul-search__input"
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Buscá una ley, un decreto o un tema…"
        aria-label="Buscar en la normativa uruguaya"
        autoComplete="off"
        spellCheck="false"
      />
      <button className="ul-search__btn" type="submit" aria-label="Buscar">
        <span className="ul-search__btn-text">Buscar</span>
        <IconArrow size={18} />
      </button>
    </form>
  );
}

/* ---------- Áreas jurídicas: ícono + color apagado (codificación redundante) ---------- */
function AreaIcon({ kind, size = 14 }) {
  const p = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  switch (kind) {
    case 'laboral': // maletín
      return (<svg {...p}><rect x="3" y="7.5" width="18" height="12.5" rx="2" /><path d="M8 7.5V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1.5" /><line x1="3" y1="12.5" x2="21" y2="12.5" /></svg>);
    case 'administrativo': // columnas / edificio
      return (<svg {...p}><path d="M4 9 12 4l8 5z" /><line x1="6" y1="9.5" x2="6" y2="18" /><line x1="10" y1="9.5" x2="10" y2="18" /><line x1="14" y1="9.5" x2="14" y2="18" /><line x1="18" y1="9.5" x2="18" y2="18" /><line x1="3.5" y1="20.5" x2="20.5" y2="20.5" /></svg>);
    case 'comercial': // bolsa
      return (<svg {...p}><path d="M6 8h12l-1 12H7z" /><path d="M9 8a3 3 0 0 1 6 0" /></svg>);
    case 'familia': // dos personas
      return (<svg {...p}><circle cx="9" cy="8" r="3" /><path d="M3.5 20a5.5 5.5 0 0 1 11 0" /><path d="M16 5.5a3 3 0 0 1 0 5" /><path d="M16.5 14.2A5.5 5.5 0 0 1 20.5 19.5" /></svg>);
    case 'civil': // documento
      return (<svg {...p}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><line x1="9" y1="13" x2="15" y2="13" /><line x1="9" y1="17" x2="13" y2="17" /></svg>);
    case 'penal': // balanza
      return (<svg {...p}><line x1="12" y1="3.5" x2="12" y2="20.5" /><line x1="5" y1="7" x2="19" y2="7" /><path d="M5 7 2.6 12h4.8z" /><path d="M19 7l-2.4 5h4.8z" /><line x1="8.5" y1="20.5" x2="15.5" y2="20.5" /></svg>);
    case 'tributario': // porcentaje
      return (<svg {...p}><line x1="19" y1="5" x2="5" y2="19" /><circle cx="7.5" cy="7.5" r="2.2" /><circle cx="16.5" cy="16.5" r="2.2" /></svg>);
    default: // genérico: marca de norma
      return (<svg {...p}><path d="M5 4h10l4 4v12H5z" /><path d="M15 4v4h4" /></svg>);
  }
}

const AREA_META = {
  'derecho laboral':        { kind: 'laboral',        color: 'oklch(0.47 0.05 155)' },  // verde apagado
  'derecho administrativo': { kind: 'administrativo', color: 'oklch(0.47 0.045 250)' }, // azul pizarra
  'derecho comercial':      { kind: 'comercial',      color: 'oklch(0.5 0.055 70)' },   // bronce/ocre
  'derecho de familia':     { kind: 'familia',        color: 'oklch(0.53 0.07 35)' },   // terracota suave
  'derecho civil':          { kind: 'civil',          color: 'oklch(0.48 0.05 330)' },  // ciruela apagado
  'derecho penal':          { kind: 'penal',          color: 'oklch(0.44 0.03 275)' },  // pizarra profundo
  'derecho tributario':     { kind: 'tributario',     color: 'oklch(0.5 0.06 78)' },    // ocre
};
function areaMeta(area) { return AREA_META[(area || '').toLowerCase()] || { kind: 'default', color: 'var(--gray)' }; }

function AreaTag({ area }) {
  const m = areaMeta(area);
  return (
    <span className="ul-card__area" style={{ color: m.color }}>
      <AreaIcon kind={m.kind} size={14} />
      <span>{area}</span>
    </span>
  );
}

/* ---------- Badge de estado compacto ---------- */
function CardStatus({ estado }) {
  const map = {
    vigente: ['ul-status--vigente', 'Vigente'],
    modificada: ['ul-status--modificada', 'Modificada'],
    derogada: ['ul-status--derogada', 'Derogada'],
  };
  const [cls, label] = map[estado] || map.vigente;
  return (<span className={'ul-status ' + cls}><span className="ul-status__dot"></span>{label}</span>);
}

/* ---------- Ficha de resultado (zonas: identidad/estado/relaciones/acción) ---------- */
function ResultCard({ n }) {
  return (
    <article className="ul-card">
      <div className="ul-card__head">
        <AreaTag area={n.area} />
        <span className="ul-card__class-meta">
          <span>{n.tipo}</span><span className="ul-card__dot">·</span>
          <span>{n.numero}</span><span className="ul-card__dot">·</span>
          <span>{n.fecha}</span><span className="ul-card__dot">·</span>
          <span>{n.organo}</span>
        </span>
        <CardStatus estado={n.estado} />
      </div>

      <h3 className="ul-card__title"><a href={'Norma.html?n=' + n.id}>{n.titulo}</a></h3>

      <p className="ul-card__claro">{n.resumen}</p>

      <div className="ul-card__bottom">
        {(n.modifica || n.referencias) ? (
          <div className="ul-card__remisiones">
            {n.modifica && (<span><span className="ul-card__remi-k">Modifica:</span> {n.modifica}</span>)}
            {n.modifica && n.referencias && <span className="ul-card__dot">·</span>}
            {n.referencias && (<span><span className="ul-card__remi-k">Ref:</span> {n.referencias}</span>)}
          </div>
        ) : <span></span>}
        <a className="ul-card__source-link" href={n.fuenteUrl} target="_blank" rel="noopener noreferrer">
          {`Ver texto oficial en ${n.fuente}`} <IconExternal size={13} />
        </a>
      </div>
    </article>
  );
}

/* ---------- Esqueleto de carga (espeja la estructura real de la card) ---------- */
function SkeletonCard() {
  return (
    <div className="ul-card ul-skel" aria-hidden="true">
      <div className="ul-card__head">
        <span className="ul-skel__line" style={{ width: '128px', height: '14px' }}></span>
        <span className="ul-skel__line ul-skel__meta" style={{ height: '13px' }}></span>
        <span className="ul-skel__line ul-skel__status" style={{ width: '74px', height: '20px', borderRadius: 'var(--r-pill)', justifySelf: 'end' }}></span>
      </div>
      <span className="ul-skel__line ul-skel__title" style={{ height: '20px', margin: 'var(--sp-2) 0' }}></span>
      <span className="ul-skel__line" style={{ width: '96%', height: '13px', marginBottom: '7px' }}></span>
      <span className="ul-skel__line" style={{ width: '82%', height: '13px', marginBottom: 'var(--sp-3)' }}></span>
      <div className="ul-card__bottom">
        <span className="ul-skel__line" style={{ width: '180px', height: '12px' }}></span>
        <span className="ul-skel__line ul-skel__action" style={{ width: '150px', height: '13px' }}></span>
      </div>
    </div>
  );
}

Object.assign(window, {
  IconSearch, IconArrow, IconExternal, IconSeal,
  LogoUL, Header, SearchBar, ResultCard, SkeletonCard,
});
