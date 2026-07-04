import { useState, useEffect, useRef, useMemo } from 'preact/hooks';
import type { NormaDetalle, NormaVersion, DiffToken } from '../types';
import { IconSeal, IconAlert, IconExternal, IconText } from '../components/Icons';
import { diffVersions, versionAtDate } from '../data/norma-versions';

function slug(num: string) {
  return 'art-' + num.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function RedlineText({ tokens }: { tokens: DiffToken[] }) {
  return (
    <p className="nm-article__text">
      {tokens.map((tk, i) => {
        if (tk.t === 'add') return <ins key={i}>{tk.s}</ins>;
        if (tk.t === 'del') return <del key={i}>{tk.s}</del>;
        return <span key={i}>{tk.s}</span>;
      })}
    </p>
  );
}

type ViewMode =
  | { kind: 'vigente' }
  | { kind: 'change'; verId: string }
  | { kind: 'date'; ver: NormaVersion }
  | { kind: 'compare'; from: NormaVersion; to: NormaVersion };

export function TextTab({ norma }: { norma: NormaDetalle }) {
  const versions = norma.versiones;
  const currentVer = versions.find(v => v.current) ?? versions[versions.length - 1];
  const changeVersions = useMemo(() => [...versions].filter(v => v.kind !== 'original').reverse(), [versions]);
  const hasChanges = changeVersions.length > 0;

  const [mode, setMode] = useState<ViewMode>({ kind: 'vigente' });
  const [dateInput, setDateInput] = useState('2024-01-01');
  const [cmpFrom, setCmpFrom] = useState(versions[0].id);
  const [cmpTo, setCmpTo] = useState(versions[versions.length - 1].id);

  const verIndex = (id: string) => versions.findIndex(v => v.id === id);

  const { shown, diffArts, activeId } = useMemo(() => {
    if (mode.kind === 'change') {
      const idx = verIndex(mode.verId);
      if (idx > 0) {
        const ver = versions[idx];
        return { shown: ver, diffArts: diffVersions(versions[idx - 1], ver), activeId: mode.verId };
      }
    }
    if (mode.kind === 'date') {
      return { shown: mode.ver, diffArts: null, activeId: null };
    }
    if (mode.kind === 'compare') {
      return { shown: mode.to, diffArts: diffVersions(mode.from, mode.to), activeId: null };
    }
    return { shown: currentVer, diffArts: null, activeId: null };
  }, [mode, versions, currentVer]);

  const isVigente = mode.kind === 'vigente' && !!shown.current;

  const [active, setActive] = useState<string | null>(null);
  const obsRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    const firstItem = diffArts ? diffArts[0] : shown.articles[0];
    setActive(firstItem ? slug(firstItem.num) : null);
  }, [shown, diffArts]);

  useEffect(() => {
    obsRef.current?.disconnect();
    const els = [...document.querySelectorAll('.nm-article')] as HTMLElement[];
    if (!els.length) return;
    const obs = new IntersectionObserver((entries) => {
      entries.forEach(e => { if (e.isIntersecting) setActive((e.target as HTMLElement).id); });
    }, { rootMargin: '-140px 0px -65% 0px', threshold: 0 });
    els.forEach(el => obs.observe(el));
    obsRef.current = obs;
    return () => obs.disconnect();
  }, [shown, diffArts]);

  const onSelectChange = (ver: NormaVersion) => {
    if (mode.kind === 'change' && mode.verId === ver.id) {
      setMode({ kind: 'vigente' });
    } else {
      setMode({ kind: 'change', verId: ver.id });
    }
  };

  const onViewDate = () => {
    const ver = versionAtDate(norma, dateInput);
    if (ver) setMode({ kind: 'date', ver });
  };

  const onCompare = () => {
    let a = verIndex(cmpFrom), b = verIndex(cmpTo);
    if (a === b) return;
    if (a > b) [a, b] = [b, a];
    setMode({ kind: 'compare', from: versions[a], to: versions[b] });
  };

  const tocItems = diffArts
    ? diffArts.map(a => ({ num: a.num, title: a.title }))
    : shown.articles.map(a => ({ num: a.num, title: a.title }));

  const isEmpty = !diffArts && !shown.articles.length;

  return (
    <div className="nm-text-layout">

      {/* LEFT: TOC */}
      <aside className="nm-toc">
        <div className="nm-toc__label">Artículos</div>
        <nav className="nm-toc__list">
          {tocItems.map(a => (
            <a key={a.num} href={'#' + slug(a.num)}
               className={'nm-toc__item' + (active === slug(a.num) ? ' nm-toc__item--active' : '')}>
              <span className="nm-toc__num">{a.num}</span>
              <span>{a.title}</span>
            </a>
          ))}
        </nav>
      </aside>

      {/* CENTER: Articles */}
      <div>
        {/* Banner */}
        {mode.kind === 'vigente' && isVigente ? (
          <div className="nm-textflag nm-textflag--vigente">
            <span className="nm-textflag__k"><IconSeal size={13} /> Texto vigente</span>
            <span className="nm-textflag__body">Versión consolidada en plataforma, al {shown.dateLabel}. Para uso oficial, contrastá con IMPO.</span>
            <a className="nm-textflag__verify" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO <IconExternal size={13} /></a>
          </div>
        ) : mode.kind === 'change' || mode.kind === 'compare' ? (
          <div className="nm-textflag nm-textflag--recon">
            <span className="nm-textflag__k"><IconText size={13} /> Control de cambios</span>
            <span className="nm-textflag__body">
              {mode.kind === 'change'
                ? <>Cambios de <strong>{shown.label}</strong> ({shown.dateLabel}). Texto eliminado aparece tachado; texto incorporado aparece resaltado.</>
                : <>Comparación: <strong>{mode.from.label}</strong> → <strong>{mode.to.label}</strong>. Texto eliminado aparece tachado; texto incorporado aparece resaltado.</>
              }
            </span>
            <a className="nm-textflag__verify" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO <IconExternal size={13} /></a>
          </div>
        ) : mode.kind === 'date' ? (
          <div className="nm-textflag nm-textflag--recon">
            <span className="nm-textflag__k"><IconAlert size={13} /> Texto histórico</span>
            <span className="nm-textflag__body">Texto al <strong>{shown.dateLabel}</strong>. Reconstrucción orientativa — no es texto oficial certificado.</span>
            <a className="nm-textflag__verify" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO <IconExternal size={13} /></a>
          </div>
        ) : (
          <div className="nm-textflag nm-textflag--recon">
            <span className="nm-textflag__k"><IconAlert size={13} /> Texto reconstruido</span>
            <span className="nm-textflag__body">Versión al {shown.dateLabel}. Reconstrucción orientativa — no es texto oficial certificado.</span>
            <a className="nm-textflag__verify" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">Verificar en IMPO <IconExternal size={13} /></a>
          </div>
        )}

        {mode.kind !== 'vigente' && (
          <button className="nm-btn nm-btn--ghost" style={{ marginBottom: 'var(--sp-5)' }}
            onClick={() => setMode({ kind: 'vigente' })}>
            ← Volver al texto vigente
          </button>
        )}

        {isEmpty ? (
          <div className="nm-nochange">
            <p className="nm-nochange__title">Sin texto vigente</p>
            <p style={{ margin: 0 }}>Esta norma fue derogada. Seleccioná el texto original en el panel de cambios para ver el texto, o verificá en la fuente oficial.</p>
          </div>
        ) : (
          <div className="nm-articles">
            {diffArts ? (
              diffArts.map(a => (
                <article key={a.num} id={slug(a.num)} className="nm-article">
                  <div className="nm-article__head">
                    <span className="nm-article__num">{a.num}</span>
                    <h3 className="nm-article__title">{a.title}</h3>
                  </div>
                  {a.type === 'igual'
                    ? <p className="nm-article__text">{a.text}</p>
                    : <RedlineText tokens={a.diff} />
                  }
                </article>
              ))
            ) : (
              shown.articles.map(a => (
                <article key={a.num} id={slug(a.num)} className="nm-article">
                  <div className="nm-article__head">
                    <span className="nm-article__num">{a.num}</span>
                    <h3 className="nm-article__title">{a.title}</h3>
                  </div>
                  <p className="nm-article__text">{a.text}</p>
                </article>
              ))
            )}
          </div>
        )}
      </div>

      {/* RIGHT: Changes panel */}
      <aside className="nm-changes">
        <div className="nm-changes__label">Historial</div>

        {!hasChanges ? (
          <p className="nm-changes__empty">Sin modificaciones registradas desde su sanción.</p>
        ) : (
          <div className="nm-changes__list">
            {changeVersions.map(v => {
              const isActive = activeId === v.id;
              const isDerog = v.kind === 'derogacion';
              return (
                <button
                  key={v.id}
                  className={'nm-changes__entry' + (isActive ? ' nm-changes__entry--active' : '')}
                  onClick={() => onSelectChange(v)}
                >
                  <div className="nm-changes__entry-date">{v.dateLabel}</div>
                  <div className="nm-changes__entry-name">
                    {v.normaId
                      ? <>{v.tipoNorma} {v.label.replace(/^(Ley|Decreto)\s*/, '')}</>
                      : v.label}
                  </div>
                  {v.changed && v.changed.length > 0 && (
                    <div className="nm-changes__entry-arts">
                      {v.changed.map(c => {
                        const artTitle = v.articles.find(a => a.num === c.art)?.title;
                        return (
                          <span key={c.art} style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', flexWrap: 'wrap' }}>
                            <span className={'nm-abadge nm-abadge--' + c.type}>{c.art}</span>
                            {c.type === 'agregado' && artTitle && (
                              <span className="nm-changes__art-title">— {artTitle}</span>
                            )}
                          </span>
                        );
                      })}
                    </div>
                  )}
                  {isDerog && (
                    <div className="nm-changes__entry-arts">
                      <span className="nm-abadge nm-abadge--derogado">derogada</span>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {hasChanges && (
          <>
            <div className="nm-changes__sep" />
            <div className="nm-changes__tools">
              <div className="nm-changes__tool">
                <div className="nm-changes__tool-label">Ver a una fecha</div>
                <div className="nm-changes__tool-row">
                  <input
                    className="nm-date" type="date" value={dateInput}
                    min={versions[0].date} max={versions[versions.length - 1].date}
                    style={{ flex: 1, minWidth: 0 }}
                    onInput={(e) => setDateInput((e.target as HTMLInputElement).value)}
                  />
                </div>
                <button className="nm-btn" style={{ width: '100%' }} onClick={onViewDate}>Ver ese texto</button>
              </div>

              <div className="nm-changes__tool">
                <div className="nm-changes__tool-label">Comparar versiones</div>
                <select className="nm-select" style={{ width: '100%' }} value={cmpFrom}
                  onChange={(e) => setCmpFrom((e.target as HTMLSelectElement).value)}>
                  {versions.map(v => <option key={v.id} value={v.id}>{v.label} · {v.dateLabel}</option>)}
                </select>
                <select className="nm-select" style={{ width: '100%' }} value={cmpTo}
                  onChange={(e) => setCmpTo((e.target as HTMLSelectElement).value)}>
                  {versions.map(v => <option key={v.id} value={v.id}>{v.label} · {v.dateLabel}</option>)}
                </select>
                <button className="nm-btn nm-btn--ghost" style={{ width: '100%' }} onClick={onCompare}>Comparar</button>
              </div>
            </div>
          </>
        )}
      </aside>

    </div>
  );
}
