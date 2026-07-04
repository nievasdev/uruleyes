import type { NormaDetalle } from '../types';
import { IconInfo } from '../components/Icons';

export function ReferenciasTab({ norma }: { norma: NormaDetalle }) {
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
                  ? <a href={'/norma/' + r.normaId} style={{ color: 'var(--navy)', textDecoration: 'none', borderBottom: '1.5px solid color-mix(in srgb, var(--gold) 55%, transparent)' }}>{r.titulo}</a>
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
