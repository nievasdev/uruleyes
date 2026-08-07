# API de Uruleyes (Express). Solo corre `serve` — el resto del pipeline
# (backfill/diario/normalizar/etc.) se sigue ejecutando fuera de Docker.
# Build en dos etapas: la primera tiene las toolchains nativas que algunas
# dependencias (onnxruntime-node, sharp) pueden necesitar para instalar;
# la imagen final es solo runtime, sin esas toolchains.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN useradd --system --create-home --shell /usr/sbin/nologin uruleyes
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
USER uruleyes

EXPOSE 4000
CMD ["npx", "tsx", "src/api/server.ts"]
