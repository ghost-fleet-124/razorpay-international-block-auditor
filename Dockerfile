# syntax=docker/dockerfile:1
#
# Production image for Railway (or any container platform).
#
# Includes Node 24 (built-in node:sqlite), the Playwright Chromium browser and
# every OS library Chromium needs. Runs as root because Railway volumes are
# mounted root-owned; Playwright launches Chromium with --no-sandbox (its
# default, stated explicitly in src/session.js), so running as root is safe for
# this headless audit workload.

FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOST=0.0.0.0 \
    PORT=3000 \
    HEADLESS=true \
    CONCURRENCY=2 \
    REQUIRE_AUTH=true \
    DB_PATH=/data/audit.sqlite3 \
    ARTIFACTS_DIR=/data/artifacts

WORKDIR /app

# tini reaps Chromium child processes and forwards SIGTERM/SIGINT to Node.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

# Dependencies first for Docker layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Chromium + all required system libraries (fonts, libnss, libatk, etc.).
RUN ./node_modules/.bin/playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

COPY src ./src
COPY public ./public

# /data is mounted as a Railway volume in production (railway.json requires
# it). These directories also let a plain `docker run` start without a mount.
RUN mkdir -p /data/artifacts /app/data /app/artifacts

EXPOSE 3000

# Platform healthcheck (public; works while Basic auth is enabled).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["tini", "--"]
CMD ["node", "src/server.js"]
