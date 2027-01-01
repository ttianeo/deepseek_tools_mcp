# 多副本水平扩容指南（Horizontal Scaling）

`deepseek-tools-mcp` 的 MCP Streamable HTTP 协议处理、15 个工具与内置 Skills 本身均为无状态；跨副本唯一需要共享的状态是临时二进制产物（`artifact`）及其调用方归属哈希密钥。

## 存储后端选择

通过 `MCP_HTTP_ARTIFACT_STORE` 切换：

| 值 | 后端 | 适用场景 | 外部依赖 |
| :--- | :--- | :--- | :--- |
| `memory`（默认） | 进程内存 | 单实例 / 本地开发 | 无 |
| `redis` | Redis（4 MiB 分块 + 原生 TTL + Lua 原子配额） | 多副本共享 10 分钟临时产物（**推荐首选**） | `ioredis` + Redis 7+ |
| `postgres` | PostgreSQL（分块表 + 事务配额 + Advisory Lock 清理） | 已有 PG 或大文件并发高、不想占 Redis 内存 | `pg` + PostgreSQL 15+ |
| `hybrid` | PG 权威存储 + Redis 热缓存（默认 ≤ 4 MiB） | 同时有 PG + Redis，兼顾容量与小音频低延迟 | `pg` + `ioredis` |

## 必填环境变量

使用非 `memory` 后端时，所有副本**必须**配置相同的 `MCP_HTTP_ARTIFACT_HMAC_SECRET`（至少 32 字节），否则启动阶段会直接失败：

```bash
# 生成 32 字节随机密钥
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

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
```

### Hybrid 模式（PG 权威 + Redis 热缓存）

在 PostgreSQL 配置基础上增加：

```bash
MCP_HTTP_ARTIFACT_STORE=hybrid
MCP_HTTP_REDIS_URL="redis://redis:6379/0"
MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES=4194304  # 4 MiB
```

- 超过阈值的产物直接读写 PG，不占用 Redis 内存。
- Redis 短暂抖动或重启时自动降级回源 PG，不阻塞主链路。

## 零停机密钥轮换

1. 在所有副本配置 `MCP_HTTP_ARTIFACT_HMAC_SECRET=<新密钥>` 与 `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS=<旧密钥>` 并滚动重启。
2. 等待至少一个 `MCP_HTTP_ARTIFACT_TTL_SECONDS`（默认 600s）确保旧产物自然过期。
3. 移除 `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS` 并滚动重启。

## 探针与可观测性

- **Liveness 探针**：`GET /health`（不依赖 Redis/PG，避免中间件抖动触发 Pod 重启）。
- **Readiness 探针**：`GET /ready`（检查产物存储连通性；异常返回 `503 Service Unavailable`，同时产物读写接口也返回 `503` 而非 `404`）。
- **Prometheus 指标**：`GET /metrics` 按副本抓取后通过 PromQL 聚合，新增指标：
  - `deepseek_mcp_artifact_ops_total{backend,op,outcome}`
  - `deepseek_mcp_artifact_op_duration_seconds{backend,op}`

## 手动 PostgreSQL 迁移 SQL（`MCP_HTTP_PG_AUTO_MIGRATE=false`）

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
