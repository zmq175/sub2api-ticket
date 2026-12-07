# syntax=docker/dockerfile:1
# Three stages on the same base image, so production node_modules (incl. the better-sqlite3
# native binary) is installed for the runtime image's own OS / libc / CPU architecture.

# ---- deps: install the whole workspace --------------------------------------------------------
FROM node:24-slim AS deps
# better-sqlite3 falls back to a source build when no prebuilt binary matches this Node ABI/arch,
# so the build stages carry a toolchain. The runtime stage below stays slim (no compiler).
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
# Workspace member (listed in pnpm-workspace.yaml); needed for --frozen-lockfile to match.
COPY e2e/package.json e2e/
RUN pnpm install --frozen-lockfile

# ---- build: web bundle, server bundle, production-only node_modules ----------------------------
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages ./packages
RUN pnpm --filter @sub2api-ticket/web build \
 && pnpm --filter @sub2api-ticket/server build \
 && pnpm --filter @sub2api-ticket/server --prod deploy --legacy /prod

# ---- runtime ----------------------------------------------------------------------------------
FROM node:24-slim AS runtime
ARG VERSION=dev
LABEL org.opencontainers.image.source="https://github.com/zmq175/sub2api-ticket" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.title="sub2api-ticket" \
      org.opencontainers.image.description="Support ticket center for sub2api (not an official sub2api project)"
ENV NODE_ENV=production \
    DB_DRIVER=sqlite \
    SQLITE_PATH=/data/tickets.db \
    STORAGE_DRIVER=local \
    STORAGE_DIR=/data/attachments \
    PORT=8080 \
    WEB_DIST=/app/web
WORKDIR /app
COPY --from=build /prod/node_modules ./node_modules
COPY --from=build /app/packages/server/dist ./dist
COPY --from=build /app/packages/server/migrations ./migrations
COPY --from=build /app/packages/web/dist ./web
# Attachments live under /data next to the database, so one volume (and its backup) covers both.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
COPY --from=build /app/packages/server/bin ./bin
RUN ln -s /app/bin/sub2api-ticket /usr/local/bin/sub2api-ticket
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/node.js"]
