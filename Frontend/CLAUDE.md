# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Projects in this repo

| Directory | Description |
|---|---|
| `Frontend/` | Original static HTML prototype (React via CDN + Babel, no build step) |
| `app/` | Preact + Vite + TypeScript SPA — the real frontend, ported from the prototype |

---

## Frontend/ — Static prototype

### Running the app

No build step — open the HTML files directly in a browser:

```
# From the Frontend directory
open Buscador.html   # search / main page
open Norma.html      # norm detail page
```

Or serve locally to avoid CORS issues with font/script loading:

```
python3 -m http.server 8080
# then visit http://localhost:8080/Buscador.html
```

## Architecture

This is a **zero-build static prototype**. React 18 and Babel Standalone are loaded from CDNs; JSX is transpiled in the browser at runtime. There is no npm, no bundler, no node_modules.

### Two independent pages, each with its own script stack

**Buscador.html** (search UI):
```
tweaks-panel.jsx → data.jsx → components.jsx → app.jsx
```

**Norma.html** (norm detail UI):
```
tweaks-panel.jsx → components.jsx → norma-data.jsx → norma-components.jsx → norma-historial.jsx → norma-app.jsx
```

Script load order within each HTML file is the dependency order — each file uses globals from the files loaded before it (no ES modules, no imports).

### Key files

| File | Role |
|---|---|
| `tweaks-panel.jsx` | Shared design-tweaking scaffold. Exports `useTweaks`, `TweaksPanel`, and a suite of `Tweak*` controls. Activated by an external host protocol (`__activate_edit_mode`). Loaded first in both pages. |
| `data.jsx` | Mock corpus of Uruguayan norms for the search page. `buscarNormas(term)` searches by keyword. |
| `components.jsx` | Shared UI pieces: icons (`IconSearch`, `IconArrow`, `IconExternal`, `IconSeal`), `LogoUL`, `Header`, `SearchBar`, `ResultCard`, `SkeletonCard`. Used by both pages. |
| `app.jsx` | Buscador root. State machine: `hero → loading → results → noresults`. Includes `DemoSwitcher` for rapid prototype state navigation. |
| `norma-data.jsx` | Norm version model + word-level diff engine (`diffVersions`). Versioned article snapshots for demo norms in three states: `modificada`, `vigente`, `derogada`. |
| `norma-components.jsx` | Norm detail UI: `NormaHeader`, `StatusBadge`, `DerogadaBanner`, `Tabs`, `TextTab`, `ReferenciasTab`. |
| `norma-historial.jsx` | `HistorialTab`, `DiffPanel`, timeline rendering, "ver a fecha" (time-travel) logic. |
| `norma-app.jsx` | Norma page root. Reads `?n=<id>` from the URL to pick the demo norm state. |

### Design system

CSS custom properties are the single source of truth for tokens. They are defined inline in each HTML `<style>` block (duplicated intentionally — no shared CSS variable file). Key tokens:

- **Colors**: `--navy` `--gold` `--cream` `--paper` `--ink` `--gray` `--hairline` — mapped to semantic roles `--color-bg`, `--color-brand`, `--color-accent`, etc.
- **Typography**: `--font-serif` (Spectral, Lora, or Libre Baskerville) and `--font-sans` (IBM Plex Sans or Source Sans 3), switchable at runtime via `TweaksPanel`.
- **Spacing scale**: `--sp-1` through `--sp-9` (4px → 96px).
- Dark mode is designed for but not yet implemented — tokens follow a `[data-theme="dark"]` override pattern.

`tweaks-panel.jsx` is marked `@ds-adherence-ignore` — it intentionally uses raw hex/px values and is not subject to token conventions.

### Demo/prototype conventions

- `DemoSwitcher` (Buscador) and `DemoStates` (Norma) are fixed-position overlays visible only in the prototype. They let reviewers jump to any UI state without typing queries.
- `TWEAK_DEFAULTS` blocks are delimited by `/*EDITMODE-BEGIN*/` / `/*EDITMODE-END*/` markers, which the host editing tool uses to inject live values.
- `SEARCH_MS = 720` simulates an async backend delay; there is no real API.
- Data in `data.jsx` and `norma-data.jsx` is plausible but synthetic. Every norm card links to IMPO (the official Uruguayan legal database) as the authoritative source.

---

## app/ — Preact SPA

### Running

```bash
cd app
pnpm dev          # dev server at http://localhost:5173
pnpm build        # production build → dist/
pnpm preview      # preview the production build
```

### Architecture

Preact + Vite + TypeScript + `preact-iso` for routing. Routes:
- `/` → `src/pages/Buscador.tsx` — search page
- `/norma/:id` → `src/pages/Norma.tsx` — norm detail
- `/raw` → `src/pages/Raw.tsx` — paginated view of the scraper's raw data table

### Key differences from the prototype

| Prototype | SPA |
|---|---|
| `Norma.html?n=l-19978` | `/norma/l-19978` |
| Globals via `window.assign()` | ES module imports |
| `React.useState` | `useState` from `preact/hooks` |
| `onChange` on inputs | `onInput` for real-time input |
| CDN React + Babel transpile | Vite bundled, TypeScript |

### File structure

```
src/
  styles/         tokens.css, global.css, buscador.css, norma.css
  types/index.ts  TypeScript types for Norma, NormaDetalle, NormaVersion, diff
  data/
    normas.ts           search corpus + buscarNormas()
    norma-versions.ts   versioned norm data + diffWords/diffVersions/versionAtDate
  components/
    Icons.tsx       all SVG icons + LogoUL + AreaIcon
    Header.tsx      shared header (home/results variants)
    SearchBar.tsx
    ResultCard.tsx  ResultCard + SkeletonCard
  pages/
    Buscador.tsx    state machine: hero/loading/results/noresults
    Norma.tsx       norm detail with tabs
    Raw.tsx         /raw — paginated list of ../Scrapper raw table, ResultCard-style cards
  norma/
    StatusBadge.tsx
    NormaHeader.tsx + DerogadaBanner
    Tabs.tsx
    TextTab.tsx     articles + sticky TOC + IntersectionObserver
    HistorialTab.tsx timeline + diff panel + "ver a fecha"
    ReferenciasTab.tsx
```

### Demo norms

Three demo norms are available by ID:
- `l-19978` — modificada (multiple versions, diff works)
- `d-500-991` — vigente (no changes)
- `l-17514` — derogada (derogation banner)

`DemoStates` overlay (bottom-left) lets you switch between them.

### `/raw` page and the Scrapper API

`/raw` displays the contents of `raw_parlamento_leyes_promulgadas` (see `../Scrapper`),
fetched from the scraper's Express API rather than from a database connection — the two
projects are meant to be deployable independently (e.g. separate containers/servers).

- `src/data/raw.ts` — `fetchRawLeyes(page, pageSize)` calls
  `${VITE_API_URL}/api/raw/parlamento-leyes-promulgadas?page=&pageSize=`. Configure
  `VITE_API_URL` in `.env` (defaults to `http://localhost:4000`, see `.env.example`).
- The payload is unnormalized (raw scraper output), so `Raw.tsx` decodes HTML entities in
  `Titulo` (`decodeEntidades`) and parses the `Asunto` field's embedded `<a href>` to build
  links/IDs.
- Run `../Scrapper`'s API server (`npm run serve`, port 4000 by default) for this page to
  load data.
