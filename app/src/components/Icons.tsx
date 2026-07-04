import * as preact from 'preact';

export function IconSearch({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <line x1="16.5" y1="16.5" x2="21" y2="21" />
    </svg>
  );
}

export function IconArrow({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <line x1="4" y1="12" x2="19" y2="12" />
      <polyline points="13 6 19 12 13 18" />
    </svg>
  );
}

export function IconExternal({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M14 4h6v6" />
      <line x1="20" y1="4" x2="11" y2="13" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </svg>
  );
}

export function IconSeal({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 2.6l2.3 1.5 2.7-.4 1 2.6 2.3 1.5-.8 2.6.8 2.6-2.3 1.5-1 2.6-2.7-.4L12 21.4 9.7 19.9l-2.7.4-1-2.6-2.3-1.5.8-2.6-.8-2.6 2.3-1.5 1-2.6 2.7.4z" />
      <polyline points="9 12 11.2 14.2 15.4 9.6" />
    </svg>
  );
}

export function IconInfo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="11" x2="12" y2="16" />
      <circle cx="12" cy="7.6" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconAlert({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M10.3 3.3 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.3a2 2 0 0 0-3.4 0z" />
      <line x1="12" y1="9" x2="12" y2="13.5" />
      <circle cx="12" cy="17" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconHistory({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 4v5h5" />
      <path d="M3.5 9a9 9 0 1 1-.6 5" />
      <polyline points="12 7 12 12 16 14" />
    </svg>
  );
}

export function IconText({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <line x1="5" y1="7" x2="19" y2="7" />
      <line x1="5" y1="12" x2="19" y2="12" />
      <line x1="5" y1="17" x2="13" y2="17" />
    </svg>
  );
}

export function IconLink({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1" />
      <path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1" />
    </svg>
  );
}

export function LogoUL({ h = 36 }: { h?: number }) {
  return <img src="/logo.svg" height={h} alt="" aria-hidden="true" />;
}

type AreaKind = 'laboral' | 'administrativo' | 'comercial' | 'familia' | 'civil' | 'penal' | 'tributario' | 'default';

const AI = ({ size, children }: { size: number; children: preact.ComponentChildren }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

export function AreaIcon({ kind, size = 14 }: { kind: AreaKind; size?: number }) {
  switch (kind) {
    case 'laboral':
      return (<AI size={size}><rect x="3" y="7.5" width="18" height="12.5" rx="2" /><path d="M8 7.5V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1.5" /><line x1="3" y1="12.5" x2="21" y2="12.5" /></AI>);
    case 'administrativo':
      return (<AI size={size}><path d="M4 9 12 4l8 5z" /><line x1="6" y1="9.5" x2="6" y2="18" /><line x1="10" y1="9.5" x2="10" y2="18" /><line x1="14" y1="9.5" x2="14" y2="18" /><line x1="18" y1="9.5" x2="18" y2="18" /><line x1="3.5" y1="20.5" x2="20.5" y2="20.5" /></AI>);
    case 'comercial':
      return (<AI size={size}><path d="M6 8h12l-1 12H7z" /><path d="M9 8a3 3 0 0 1 6 0" /></AI>);
    case 'familia':
      return (<AI size={size}><circle cx="9" cy="8" r="3" /><path d="M3.5 20a5.5 5.5 0 0 1 11 0" /><path d="M16 5.5a3 3 0 0 1 0 5" /><path d="M16.5 14.2A5.5 5.5 0 0 1 20.5 19.5" /></AI>);
    case 'civil':
      return (<AI size={size}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><line x1="9" y1="13" x2="15" y2="13" /><line x1="9" y1="17" x2="13" y2="17" /></AI>);
    case 'penal':
      return (<AI size={size}><line x1="12" y1="3.5" x2="12" y2="20.5" /><line x1="5" y1="7" x2="19" y2="7" /><path d="M5 7 2.6 12h4.8z" /><path d="M19 7l-2.4 5h4.8z" /><line x1="8.5" y1="20.5" x2="15.5" y2="20.5" /></AI>);
    case 'tributario':
      return (<AI size={size}><line x1="19" y1="5" x2="5" y2="19" /><circle cx="7.5" cy="7.5" r="2.2" /><circle cx="16.5" cy="16.5" r="2.2" /></AI>);
    default:
      return (<AI size={size}><path d="M5 4h10l4 4v12H5z" /><path d="M15 4v4h4" /></AI>);
  }
}

const AREA_META: Record<string, { kind: AreaKind; color: string }> = {
  'derecho laboral':        { kind: 'laboral',        color: 'oklch(0.47 0.05 155)' },
  'derecho administrativo': { kind: 'administrativo', color: 'oklch(0.47 0.045 250)' },
  'derecho comercial':      { kind: 'comercial',      color: 'oklch(0.5 0.055 70)' },
  'derecho de familia':     { kind: 'familia',        color: 'oklch(0.53 0.07 35)' },
  'derecho civil':          { kind: 'civil',          color: 'oklch(0.48 0.05 330)' },
  'derecho penal':          { kind: 'penal',          color: 'oklch(0.44 0.03 275)' },
  'derecho tributario':     { kind: 'tributario',     color: 'oklch(0.5 0.06 78)' },
};

export function areaMeta(area: string): { kind: AreaKind; color: string } {
  return AREA_META[(area || '').toLowerCase()] || { kind: 'default', color: 'var(--gray)' };
}
