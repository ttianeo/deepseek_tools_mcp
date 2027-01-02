# Binary Transfers & Artifacts

[Docs](README.md) · [简体中文](zh/binary-and-artifacts.md) · [← Repo README](../README.md)

`stdio` and Streamable HTTP handle binary inputs (documents, images, audio) and TTS outputs differently to keep remote deployments isolated from the server's local filesystem and avoid JSON/Base64 payload bloat.

## `stdio` vs. Streamable HTTP Binary Modes

| Aspect | `stdio` Mode (Local) | Streamable HTTP Mode (Remote / Shared) |
| --- | --- | --- |
| Local input paths (`file_path`, `image_path`) | Enabled (optionally restricted by `DEEPSEEK_ALLOWED_LOCAL_DIRS`) | **Disabled** (rejected by strict schema validation) |
| Local TTS output (`output_path`, `overwrite`) | Enabled (atomic temp-file write + rename; `overwrite: false` default) | **Disabled** (rejected by strict schema validation) |
| Remote `file_url` | Enabled with SSRF protection | Enabled with SSRF protection (toggle via `MCP_HTTP_ALLOW_REMOTE_FILE_URLS`) |
| Inline `*_base64` | Pure standard Base64 (no `data:` prefix) | Pure standard Base64, practically capped by `MCP_HTTP_MAX_BODY_BYTES` (default `4 MiB`, ~`3 MiB` raw) and LLM token limits |
| `artifact_id` | Not applicable | Enabled when `MCP_HTTP_ARTIFACTS_ENABLED=true` (default) |
| TTS storage cap | `DEEPSEEK_TTS_MAX_BYTES` (default `64 MiB` on disk) | `MCP_HTTP_MAX_TTS_BYTES` (default `16 MiB` in RAM, zero disk writes) |
| TTS `destructiveHint` annotation | `true` | `false` (`readOnlyHint: true`) |

In Streamable HTTP mode, `deepseek_create_file`, `deepseek_ocr`, `deepseek_asr`, `deepseek_search`, and `deepseek_tts` use strict Zod schemas (`z.strictObject`) that reject disabled parameters such as `file_path`, `image_path`, `output_path`, and `overwrite` (as well as `file_url` or `artifact_id` when disabled).

## SSRF-Protected `file_url` Fetch Mode

When `file_url` is passed to `deepseek_create_file`, `deepseek_ocr`, or `deepseek_asr`, the server fetches the remote resource directly before uploading it to DeepSeek:

- **Enabled by default** in both modes; disable in HTTP mode with `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false`.
- **Protocol & port restrictions:** Only `http://` and `https://` on ports `80` and `443`, max `8,192` characters, with no embedded username/password credentials.
- **DNS pinning & redirect validation:** Resolves DNS ahead of connect, uses a non-pooled agent pinned to the verified IP with `proxyEnv: {}` (intentionally bypassing `HTTP_PROXY`/`HTTPS_PROXY` so proxies cannot bypass SSRF checks), and re-validates every hop up to **`MAX_REDIRECTS = 5`**.
- **Blocked destinations:** Rejects `.localhost`, `.local`, and `.internal` hostnames as well as private, loopback, link-local, metadata, CGNAT, NAT64, Teredo, 6to4, ULA, and reserved/documentation IPv4/IPv6 ranges.
- **Aggregate memory cap:** Global in-flight `file_url` downloads are capped at **`256 MiB`** across concurrent requests.

## Pluggable Artifact Store Overview

The HTTP Artifacts API (`<mcp-path>/artifacts`) supports four storage backends selected via `MCP_HTTP_ARTIFACT_STORE`:

| Backend | Persistence | Best For |
| --- | --- | --- |
| `memory` *(default)* | Ephemeral RAM (evicts owner's oldest entries first when full) | Single-instance local or dev deployments |
| `redis` | Shared Redis (TTL-managed, Cluster hash-tag `{prefix}` supported) | Multi-replica ephemeral artifact sharing |
| `postgres` | Shared PostgreSQL (chunked rows, optional `UNLOGGED` tables) | Larger durable/shared artifact sets without high Redis RAM |
| `hybrid` | Redis hot cache + PostgreSQL authoritative store | Multi-replica deployments needing fast reads and large capacity |

Every artifact is **caller-scoped** (`owner_hash` derived from the client's DeepSeek API key — using HMAC-SHA256 with `MCP_HTTP_ARTIFACT_HMAC_SECRET` for non-`memory` backends). One caller cannot download or delete another caller's `artifact_id`. See [Horizontal Scaling](scaling.md) for backend setup, HMAC rotation, and PostgreSQL schema SQL, and [Configuration](configuration.md) for all `MCP_HTTP_ARTIFACT_*` limits.

## HTTP Artifact API Contract

All artifact endpoints require the same authentication headers as `<mcp-path>`:
- `MCP_HTTP_AUTH_TOKEN` as `Authorization: Bearer <token>` (if configured on the server)
- Client DeepSeek API key via `X-DeepSeek-API-Key` (or `Authorization: Bearer` when no gateway token is set)

### Upload Artifact: `POST <mcp-path>/artifacts`

Two upload encodings are accepted (up to `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES`, default `100 MiB`; aggregate in-flight upload RAM is capped at `min(256 MiB, max(maxTotalBytes, maxItemBytes) + 64 KiB)`, yielding `128 MiB + 64 KiB` under defaults):

1. **`multipart/form-data`:** Include a `file` part (and an optional `filename` field to override the part's filename).
2. **Raw binary body:** Send raw bytes with a bare filename supplied via the `X-Filename` header or `?filename=<name>` query parameter.

```bash
# Multipart upload
curl -X POST http://127.0.0.1:3000/mcp/artifacts \
  -H "Authorization: Bearer your-deepseek-api-key" \
  -F "file=@./paper.pdf"

# Raw binary upload
curl -X POST "http://127.0.0.1:3000/mcp/artifacts?filename=paper.pdf" \
  -H "Authorization: Bearer your-deepseek-api-key" \
  -H "Content-Type: application/pdf" \
  --data-binary @./paper.pdf
```

**Success response (`201 Created`):**

```json
{
  "artifact_id": "art_example123",
  "filename": "paper.pdf",
  "mime_type": "application/pdf",
  "byte_length": 245760,
  "created_at": 1735689600,
  "expires_at": 1735690200,
  "download_path": "/mcp/artifacts/art_example123",
  "download_url": "https://mcp.example.com/mcp/artifacts/art_example123"
}
```

| Field | Description |
| --- | --- |
| `artifact_id` | Caller-scoped artifact identifier (`art_...`) accepted by `deepseek_create_file`, `deepseek_ocr`, `deepseek_asr`, and `deepseek_search` (`image_to_image`) |
| `filename` | Sanitized bare filename (max 512 UTF-8 bytes) |
| `mime_type` | Detected or provided MIME type |
| `byte_length` | Stored artifact size in bytes |
| `created_at` | Unix creation timestamp (seconds) |
| `expires_at` | Unix expiration timestamp (seconds), derived from `MCP_HTTP_ARTIFACT_TTL_SECONDS` (default `600`) |
| `download_path` | Relative download path (`<mcp-path>/artifacts/<artifact_id>`) |
| `download_url` | Optional full URL emitted when `MCP_HTTP_PUBLIC_URL` is set (or on loopback bindings) |

### Download / Inspect Artifact: `GET` / `HEAD <mcp-path>/artifacts/:id`

Returns `200 OK` with raw bytes (`GET`) or headers only (`HEAD`) and:
- `Content-Type`: Stored MIME type (e.g. `audio/wav`, `application/pdf`).
- `Content-Length`: Exact byte length.
- `Content-Disposition`: `attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`.
- `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

### Delete Artifact: `DELETE <mcp-path>/artifacts/:id`

Deletes the caller-owned artifact early and returns `200 OK`:

```json
{
  "artifact_id": "art_example123",
  "deleted": true
}
```

### Status Codes

| Status | Meaning |
| --- | --- |
| `200` | Download succeeded (`GET`/`HEAD`) or artifact deleted (`DELETE`) |
| `201` | Artifact uploaded and stored (`POST`) |
| `400` | Invalid request, missing filename, invalid filename characters, or empty (0-byte) body |
| `401` | Missing or invalid gateway token (`MCP_HTTP_AUTH_TOKEN`) or missing client DeepSeek API key |
| `404` | Artifact does not exist, has expired, belongs to a different owner, or invalid ID path segment |
| `405` | Unsupported HTTP method (`Allow: POST` on collection; `Allow: GET, HEAD, DELETE` on item) |
| `408` | Request body read timed out (`MCP_HTTP_BODY_TIMEOUT_MS`; sends `Connection: close`) |
| `413` | Payload exceeds `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES` (default `100 MiB`) |
| `503` | Concurrency limit reached, aggregate in-flight upload RAM cap hit (`min(256 MiB, max(maxTotalBytes, maxItemBytes) + 64 KiB)`, default `128 MiB + 64 KiB`), or artifact backend unavailable (`Retry-After: 1`) |

## TTS `return_audio` Comparison

`deepseek_tts` supports different `return_audio` modes depending on transport:

| `return_audio` Value | `stdio` Mode | Streamable HTTP Mode |
| --- | --- | --- |
| `"auto"` *(default)* | Writes file to disk; attaches inline MCP `audio` block **only if** `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES` (default `1 MiB`) | No disk write; attaches MCP `audio` block **and** stores artifact (returning `artifact_id`, `download_path`, optional `download_url`, `expires_at`) when store succeeds |
| `"always"` | Writes file to disk; always attaches inline MCP `audio` block regardless of size | No disk write; always attaches MCP `audio` block **and** stores artifact when store succeeds |
| `"never"` | Writes file to disk; returns path and metadata only (no inline audio) | **Disabled** (rejected by strict HTTP schema) |
| `"text_base64"` | Writes file to disk; embeds `audio_base64` inside the JSON text block for clients that drop binary `audio` blocks | No disk write; embeds `audio_base64` inside the JSON text block (no duplicate binary `audio` block) **and** stores artifact when store succeeds |
| `"artifact_only"` | **Disabled** (only available in HTTP mode) | No inline audio; returns metadata + `artifact_id` / download links only (requires `MCP_HTTP_ARTIFACTS_ENABLED=true`) |

> [!NOTE]
> **Backend-error fallback behavior in `deepseek_tts`:** When an artifact backend (`redis`, `postgres`, or `hybrid`) fails during a TTS call, `return_audio` values `"auto"`, `"always"`, and `"text_base64"` **silently skip artifact storage** and still return the synthesized audio inline so the tool call succeeds. Only `return_audio: "artifact_only"` fails with `isError: true` when the artifact cannot be stored (suggesting retry with `"auto"` or `"text_base64"`).

## Zero-Base64 TTS → ASR Loop

In Streamable HTTP mode with artifacts enabled, you can synthesize speech and transcribe it back without passing Base64 through the LLM context window:

1. Call `deepseek_tts` with `return_audio: "artifact_only"` (returns `artifact_id`, e.g. `art_tts01`).
2. Pass that `artifact_id` directly to `deepseek_asr` (`{ "artifact_id": "art_tts01" }`).
3. Download the audio later via `GET <mcp-path>/artifacts/art_tts01` or delete it early with `DELETE <mcp-path>/artifacts/art_tts01`.

## Artifact Lifecycle Sequence Diagram

```mermaid
sequenceDiagram
    participant Client as "MCP Client / App"
    participant Server as "deepseek-tools-mcp (HTTP)"
    participant Store as "ArtifactBackend"
    participant API as "DeepSeek API"

    Client->>Server: POST /mcp/artifacts (multipart or raw + API key)
    Server->>Store: put(data, owner_hash)
    Store-->>Server: artifact_id, expires_at
    Server-->>Client: 201 Created (artifact_id, download_path)

    Client->>Server: POST /mcp (deepseek_ocr / deepseek_create_file / deepseek_asr)
    Server->>Store: get(artifact_id, owner_hash_candidates)
    Store-->>Server: raw bytes + metadata
    Server->>API: HTTPS multipart upload
    API-->>Server: tool result JSON
    Server-->>Client: MCP tool response

    Client->>Server: GET /mcp/artifacts/:id (optional download)
    Server->>Store: get(artifact_id, owner_hash_candidates)
    Store-->>Server: raw bytes
    Server-->>Client: 200 OK (Content-Disposition: attachment)

    Client->>Server: DELETE /mcp/artifacts/:id (early cleanup)
    Server->>Store: delete(artifact_id, owner_hash_candidates)
    Store-->>Server: deleted: true
    Server-->>Client: 200 OK (deleted: true)
```

---

← Previous: [HTTP Service Mode](http-service.md) | Next: [Built-in Skills](skills.md) →
