FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS build
WORKDIR /source
COPY . .
RUN npm ci --include=dev --no-audit --no-fund

# Only public browser settings belong in this build.
ARG RAILWAY_SERVICE_NAME
ARG VITE_LANDING_URL
ARG VITE_ETHEREUM_URL
ARG VITE_BASE_URL
ARG VITE_MONAD_URL
ARG VITE_ROBINHOOD_URL
ARG VITE_SOLANA_ANCHOR_URL
ARG VITE_SOLANA_PINOCCHIO_URL
ARG VITE_STELLAR_URL
ARG VITE_SUI_URL
ARG VITE_APTOS_URL
ARG VITE_THRUPUT_URL
ARG VITE_RPC_URL
ARG VITE_APTOS_API_KEY
RUN node build-site.mjs

FROM caddy:2@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
COPY --from=build /source/dist /srv/paymvc
COPY --from=build /source/Caddyfile /etc/caddy/Caddyfile
RUN caddy validate --config /etc/caddy/Caddyfile
