# Runbook: giving production a private IP hash salt

Until December 2026 production ran with `FEEDBACK_SALT` empty (docker-compose passed an empty
string, which the old default never replaced), so every stored `ip_hash` was a bare
`sha256(ip)`: anyone with the database could recover the IPs by trying every IPv4 address. The
API now refuses to start without a salt (R-97). This procedure sets one and rehashes the stored
hashes once, as `sha256(old hash + salt)`, so they stop being reversible and keep grouping by
visitor among themselves. New rows (`sha256(ip + salt)`) do not match the old ones: a returning
visitor counts as new once, and a past feedback voter can vote again once.

Run it by hand on the host, in order, from the deployment directory (`$URULEYES_DIR`). The API
is down for the few seconds of step 3.

The order matters: no API may write a salted row before the rehash runs, or the rehash would
hash that row twice. So the API stays stopped from the rehash until the new image is up.

## 1. Bring the code to the host, without restarting the API

Update the checkout (it brings `scripts/rehash-ip-hashes.ts`); do not rebuild or restart the
container yet.

## 2. Generate the salt and keep it in the env file

```bash
echo "FEEDBACK_SALT=$(openssl rand -hex 24)" >> .env.prod
```

Never change it afterwards: a new salt orphans every hash again, and the rehash refuses a second
run (table `ip_hash_rehashes`).

## 3. Stop the API, rehash, start the new image

```bash
docker compose --env-file .env.prod stop
FEEDBACK_SALT="$(grep '^FEEDBACK_SALT=' .env.prod | cut -d= -f2)" npx tsx scripts/rehash-ip-hashes.ts
docker compose --env-file .env.prod up -d --build
```

The script prints the rows it rehashed per table (`busquedas_log`, `eventos_navegacion`,
`feedback_votos`). It is all or nothing: on any error nothing changes and it can be run again.

## 4. Check

- `docker exec uruleyes-api-prod sh -c 'printf %s "$FEEDBACK_SALT" | wc -c'` prints 48.
- A search through the internal channel answers, and `SELECT count(*) FROM ip_hash_rehashes`
  is 1.
