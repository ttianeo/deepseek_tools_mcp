---
name: deepseek-audio-workflow
description: "Billed-character budgeting, chunking, output/inline-audio/artifact delivery options, and audio format limits for DeepSeek TTS and ASR tools (deepseek_tts, deepseek_asr)."
metadata:
  server: deepseek-tools-mcp
  category: audio
---

# DeepSeek Audio Workflow (TTS & ASR)

Use `deepseek_tts` to synthesize natural speech (HTTP streaming endpoint `POST /v1/tools/tts`; WebSocket streaming is not exposed) and `deepseek_asr` to transcribe audio recordings (`POST /v1/tools/asr`).

## Text-to-Speech (`deepseek_tts`)

### Billed-Character Budgeting & Chunking

- **Counting rule:** Every Chinese (Han) character counts as **2** billed characters; every other Unicode character counts as **1**.
- **Hard limits per call:**
  - Maximum **10,000 billed characters** (at most ~5,000 Chinese characters or ~10,000 ASCII/Latin characters).
  - Maximum **64 KiB** serialized JSON request body.
  - Up to **30 minutes** of synthesized audio per call; **50 concurrent requests** per account (default client timeout **180s**).
- **Chunking strategy for long text:** Split long scripts on paragraph or sentence boundaries targeting ~7,000–8,000 billed characters per chunk (leaving headroom for UTF-8 expansion and JSON overhead). In `stdio` mode, save each chunk to an ordered `output_path` (e.g., `part-01.wav`, `part-02.wav`); in Streamable HTTP mode, use `return_audio: "artifact_only"` and download each `download_url` / `download_path` before it expires. Always check `billed_char_estimate` in the structured response.

### Voice, Format & Markdown Controls

- `voice_id`: `"stella"` (female, default) or `"tide"` (male). Language is detected automatically.
- `format`:
  - `"wav"` (`audio/wav`, default) — ready-to-play container file.
  - `"pcm"` (`audio/pcm`) — raw **24 kHz, 16-bit signed mono PCM** with no header, suited for programmatic audio pipelines.
- `filter_markdown`: `true` (default) strips Markdown syntax before speaking; set `false` only when symbols/markup should be read literally.

### Output & `return_audio` Policy (`stdio` vs. Streamable HTTP)

- **`stdio` mode (local filesystem enabled):**
  - Audio streams to a temporary sibling file and is **atomically renamed** into place on completion; empty or interrupted streams fail cleanly and delete the temp file. Response size is bounded by `DEEPSEEK_TTS_MAX_BYTES` (default **64 MiB**).
  - If `output_path` is omitted, a unique file is created under `DEEPSEEK_TTS_OUTPUT_DIR` (default `<os.tmpdir()>/deepseek-tools-mcp-tts`, per-user isolated on POSIX). When `output_path` is provided, existing files are protected by default (`overwrite: false`); pass `overwrite: true` to replace an existing file. If `DEEPSEEK_ALLOWED_LOCAL_DIRS` is configured, `output_path` must resolve inside an allowed directory.
  - `return_audio` options:
    - `"auto"` (default): includes an inline Base64 MCP `audio` block only when `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES` (default **1 MiB**); otherwise sets `audio_included: false` with a `note` pointing to `output_path`.
    - `"never"`: returns file path and metadata only—recommended for long narrations, batch chunking, or keeping context small.
    - `"always"`: forces an inline MCP `audio` block regardless of size.
    - `"text_base64"`: embeds `audio_base64` directly inside the JSON text response for MCP clients that drop binary `audio` blocks.
- **Streamable HTTP mode (remote/shared instance, zero disk writes):**
  - `output_path` and `return_audio: "never"` are **disabled**; audio is buffered in memory up to `MCP_HTTP_MAX_TTS_BYTES` (default **16 MiB**).
  - When HTTP artifacts are enabled (default), synthesized audio is stored in an ephemeral caller-scoped in-memory artifact (default TTL **10 minutes**) and the response includes `artifact_id`, `download_path` (e.g. `<mcp-path>/artifacts/<id>`), optional `download_url`, and `expires_at`. Download raw bytes via `GET` with your API key header.
  - `return_audio` options in HTTP mode:
    - `"auto"` / `"always"` (default `"auto"`): attaches an MCP binary `audio` block **and** returns `artifact_id` + download metadata.
    - `"text_base64"`: embeds `audio_base64` directly in the JSON text response (without a duplicate binary `audio` block)—use this when the host MCP client strips binary `audio` blocks.
    - `"artifact_only"`: returns metadata + `artifact_id` / download reference with zero inline audio—ideal for large clips or feeding `artifact_id` directly into `deepseek_asr` for a zero-Base64 TTS → ASR round-trip.

## Speech-to-Text (`deepseek_asr`)

### Input & Format Requirements

- **`stdio` mode:** Provide **exactly one** of `file_path`, `file_base64`, or `file_url`.
- **Streamable HTTP mode:** `file_path` is disabled. Provide **exactly one** of:
  - `artifact_id` — reuse a `deepseek_tts` output directly or stage large audio via `POST <mcp-url>/artifacts` (up to 8 MiB, zero Base64 in tool-call JSON).
  - `file_url` — public HTTP/HTTPS URL fetched server-side with SSRF protection (up to 8 MiB).
  - `file_base64` — **pure standard Base64** without a `data:` URI prefix (requires bare `filename`); practical inline size is bounded by `MCP_HTTP_MAX_BODY_BYTES` (~3 MiB raw under the 4 MiB default) and LLM token budgets—prefer `artifact_id` or `file_url` for clips larger than a few seconds.
- **Supported formats:**
  - **16-bit PCM WAV** at `8`, `16`, `22.05`, `24`, `32`, `44.1`, or `48` kHz.
  - **Ogg Opus**.
- **Hard limits:** max **8 MiB**, max **120 seconds** duration, **50 concurrent requests** per account (default client timeout **180s**). Language is detected automatically.
- **Stereo caveat:** Mono and stereo files are accepted, but for stereo audio **only the left channel is recognized**. Downmix stereo recordings to mono before calling `deepseek_asr` if speech exists on the right channel.

### Handling Long or Unsupported Audio

- `deepseek_asr` returns `{ request_id, text, duration_ms }`.
- If a recording exceeds **120 seconds** or **8 MiB**, or uses an unsupported codec (e.g., MP3/M4A/AAC), transcode to mono 16 kHz 16-bit PCM WAV or Ogg Opus and split into <= 120s segments before calling `deepseek_asr`.
