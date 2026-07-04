import { useState, useRef, useEffect, useCallback } from 'preact/hooks';
import { SearchBar } from '../components/SearchBar';
import { ResultCard, SkeletonCard } from '../components/ResultCard';
import { IconSearch, IconArrow, IconSeal, LogoUL } from '../components/Icons';
import { buscarLeyes, buscarArticulos, hitANorma, articuloHitANorma, EJEMPLOS } from '../data/buscar';
import type { BusquedaEnvelope } from '../data/buscar';
import type { Norma } from '../types';

type Phase = 'hero' | 'loading' | 'results' | 'noresults' | 'error';
/** Alcance de la búsqueda: contra qué endpoint del backend se consulta. */
type Scope = 'leyes' | 'articulos';

const SCOPES: { key: Scope; label: string }[] = [
  { key: 'leyes', label: 'Leyes' },
  { key: 'articulos', label: 'Artículos' },
];

const PAGE_SIZE = 20;
const PT_MAX = 21;
const PT_MIN = 2;
const SCROLL_END = 60;
const SPACER_H = PT_MAX + 58 + 12;

function ScopeTabs({ active, total, onChange }: {
  active: Scope;
  total: number | null;
  onChange: (s: Scope) => void;
}) {
  return (
    <nav className="ul-tabs" aria-label="Buscar en">
      {SCOPES.map(({ key, label }) => (
        <button
          key={key}
          className={'ul-tab' + (active === key ? ' ul-tab--active' : '')}
          type="button"
          onClick={() => onChange(key)}
        >
          {active === key && total != null ? `${label} (${total})` : label}
        </button>
      ))}
    </nav>
  );
}

function BuscadorHeader({ query, setQuery, onSearch, onHome, tabs }: {
  query: string;
  setQuery: (v: string) => void;
  onSearch: (v: string) => void;
  onHome: () => void;
  tabs: preact.ComponentChildren;
}) {
  const [ptop, setPtop] = useState(PT_MAX);

  useEffect(() => {
    const update = () => {
      const ratio = Math.min(1, window.scrollY / SCROLL_END);
      setPtop(PT_MAX + (PT_MIN - PT_MAX) * ratio);
    };
    window.addEventListener('scroll', update, { passive: true });
    update();
    return () => window.removeEventListener('scroll', update);
  }, []);

  return (
    <>
      <div style={{ height: SPACER_H + 'px', flexShrink: 0 }} aria-hidden="true" />
      <header className="ul-header ul-header--results">
        <div className="ul-header__inner" style={{ paddingTop: ptop + 'px' }}>
          <a className="ul-brand" href="/" onClick={(e) => { e.preventDefault(); onHome(); }}>
            <LogoUL h={30} />
            <h1 className="ul-brand__name">Uruleyes</h1>
          </a>
          <div className="ul-header__search-col">
            <div className="ul-header__search-wrap">
              <SearchBar value={query} onChange={setQuery} onSubmit={onSearch} hero={false} onHome={onHome} />
            </div>
          </div>
        </div>
      </header>
      <div className="ul-header__tabs-row">{tabs}</div>
    </>
  );
}

export function Buscador() {
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [phase, setPhase] = useState<Phase>('hero');
  const [results, setResults] = useState<Norma[]>([]);
  const [meta, setMeta] = useState<BusquedaEnvelope | null>(null);
  const [semantica, setSemantica] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [scope, setScope] = useState<Scope>('leyes');
  const inputRef = useRef<HTMLInputElement>(null);
  const aborter = useRef<AbortController | null>(null);

  const fetchPage = useCallback(async (term: string, sc: Scope, page: number, signal?: AbortSignal) => {
    if (sc === 'articulos') {
      const res = await buscarArticulos(term, page, PAGE_SIZE, signal);
      return { meta: res as BusquedaEnvelope, normas: res.data.map(articuloHitANorma), semantica: res.semantica };
    }
    const res = await buscarLeyes(term, page, PAGE_SIZE, signal);
    return { meta: res as BusquedaEnvelope, normas: res.data.map(hitANorma), semantica: false };
  }, []);

  const runSearch = useCallback((q?: string, sc?: Scope) => {
    const term = (q ?? query).trim();
    const alcance = sc ?? scope;
    if (!term) { setPhase('hero'); setSubmitted(''); return; }
    setSubmitted(term);
    setQuery(term);
    setPhase('loading');
    aborter.current?.abort();
    const ctrl = new AbortController();
    aborter.current = ctrl;
    fetchPage(term, alcance, 1, ctrl.signal)
      .then(({ meta, normas, semantica }) => {
        if (ctrl.signal.aborted) return;
        setMeta(meta);
        setSemantica(semantica);
        setResults(normas);
        setPhase(normas.length ? 'results' : 'noresults');
      })
      .catch(err => {
        if (ctrl.signal.aborted) return;
        console.error('Error buscando:', err);
        setPhase('error');
      });
  }, [query, scope, fetchPage]);

  const changeScope = useCallback((sc: Scope) => {
    if (sc === scope) return;
    setScope(sc);
    if (submitted) runSearch(submitted, sc);
  }, [scope, submitted, runSearch]);

  const loadMore = useCallback(() => {
    if (!meta || meta.page >= meta.totalPages || loadingMore) return;
    setLoadingMore(true);
    fetchPage(meta.q, scope, meta.page + 1)
      .then(({ meta, normas }) => {
        setMeta(meta);
        setResults(prev => [...prev, ...normas]);
      })
      .catch(err => console.error('Error cargando más resultados:', err))
      .finally(() => setLoadingMore(false));
  }, [meta, scope, loadingMore, fetchPage]);

  const resetToHero = useCallback(() => {
    aborter.current?.abort();
    setQuery(''); setSubmitted(''); setResults([]); setMeta(null); setPhase('hero'); setScope('leyes');
    setTimeout(() => inputRef.current?.focus(), 60);
  }, []);

  const tabs = (phase === 'results' || phase === 'loading' || phase === 'noresults')
    ? <ScopeTabs active={scope} total={phase === 'results' ? meta?.total ?? null : null} onChange={changeScope} />
    : undefined;

  return (
    <>
      {phase !== 'hero' && (
        <BuscadorHeader
          query={query}
          setQuery={setQuery}
          onSearch={runSearch}
          onHome={resetToHero}
          tabs={tabs}
        />
      )}
      <main className="ul-main">
        {phase === 'hero' && (
          <HeroState query={query} setQuery={setQuery} onSubmit={runSearch} inputRef={inputRef} />
        )}
        {phase !== 'hero' && (
          <div className="ul-wrap ul-results">
            {phase === 'loading' && <LoadingState />}
            {phase === 'results' && (
              <ResultsState
                results={results}
                query={submitted}
                meta={meta}
                semantica={semantica}
                onLoadMore={loadMore}
                loadingMore={loadingMore}
                onPick={runSearch}
              />
            )}
            {phase === 'noresults' && (
              <NoResultsState q={submitted} meta={meta} onReset={resetToHero} onPick={runSearch} />
            )}
            {phase === 'error' && <ErrorState onRetry={() => runSearch(submitted)} />}
          </div>
        )}
      </main>
    </>
  );
}

function HeroState({ query, setQuery, onSubmit, inputRef }: {
  query: string;
  setQuery: (v: string) => void;
  onSubmit: (v: string) => void;
  inputRef: preact.RefObject<HTMLInputElement>;
}) {
  useEffect(() => { inputRef.current?.focus(); }, []);
  return (
    <div className="ul-hero">
      <img src="/logo.svg" className="ul-hero__logo" alt="" aria-hidden="true" />
      <div className="ul-hero__eyebrow">Derecho uruguayo · en lenguaje claro</div>
      <h1 className="ul-hero__title">Buscá el derecho como lo decís</h1>
      <div className="ul-hero__searchwrap">
        <SearchBar value={query} onChange={setQuery} onSubmit={onSubmit} hero={true} inputRef={inputRef} />
        <div className="ul-chips">
          <div className="ul-chips__label">Probá con</div>
          {EJEMPLOS.slice(0, 3).map((ex) => (
            <button key={ex} className="ul-chip" type="button" onClick={() => onSubmit(ex)}>{ex}</button>
          ))}
        </div>
      </div>
      <div className="ul-hero__assurance">
        <IconSeal size={15} />
        Solo necesitás tu mail
      </div>
    </div>
  );
}

function LoadingState() {
  const noteRef = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(4);
  const [maxH, setMaxH] = useState<number | null>(null);

  useEffect(() => {
    const compute = () => {
      const top = noteRef.current ? noteRef.current.getBoundingClientRect().bottom : 160;
      const avail = window.innerHeight - top - 40;
      const cardH = 118 + 12;
      setCount(Math.max(2, Math.ceil(avail / cardH) + 1));
      setMaxH(avail);
    };
    compute();
    window.addEventListener('resize', compute);
    return () => window.removeEventListener('resize', compute);
  }, []);

  return (
    <div className="ul-loading">
      <div className="ul-loading__note" ref={noteRef}>
        Buscando…
        <span className="ul-loading__pulse"></span>
      </div>
      <div className="ul-results__list ul-loading__list" style={maxH ? { maxHeight: maxH + 'px' } : undefined}>
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} style={{ opacity: Math.max(0.18, 1 - i * (0.82 / Math.max(1, count - 1))) }}>
            <SkeletonCard />
          </div>
        ))}
      </div>
    </div>
  );
}

/** "¿quisiste decir…?" + "buscando también: …" a partir de los metadatos del backend. */
function SearchMeta({ meta, onPick }: { meta: BusquedaEnvelope | null; onPick: (v: string) => void }) {
  if (!meta) return null;
  const correcciones = Object.entries(meta.correcciones);
  const sinonimos = Object.entries(meta.sinonimos);
  if (!correcciones.length && !sinonimos.length) return null;
  return (
    <div className="ul-results__meta">
      {correcciones.length > 0 && (
        <div className="ul-results__didyoumean">
          ¿Quisiste decir{' '}
          <button
            className="ul-textbtn"
            type="button"
            onClick={() => {
              let q = meta.q;
              correcciones.forEach(([mal, bien]) => { q = q.replace(new RegExp(mal, 'gi'), bien); });
              onPick(q);
            }}
          >
            {correcciones.map(([, bien]) => bien).join(' ')}
          </button>
          ?
        </div>
      )}
      {sinonimos.length > 0 && (
        <div className="ul-results__synonyms">
          Buscando también: {sinonimos.map(([term, syns]) => `${syns.join(', ')} (por "${term}")`).join(' · ')}
        </div>
      )}
    </div>
  );
}

function ResultsState({ results, query, meta, semantica, onLoadMore, loadingMore, onPick }: {
  results: Norma[];
  query: string;
  meta: BusquedaEnvelope | null;
  semantica: boolean;
  onLoadMore: () => void;
  loadingMore: boolean;
  onPick: (v: string) => void;
}) {
  const total = meta?.total ?? results.length;
  const hasMore = !!meta && meta.page < meta.totalPages;
  // Si hay más coincidencias de las navegables (ventana de ranking truncada),
  // lo decimos en vez de mostrar un total que no se puede paginar entero.
  const coincidencias = meta?.totalCoincidencias;
  const truncado = coincidencias != null && coincidencias > total;
  return (
    <div>
      <div className="ul-results__count">
        {truncado
          ? <>{coincidencias!.toLocaleString('es-UY')} coincidencias · mostrando las {total} más relevantes</>
          : <>{total} resultado{total === 1 ? '' : 's'}</>}
        {semantica && <span className="ul-results__semantica"> · incluye resultados por significado</span>}
      </div>
      <SearchMeta meta={meta} onPick={onPick} />
      <div className="ul-results__list">
        {results.map((n) => <ResultCard key={n.id} n={n} query={query} />)}
        {loadingMore && <SkeletonCard />}
      </div>
      {hasMore && !loadingMore && (
        <button className="ul-textbtn ul-results__more" type="button" onClick={onLoadMore}>
          Cargar más resultados
        </button>
      )}
    </div>
  );
}

function ErrorState({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="ul-empty">
      <div className="ul-empty__mark"><IconSearch size={24} /></div>
      <h2 className="ul-empty__title">No pudimos completar la búsqueda</h2>
      <p className="ul-empty__body">
        Hubo un problema al consultar el servidor. Verificá que la API esté corriendo
        e intentá de nuevo.
      </p>
      <button className="ul-textbtn" type="button" onClick={onRetry}>
        <IconArrow size={16} /> Reintentar
      </button>
    </div>
  );
}

function NoResultsState({ q, meta, onReset, onPick }: {
  q: string;
  meta: BusquedaEnvelope | null;
  onReset: () => void;
  onPick: (v: string) => void;
}) {
  return (
    <div className="ul-empty">
      <div className="ul-empty__mark"><IconSearch size={24} /></div>
      <h2 className="ul-empty__title">No encontramos normas para "{q}"</h2>
      <SearchMeta meta={meta} onPick={onPick} />
      <p className="ul-empty__body">
        Probá con otras palabras o quitá términos muy específicos. A veces conviene buscar
        por el tema antes que por el número exacto.
      </p>
      <div className="ul-chips" style={{ marginTop: 0, marginBottom: 'var(--sp-6)' }}>
        <div className="ul-chips__label">Buscá, por ejemplo</div>
        {EJEMPLOS.slice(0, 3).map((ex) => (
          <button key={ex} className="ul-chip" type="button" onClick={() => onPick(ex)}>{ex}</button>
        ))}
      </div>
      <button className="ul-textbtn" type="button" onClick={onReset}>
        <IconArrow size={16} /> Volver al inicio
      </button>
    </div>
  );
}
