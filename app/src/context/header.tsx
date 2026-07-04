import { createContext } from 'preact';
import { useContext, useState, useCallback } from 'preact/hooks';
import type { ComponentChildren } from 'preact';

interface HeaderState {
  search: ComponentChildren;
  tabs: ComponentChildren;
  onHome: (() => void) | undefined;
  headerVisible: boolean;
  setSearch: (node: ComponentChildren) => void;
  setTabs: (node: ComponentChildren) => void;
  setOnHome: (fn: (() => void) | undefined) => void;
  setHeaderVisible: (v: boolean) => void;
}

const HeaderContext = createContext<HeaderState>({
  search: undefined,
  tabs: undefined,
  onHome: undefined,
  headerVisible: true,
  setSearch: () => {},
  setTabs: () => {},
  setOnHome: () => {},
  setHeaderVisible: () => {},
});

export function HeaderProvider({ children }: { children: ComponentChildren }) {
  const [search, setSearch] = useState<ComponentChildren>(undefined);
  const [tabs, setTabs] = useState<ComponentChildren>(undefined);
  const [onHome, setOnHome] = useState<(() => void) | undefined>(undefined);
  const [headerVisible, setHeaderVisible] = useState(true);

  const stableSetOnHome = useCallback((fn: (() => void) | undefined) => {
    setOnHome(() => fn);
  }, []);

  return (
    <HeaderContext.Provider value={{ search, tabs, onHome, headerVisible, setSearch, setTabs, setOnHome: stableSetOnHome, setHeaderVisible }}>
      {children}
    </HeaderContext.Provider>
  );
}

export function useHeader() {
  return useContext(HeaderContext);
}
