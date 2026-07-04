// norma-app.jsx — Página de la norma. Orquesta tabs, "ver a fecha", diff y estados.
const { useState: useStateA, useEffect: useEffectA, useCallback: useCallbackA } = React;

const SERIF_MAP_N = { 'Spectral': "'Spectral', Georgia, serif", 'Lora': "'Lora', Georgia, serif", 'Libre Baskerville': "'Libre Baskerville', Georgia, serif" };
const SANS_MAP_N = { 'IBM Plex Sans': "'IBM Plex Sans', system-ui, sans-serif", 'Source Sans 3': "'Source Sans 3', system-ui, sans-serif" };

const ID_TO_STATE = { 'l-19978': 'modificada', 'd-500-991': 'vigente', 'l-17514': 'derogada' };

const TWEAK_DEFAULTS_N = /*EDITMODE-BEGIN*/{
  "serif": "Spectral",
  "sans": "IBM Plex Sans",
  "density": "regular"
}/*EDITMODE-END*/;

function NormaApp() {
  const [t, setTweak] = useTweaks(TWEAK_DEFAULTS_N);
  const params = new URLSearchParams(location.search);
  const initialState = ID_TO_STATE[params.get('n')] || 'modificada';
  const [estadoKey, setEstadoKey] = useStateA(initialState);
  const norma = NORMAS_BY_STATE[estadoKey];

  const [tab, setTab] = useStateA('texto');
  const [viewDate, setViewDate] = useStateA(null);

  useEffectA(() => {
    const r = document.documentElement;
    r.style.setProperty('--font-serif', SERIF_MAP_N[t.serif] || SERIF_MAP_N['Spectral']);
    r.style.setProperty('--font-sans', SANS_MAP_N[t.sans] || SANS_MAP_N['IBM Plex Sans']);
    const dens = { compact: '16px', regular: '17px', comfy: '18px' }[t.density] || '17px';
    r.style.setProperty('--fs-body', dens);
  }, [t.serif, t.sans, t.density]);

  // reset al cambiar de norma (demo)
  useEffectA(() => { setTab('texto'); setViewDate(null); }, [estadoKey]);

  const currentVer = norma.versiones.find(v => v.current) || norma.versiones[norma.versiones.length - 1];
  const shown = viewDate ? versionAtDate(norma, viewDate) : currentVer;
  const isVigente = !viewDate && norma.estado !== 'derogada' && shown && shown.articles.length > 0 && shown.current;

  const onViewDate = useCallbackA((d) => { setViewDate(d); setTab('texto'); }, []);
  const onClearDate = useCallbackA(() => setViewDate(null), []);

  const counts = { historial: norma.versiones.length - 1, referencias: (norma.referencias || []).length };

  return (
    <div>
      <Header variant="home" />
      <div className="nm-wrap">
        <a className="nm-back" href="Buscador.html"><IconArrow size={15} /> Volver al buscador</a>

        {norma.estado === 'derogada' && norma.derogacion && (
          <DerogadaBanner d={norma.derogacion} fuenteUrl={norma.fuenteUrl} />
        )}

        <NormaHeader norma={norma} />
        <Tabs tab={tab} onTab={setTab} counts={counts} />

        <div role="tabpanel">
          {tab === 'texto' && (
            <TextTab norma={norma} shown={shown} isVigente={isVigente}
                     onClearDate={onClearDate} />
          )}
          {tab === 'historial' && <HistorialTab norma={norma} onViewDate={onViewDate} />}
          {tab === 'referencias' && <ReferenciasTab norma={norma} />}
        </div>
      </div>

      <DemoStates estado={estadoKey} onChange={setEstadoKey} />

      <TweaksPanel>
        <TweakSection label="Tipografía" />
        <TweakSelect label="Serif (títulos)" value={t.serif} options={Object.keys(SERIF_MAP_N)} onChange={(v) => setTweak('serif', v)} />
        <TweakSelect label="Sans (cuerpo)" value={t.sans} options={Object.keys(SANS_MAP_N)} onChange={(v) => setTweak('sans', v)} />
        <TweakSection label="Densidad" />
        <TweakRadio label="Aire" value={t.density} options={['compact', 'regular', 'comfy']} onChange={(v) => setTweak('density', v)} />
      </TweaksPanel>
    </div>
  );
}

/* Demo: estados de la norma (solo prototipo) */
function DemoStates({ estado, onChange }) {
  const items = [['modificada', 'Modificada'], ['vigente', 'Sin cambios'], ['derogada', 'Derogada']];
  return (
    <div style={{ position: 'fixed', left: '16px', bottom: '16px', zIndex: 40, display: 'flex', alignItems: 'center', gap: '6px', background: 'var(--paper)', border: '1px solid var(--color-border)', borderRadius: 'var(--r-pill)', padding: '6px', boxShadow: 'var(--shadow-card)' }}>
      <span style={{ fontSize: '11px', color: 'var(--color-text-muted)', padding: '0 8px', letterSpacing: '.04em', textTransform: 'uppercase', fontWeight: 600 }}>Estado</span>
      {items.map(([k, label]) => (
        <button key={k} type="button" onClick={() => onChange(k)} style={{ border: 'none', cursor: 'pointer', borderRadius: 'var(--r-pill)', padding: '6px 12px', fontFamily: 'var(--font-sans)', fontSize: '12.5px', fontWeight: 600, background: estado === k ? 'var(--navy)' : 'transparent', color: estado === k ? 'var(--paper)' : 'var(--navy)', transition: 'background .2s var(--ease)' }}>{label}</button>
      ))}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<NormaApp />);
