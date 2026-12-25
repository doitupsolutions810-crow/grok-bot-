FROM node:24-slim

# docker.io  → terminal tool shells out to `docker exec`
# python3/make/g++ → better-sqlite3 native build fallback
RUN apt-get update && apt-get install -y --no-install-recommends \
      curl ca-certificates docker.io python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
# MCP servers pre-installed at BUILD time so the boot handshake never
# depends on the npm registry at runtime (npx resolves global installs
# offline). The Dockerfile is the right place for network-dependent work:
# a failed build is a visible, retryable error — not a dead boot.
# CI 50131312517: @modelcontextprotocol/node 2.1.3 was published a minute before the
# @modelcontextprotocol/server 2.6.0 it needs, and the build landed in that gap (ETARGET). Retry
# once after a pause so a half-finished upstream release doesn't fail the whole build.
RUN npm install -g @modelcontextprotocol/server-filesystem \
 || (echo "npm install failed; retrying in 60s" && sleep 60 && npm install -g @modelcontextprotocol/server-filesystem)
COPY . .

ENV NODE_ENV=production PORT=3000
EXPOSE 3000
# Startup performs real model, browser, MCP, RAG, and Docker self-tests before
# opening the HTTP listener. Cold local-model initialization can exceed the
# default Docker health-check grace window; do not mark a valid boot unhealthy.
HEALTHCHECK --interval=30s --timeout=10s --start-period=180s --retries=5 \
  CMD curl -fs http://localhost:3000/api/health || exit 1
CMD ["node", "src/server.js"]
