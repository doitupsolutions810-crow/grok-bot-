FROM node:24-slim

# docker.io -> terminal tool talks to the mediated Docker API proxy.
# python3/make/g++ -> better-sqlite3 native build fallback.
RUN apt-get update && apt-get install -y --no-install-recommends \
      curl ca-certificates docker.io python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
# MCP server is installed at build time so boot does not depend on npm registry.
RUN npm install -g @modelcontextprotocol/server-filesystem

# Source is owned by the image's unprivileged runtime user. Persistent writable
# state is provided only through explicit Compose volumes.
COPY --chown=node:node . .
ENV NODE_ENV=production PORT=3000 HOME=/tmp XDG_CACHE_HOME=/tmp/.cache TMPDIR=/tmp
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s \
  CMD curl -fsS http://localhost:3000/api/health || exit 1
CMD ["node", "src/server.js"]
