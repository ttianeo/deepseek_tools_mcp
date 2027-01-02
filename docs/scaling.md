# Horizontal Scaling

[Docs](README.md) · [简体中文](zh/scaling.md) · [← Repo README](../README.md)

The Streamable HTTP protocol handler, all 15 MCP tools, and the bundled SEP-2640 skills in `deepseek-tools-mcp` are stateless. The only state that must be shared across replicas is ephemeral binary data (`artifact`) and the HMAC secret used to compute caller-scoped `owner_hash` values.

```mermaid
flowchart LR
    LB["Load Balancer / Ingress"] --> R1["Replica 1 (stateless HTTP + HMAC)"]
    LB --> R2["Replica 2 (stateless HTTP + HMAC)"]
    LB --> RN["Replica N (stateless HTTP + HMAC)"]
    R1 --> Store["Shared ArtifactBackend (Redis / PG / Hybrid)"]
    R2 --> Store
    RN --> Store
    Store -.->|"hybrid hot cache (<= 4 MiB)"| Redis["Redis 7+"]
    Store -.->|"authoritative store (chunks + quotas)"| PG["PostgreSQL 15+"]
```

## Storage Backend Matrix

Select the backend with `MCP_HTTP_ARTIFACT_STORE`:

| Value | Backend | Best For | Optional Dependency |
| --- | --- | --- | --- |
| `memory` (default) | Process memory | Single instance / local development | None |
| `redis` | Redis (4 MiB default chunks + native TTL + atomic Lua quotas) | Multi-replica sharing of 10-minute ephemeral artifacts (**recommended default**) | `ioredis@^6.2.0` + Redis 7+ |
| `postgres` | PostgreSQL (chunked `BYTEA` tables + transactional quotas + advisory-lock sweep) | Existing PG deployment or high concurrency with large files without consuming Redis RAM | `pg@^8.23.1` + PostgreSQL 15+ |
| `hybrid` | PG authoritative store + Redis hot cache (default `<= 4 MiB`) | Deployments with both PG and Redis needing capacity plus low-latency reads for small audio | `pg@^8.23.1` + `ioredis@^6.2.0` |

> [!NOTE]
> `ioredis` (`^6.2.0`) and `pg` (`^8.23.1`) are declared as `optionalDependencies` in `package.json`. Install the package(s) required by your chosen backend if your package manager skips optional dependencies (for example, `npm install ioredis` or `npm install pg`).

## Shared HMAC Secret and Validation Rules

When `MCP_HTTP_ARTIFACTS_ENABLED=true` and `MCP_HTTP_ARTIFACT_STORE` is not `memory`, every replica **must** share the same `MCP_HTTP_ARTIFACT_HMAC_SECRET` (at least `32` UTF-8 bytes), or startup fails immediately. Whenever either `MCP_HTTP_ARTIFACT_HMAC_SECRET` or `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS` is set, its minimum length (`>= 32` UTF-8 bytes) is validated even in `memory` mode or when artifacts are disabled:

```bash
# Generate a 32-byte URL-safe random secret
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Startup validation enforces the following backend constraints (see [Configuration](configuration.md) for the complete environment variable matrix):

- **Connection URL schemes**: `MCP_HTTP_REDIS_URL` must use `redis:` or `rediss:`. `MCP_HTTP_PG_URL` must use `postgres:` or `postgresql:`.
- **Redis Cluster compatibility**: `MCP_HTTP_REDIS_KEY_PREFIX` (default `deepseek-mcp:art:`) is automatically wrapped in hash tags (`{...}`) if it does not already contain `{` and `}`, so all multi-key Lua quota and delete scripts land on a single hash slot.
- **PostgreSQL identifiers and pool**:
  - `MCP_HTTP_PG_SCHEMA` (default `public`): matches `/^[a-z_][a-z0-9_]*$/`, max `63` chars.
  - `MCP_HTTP_PG_TABLE_PREFIX` (default `deepseek_mcp_`): matches `/^[a-z_][a-z0-9_]*$/i` (normalized to lowercase), max `32` chars.
  - `MCP_HTTP_PG_POOL_MAX` (default `10`): integer in `1..200`.
- **Chunking and background sweep**:
  - `MCP_HTTP_ARTIFACT_CHUNK_BYTES` (default `4194304` / 4 MiB): integer in `1024..67108864` (1 KiB to 64 MiB) for `redis` and `postgres`.
  - `MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS` (default `30000` / 30 s): integer in `0..2147483647` (`0` disables the periodic expired-row sweep).
- **Quotas and TTL**:
  - `MCP_HTTP_ARTIFACT_TTL_SECONDS` (default `600` / 10 min): integer in `1..2147483`.
  - `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES` (default `134217728` / 128 MiB): integer `>= 1`.
  - `MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES` (default `min(maxTotalBytes, max(maxItemBytes, floor(maxTotalBytes / 2)))`): integer `>= 1`.
  - `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES` (default `104857600` / 100 MiB): integer `>= 1`.
- **Hybrid hot cache threshold**:
  - `MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES` (default `4194304` / 4 MiB): integer `>= 0`. Setting `0` disables Redis caching and routes all reads and writes directly to PostgreSQL.

## Configuration Examples

### Redis Mode

```bash
MCP_TRANSPORT=http
MCP_HTTP_HOST=0.0.0.0
MCP_HTTP_PORT=3000
MCP_HTTP_AUTH_TOKEN="<gateway-token>"
MCP_HTTP_ARTIFACT_STORE=redis
MCP_HTTP_ARTIFACT_HMAC_SECRET="<shared-secret-min-32-bytes>"
MCP_HTTP_REDIS_URL="redis://redis:6379/0"
MCP_HTTP_REDIS_KEY_PREFIX="deepseek-mcp:art:"
MCP_HTTP_ARTIFACT_TTL_SECONDS=600
MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES=134217728
MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES=104857600
MCP_HTTP_ARTIFACT_CHUNK_BYTES=4194304
```

### PostgreSQL Mode

```bash
MCP_TRANSPORT=http
MCP_HTTP_HOST=0.0.0.0
MCP_HTTP_PORT=3000
MCP_HTTP_AUTH_TOKEN="<gateway-token>"
MCP_HTTP_ARTIFACT_STORE=postgres
MCP_HTTP_ARTIFACT_HMAC_SECRET="<shared-secret-min-32-bytes>"
MCP_HTTP_PG_URL="postgres://user:pass@postgres:5432/deepseek_mcp"
MCP_HTTP_PG_SCHEMA=public
MCP_HTTP_PG_TABLE_PREFIX=deepseek_mcp_
MCP_HTTP_PG_UNLOGGED=true       # Set false to retain data across PG crashes (LOGGED tables)
MCP_HTTP_PG_AUTO_MIGRATE=true   # Set false in production and run the SQL below manually
MCP_HTTP_PG_POOL_MAX=10
MCP_HTTP_ARTIFACT_CHUNK_BYTES=4194304
MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS=30000
```

### Hybrid Mode (PostgreSQL Authoritative + Redis Hot Cache)

Add these variables on top of the PostgreSQL configuration:

```bash
MCP_HTTP_ARTIFACT_STORE=hybrid
MCP_HTTP_REDIS_URL="redis://redis:6379/0"
MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES=4194304  # 4 MiB; set 0 to disable Redis caching
```

- Artifacts larger than `MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES` bypass Redis and read/write directly against PostgreSQL.
- Transient Redis failures or restarts log a warning and degrade cleanly back to PostgreSQL without blocking the primary request path.

## Zero-Downtime HMAC Key Rotation

1. Configure all replicas with `MCP_HTTP_ARTIFACT_HMAC_SECRET=<new-secret>` and `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS=<old-secret>` (both at least 32 UTF-8 bytes) and perform a rolling restart.
2. Wait at least one full `MCP_HTTP_ARTIFACT_TTL_SECONDS` window (default `600` seconds) so artifacts written under the old key expire naturally.
3. Remove `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS` and perform a rolling restart.

## Probes and Observability

See [Observability](observability.md) for exact response payloads, structured log events, and the full 19-metric Prometheus catalog.

- **Liveness probe**: `GET /health` (or `HEAD /health`) does not touch Redis or PostgreSQL, preventing transient backend blips from triggering pod restarts.
- **Readiness probe**: `GET /ready` (or `HEAD /ready`) calls `artifactStore.ping()`. Failures return `503 Service Unavailable` with `Retry-After: 1`, and artifact HTTP routes (`POST/GET/DELETE <mcp-path>/artifacts`) also return `503` instead of `404`.
- **`deepseek_tts` backend-outage nuance**: When `deepseek_tts` fails to store an artifact during a backend outage, `return_audio: "auto"`, `"always"`, and `"text_base64"` silently skip artifact storage and still return the synthesized audio response. Only `return_audio: "artifact_only"` fails with `isError: true`.
- **Prometheus metrics**: Scrape `GET /metrics` per replica and aggregate with PromQL. Backend operation metrics:
  - `deepseek_mcp_artifact_ops_total{backend,op,outcome}`
  - `deepseek_mcp_artifact_op_duration_seconds{backend,op}`

## Manual PostgreSQL Migration SQL

When `MCP_HTTP_PG_AUTO_MIGRATE=false`, execute the following idempotent DDL (matching `buildPostgresMigrationSql()` verbatim) before starting replicas:

```sql
CREATE UNLOGGED TABLE IF NOT EXISTS "public"."deepseek_mcp_artifact_metadata" (
  id            TEXT PRIMARY KEY,
  owner_hash    TEXT NOT NULL,
  filename      TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  byte_length   INTEGER NOT NULL CHECK (byte_length > 0),
  chunk_count   INTEGER NOT NULL CHECK (chunk_count > 0),
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS "deepseek_mcp_artifact_meta_owner_idx"
  ON "public"."deepseek_mcp_artifact_metadata" (owner_hash, created_at_ms);

CREATE INDEX IF NOT EXISTS "deepseek_mcp_artifact_meta_expires_idx"
  ON "public"."deepseek_mcp_artifact_metadata" (expires_at_ms);

CREATE UNLOGGED TABLE IF NOT EXISTS "public"."deepseek_mcp_artifact_chunks" (
  artifact_id   TEXT NOT NULL REFERENCES "public"."deepseek_mcp_artifact_metadata"(id) ON DELETE CASCADE,
  chunk_index   INTEGER NOT NULL,
  data          BYTEA NOT NULL,
  PRIMARY KEY (artifact_id, chunk_index)
);
```

To retain artifacts across PostgreSQL crashes, remove both `UNLOGGED` keywords and set `MCP_HTTP_PG_UNLOGGED=false`.

---

← Previous: [Configuration](configuration.md) | Next: [Observability](observability.md) →
