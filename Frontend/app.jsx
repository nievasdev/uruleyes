// app.jsx — Buscador Uruleyes: máquina de estados + tweaks.

const { useState, useRef, useEffect, useCallback } = React;

const SERIF_MAP = {
  'Spectral': "'Spectral', Georgia, serif",
  'Lora': "'Lora', Georgia, serif",
  'Libre Baskerville': "'Libre Baskerville', Georgia, serif",
};
const SANS_MAP = {
  'IBM Plex Sans': "'IBM Plex Sans', system-ui, sans-serif",
  'Source Sans 3': "'Source Sans 3', system-ui, sans-serif",
};

const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{
  "serif": "Spectral",
  "sans": "IBM Plex Sans",
  "density": "regular",
  "showAssurance": true
}/*EDITMODE-END*/;

// Tiempo simulado de búsqueda (la promesa es <1s)
const SEARCH_MS = 720;

function App() {
  const [t, setTweak] = useTweaks(TWEAK_DEFAULTS);
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [phase, setPhase] = useState('hero'); // hero | loading | results | noresults
  const [results, setResults] = useState([]);
  const inputRef = useRef(null);
  const timer = useRef(null);

  // Aplicar tweaks a los tokens
  useEffect(() => {
    const r = document.documentElement;
    r.style.setProperty('--font-serif', SERIF_MAP[t.serif] || SERIF_MAP['Spectral']);
    r.style.setProperty('--font-sans', SANS_MAP[t.sans] || SANS_MAP['IBM Plex Sans']);
    const dens = { compact: ['16px', .85], regular: ['17px', 1], comfy: ['18px', 1.18] }[t.density] || ['17px', 1];
    r.style.setProperty('--fs-body', dens[0]);
    r.style.setProperty('--sp-card', (32 * dens[1]) + 'px');
  }, [t.serif, t.sans, t.density]);

  const runSearch = useCallback((q) => {
    const term = (q ?? query).trim();
    if (!term) { setPhase('hero'); setSubmitted(''); return; }
    setSubmitted(term);
    setQuery(term);
    setPhase('loading');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const found = buscarNormas(term);
      setResults(found);
      setPhase(found.length ? 'results' : 'noresults');
    }, SEARCH_MS);
  }, [query]);

  const resetToHero = useCallback(() => {
    clearTimeout(timer.current);
    setQuery(''); setSubmitted(''); setResults([]); setPhase('hero');
    setTimeout(() => inputRef.current && inputRef.current.focus(), 60);
  }, []);

  // Control de demo (solo prototipo): saltar a cualquier estado
  const demoTo = useCallback((p) => {
    clearTimeout(timer.current);
    if (p === 'hero') return resetToHero();
    if (p === 'loading') { setSubmitted('teletrabajo obligaciones del empleador'); setQuery('teletrabajo obligaciones del empleador'); setPhase('loading'); return; }
    if (p === 'results') {
      const list = ejemploPorRama();
      setSubmitted('una norma de cada rama'); setQuery(''); setResults(list); setPhase('results'); return;
    }
    if (p === 'noresults') {
      const q = 'usucapión de naves espaciales';
      setSubmitted(q); setQuery(q); setResults([]); setPhase('noresults'); return;
    }
  }, [resetToHero]);

  return (
    <div className="ul-app">
      {phase === 'hero'
        ? <Header variant="home" />
        : <Header variant="results" onHome={resetToHero}
            search={<SearchBar value={query} onChange={setQuery} onSubmit={runSearch} hero={false} />} />}
      <main className="ul-main">
        {phase === 'hero' && (
          <HeroState query={query} setQuery={setQuery} onSubmit={runSearch} inputRef={inputRef} showAssurance={t.showAssurance} />
        )}
        {phase !== 'hero' && (
          <div className="ul-wrap ul-results">
            {phase === 'loading' && <LoadingState />}
            {phase === 'results' && <ResultsState results={results} q={submitted} />}
            {phase === 'noresults' && <NoResultsState q={submitted} onReset={resetToHero} onPick={runSearch} />}
          </div>
        )}
      </main>

      <DemoSwitcher phase={phase} onChange={demoTo} />

      <TweaksPanel>
        <TweakSection label="Tipografía" />
        <TweakSelect label="Serif (marca / títulos)" value={t.serif}
          options={Object.keys(SERIF_MAP)} onChange={(v) => setTweak('serif', v)} />
        <TweakSelect label="Sans (interfaz / cuerpo)" value={t.sans}
          options={Object.keys(SANS_MAP)} onChange={(v) => setTweak('sans', v)} />
        <TweakSection label="Densidad" />
        <TweakRadio label="Aire" value={t.density}
          options={['compact', 'regular', 'comfy']} onChange={(v) => setTweak('density', v)} />
        <TweakSection label="Contenido" />
        <TweakToggle label="Mostrar señal de privacidad" value={t.showAssurance}
          onChange={(v) => setTweak('showAssurance', v)} />
      </TweaksPanel>
    </div>
  );
}

/* ---------- Estados ---------- */
function HeroState({ query, setQuery, onSubmit, inputRef, showAssurance }) {
  useEffect(() => { inputRef.current && inputRef.current.focus(); }, []);
  return (
    <div className="ul-hero">
      <div className="ul-hero__eyebrow">Normativa uruguaya · en lenguaje claro</div>
      <h1 className="ul-hero__title">Buscá la ley como la decís</h1>
      <div className="ul-hero__searchwrap">
        <SearchBar value={query} onChange={setQuery} onSubmit={onSubmit} hero={true} inputRef={inputRef} />
        <div className="ul-chips">
          <div className="ul-chips__label">Probá con</div>
          {EJEMPLOS.slice(0, 3).map((ex) => (
            <button key={ex} className="ul-chip" type="button" onClick={() => onSubmit(ex)}>{ex}</button>
          ))}
        </div>
      </div>
      {showAssurance && (
        <div className="ul-hero__assurance">
          <IconSeal size={15} />
          Solo te pedimos un email. No subís archivos ni documentos.
        </div>
      )}
    </div>
  );
}

function LoadingState() {
  const noteRef = useRef(null);
  const [count, setCount] = useState(4);
  const [maxH, setMaxH] = useState(null);

  useEffect(() => {
    const compute = () => {
      const top = noteRef.current ? noteRef.current.getBoundingClientRect().bottom : 160;
      const avail = window.innerHeight - top - 40; // respiro al pie
      const cardH = 118 + 12; // alto aprox de card + gap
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
        Buscando en la normativa…
        <span className="ul-loading__pulse"></span>
      </div>
      <div className="ul-results__list ul-loading__list" style={maxH ? { maxHeight: maxH + 'px' } : null}>
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} style={{ opacity: Math.max(0.18, 1 - i * (0.82 / Math.max(1, count - 1))) }}>
            <SkeletonCard />
          </div>
        ))}
      </div>
    </div>
  );
}

function ResultsState({ results, q }) {
  return (
    <div>
      <div className="ul-results__count">{results.length} resultado{results.length === 1 ? '' : 's'}</div>
      <div className="ul-results__list">
        {results.map((n, i) => <ResultCard key={n.id} n={n} i={i} />)}
      </div>
    </div>
  );
}

function NoResultsState({ q, onReset, onPick }) {
  return (
    <div className="ul-empty">
      <div className="ul-empty__mark"><IconSearch size={24} /></div>
      <h2 className="ul-empty__title">No encontramos normas para “{q}”</h2>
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

/* ---------- Control de demo (solo prototipo) ---------- */
function DemoSwitcher({ phase, onChange }) {
  const items = [
    ['hero', 'Inicial'], ['loading', 'Cargando'], ['results', 'Resultados'], ['noresults', 'Sin resultados'],
  ];
  return (
    <div style={{
      position: 'fixed', left: '16px', bottom: '16px', zIndex: 40,
      display: 'flex', alignItems: 'center', gap: '6px',
      background: 'var(--paper)', border: '1px solid var(--color-border)',
      borderRadius: 'var(--r-pill)', padding: '6px', boxShadow: 'var(--shadow-card)',
    }}>
      <span style={{ fontSize: '11px', color: 'var(--color-text-muted)', padding: '0 8px', letterSpacing: '.04em', textTransform: 'uppercase', fontWeight: 600 }}>Demo</span>
      {items.map(([k, label]) => (
        <button key={k} type="button" onClick={() => onChange(k)}
          style={{
            border: 'none', cursor: 'pointer', borderRadius: 'var(--r-pill)',
            padding: '6px 12px', fontFamily: 'var(--font-sans)', fontSize: '12.5px', fontWeight: 600,
            background: phase === k ? 'var(--navy)' : 'transparent',
            color: phase === k ? 'var(--paper)' : 'var(--navy)',
            transition: 'background .2s var(--ease)',
          }}>{label}</button>
      ))}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<App />);
