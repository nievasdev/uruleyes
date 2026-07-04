import { IconText, IconLink } from '../components/Icons';

type TabKey = 'texto' | 'referencias';

interface TabsProps {
  tab: TabKey;
  onTab: (t: TabKey) => void;
  counts: { referencias: number };
}

export function Tabs({ tab, onTab, counts }: TabsProps) {
  const items: [TabKey, string, preact.ComponentChildren, number | null][] = [
    ['texto', 'Texto', <IconText size={17} />, null],
    ['referencias', 'Referencias', <IconLink size={17} />, counts.referencias],
  ];
  return (
    <div className="nm-tabs" role="tablist">
      {items.map(([k, label, icon, count]) => (
        <button key={k} role="tab" aria-selected={tab === k} className="nm-tab" onClick={() => onTab(k)}>
          {icon}{label}
          {count != null && <span className="nm-tab__count">{count}</span>}
        </button>
      ))}
    </div>
  );
}

export type { TabKey };
