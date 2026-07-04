import type { EstadoNorma } from '../types';

export function StatusBadge({ estado }: { estado: EstadoNorma }) {
  const map: Record<EstadoNorma, [string, string]> = {
    vigente: ['nm-badge--vigente', 'Vigente'],
    modificada: ['nm-badge--modificada', 'Modificada'],
    derogada: ['nm-badge--derogada', 'Derogada'],
  };
  const [cls, label] = map[estado];
  return <span className={'nm-badge ' + cls}><span className="nm-badge__dot"></span>{label}</span>;
}
