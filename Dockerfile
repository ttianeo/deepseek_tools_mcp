# syntax=docker/dockerfile:1

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
    && npm prune --omit=dev \
    && find /app/dist -type f \( -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' \) -delete

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime

LABEL org.opencontainers.image.title="deepseek-tools-mcp" \
      org.opencontainers.image.description="Stdio and Streamable HTTP MCP server wrapping 15 DeepSeek APIs" \
      org.opencontainers.image.url="https://github.com/ttianeo/deepseek_tools_mcp" \
      org.opencontainers.image.source="https://github.com/ttianeo/deepseek_tools_mcp" \
      org.opencontainers.image.documentation="https://github.com/ttianeo/deepseek_tools_mcp#readme" \
      org.opencontainers.image.licenses="LicenseRef-MITNC-1.1"

RUN apk add --no-cache tini

WORKDIR /app

# Non-loopback deployments (MCP_HTTP_HOST=0.0.0.0) require MCP_HTTP_AUTH_TOKEN
# (unless MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true) and should configure
# MCP_HTTP_ALLOWED_HOSTS and/or MCP_HTTP_ALLOWED_ORIGINS.
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3000 \
    MCP_HTTP_PATH=/mcp

# Keep application files owned by root:root so they remain read-only to USER node.
COPY --from=builder /app/package.json ./
COPY LICENSE ./
COPY skills ./skills
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const transport = (process.env.MCP_TRANSPORT || 'stdio').trim().toLowerCase(); if (transport === 'stdio') process.exit(0); const port = (process.env.MCP_HTTP_PORT || '').trim() || '3000'; if (port === '0') process.exit(0); const rawHost = (process.env.MCP_HTTP_HOST || '127.0.0.1').trim().replace(/^\\[|\\]$/g, ''); const isAnyV6 = rawHost === '::' || rawHost === '0:0:0:0:0:0:0:0'; const targets = isAnyV6 ? ['::1', '127.0.0.1'] : [!rawHost || rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost]; const rawPath = (process.env.MCP_HTTP_PATH || '/mcp').trim(); const withSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`; const mcpPath = withSlash === '/' ? '/' : withSlash.replace(/\\/+$/, '') || '/'; const allowedHost = (process.env.MCP_HTTP_ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean)[0]; const fallbackCodes = new Set(['EADDRNOTAVAIL', 'ENETUNREACH', 'ECONNREFUSED', 'EAFNOSUPPORT']); const probe = (i) => { const host = targets[i]; const next = (err) => (err && fallbackCodes.has(err.code) && i + 1 < targets.length) ? probe(i + 1) : process.exit(1); if (mcpPath === '/health') { const sock = require('node:net').createConnection({ host, port: Number(port) }, () => { sock.destroy(); process.exit(0); }); sock.setTimeout(3000, () => { sock.destroy(); process.exit(1); }); sock.on('error', next); } else { const probeHost = host.includes(':') ? `[${host}]` : host; const req = require('node:http').get(`http://${probeHost}:${port}/health`, { headers: allowedHost ? { Host: allowedHost } : undefined, timeout: 3000 }, (res) => { res.resume(); res.on('end', () => process.exit(res.statusCode === 200 ? 0 : 1)); res.on('error', () => process.exit(1)); }); req.on('timeout', () => { req.destroy(); process.exit(1); }); req.on('error', next); } }; probe(0);"]

ENTRYPOINT ["/sbin/tini", "--", "node", "/app/dist/index.js"]
