# Built-in Skills

[Docs](README.md) · [简体中文](zh/skills.md) · [← Repo README](../README.md)

`deepseek-tools-mcp` bundles 4 curated agent skills that teach MCP clients when to use each tool, how to enforce parameter constraints, and how to handle DeepSeek-specific edge cases without wasting tool calls.

## SEP-2640 Skills Extension & MCP Resources

All 4 skills are exposed simultaneously through two standard interfaces in both `stdio` and Streamable HTTP modes:

- **Official MCP Skills Extension (SEP-2640):** Exposed via `io.modelcontextprotocol/skills` (`skills/list`, `skills/get`, `resources/directory/read`) using `@modelcontextprotocol/server/ext/skills`.
- **Standard MCP Resources:** Each skill's `SKILL.md` file is directly readable via `resources/list` and `resources/read` at its clean URI `skill://<name>/SKILL.md` (with no redundant namespace prefix).

The `skills/` directory ships inside the published npm package (`package.json` `files` array) and the Docker image, so bundled skills resolve identically from `src/`, `dist/`, `npx`, global installs, and containers.

## Bundled Skills Matrix

| Skill Name | Resource URI | Covered Tools | Purpose & Key Workflows |
| --- | --- | --- | --- |
| `deepseek-web-research` | `skill://deepseek-web-research/SKILL.md` | `deepseek_search`, `deepseek_fetch` | Search modes, query operators, search-then-fetch vs. `need_content`, cropping, 7-day URL expiry, and QPS rules |
| `deepseek-document-ocr` | `skill://deepseek-document-ocr/SKILL.md` | `deepseek_ocr`, `deepseek_create_file`, `deepseek_list_files`, `deepseek_retrieve_file`, `deepseek_delete_file` | OCR vs. Files API matrix, `purpose` limits, binary transfer modes, layout tokens, expiry, and cleanup caveats |
| `deepseek-audio-workflow` | `skill://deepseek-audio-workflow/SKILL.md` | `deepseek_tts`, `deepseek_asr` | TTS billed-char budgeting, chunking, `return_audio` table, TTS → ASR loop, and ASR format/stereo limits |
| `deepseek-inference-routing` | `skill://deepseek-inference-routing/SKILL.md` | `deepseek_list_models`, `deepseek_get_user_balance`, `deepseek_create_chat_completion`, `deepseek_create_response`, `deepseek_create_message`, `deepseek_create_completion` | Discovery/balance checks, API selection, beta routing, message ordering, thinking `tool_choice`, and retry rules |

## How MCP Clients Discover & Load Skills

1. **Clients supporting SEP-2640 (`io.modelcontextprotocol/skills`):** Call `skills/list` after initialization to inspect available skill names and descriptions, then call `skills/get` (or `resources/directory/read`) to load the relevant `SKILL.md` instructions before invoking tools.
2. **Clients supporting standard MCP Resources only:** Call `resources/list` to discover `skill://<name>/SKILL.md` URIs, then call `resources/read` with the target URI (for example, `skill://deepseek-audio-workflow/SKILL.md`).
3. **Human inspection / local cloning:** Read the source files directly at `skills/<name>/SKILL.md` in the repository or inside `node_modules/@tianeo/deepseek-tools-mcp/skills/`.

> [!TIP]
> You can prompt your agent explicitly to load a skill first—for example: *"Read `skill://deepseek-document-ocr/SKILL.md` and then OCR `./invoice.pdf`."*

## Related Reference

For exact parameter schemas, pre-flight validation checks, endpoint paths, and operational quotas for all 15 tools, see [Tools Reference](tools-reference.md).

---

← Previous: [Binary Transfers & Artifacts](binary-and-artifacts.md) | Next: [Tools Reference](tools-reference.md) →
