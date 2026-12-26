# deepseek-tools-mcp

A stdio Model Context Protocol (MCP) server wrapping DeepSeek APIs for model discovery, balance lookup, web and image search, web page fetching, OCR, text-to-speech (TTS), and speech-to-text (ASR).

Built with TypeScript, Node.js 22+, [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) v2, and Zod v4.

## Tools

| Tool Name | Endpoint | Description | Key Limits |
|-----------|----------|-------------|------------|
| `deepseek_list_models` | `GET /models` | List available DeepSeek models and capability metadata. | — |
| `deepseek_get_user_balance` | `GET /user/balance` | Check balance availability and CNY/USD breakdowns. | — |
| `deepseek_search` | `POST /v1/tools/search` | Search web pages (`text`), images by text (`text_to_image`), or similar images (`image_to_image`). | `count`: 1–50; query: 1–10,000 chars; image: 32 MiB; body: 48 MiB; 100 QPS |
| `deepseek_fetch` | `POST /v1/tools/fetch` | Fetch a single web page and return its title and Markdown content. | HTTP/HTTPS URL, max 8,192 chars, no credentials; 25 QPS (plus per-domain limit) |
| `deepseek_ocr` | `POST /v1/tools/ocr` | Recognize text in PDF, Word, PowerPoint, or image files page by page. | 100 MiB, 1,000 pages, 180s total, 15 concurrent jobs |
| `deepseek_tts` | `POST /v1/tools/tts` | Synthesize text to speech (HTTP streaming mode; writes atomically to disk and optionally returns inline MCP audio). | 10,000 billed chars (Han=2, others=1), 64 KiB body, up to 30 min audio |
| `deepseek_asr` | `POST /v1/tools/asr` | Transcribe 16-bit PCM WAV or Ogg Opus audio files to text. | 8 MiB, 120 seconds, 50 concurrent requests |

> **Note:** For `deepseek_tts`, only the HTTP endpoint (`POST /v1/tools/tts`) is wrapped. WebSocket streaming (`wss://api.deepseek.com/v1/tools/tts`) is not included.

## Requirements

- Node.js `>= 22`
- A DeepSeek API key (`DEEPSEEK_API_KEY`)

## Installation & Build

```bash
npm install
npm run build
```

## Configuration

| Environment Variable | Required | Default | Description |
|----------------------|----------|---------|-------------|
| `DEEPSEEK_API_KEY` | Yes (at tool call time) | — | Bearer API key sent to DeepSeek. Never logged or echoed in errors. |
| `DEEPSEEK_BASE_URL` | No | `https://api.deepseek.com` | Base API URL (trailing slashes stripped). |
| `DEEPSEEK_TIMEOUT_MS` | No | `60000` | Request timeout for models, balance, search, and fetch. |
| `DEEPSEEK_OCR_TIMEOUT_MS` | No | `210000` | Request timeout for OCR (above DeepSeek's 180s server limit). |
| `DEEPSEEK_TTS_TIMEOUT_MS` | No | `180000` | Request timeout for TTS HTTP streaming. |
| `DEEPSEEK_ASR_TIMEOUT_MS` | No | `180000` | Request timeout for ASR upload and recognition. |
| `DEEPSEEK_TTS_OUTPUT_DIR` | No | `<os.tmpdir()>/deepseek-tools-mcp-tts` | Directory used when `output_path` is omitted in `deepseek_tts`. |
| `DEEPSEEK_TTS_MAX_INLINE_BYTES` | No | `1048576` (1 MiB) | Max byte size for including inline Base64 audio when `return_audio` is `"auto"`. |

The server starts and serves `tools/list` even if `DEEPSEEK_API_KEY` is unset; invoking any tool without the key returns an `isError: true` message instructing you to configure it.

## MCP Client Configuration

Example stdio server configuration for Claude Desktop, Cursor, or other MCP-compatible clients:

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "node",
      "args": ["/absolute/path/to/deepseek_tools_mcp/dist/index.js"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

## Tool Details & Notes

### File Inputs (`deepseek_ocr`, `deepseek_asr`, `deepseek_search`)
- `deepseek_ocr` and `deepseek_asr` accept **exactly one** of:
  - `file_path`: local filesystem path (validated for existence, regular file type, and max size before upload).
  - `file_base64`: pure standard Base64 without a `data:` URI prefix, paired with a bare `filename` (no path separators).
- `deepseek_search` with `type: "image_to_image"` accepts **exactly one** of `image_url`, `image_base64`, or `image_path`, plus an optional normalized `image_region` (`x_min`, `y_min`, `x_max`, `y_max` in `[0, 1]`).
- Temporary `image.url` and `image.thumbnail_url` links returned by image search expire after 7 days; `image.originurl` may be omitted or unreachable.

### Search Query Operators
When using `deepseek_search`, the `query` string supports DeepSeek's operators directly: `site:`, `-site:`, `-`, `-"..."`, `"..."`, `lang:`, `after:`, and `before:`.

### OCR Protocol Handling
- Only `purpose` and `file` multipart fields are sent (DeepSeek rejects extra fields with HTTP 400).
- Leading keep-alive newlines before the JSON response are handled transparently.
- Errors raised after recognition starts (returned with HTTP 200 and an `{ "error": ... }` body) are detected and surfaced as `isError: true` with retryability hints.
- Raw `pages[].text` output (including `<｜ref｜>` and `<｜box｜>` tokens with normalized `0–1000` coordinates) is preserved unmodified.
- Disconnecting does not cancel an in-flight OCR recognition job on the server.

### TTS Output Handling (`deepseek_tts`)
- Synthesized audio is streamed to a temporary sibling file and atomically renamed to `output_path` (or an auto-generated file in `DEEPSEEK_TTS_OUTPUT_DIR`). Incomplete or 0-byte streams are treated as failures and temporary files are removed.
- Inline MCP `audio` content blocks are controlled by `return_audio`:
  - `"auto"` (default): include inline Base64 audio when `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES`.
  - `"always"`: always include inline Base64 audio (use carefully for long audio).
  - `"never"`: return only the saved file path and metadata.

## Development & Testing

```bash
npm run typecheck
npm run build
npm test
```

## API References

- [List Models](https://api-docs.deepseek.com/api/list-models/)
- [Get User Balance](https://api-docs.deepseek.com/api/get-user-balance/)
- [Web Search](https://api-docs.deepseek.com/api/search/)
- [Web Fetch](https://api-docs.deepseek.com/api/fetch/)
- [OCR](https://api-docs.deepseek.com/api/ocr/)
- [Text to Speech](https://api-docs.deepseek.com/api/tts/)
- [Speech to Text](https://api-docs.deepseek.com/api/asr/)

## License

MIT
