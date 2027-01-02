# DeepSeek Tools MCP Documentation

[Docs](README.md) · [简体中文](zh/README.md) · [← Repo README](../README.md)

Complete documentation for `@tianeo/deepseek-tools-mcp`, organized by Diátaxis pillar so you can quickly jump to onboarding, operational guides, or authoritative references.

## Quick Jump by Role

- **End User (`stdio` desktop/IDE client):** Start with [Getting Started](getting-started.md) → [Client Setup](client-setup.md) → [Tools Reference](tools-reference.md).
- **Service Operator (Streamable HTTP / Docker / HA):** Read [HTTP Service Mode](http-service.md) → [Binary & Artifacts](binary-and-artifacts.md) → [Horizontal Scaling](scaling.md) → [Observability](observability.md) → [Security](security.md).
- **Contributor (code, tools, skills, docs):** Read [Architecture](architecture.md) → [CONTRIBUTING.md](../CONTRIBUTING.md).

## Getting Started

| Document | Summary |
| --- | --- |
| [Getting Started](getting-started.md) | Prerequisites, `npx` / global / source installs, and first MCP tool calls. |

## Guides

| Document | Summary |
| --- | --- |
| [Client Setup](client-setup.md) | Ready-to-copy configs for Claude Desktop, Cursor, VS Code / GitHub Copilot, Windsurf & Antigravity, Codex CLI, and OpenCode. |
| [HTTP Service Mode](http-service.md) | Running stateless Streamable HTTP mode, Docker `--read-only`, auth tokens, dual-header limitations, CORS, and reverse proxies. |
| [Binary & Artifacts](binary-and-artifacts.md) | Choosing `file_path` vs. `file_url` vs. Base64 vs. `artifact_id`, full `POST`/`GET`/`HEAD`/`DELETE` artifact API contract, and TTS → ASR round-trips. |
| [Built-in Skills](skills.md) | Using the 4 bundled SEP-2640 skills (`skill://<name>/SKILL.md`) via the MCP Skills extension and standard Resources. |

## Reference

| Document | Summary |
| --- | --- |
| [Tools Reference](tools-reference.md) | Authoritative reference for all 15 tools: upstream endpoints, parameter tables, pre-flight checks, limits, and JSON examples. |
| [Configuration](configuration.md) | All 15 CLI flags and 51 environment variables grouped by domain, defaults, bounds, and corporate proxy notes. |

## Operations

| Document | Summary |
| --- | --- |
| [Horizontal Scaling](scaling.md) | Multi-replica deployments with `memory`, `redis`, `postgres`, and `hybrid` artifact backends, HMAC secret rotation, and manual PostgreSQL SQL. |
| [Observability](observability.md) | Structured `stderr` logging (`text`/`json`), `/health` vs. `/ready` probes, and all 19 Prometheus metrics. |
| [Security](security.md) | Threat model, secret redaction scope, SSRF-pinned `file_url` fetcher, HTTP hardening, `stdio` filesystem guardrails, and error discipline. |
| [Troubleshooting](troubleshooting.md) | Symptom-based FAQ covering missing keys, HTTP 200 OCR/Files errors, TTS outputs, Base64 rules, HTTP auth, CORS, and scaling issues. |

## Architecture

| Document | Summary |
| --- | --- |
| [Architecture](architecture.md) | Request lifecycle, module layout, transport separation, protocol-aware routing, and `ArtifactBackend` diagrams. |

## Contributing

| Document | Summary |
| --- | --- |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | Local dev setup, test and CI checks, adding tools/skills checklists, and bilingual docs parity rules. |

---

Next: [Getting Started](getting-started.md) →
