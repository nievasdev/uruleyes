import type { RefObject } from 'preact';
import { IconSearch, IconArrow } from './Icons';

interface SearchBarProps {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (v: string) => void;
  hero?: boolean;
  inputRef?: RefObject<HTMLInputElement>;
  onHome?: () => void;
}

export function SearchBar({ value, onChange, onSubmit, hero = false, inputRef, onHome }: SearchBarProps) {
  return (
    <form
      className={'ul-search' + (hero ? ' ul-search--hero' : '')}
      onSubmit={(e) => { e.preventDefault(); onSubmit(value); }}
      role="search"
    >
      {hero && <span className="ul-search__icon" aria-hidden="true"><IconSearch size={24} /></span>}
      {!hero && (
        <button
          className="ul-search__brand-logo"
          type="button"
          onClick={onHome}
          aria-label="Volver al inicio"
        >
          <img src="/logo.svg" height={22} alt="" aria-hidden="true" />
        </button>
      )}
      <input
        ref={inputRef}
        className="ul-search__input"
        type="text"
        value={value}
        onInput={(e) => onChange((e.target as HTMLInputElement).value)}
        placeholder="Buscá una ley, un fallo o un tema…"
        aria-label="Buscar en la normativa uruguaya"
        autoComplete="off"
        spellcheck={false}
      />
      <button className="ul-search__btn" type="submit" aria-label="Buscar">
        {hero ? (
          <>
            <span className="ul-search__btn-text">Buscar</span>
            <IconArrow size={18} />
          </>
        ) : (
          <IconSearch size={18} />
        )}
      </button>
    </form>
  );
}
