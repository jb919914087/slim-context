# AGENTS.md — slim-context

## Mission
`slim-context` is a zero-Python, deterministic Node/TypeScript CLI + 4-tool local MCP server that cuts LLM token waste across **Codex**, **ZCode**, and **Orca**.

## Hard Constraints
- Zero Python, zero native binary addons, zero LLM API calls, zero vector DBs.
- Keep `assets/skills/slim-context/SKILL.md` strictly under **800 estimated tokens**.
- Keep the MCP server strictly at **4 tools** (`ctx_candidates`, `ctx_run`, `ctx_search`, `ctx_checkpoint`) with combined JSON schema under **1,500 estimated tokens**.
- Never touch live user configs (`~/.codex`, `~/.zcode`, `~/.orca`) during tests or benchmarks; always pass an isolated temporary `--home` / `--orca-bot-dir` and `--no-orca-cli`.
- Preserve user comments and unrelated keys when editing `config.toml` or `config.json`.

## Architecture
- `assets/skills/slim-context/SKILL.md` — Layer 1 unified skill.
- `assets/prompts/compact-checkpoint.md` — Layer 4 8-section Loss-Aware compaction template.
- `src/core/` — Deterministic BM25 doc indexer (`candidates.ts`), command runner + disk spill (`runner.ts`), BM25/line-window search (`search.ts`), and checkpoint validator + secret scanner (`checkpoint.ts`).
- `src/mcp/` — 4-tool schema & stdio JSON-RPC server (`tools.ts`, `server.ts`).
- `src/adapters/` — Surgical backup/install/doctor/uninstall for Codex, ZCode, and Orca.
- `src/bench/run-bench.ts` — Reproducible baseline vs `slim-context` token benchmark.

## Commands
```sh
npm run build
npm test
npm run bench
```
