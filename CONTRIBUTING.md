# Contributing to DeepSeek Tools MCP

Thank you for contributing to `@tianeo/deepseek-tools-mcp`. This guide documents the local development workflow, repository conventions, and pull request checks grounded in the repository configuration.

## Development Setup

- **Node.js:** `>= 22` (matches `engines.node` in `package.json`; CI tests on Node `22` and `24`).
- **Install dependencies:**

```bash
npm ci --ignore-scripts
```

- **Common scripts** (from `package.json`):

| Command | Action |
| --- | --- |
| `npm run typecheck` | Run `tsc --noEmit` across `src/**/*.ts`. |
| `npm run build` | Compile TypeScript into `dist/`. |
| `npm test` | Run `npm run build` (via `pretest`) then `vitest run`. |
| `npm run dev` | Run `tsc --watch` for incremental builds. |
| `npm run start` | Start the compiled server (`node dist/index.js`). |
| `npm run start:stdio` | Start in `stdio` mode (`node dist/index.js --transport stdio`). |
| `npm run start:http` | Start in HTTP mode (`node dist/index.js --transport http`). |

### Repository Configuration

- **TypeScript (`tsconfig.json`):** Targets `ES2023`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`, `noUncheckedIndexedAccess: true`, `forceConsistentCasingInFileNames: true`, `newLine: "lf"`, compiling `src/**/*.ts` to `dist/`.
- **Tests (`vitest.config.ts`):** Runs in `environment: "node"`, matching `tests/**/*.test.ts`, with `clearMocks: true` and `restoreMocks: true`.
- **Line endings (`.gitattributes`):** Enforce **LF (`\n`)** across `*.ts`, `*.js`, `*.mjs`, `*.cjs`, `*.json`, `*.md`, `*.yml`, `*.yaml`, `Dockerfile`, `.dockerignore`, `.gitignore`, `.gitattributes`, `LICENSE`, and `skills/**/*.md`.

## Adding or Updating a Tool

1. Implement the tool module under `src/` with Zod v4 input/output schemas and pre-flight validation.
2. Register the tool in `src/server.ts`. If it accepts local file paths, URLs, or binary artifacts, enforce `stdio` vs. HTTP schema differences (for example rejecting disabled params in HTTP mode).
3. Ensure secrets and credentials are never logged to `stdout` or `stderr` and are scrubbed from surfaced error messages.
4. Add or update unit/integration tests under `tests/`.
5. Update documentation to match `src/`:
   - `docs/tools-reference.md` and `docs/zh/tools-reference.md`
   - Compact tool table in `README.md` and `README_zh.md`
   - `docs/configuration.md` and `docs/zh/configuration.md` if any CLI flag or environment variable changed.

## Adding or Updating a Built-in Skill

1. Keep skill files at `skills/<name>/SKILL.md` with LF (`\n`) line endings.
2. Preserve valid frontmatter (`name`, `description`, `metadata.server`, `metadata.category`) and verify every tool name, limit, and default matches `src/`.
3. If adding or renaming a skill, update `EXPECTED_BUILTIN_SKILL_NAMES` in `src/skills.ts` and the tarball assertions in `.github/workflows/ci.yml`.
4. Update `docs/skills.md`, `docs/zh/skills.md`, and the summary list in `README.md` / `README_zh.md`.

## Documentation Rules

- **Bilingual parity:** Keep `README.md` ↔ `README_zh.md` and every `docs/<page>.md` ↔ `docs/zh/<page>.md` at exact 1:1 structural and factual parity.
- **Code truth:** Verify every tool parameter, default, limit, CLI flag, environment variable, probe path, and Prometheus metric against `src/` before editing docs.
- **Formatting:** UTF-8 without BOM, LF (`\n`) line endings, single trailing newline, one `# H1` per file, sequential heading levels, language-tagged fenced code blocks, and valid Mermaid syntax (quote labels containing `()` or `[]`; avoid HTML tags in labels).
- **Discoverability:** Avoid hiding core reference content inside `<details>` blocks; use headings and pipe tables so every section is anchor-linkable.
- **Relative links:** Use relative links between repository Markdown files and verify no broken links remain.

## Pull Request & CI Checks

GitHub Actions (`.github/workflows/ci.yml`) runs the `verify` matrix on `ubuntu-latest`, `windows-latest`, and `macos-latest` with Node.js `22` and `24`:

1. `npm ci --ignore-scripts`
2. `npm run typecheck`
3. `npm run build`
4. `npm test`
5. Package tarball smoke test:
   - `npm pack --dry-run`
   - Extracts the packed tarball and verifies `dist/index.js`, all 4 `skills/*/SKILL.md` files, `README.md`, and `LICENSE` exist.
   - Asserts `package.json`'s `files` array includes `dist`, `skills`, `README.md`, and `LICENSE`.
   - Imports `loadBuiltinSkills` and `EXPECTED_BUILTIN_SKILL_NAMES` from the extracted `dist/skills.js` and asserts the bundled skill names match.
   - Runs `node dist/index.js --help` and checks for `Usage: deepseek-tools-mcp`.

Run those checks locally before opening a PR.

## License

This repository is licensed under the **MIT + No Capture License (`MITNC-1.1`)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`), a **source-available** license (not OSI Open Source). By contributing, you agree your contributions are licensed under the same terms. See [LICENSE](LICENSE) and [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE).
