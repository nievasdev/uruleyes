import type { NormaDetalle, NormaDerogacion } from '../types';
import { IconArrow, IconExternal, IconSeal, IconAlert } from '../components/Icons';
import { StatusBadge } from './StatusBadge';

export function DerogadaBanner({ d, fuenteUrl }: { d: NormaDerogacion; fuenteUrl: string }) {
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

export function NormaHeader({ norma }: { norma: NormaDetalle }) {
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
      {norma.resumen && !norma.resumen.startsWith('Firmantes:') && (
        <div className="nm-head__claro-label">En lenguaje claro</div>
      )}
      {norma.resumen && <p className="nm-head__claro">{norma.resumen}</p>}
      <div className="nm-source">
        <a className="nm-source__link" href={norma.fuenteUrl} target="_blank" rel="noopener noreferrer">
          <IconArrow size={14} /> Ver texto oficial en {norma.fuente} <IconExternal size={13} />
        </a>
        <span className="ul-seal" title="Enlace verificable a la fuente oficial"><IconSeal size={13} /> Fuente oficial</span>
        <span className="nm-source__note">El texto en plataforma es para lectura cómoda; la fuente oficial es la versión que prevalece.</span>
      </div>
    </header>
  );
}
