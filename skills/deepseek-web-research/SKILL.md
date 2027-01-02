---
name: deepseek-web-research
description: "Best practices, query operators, input constraints, compact summary controls, and workflows for DeepSeek web search, image search, and page fetching (deepseek_search, deepseek_fetch)."
metadata:
  server: deepseek-tools-mcp
  category: web-research
---

# DeepSeek Web Research

Use `deepseek_search` for web and image discovery and `deepseek_fetch` to extract clean Markdown from individual pages.

## Search Modes (`deepseek_search`)

Choose `type` explicitly based on the task:

| Mode | Required Inputs | Optional Inputs | Disallowed Inputs |
| --- | --- | --- | --- |
| `text` (default) | `query` (1–10,000 Unicode chars, non-whitespace) | `count` (1–50, default 10), `ori_question`, `localization`, `need_content`, `max_summary_chars` | `image_url`, `image_base64`, `image_path`, `artifact_id`, `image_region` |
| `text_to_image` | `query` (1–10,000 Unicode chars, non-whitespace) | `count` (1–50, default 10), `ori_question`, `localization`, `need_content`, `max_summary_chars` | `image_url`, `image_base64`, `image_path`, `artifact_id`, `image_region` |
| `image_to_image` | **Exactly one** of `image_url`, `image_base64`, or `image_path` (`stdio`) / `artifact_id` *(HTTP, when artifacts are enabled)* | `query` (auxiliary text), `image_region`, `count`, `ori_question`, `localization`, `need_content`, `max_summary_chars` | Providing zero or multiple image sources; `image_path` in HTTP mode |

## Query Construction & Operators

`deepseek_search` forwards query strings verbatim, including DeepSeek search operators:

- `site:domain.com` / `-site:domain.com` — restrict to or exclude a domain.
- `"exact phrase"` — match an exact phrase.
- `-term` / `-"exact phrase"` — exclude terms or phrases.
- `lang:en` / `lang:zh` — filter by language.
- `after:YYYY-MM-DD` / `before:YYYY-MM-DD` — constrain publication date range.
- `OR` — combine alternatives (e.g., `site:github.com OR site:huggingface.co`), as shown in DeepSeek search examples. Forwarded verbatim to upstream DeepSeek search (not explicitly listed in the tool schema description).

Guidelines:
- Pass the user's raw question in `ori_question` (1–10,000 chars) whenever you rewrite or shorten `query` with operators; this preserves intent for reranking.
- Pass `localization` (an IP address) only when geographic relevance matters.
- Use `max_summary_chars` (e.g., `300`–`600`, or `0` to omit summaries) when searching with multiple results so verbose upstream summaries do not bloat context or trigger client output truncation.

## `need_content` vs. Search-Then-Fetch Workflow

- **Default two-step workflow (preferred for research):** Call `deepseek_search` with `need_content: false` (default) to inspect lightweight metadata (`title`, `url`, `snippet`, `summary`, `authority`, `date`, `rerank_score`), then call `deepseek_fetch` on the 1–5 highest-value URLs to read full Markdown `{ title, content }`.
- **Single-step `need_content: true`:** Use when you need immediate body content across a small `count` (e.g., 3–5). For `text` search, `results[].content` is a string; for `text_to_image` and `image_to_image`, `results[].content` is an array of interleaved `{ type: "text", text }` and `{ type: "image", img_url, img_alt }` segments.

## Image Search Constraints & 7-Day URL Expiry

- **Streamable HTTP mode:** `image_path` is disabled. Prefer `image_url` (forwarded directly to upstream; not gated by `MCP_HTTP_ALLOW_REMOTE_FILE_URLS`) or, when HTTP artifacts are enabled, stage large local images via `POST <mcp-url>/artifacts` and pass `artifact_id`; inline `image_base64` is practically capped by `MCP_HTTP_MAX_BODY_BYTES` (~3 MiB raw under the 4 MiB default).
- **Pure Base64 only:** `image_base64` must be standard Base64 **without** a `data:<mime>;base64,` URI prefix. Upstream decoded size max **32 MiB** (same 32 MiB limit for `image_path` / `artifact_id`, supporting JPEG, PNG, GIF, or WebP). Total JSON request body must not exceed **48 MiB**.
- **Crop region (`image_region`):** Relative coordinates `[0, 1]` with `x_min` (default `0`), `y_min` (default `0`), `x_max` (default `1`), `y_max` (default `1`). Must satisfy `x_max > x_min` and `y_max > y_min`.
- **7-day image link expiry & anti-hotlink blocks:** Returned `image.url` and `image.thumbnail_url` are temporary URLs that expire after **7 days** (and may be `null`). `image.originurl` may be omitted, carry anti-hotlink expiry tokens, be blocked by bot protection (returning `HTTP 400: unable to fetch image from 'image.url'`), or be unreachable—fall back to `image_base64`, `artifact_id` (HTTP), or `image_path` (`stdio`), and download needed assets promptly rather than storing temporary URLs long-term.

## URL Rules & Operational Limits

- Every URL (`deepseek_fetch.url` and `deepseek_search.image_url`) must be `http://` or `https://`, include a host, contain **no username/password**, and be at most **8,192 characters**.
- **Rate limits & timeouts:** `deepseek_search` allows up to **100 QPS**; `deepseek_fetch` allows up to **25 QPS** plus per-domain limits and depends on target site availability and access policies. Default timeout is **60s** (`DEEPSEEK_TIMEOUT_MS`).
- Avoid fetching many URLs on the same domain concurrently; space out calls if you hit HTTP `429`.
