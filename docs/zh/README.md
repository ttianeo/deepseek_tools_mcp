# DeepSeek Tools MCP 文档

[文档首页](README.md) · [English](../README.md) · [← 仓库 README](../../README.md)

`@tianeo/deepseek-tools-mcp` 完整文档，按 Diátaxis 结构分类，便于快速定位入门教程、实践指南、权威参考与运维文档。

## 按角色快速跳转

- **终端用户（本地 `stdio` 客户端）：** [快速开始](getting-started.md) → [客户端配置](client-setup.md) → [工具参考](tools-reference.md)。
- **服务运维（Streamable HTTP / Docker / 高可用）：** [HTTP 服务模式](http-service.md) → [二进制传输与临时产物](binary-and-artifacts.md) → [多副本水平扩容](scaling.md) → [可观测性](observability.md) → [安全说明](security.md)。
- **贡献者（代码、工具、技能与文档）：** [架构说明](architecture.md) → [CONTRIBUTING.md](../../CONTRIBUTING.md)（EN）。

## 快速开始

| 文档 | 内容摘要 |
| --- | --- |
| [快速开始](getting-started.md) | 环境要求、`npx` / 全局 / 源码安装方式与首次 MCP 工具调用示例。 |

## 使用指南

| 文档 | 内容摘要 |
| --- | --- |
| [客户端配置](client-setup.md) | Claude Desktop、Cursor、VS Code / GitHub Copilot、Windsurf 与 Antigravity、Codex CLI 及 OpenCode 的跨平台与跨传输配置示例。 |
| [HTTP 服务模式](http-service.md) | 无状态 Streamable HTTP 部署、Docker `--read-only`、网关鉴权、双请求头限制、CORS 与反向代理配置。 |
| [二进制传输与临时产物](binary-and-artifacts.md) | `file_path`、`file_url`、Base64 与 `artifact_id` 选型，`POST`/`GET`/`HEAD`/`DELETE` 产物接口契约与 TTS → ASR 闭环。 |
| [内置技能](skills.md) | 通过 MCP Skills 扩展（SEP-2640）与标准 Resources 使用内置的 4 份技能（`skill://<name>/SKILL.md`）。 |

## 接口参考

| 文档 | 内容摘要 |
| --- | --- |
| [工具参考](tools-reference.md) | 全部 15 个工具的权威参考：上游端点、参数表、前置校验、限制条件与 JSON 示例。 |
| [配置项参考](configuration.md) | 全部 15 个 CLI 参数与 51 个环境变量（按领域分组）、默认值、边界与企业代理说明。 |

## 运维指南

| 文档 | 内容摘要 |
| --- | --- |
| [多副本水平扩容](scaling.md) | 使用 `memory`、`redis`、`postgres` 与 `hybrid` 产物后端的多副本部署、HMAC 密钥轮换与手动建表 SQL。 |
| [可观测性](observability.md) | 输出至 `stderr` 的结构化日志（`text`/`json`）、`/health` 与 `/ready` 探针，以及全部 19 项 Prometheus 指标。 |
| [安全说明](security.md) | 威胁模型、密钥脱敏范围、SSRF 固定 IP 拉取、HTTP 加固、`stdio` 文件系统防护与错误处理规范。 |
| [常见问题](troubleshooting.md) | 按症状整理的 FAQ，涵盖缺少密钥、HTTP 200 OCR/文件报错、TTS 输出、Base64 校验、HTTP 鉴权、CORS 与扩展故障。 |

## 架构设计

| 文档 | 内容摘要 |
| --- | --- |
| [架构说明](architecture.md) | 请求生命周期、模块划分、传输层解耦、协议感知路由与 `ArtifactBackend` 架构图。 |

## 参与贡献

| 文档 | 内容摘要 |
| --- | --- |
| [CONTRIBUTING.md](../../CONTRIBUTING.md) | 本地开发流程、测试与 CI 校验、新增工具/技能清单及双语文档一致性规范（英文）。 |

---

下一篇：[快速开始](getting-started.md) →
