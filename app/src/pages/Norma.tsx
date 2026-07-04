import { useState, useEffect } from 'preact/hooks';
import { useRoute } from 'preact-iso';
import { IconArrow } from '../components/Icons';
import { NormaHeader, DerogadaBanner } from '../norma/NormaHeader';
import { Tabs } from '../norma/Tabs';
import type { TabKey } from '../norma/Tabs';
import { TextTab } from '../norma/TextTab';
import { ReferenciasTab } from '../norma/ReferenciasTab';
import { NORMAS_BY_ID } from '../data/norma-versions';
import { fetchLeyDetalle, detalleANorma } from '../data/buscar';
import type { NormaDetalle } from '../types';

type Estado =
  | { kind: 'loading' }
  | { kind: 'ok'; norma: NormaDetalle; acceso: string }
  | { kind: 'notfound' }
  | { kind: 'error' };

export function Norma() {
  const { params } = useRoute();
  const id = params.id;
  const [estado, setEstado] = useState<Estado>({ kind: 'loading' });
  const [tab, setTab] = useState<TabKey>('texto');

  useEffect(() => {
    // Las demos mock (norma-versions) siguen disponibles por su id corto.
    const mock = NORMAS_BY_ID[id];
    if (mock) {
      setEstado({ kind: 'ok', norma: mock, acceso: 'completo' });
      return;
    }
    let vivo = true;
    setEstado({ kind: 'loading' });
    setTab('texto');
    fetchLeyDetalle(id)
      .then(d => {
        if (!vivo) return;
        if (!d) { setEstado({ kind: 'notfound' }); return; }
        setEstado({ kind: 'ok', norma: detalleANorma(d), acceso: d.acceso });
      })
      .catch(err => {
        console.error('Error cargando la norma:', err);
        if (vivo) setEstado({ kind: 'error' });
      });
    return () => { vivo = false; };
  }, [id]);

  // El contenido carga async: una vez listo, scrolleamos al ancla
  // (#art-art-N) si la URL trae una — p. ej. al venir de la búsqueda
  // de artículos.
  useEffect(() => {
    if (estado.kind !== 'ok' || !window.location.hash) return;
    const el = document.getElementById(window.location.hash.slice(1));
    if (el) setTimeout(() => el.scrollIntoView({ block: 'start' }), 50);
  }, [estado.kind]);

  if (estado.kind === 'loading') {
    return (
      <div className="nm-wrap" style={{ paddingTop: 'var(--sp-9)', textAlign: 'center' }}>
        <p style={{ fontSize: 'var(--fs-lead)', color: 'var(--color-text-muted)' }}>Cargando norma…</p>
      </div>
    );
  }

  if (estado.kind === 'notfound' || estado.kind === 'error') {
    return (
      <div className="nm-wrap" style={{ paddingTop: 'var(--sp-9)', textAlign: 'center' }}>
        <p style={{ fontSize: 'var(--fs-lead)', color: 'var(--color-text-muted)' }}>
          {estado.kind === 'notfound'
            ? 'Norma no encontrada (todavía no está en la base normalizada).'
            : 'No pudimos cargar la norma. Verificá que la API esté corriendo.'}
        </p>
        <a href="/" className="nm-back" style={{ justifyContent: 'center' }}><IconArrow size={15} /> Volver al buscador</a>
      </div>
    );
  }

  const { norma, acceso } = estado;
  const counts = { referencias: (norma.referencias ?? []).length };

  return (
    <>
      <div className="nm-wrap">
        <a className="nm-back" href="/"><IconArrow size={15} /> Volver al buscador</a>

        {norma.estado === 'derogada' && norma.derogacion && (
          <DerogadaBanner d={norma.derogacion} fuenteUrl={norma.fuenteUrl} />
        )}

        <NormaHeader norma={norma} />

        {acceso !== 'completo' && (
          <div className="nm-banner" role="alert">
            <div>
              <p className="nm-banner__title">Texto no disponible</p>
              <div className="nm-banner__body">
                {acceso === 'sin_acceso'
                  ? 'IMPO aún no liberó públicamente el texto de esta ley. Se reintenta automáticamente.'
                  : 'Esta ley no tiene texto disponible en IMPO (es habitual en leyes anteriores a 1985).'}
              </div>
            </div>
          </div>
        )}

        <Tabs tab={tab} onTab={setTab} counts={counts} />

        <div role="tabpanel">
          {tab === 'texto' && <TextTab norma={norma} />}
          {tab === 'referencias' && <ReferenciasTab norma={norma} />}
        </div>
      </div>
    </>
  );
}
