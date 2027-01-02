# 多副本水平扩容

[文档首页](README.md) · [English](../scaling.md) · [← 仓库 README](../../README_zh.md)

`deepseek-tools-mcp` 的 Streamable HTTP 协议处理、15 个 MCP 工具与内置 SEP-2640 Skills 本身均为无状态；跨副本唯一需要共享的状态是临时产物（`artifact`）以及用于计算按调用方隔离 `owner_hash` 的 HMAC 密钥。

```mermaid
flowchart LR
    LB["负载均衡 / Ingress"] --> R1["副本 1（无状态 HTTP + HMAC）"]
    LB --> R2["副本 2（无状态 HTTP + HMAC）"]
    LB --> RN["副本 N（无状态 HTTP + HMAC）"]
    R1 --> Store["共享 ArtifactBackend（Redis / PG / Hybrid）"]
    R2 --> Store
    RN --> Store
    Store -.->|"hybrid 热缓存（<= 4 MiB）"| Redis["Redis 7+"]
    Store -.->|"权威存储（分块 + 配额）"| PG["PostgreSQL 15+"]
```

## 存储后端选择

通过 `MCP_HTTP_ARTIFACT_STORE` 切换：

| 值 | 后端 | 适用场景 | 可选依赖 |
| --- | --- | --- | --- |
| `memory`（默认） | 进程内存 | 单实例 / 本地开发 | 无 |
| `redis` | Redis（默认 4 MiB 分块 + 原生 TTL + Lua 原子配额） | 多副本共享 10 分钟临时产物（**推荐首选**） | `ioredis@^6.2.0` + Redis 7+ |
| `postgres` | PostgreSQL（`BYTEA` 分块表 + 事务配额 + Advisory Lock 清理） | 已有 PG 或大文件并发高、不想占 Redis 内存 | `pg@^8.23.1` + PostgreSQL 15+ |
| `hybrid` | PG 权威存储 + Redis 热缓存（默认 `<= 4 MiB`） | 同时有 PG + Redis，兼顾容量与小音频低延迟 | `pg@^8.23.1` + `ioredis@^6.2.0` |

> [!NOTE]
> `ioredis`（`^6.2.0`）和 `pg`（`^8.23.1`）在 `package.json` 中声明为 `optionalDependencies`。如果包管理器跳过了可选依赖，请按所选后端手动安装（例如 `npm install ioredis` 或 `npm install pg`）。

## 共享 HMAC 密钥与校验规则

当 `MCP_HTTP_ARTIFACTS_ENABLED=true` 且 `MCP_HTTP_ARTIFACT_STORE` 非 `memory` 时，所有副本**必须**配置相同的 `MCP_HTTP_ARTIFACT_HMAC_SECRET`（至少 `32` UTF-8 字节），否则启动阶段会直接失败。只要设置了 `MCP_HTTP_ARTIFACT_HMAC_SECRET` 或 `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`，即使在 `memory` 模式或关闭产物功能时，启动校验仍会强制要求至少 `32` UTF-8 字节：

```bash
# 生成 32 字节 URL 安全的随机密钥
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

启动校验会强制检查以下后端约束（完整环境变量矩阵见[配置项参考](configuration.md)）：

- **连接 URL 协议校验**：`MCP_HTTP_REDIS_URL` 必须使用 `redis:` 或 `rediss:`；`MCP_HTTP_PG_URL` 必须使用 `postgres:` 或 `postgresql:`。
- **Redis Cluster 兼容性**：若 `MCP_HTTP_REDIS_KEY_PREFIX`（默认 `deepseek-mcp:art:`）未包含 `{` 和 `}`，会自动包裹 hash tag（`{...}`），确保多键 Lua 配额与删除脚本落在同一槽位。
- **PostgreSQL 标识符与连接池**：
  - `MCP_HTTP_PG_SCHEMA`（默认 `public`）：匹配 `/^[a-z_][a-z0-9_]*$/`，最长 `63` 字符。
  - `MCP_HTTP_PG_TABLE_PREFIX`（默认 `deepseek_mcp_`）：匹配 `/^[a-z_][a-z0-9_]*$/i`（自动转为小写），最长 `32` 字符。
  - `MCP_HTTP_PG_POOL_MAX`（默认 `10`）：整数范围 `1..200`。
- **分块与后台清理**：
  - `MCP_HTTP_ARTIFACT_CHUNK_BYTES`（默认 `4194304` / 4 MiB）：`redis` 与 `postgres` 后端的二进制分块字节数，范围 `1024..67108864`（1 KiB 至 64 MiB）。
  - `MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS`（默认 `30000` / 30 秒）：后台过期清理周期（毫秒），范围 `0..2147483647`（设为 `0` 关闭定时清理）。
- **配额与存活时间（TTL）**：
  - `MCP_HTTP_ARTIFACT_TTL_SECONDS`（默认 `600` / 10 分钟）：整数范围 `1..2147483`。
  - `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES`（默认 `134217728` / 128 MiB）：整数 `>= 1`。
  - `MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES`（默认 `min(maxTotalBytes, max(maxItemBytes, floor(maxTotalBytes / 2)))`）：整数 `>= 1`。
  - `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES`（默认 `104857600` / 100 MiB）：整数 `>= 1`。
- **Hybrid 热缓存阈值**：
  - `MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES`（默认 `4194304` / 4 MiB）：整数 `>= 0`。设为 `0` 会禁用 Redis 缓存，所有读写直接访问 PostgreSQL。

## 配置示例

### Redis 模式示例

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

### PostgreSQL 模式示例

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
MCP_HTTP_PG_UNLOGGED=true       # 设为 false 可启用崩溃恢复保留（LOGGED 表）
MCP_HTTP_PG_AUTO_MIGRATE=true   # 生产关闭时请手动执行下方 SQL
MCP_HTTP_PG_POOL_MAX=10
MCP_HTTP_ARTIFACT_CHUNK_BYTES=4194304
MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS=30000
```

### Hybrid 模式（PostgreSQL 权威存储 + Redis 热缓存）

在 PostgreSQL 配置基础上增加：

```bash
MCP_HTTP_ARTIFACT_STORE=hybrid
MCP_HTTP_REDIS_URL="redis://redis:6379/0"
MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES=4194304  # 4 MiB；设为 0 可禁用 Redis 缓存
```

- 超过阈值的产物直接读写 PG，不占用 Redis 内存。
- Redis 短暂抖动或重启时自动记录告警并降级回源 PG，不阻塞主链路。

## 零停机密钥轮换

1. 在所有副本配置 `MCP_HTTP_ARTIFACT_HMAC_SECRET=<新密钥>` 与 `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS=<旧密钥>`（两者均须至少 32 UTF-8 字节）并滚动重启。
2. 等待至少一个完整的 `MCP_HTTP_ARTIFACT_TTL_SECONDS`（默认 `600` 秒），确保旧密钥写入的产物自然过期。
3. 移除 `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS` 并滚动重启。

## 探针与可观测性

完整响应载荷、结构化日志事件与 19 项 Prometheus 指标目录详见[可观测性](observability.md)。

- **存活探针（Liveness）**：`GET /health`（或 `HEAD /health`）不依赖 Redis/PG，避免中间件抖动触发 Pod 重启。
- **就绪探针（Readiness）**：`GET /ready`（或 `HEAD /ready`）调用 `artifactStore.ping()`；异常返回 `503 Service Unavailable` 与 `Retry-After: 1`，同时产物 HTTP 接口（`POST/GET/DELETE <mcp-path>/artifacts`）也返回 `503` 而非 `404`。
- **`deepseek_tts` 后端异常细节**：后端不可用时，`deepseek_tts` 在 `return_audio` 为 `"auto"`、`"always"` 或 `"text_base64"` 时会静默跳过产物写入并正常返回音频响应；仅 `return_audio: "artifact_only"` 会返回 `isError: true`。
- **Prometheus 指标**：按副本抓取 `GET /metrics` 后通过 PromQL 聚合。后端操作指标：
  - `deepseek_mcp_artifact_ops_total{backend,op,outcome}`
  - `deepseek_mcp_artifact_op_duration_seconds{backend,op}`

## 手动 PostgreSQL 迁移 SQL

当 `MCP_HTTP_PG_AUTO_MIGRATE=false` 时，请在启动副本前手动执行以下幂等 DDL（与 `buildPostgresMigrationSql()` 输出完全一致）：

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

如需崩溃恢复保留，请去掉两处 `UNLOGGED` 关键字并设置 `MCP_HTTP_PG_UNLOGGED=false`。

---

← 上一篇：[配置项参考](configuration.md) | 下一篇：[可观测性](observability.md) →
