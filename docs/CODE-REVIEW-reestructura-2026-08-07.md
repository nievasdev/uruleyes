# Code review — reestructura de carpetas (2026-08-07)

Revisión de los 5 commits de la reestructura, sobre `refactor/etapa-1-fundaciones`, **sin pushear**.
Escrita en ejecución autónoma (Mauro no estaba disponible), a su pedido.

```
34e9797  Funde la raíz del repo con Scrapper/
e28a765  Unifica docs/ y los dos CLAUDE.md
02a35cc  Reestructura etapa C: mover módulos compartidos a src/comun/
65c11a3  Reestructura etapa D: mover el pipeline de ingesta a src/ingesta/
9e4767a  Reestructura etapa E: mover el servidor Express a src/api/
```

Diff total: **140 archivos, +824 / −848**, casi todo renames detectados por `git diff -M`.

---

## Qué se revisó

1. Los archivos con cambios de contenido REAL, separados de los renames puros (`git diff --numstat -M`).
2. Todo lo que toca el camino de deploy: `.github/workflows/ci.yml`, `Dockerfile`,
   `docker-compose.yml`, `deploy.sh`, `deploy/*.service`, `.githooks/*`, `test-all.sh`.
3. La fusión de los dos `CLAUDE.md` y la unificación de `docs/`.
4. El estado REAL del servidor de producción, por SSH.
5. Las verificaciones que corrió el ejecutor: suite completa, `npm ci --dry-run`, `docker build`,
   y la comparación de comportamiento contra la línea base.

---

## Hallazgos

### 🔴 ALTA — El primer deploy después de mergear esto VA A FALLAR

`ci.yml` ahora invoca:
```
tailscale ssh usuario@servidor -- /opt/deploy/uruleyes/deploy.sh prod
```
Pero el servidor todavía tiene la estructura vieja. Verificado por SSH el 2026-08-07:
```
/opt/deploy/uruleyes/deploy.sh            → No such file or directory
/opt/deploy/uruleyes/Scrapper/deploy.sh   → existe (el único que hay)
```

Es un huevo-y-gallina: **el script que hace el `git pull` que traería la estructura nueva vive en
la ruta nueva, que sólo existirá después de ese pull.** El CI va a fallar antes de llegar a
actualizar nada.

No es un error del cambio en sí —la ruta nueva es la correcta— sino un **paso de migración
faltante**, del mismo tipo que el que ya mordió con la siembra de alias.

**Mitigación, a correr en el servidor ANTES o justo DESPUÉS de mergear:**
```bash
tailscale ssh usuario@servidor
cd /opt/deploy/uruleyes
git status            # el working tree tiene que estar limpio o el pull falla
git pull --ff-only
ls deploy.sh          # tiene que existir ahora
./deploy.sh prod
```
Recién después de eso el CI automático vuelve a funcionar solo.

### 🟠 MEDIA — Dependencia invertida `comun/ → api/`

`src/comun/sinonimos-db.ts` y `src/comun/alias-leyes-db.ts` importan de
`src/api/buscar/interpretar.ts`. Eso contradice la dirección que la estructura promete: `comun/`
debería ser la base de la que dependen `api/` e `ingesta/`, nunca al revés.

Hoy funciona (no hay ciclo en runtime, y la suite pasa), pero:
- Deja a `comun/` acoplado a la API, así que "compartido" es engañoso: el pipeline de ingesta
  arrastra código de la API si importa esos módulos.
- Si mañana `interpretar.ts` importara algo de `comun/`, aparecería un ciclo real.

**Recomendación**: mover a `comun/` la parte de `interpretar.ts` que esos dos archivos necesitan
(el `setSinonimos`/`setAliasLeyes` y sus tipos, que son estado en memoria, no lógica de búsqueda),
dejando en `api/buscar/interpretar.ts` sólo el intérprete de queries. No se hizo acá porque excede
una mudanza: es un cambio de diseño y merece su propio commit.

### 🟠 MEDIA — Los commits C y D no son verificables por separado

El ejecutor hizo todos los `git mv` y ajustes de imports juntos, y después los separó en tres
commits con `git reset` selectivo. Consecuencia: **un `git checkout 02a35cc` o `65c11a3` no
necesariamente tipa en verde**, porque hay imports que apuntan a ubicaciones que recién existen
tras la etapa E.

El estado final SÍ está verde y verificado. Pero se aparta de la regla del plan ("cada etapa cierra
verde antes del commit") y tiene un costo concreto: **`git bisect` sobre este rango no es
confiable**, y revertir una etapa sola no es una operación segura.

Es deuda aceptada, no un error a corregir ahora (rehacerlo implicaría rehacer los tres commits).
Vale saberlo si en algún momento hay que bisecar por acá.

### 🟡 BAJA — Los scripts npm se renombraron y quedó documentación desactualizada

Para evitar que `test-all.sh` se llamara a sí mismo recursivamente, los scripts internos pasaron a
`test:unit`, `test:integracion`, `test:integracion:efimero`, `test:carga*`. Quedaron referencias a
los nombres viejos en:
- `loadtest/README.md:52-53` (`test:load`, `test:load:frontend`, `test:load:estres`)
- `docs/PLAN-REFACTOR-BACKEND.md:210` y `docs/MEJORAS.md:212,236,240` (`test:int:efimero`, `test:load`)

`docs/MEJORAS.md` y `PLAN-REFACTOR-BACKEND.md` son documentos históricos y se pueden dejar; el
`loadtest/README.md` es instructivo vigente y **conviene corregirlo**.

### 🟡 BAJA — El unit de systemd cambió de rutas y hay que reinstalarlo

`deploy/uruleyes-sentencias.service` actualizó `WorkingDirectory` y `ExecStart` para sacar
`/Scrapper`. El archivo del repo no es el que corre: el que corre está instalado en el servidor.
Requiere copiarlo y `systemctl daemon-reload`. Si no se hace, el backfill de sentencias queda
apuntando a una ruta inexistente **en silencio** hasta el próximo arranque del timer.

---

## Lo que está bien

- **Los tres cambios críticos de deploy son mínimos y correctos**: sacar `working-directory:
  Scrapper` del CI, `git -C "$RAIZ/.." pull` → `git -C "$RAIZ" pull` (con `$RAIZ` ahora siendo la
  raíz del repo, el `..` habría hecho pull un nivel más arriba), y el `CMD` del Dockerfile
  apuntando a `src/api/server.ts`.
- **`Dockerfile`, `docker-compose.yml`, `tsconfig.json` y los `vitest.config` no necesitaron
  cambios**: sus rutas ya eran relativas al contexto, que sigue siendo la raíz. Buena señal de que
  el corte fue en el lugar correcto.
- **La fusión de los `CLAUDE.md` no perdió contenido**: el de `Scrapper/` aportaba 539 líneas y el
  de la raíz sumó 555 — cierra, y las rutas internas quedaron reescritas.
- **`pureza-unit.test.ts` sigue cumpliendo su función**, no sólo pasando: se verificó que todavía
  detecta el arrastre real de `db.ts` en un test unitario.
- **La condición de aceptación se cumplió**: `131 queries | diferencias: 0` contra la línea base
  capturada antes del refactor. Una reestructura que cambia comportamiento sería un bug, y no lo hay.

---

## Lo que NO se verificó

Es la sección que más importa de este documento.

- **Nada se probó en un navegador.** Vale para toda la sesión, no sólo para este cambio.
- **El deploy real nunca se ejecutó** con esta estructura. El `docker build` compila, que es
  distinto de que el contenedor arranque y sirva tráfico. El hallazgo 🔴 dice que el primer intento
  va a fallar por la ruta del servidor.
- **El pipeline de ingesta no se corrió** en ninguna de sus formas (`--diario`, `--normalizar`,
  `--sentencias`…). Se movieron 20+ archivos a `ingesta/` y lo único que los cubre son los tests
  unitarios y de integración; **ningún comando del pipeline se ejecutó de punta a punta**. Es el
  hueco de cobertura más grande de este cambio: si un import quedó mal en un camino que los tests
  no tocan, se descubre recién en el cron de las 5:30.
- **Los scripts de `scripts/`** (backfill de sentencias, pg efímero, etc.) sólo se ejercitaron en
  la medida en que la suite los usa.
- **`git bisect` sobre C/D/E no es confiable** (hallazgo 🟠).
- **El systemd de sentencias no se reinstaló** en el servidor.

---

## Recomendación

El cambio está bien hecho y bien verificado en lo que se verificó. **No mergear sin resolver antes
el hallazgo 🔴**: es una falla garantizada del deploy, no un riesgo probabilístico.

Orden sugerido: (1) `git pull` manual en el servidor y confirmar que `deploy.sh` quedó en la raíz,
(2) mergear, (3) verificar que el deploy automático corre, (4) reinstalar el unit de systemd,
(5) correr **al menos un** comando del pipeline de ingesta a mano (`--diario --dry-run` es el más
barato y toca la cadena completa) para cubrir el hueco más grande.
