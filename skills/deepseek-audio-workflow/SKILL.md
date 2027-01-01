---
name: deepseek-audio-workflow
description: "Billed-character budgeting, chunking, output/inline-audio options, and audio format limits for DeepSeek TTS and ASR tools (deepseek_tts, deepseek_asr)."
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
- **Chunking strategy for long text:** Split long scripts on paragraph or sentence boundaries targeting ~7,000–8,000 billed characters per chunk (leaving headroom for UTF-8 expansion and JSON overhead). Save each chunk to an ordered `output_path` (e.g., `part-01.wav`, `part-02.wav`) and check `billed_char_estimate` in the structured response.

### Voice, Format & Markdown Controls

- `voice_id`: `"stella"` (female, default) or `"tide"` (male). Language is detected automatically.
- `format`:
  - `"wav"` (`audio/wav`, default) — ready-to-play container file.
  - `"pcm"` (`audio/pcm`) — raw **24 kHz, 16-bit signed mono PCM** with no header, suited for programmatic audio pipelines.
- `filter_markdown`: `true` (default) strips Markdown syntax before speaking; set `false` only when symbols/markup should be read literally.

### Atomic Output & `return_audio` Policy

- Audio streams to a temporary sibling file and is **atomically renamed** into place on completion; empty or interrupted streams fail cleanly and delete the temp file.
- If `output_path` is omitted, a unique file is created under `DEEPSEEK_TTS_OUTPUT_DIR` (default `<os.tmpdir()>/deepseek-tools-mcp-tts`).
- Choose `return_audio` deliberately:
  - `"auto"` (default): includes an inline Base64 MCP `audio` block only when `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES` (default **1 MiB**); otherwise sets `audio_included: false` with a `note` pointing to `output_path`.
  - `"never"`: returns file path and metadata only—recommended for long narrations, batch chunking, or keeping context small.
  - `"always"`: forces inline Base64 regardless of size—use cautiously because long audio produces very large Base64 payloads.

## Speech-to-Text (`deepseek_asr`)

### Input & Format Requirements

- Provide **exactly one** of `file_path` or `file_base64`.
- `file_base64` must be **pure standard Base64** without a `data:` URI prefix and **requires** a bare `filename` (no path separators).
- **Supported formats:**
  - **16-bit PCM WAV** at `8`, `16`, `22.05`, `24`, `32`, `44.1`, or `48` kHz.
  - **Ogg Opus**.
- **Hard limits:** max **8 MiB**, max **120 seconds** duration, **50 concurrent requests** per account (default client timeout **180s**). Language is detected automatically.
- **Stereo caveat:** Mono and stereo files are accepted, but for stereo audio **only the left channel is recognized**. Downmix stereo recordings to mono before calling `deepseek_asr` if speech exists on the right channel.

### Handling Long or Unsupported Audio

- `deepseek_asr` returns `{ request_id, text, duration_ms }`.
- If a recording exceeds **120 seconds** or **8 MiB**, or uses an unsupported codec (e.g., MP3/M4A/AAC), transcode to mono 16 kHz 16-bit PCM WAV or Ogg Opus and split into <= 120s segments before calling `deepseek_asr`.
