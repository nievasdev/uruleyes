import { useState, useEffect } from 'preact/hooks';
import { LogoUL } from './Icons';
import { useHeader } from '../context/header';

const PT_MAX = 21;
const PT_MIN = 2;
const SCROLL_END = 60;

export function Header() {
  const { search, tabs, onHome } = useHeader();
  const isResults = !!onHome;
  const [ptop, setPtop] = useState(PT_MAX);

  useEffect(() => {
    if (!isResults) { setPtop(PT_MAX); return; }
    const update = () => {
      const ratio = Math.min(1, window.scrollY / SCROLL_END);
      setPtop(PT_MAX + (PT_MIN - PT_MAX) * ratio);
    };
    window.addEventListener('scroll', update, { passive: true });
    update();
    return () => window.removeEventListener('scroll', update);
  }, [isResults]);

  const spacerH = isResults ? PT_MAX + 58 + 12 : 58;

  return (
    <>
      <div style={{ height: spacerH + 'px', flexShrink: 0 }} aria-hidden="true" />
      <header className={`ul-header${isResults ? ' ul-header--results' : ''}`}>
        <div
          className="ul-header__inner"
          style={isResults ? { paddingTop: ptop + 'px' } : undefined}
        >
          <a className="ul-brand" href="/" onClick={onHome ? (e) => { e.preventDefault(); onHome(); } : undefined}>
            <LogoUL h={30} />
            <span className="ul-brand__name">Uruleyes</span>
          </a>
          <div className="ul-header__search-col">
            <div className="ul-header__search-wrap">{search}</div>
          </div>
        </div>
      </header>
      {isResults && <div className="ul-header__tabs-row">{tabs}</div>}
    </>
  );
}
