# syntax=docker/dockerfile:1
# Docker without its buildx plugin has to understand this too: no $BUILDPLATFORM, no RUN --mount,
# and nothing that deletes the folder of a VOLUME.

# ── The web pages ────────────────────────────────────────────────────────────
FROM node:26-alpine AS web
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY shared shared
COPY web web
RUN npm run build

# ── The packages the server needs. All of them are plain JavaScript. ─────────
FROM node:26-alpine AS packages
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev

# ── PostgreSQL and Node.js ───────────────────────────────────────────────────
FROM node:26-alpine AS node
FROM postgres:14-alpine AS pg14
FROM postgres:15-alpine AS pg15
FROM postgres:16-alpine AS pg16
FROM postgres:17-alpine AS pg17
FROM postgres:18-alpine AS pg18

# The complete server is for test restores: the app starts one, restores a backup into it and throws it away.
FROM postgres:19-alpine AS system
# Leave out what is never used here, above all the JIT compiler of 190 MB.
RUN rm -rf /usr/lib/libLLVM* /usr/local/lib/postgresql/llvmjit* /usr/local/lib/postgresql/bitcode \
      /usr/local/lib/postgresql/pgxs /usr/local/lib/*.a /usr/local/include /usr/local/share/man /usr/local/share/doc \
      /usr/local/bin/docker-* /usr/local/bin/gosu /docker-entrypoint-initdb.d \
    && cd /usr/local/bin && ls | grep -vxE 'initdb|postgres|pg_dump|pg_restore|psql' | xargs rm
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/lib/libatomic.so.1 /usr/lib/
# pg_dump refuses a server that is newer than itself, and an older pg_dump writes files that older servers can read.
COPY --from=pg14 /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /opt/pg/14/bin/
COPY --from=pg15 /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /opt/pg/15/bin/
COPY --from=pg16 /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /opt/pg/16/bin/
COPY --from=pg17 /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /opt/pg/17/bin/
COPY --from=pg18 /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /opt/pg/18/bin/
RUN addgroup -g 1001 app && adduser -D -H -h /app -u 1001 -G app app \
    && mkdir -p /app/data /app/backups /sandbox && chown app:app /app/data /app/backups /sandbox
# Stop here when a library is missing, and not when the first backup runs.
RUN node --version && for bin in /usr/local/bin /opt/pg/*/bin; do \
      for program in pg_dump pg_restore psql; do "$bin/$program" --version || exit 1; done; done
USER app
RUN initdb -D /tmp/try --no-sync > /dev/null && rm -r /tmp/try

# ── The image ────────────────────────────────────────────────────────────────
# Only the files of the official image, without its extra volume and its start-up script that needs root.
FROM scratch
COPY --from=system / /
WORKDIR /app
COPY --from=packages /app/node_modules node_modules
COPY --from=web /app/dist/web dist/web
COPY package.json ./
COPY shared shared
COPY server server
ENV PATH=/usr/local/bin:/usr/bin:/bin NODE_ENV=production HOST=0.0.0.0 PORT=8080 \
    DATA_DIR=/app/data BACKUP_DIR=/app/backups SANDBOX_DIR=/sandbox
USER app
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD wget -q -O /dev/null "http://127.0.0.1:$PORT/health" || exit 1
CMD ["node", "server/main.ts"]
