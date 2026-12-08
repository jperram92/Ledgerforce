# LedgerForce application images for the self-hosted install (T-0094, RQ-0041, DL-0196).
# One multi-stage build, five targets:
#   api     NestJS API (SWC build), runs as lf_app
#   worker  pg-boss outbox consumer with headless Chromium for PDFs (ADR-0136), runs as lf_app
#   setup   one-shot first start: migrations + queue as lf_migrator, first Owner (ADR-0037)
#   web     the SPA served by nginx (unprivileged), with the same-origin proxy to api and Keycloak
#   backup  nightly encrypted pg_dump with retention (T-0143, ADR-0101)
# Build from the repository root:  docker build -f infra/docker/Dockerfile --target api .
#
# Workspace packages are TypeScript source run by Node's type stripping, which Node refuses under
# node_modules; so the runtime keeps the pnpm workspace layout (symlinks), not `pnpm deploy`.
# Base images are pinned by digest; bump tag and digest together.
#
# Networks that inspect TLS: pass the inspecting CA as a build secret, used only by the two
# download steps and never stored in a layer:
#   docker build --secret id=extra_ca,src=/path/to/ca.pem -f infra/docker/Dockerfile --target api .

FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
ENV CI=true \
    PNPM_HOME=/pnpm \
    COREPACK_HOME=/corepack \
    NODE_ENV=production
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm version from package.json "packageManager"; prepared once, readable by every user.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi \
 && corepack enable && corepack prepare --activate && chmod -R a+rX /corepack

# Every package's dependencies, fetched by lockfile only (cached until the lockfile changes).
FROM base AS fetch
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi \
 && pnpm fetch --frozen-lockfile

# Full install and build: the API with SWC, the SPA with Vite.
FROM fetch AS build
COPY . .
RUN pnpm install --frozen-lockfile --offline \
 && pnpm --filter @ledgerforce/api build \
 && pnpm --filter @ledgerforce/web build

# Production dependencies only, same workspace layout.
FROM fetch AS prod
COPY . .
RUN pnpm install --frozen-lockfile --offline --prod --ignore-scripts \
 && rm -rf apps/web packages/ui

# Runtime: Alpine (a minimal OS package set that receives fixes) with node only. The Node image
# bundles npm, corepack and yarn, whose dependencies the security gate flags (T-0095, DL-0248);
# the app never runs them, so they are removed. Production dependencies have no native modules,
# so the workspace installed in the Debian build stages runs unchanged on musl.
FROM node:22.23.5-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS node-runtime
ENV NODE_ENV=production
# Packages with security fixes newer than the pinned base are upgraded (zlib CVE-2026-4738,
# RQ-0100, RQ-0113; same pattern as the web stage, DL-0248).
RUN apk upgrade --no-cache
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
# Node links its own OpenSSL statically (ldd: musl, libstdc++, libgcc only); the OS OpenSSL is
# used only by apk and busybox's ssl_client. All of them are removed: the api, worker and setup
# images ship no package manager and no OS OpenSSL (DL-1240; Alpine OpenSSL CVEs with no fix).
# The build fails if either is still present or Node's crypto/TLS stops working.
# The CA bundle is kept (marked wanted so it is not removed as an orphan): no CVE, and the backup
# stage's apk needs it to verify the Alpine mirror.
RUN apk add --no-cache ca-certificates-bundle \
 && apk del --no-cache --purge $(for p in ssl_client apk-tools libapk libssl3 libcrypto3; do apk info -e "$p"; done) \
 && test -s /etc/ssl/certs/ca-certificates.crt \
 && ! ls /lib/libssl.so* /lib/libcrypto.so* /usr/lib/libssl.so* /usr/lib/libcrypto.so* /sbin/apk 2>/dev/null \
 && node -e "require('node:crypto').createHash('sha256').update('x').digest(); require('node:tls')"
WORKDIR /app
COPY --from=prod /app /app
COPY --from=build /app/apps/api/dist /app/apps/api/dist
# Files belong to root and are read-only for the runtime user.
USER node
ENV HOME=/tmp

# A statically linked apk for the backup image only (node-runtime ships none, DL-1240).
FROM node:22.23.5-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS apk-static
RUN apk add --no-cache apk-tools-static

FROM node-runtime AS api
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["node", "apps/api/dist/main.js"]

FROM node-runtime AS worker
# Headless Chromium for invoice PDFs (T-0119, ADR-0136, RQ-0234): Alpine's chromium (musl-native,
# kept current by Alpine, inventoried by the SBOM so the image gate scans it) through the static apk,
# which is removed again: like node-runtime, the worker ships no package manager and no OS OpenSSL
# (DL-1240) and the build fails otherwise. lf-chromium is one stable path whatever the package names
# its binary. Playwright launches it with --no-sandbox (ADR-0136 rule 4: compensating controls). The
# build renders a real PDF as the runtime user, so a Chromium that playwright-core cannot drive fails
# here, not in production. The scheduler reuses this image.
USER root
COPY --from=apk-static /sbin/apk.static /sbin/apk
RUN apk add --no-cache chromium font-liberation \
 && chromium="$(command -v chromium-browser || command -v chromium)" \
 && test -x "$chromium" \
 && ln -s "$chromium" /usr/local/bin/lf-chromium \
 && rm -f /sbin/apk \
 && ! ls /lib/libssl.so* /lib/libcrypto.so* /usr/lib/libssl.so* /usr/lib/libcrypto.so* /sbin/apk 2>/dev/null
ENV LF_CHROMIUM_EXECUTABLE_PATH=/usr/local/bin/lf-chromium
USER node
RUN node apps/worker/src/cli/pdf-smoke.ts && rm -rf /tmp/.org.chromium.* /tmp/playwright*
CMD ["node", "apps/worker/src/main.ts"]

FROM node-runtime AS setup
CMD ["node", "apps/worker/src/cli/setup.ts"]

# Nightly encrypted backup (T-0143, ADR-0101): the static apk installs the PostgreSQL client (libpq
# brings the OS OpenSSL back in this image only). pg_dump/pg_restore 17 to match the postgres:17
# service (pg_dump refuses newer servers, RQ-0183 Finding 8). /backups is the named volume's
# mount point, owned by the runtime user so a fresh volume is writable.
FROM node-runtime AS backup
USER root
COPY --from=apk-static /sbin/apk.static /sbin/apk
RUN apk add --no-cache postgresql17-client \
 && mkdir -p /backups && chown node:node /backups
USER node
CMD ["node", "packages/db/src/cli/backup.ts", "--daily", "--dir", "/backups"]

# nginx 1.30.7 (critical CVEs fixed over 1.30.6, DL-1240), from NGINX's public ECR repository (the
# same image as Docker Hub's nginxinc/nginx-unprivileged; no Docker Hub pull limits).
FROM public.ecr.aws/nginx/nginx-unprivileged:1.30.7-alpine@sha256:0c53a1f2890c3526bfd201440f0fd3970e5b78f80630f58284aad0d34b5ec7bd AS web
COPY infra/docker/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
# curl (and libcurl) are not used at runtime: the healthcheck uses busybox wget. Packages with
# security fixes newer than the pinned base are upgraded (DL-0248).
USER root
RUN apk del --no-cache curl && apk upgrade --no-cache
ENV NGINX_PORT=8080
EXPOSE 8080
USER 101
