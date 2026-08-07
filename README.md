# Scraper Parlamento Uruguayo — Leyes Promulgadas

Scraper de la primera fuente de datos de **Uruleyes**: el dataset abierto de "Leyes Promulgadas"
del Parlamento uruguayo (`https://parlamento.gub.uy/transparencia/datos-abiertos/leyes-promulgadas/json`).

Estrategia: **raw storage / schema-on-read**. El JSON crudo se guarda tal cual viene del
endpoint en una columna JSONB. La normalización a un schema definitivo se hace después.

## Setup inicial

```bash
npm install
cp .env.example .env
# Editar .env con las credenciales de tu PostgreSQL local
```

`.env`:
```
DATABASE_URL=postgres://usuario:password@localhost:5432/uruleyes
PORT=4000
CORS_ORIGIN=http://localhost:5173

# Mail de resumen diario (modo --diario)
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_USER=usuario@gmail.com
SMTP_PASS=app-password
MAIL_FROM=usuario@gmail.com
MAIL_TO=destino@ejemplo.com
```

Las tablas (`raw_parlamento_leyes_promulgadas`, `scraper_estado`) se crean automáticamente
(`CREATE TABLE IF NOT EXISTS`) la primera vez que se corre cualquier comando. El SQL también
está documentado en `scripts/setup-db.sql` por si hace falta correrlo a mano.

## Comandos

```bash
# Backfill completo (1985 → año actual). Reanudable: si se corta,
# volver a correrlo saltea los años ya completados.
npx tsx src/index.ts --backfill

# Probar / reintentar un solo año
npx tsx src/index.ts --backfill --solo-año=2025

# Dry run: hace el fetch pero no escribe en la base
npx tsx src/index.ts --backfill --dry-run

# Modo diario: ventana deslizante de los últimos 14 días,
# dedupe automático contra lo ya guardado
npx tsx src/index.ts --diario
```

Atajos vía npm:

```bash
npm run backfill
npm run dry-run
npm run diario
npm run serve
```

## API (servidor Express)

`src/server.ts` levanta un servicio HTTP independiente de solo lectura sobre la tabla raw,
pensado para que proyectos hermanos (ej. `../app`) consuman los datos sin acceder directo
a PostgreSQL.

```bash
npm run serve   # http://localhost:4000 (configurable con PORT)
```

- `GET /health` → `{ "ok": true }`
- `GET /api/raw/parlamento-leyes-promulgadas?page=1&pageSize=20` → datos paginados
  (`pageSize` máx. 100), ordenados por `año_consultado DESC, id DESC`, payload sin modificar:
  ```json
  {
    "data": [ { "id": 1, "fuente_id": "parlamento-ley-20403", "año_consultado": 2025, "fecha_scraping": "...", "payload": { "...": "..." } } ],
    "page": 1,
    "pageSize": 20,
    "total": 4755,
    "totalPages": 238
  }
  ```

`CORS_ORIGIN` acepta una lista separada por comas de orígenes permitidos; si no se define,
permite cualquier origen (útil en desarrollo).

## Cron diario

Para detectar leyes nuevas casi en el momento (mismo huso horario que el Parlamento):
resumen completo una vez al día + chequeos silenciosos cada 2hs en horario hábil
(`--solo-novedades` solo manda mail si encuentra algo nuevo).

```cron
TZ=America/Montevideo
0 7 * * * cd /ruta/al/proyecto && npx tsx src/index.ts --diario >> ~/.local/share/uruleyes-scraper.log 2>&1
0 9,11,13,15,17,19 * * * cd /ruta/al/proyecto && npx tsx src/index.ts --diario --solo-novedades >> ~/.local/share/uruleyes-scraper.log 2>&1
```

## Mail de resumen diario

Cada corrida de `--diario` (excepto `--dry-run`) manda un mail de texto plano con el
resumen (filas recibidas, nuevas, ya existentes, saltadas) a `MAIL_TO`, todos los días
haya o no novedades. Si hay leyes nuevas, se listan con número, fecha y título. Si faltan
las variables `SMTP_*`/`MAIL_TO` en `.env`, el envío se omite con un aviso (no es fatal).

## Notas

- El campo `Asunto` viene como HTML (`<a href="...">170410</a>`) y se guarda crudo, sin parsear.
- `Leyes_Referenciadas` / `Leyes_que_referencia` son contadores, no listas.
- Los años 1935-1984 no están en este dataset (el backfill arranca en 1985).
- Todo se guarda con `fuente_id = "parlamento-ley-{Numero_de_Ley}"`, que es `UNIQUE` y permite
  idempotencia vía `ON CONFLICT ... DO UPDATE`.
