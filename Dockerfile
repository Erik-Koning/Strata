# The production image of apps/web: the API, the pages and `pnpm db:indexes` for release. One container, MongoDB Atlas.
# Every setting comes from the environment at run time (MONGODB_URI, MEMORY_API_TOKEN, MEMORY_AI_PROVIDER,
# BETTER_AUTH_SECRET, BETTER_AUTH_URL, PORT); nothing secret is baked in. How to run and release it: docs/architecture.md.
#
#   docker build -t strata-web .
#   docker run --rm -p 3000:3000 -e MONGODB_URI -e MEMORY_API_TOKEN -e BETTER_AUTH_SECRET strata-web
#   docker run --rm -e MONGODB_URI strata-web pnpm db:indexes    (the database's settings only: no session secret)

ARG NODE_VERSION=24

# --- dependencies: the store from the lockfile alone, so a source change doesn't refetch ---
FROM node:${NODE_VERSION}-slim AS deps
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --frozen-lockfile

# --- build: the web app's standalone output ---
FROM deps AS build
COPY . .
RUN pnpm install --frozen-lockfile --offline --filter "@strata/web..."
# The build renders nothing from the database, but the settings are checked when modules load: a placeholder that is
# never connected to, set for this one command only and absent from the final image.
RUN cd apps/web && NEXT_OUTPUT=standalone MONGODB_URI=mongodb://127.0.0.1:1/build pnpm build
# The server is traced, its scripts aren't: give `pnpm db:indexes` (scripts/db-indexes.ts, run by Node's type
# stripping) the two packages it imports, linked the way pnpm links them.
RUN set -e; out=apps/web/.next/standalone; \
  for pkg in mongodb zod; do \
    store=$(dirname "$(readlink -f "apps/web/node_modules/$pkg")"); \
    entry=$(basename "$(dirname "$store")"); \
    mkdir -p "$out/node_modules/.pnpm/$entry"; \
    cp -a "$store" "$out/node_modules/.pnpm/$entry/"; \
    ln -sfn "../../../node_modules/.pnpm/$entry/node_modules/$pkg" "$out/apps/web/node_modules/$pkg"; \
  done

# --- run ---
FROM node:${NODE_VERSION}-slim AS run
# No settings here but the server's own: the image holds the server's dependencies rather than a workspace install, so
# pnpm runs scripts without reinstalling first.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 \
  COREPACK_HOME=/opt/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  pnpm_config_verify_deps_before_run=false
WORKDIR /app
# pnpm, fetched now (its native binary too, on first run) so `pnpm db:indexes` needs no network at release.
COPY package.json /tmp/root-package.json
RUN corepack enable && corepack install -g "$(node -p 'require("/tmp/root-package.json").packageManager')" \
  && pnpm --version && chmod -R a+rX /opt/corepack && rm /tmp/root-package.json
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /repo/apps/web/scripts ./apps/web/scripts
COPY --from=build --chown=node:node /repo/apps/web/server ./apps/web/server
USER node
WORKDIR /app/apps/web
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]
