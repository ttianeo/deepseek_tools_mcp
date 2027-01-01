# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime

LABEL org.opencontainers.image.title="deepseek-tools-mcp" \
      org.opencontainers.image.description="Stdio and Streamable HTTP MCP server wrapping 15 DeepSeek APIs" \
      org.opencontainers.image.url="https://github.com/ttianeo/deepseek_tools_mcp" \
      org.opencontainers.image.source="https://github.com/ttianeo/deepseek_tools_mcp" \
      org.opencontainers.image.documentation="https://github.com/ttianeo/deepseek_tools_mcp#readme" \
      org.opencontainers.image.licenses="LicenseRef-MITNC-1.1"

WORKDIR /app

ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3000 \
    MCP_HTTP_PATH=/mcp

COPY --from=builder --chown=node:node /app/package.json ./
COPY --chown=node:node LICENSE ./
COPY --chown=node:node skills ./skills
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/node_modules ./node_modules

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const http = require('node:http'); const port = process.env.MCP_HTTP_PORT?.trim() || '3000'; const allowedHost = (process.env.MCP_HTTP_ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean)[0]; const req = http.get(`http://127.0.0.1:${port}/health`, { headers: allowedHost ? { Host: allowedHost } : undefined, timeout: 3000 }, (res) => { res.resume(); res.on('end', () => process.exit(res.statusCode === 200 ? 0 : 1)); res.on('error', () => process.exit(1)); }); req.on('timeout', () => { req.destroy(); process.exit(1); }); req.on('error', () => process.exit(1));"]

ENTRYPOINT ["node", "/app/dist/index.js"]
