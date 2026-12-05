# ─────────────────────────────────────────────────────────────────────────────
# FamilyCircle — production image.
#
#   docker build -t familycircle .
#   docker run -p 8080:8080 --env-file .env -v fc-data:/app/data familycircle
#
# Node 22 is required for the built-in node:sqlite driver used in the
# zero-config SQLite mode. With DATABASE_URL set, any Postgres works.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS deps

WORKDIR /app
COPY package.json package-lock.json ./
# Production dependencies only; the test/DOM tooling is not needed at runtime.
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0

WORKDIR /app

# curl is used by the container healthcheck below.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY server ./server
COPY public ./public
COPY scripts ./scripts

# Data directory for the embedded SQLite database (mount a volume here).
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/health || exit 1

# Migrations are idempotent and run automatically at boot (see server/app.js).
CMD ["node", "server/index.js"]
