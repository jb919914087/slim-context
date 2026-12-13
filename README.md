# slim-context

Zero-Python, deterministic Node/TypeScript one-command token-saving skill + 4-tool local MCP plugin for **Codex**, **ZCode**, and **Orca**.

- **Zero Python / zero native addons / zero LLM API calls / zero vector DBs** (Node.js >= 20).
- **Strict token budgets**: unified `SKILL.md` is **601 / 800** est. tokens; all 4 MCP tool schemas combined are **622 / 1,500** est. tokens.
- **Surgical & reversible**: timestamped backups + install manifest preserve comments, custom settings, and post-install user edits.

## 4-Layer Architecture

1. **Layer 1 · Thin Unified Skill (`assets/skills/slim-context/SKILL.md`)** — Behavioral discipline (minimal diff, no whole-file dumps), on-demand doc discovery, noisy output spilling, and checkpointing.
2. **Layer 2 · Local Project Doc Indexer (`ctx_candidates`)** — Deterministic BM25 (`k1=1.5, b=0.75`) over `AGENTS.md`, `CLAUDE.md`, `README*`, `docs/**/*.md`, `context-manifest.yaml` with filename/heading boost, camelCase/digit + CJK bigram tokenization, and `mtime` cache.
3. **Layer 3 · Noisy Output Compressor (`ctx_run` + `ctx_search`)** — Runs shell commands; outputs over threshold (default 2,000 chars) spill to local session storage, returning only exit code, highlights, head/tail, and `output_id` for BM25 or line-window lookup.
4. **Layer 4 · Loss-Aware Compaction (`ctx_checkpoint` + `assets/prompts/compact-checkpoint.md`)** — 8 fixed English headings (`Goal`, `Constraints & Preferences`, `Completed Work`, `Current State`, `Blockers`, `Key Decisions`, `Pending User Asks`, `Critical Context & Relevant Files`), verified copyable commands, ruled-out dead ends, untrusted-data framing, and secret-leak scanning.

## Install from GitHub

slim-context is not published to npm yet. Clone and build it locally before running the CLI.

```sh
git clone https://github.com/jb919914087/slim-context.git
cd slim-context
npm install
npm run build
```

Run `node dist/cli.js` from the checkout, or run `npm link` there to use the `slim-context` command from any directory.

## Usage

```sh
# Install for Codex, ZCode, and Orca (preview first with --dry-run)
node dist/cli.js install --dry-run
node dist/cli.js install --clients codex,zcode,orca

# Verify installation, live MCP stdio probe (4 tools), and token budgets
node dist/cli.js doctor

# Run deterministic baseline vs slim-context benchmark
node dist/cli.js bench

# Surgically remove slim-context entries without clobbering other config edits
node dist/cli.js uninstall
```

Useful flags:
- `--clients codex,zcode,orca` — target a subset of clients
- `--home <dir>` / `--orca-bot-dir <dir>` — isolate installation/testing in a custom directory
- `--orca-bot-name <name>` — target a named Orca bot when registering, checking, or removing its MCP server
- `--force-compact` — replace an existing Codex `experimental_compact_prompt_file` (preserved by default)
- `--no-orca-cli` — skip calling `orca bot tools add` and print the exact registration command
- `--json` — machine-readable output

## Client Support Matrix

| Client | Skill Location | MCP Registration | Extras & Safety Policy |
| --- | --- | --- | --- |
| **Codex** | `<codexHome>/skills/slim-context/SKILL.md` | `[mcp_servers.slim-context]` in `config.toml` + `[[skills.config]]` | Installs `<codexHome>/prompts/slim-context-compact.md` and wires `experimental_compact_prompt_file` only if unset (or with `--force-compact`); preserves TOML comments. |
| **ZCode** | `<zcodeHome>/skills/slim-context/SKILL.md` | `mcp.servers["slim-context"]` in `cli/config.json` | Preserves other servers/plugins; reports `toolSearchMode` status without mutating it. |
| **Orca** | `<orcaBotDir>/skills/slim-context/SKILL.md` | Official `orca bot tools add` (or printed command with `--no-orca-cli`) | Strictly refuses `.claude/skills` and `.agents/skills`. |

## Backup & Rollback

Every `install` creates a timestamped backup under `<home>/.slim-context/backups/<YYYYMMDD-HHMMSS>/` and records exact pre-install state in `<home>/.slim-context/manifest.json`. Running `slim-context uninstall` removes only `slim-context` files and config keys, preserving edits you made after installation.

## Benchmark (`npm run bench`)

Reproducible fixture: 8-doc repository (with `INVARIANT-42` constraint) + 260-line noisy test run (with `DEFECT-909` failure at line 173).

```text
slim-context benchmark (multi-doc + noisy test log)
  Baseline : 38401 bytes (~10973 tokens)
  Slim     : 7783 bytes (~2225 tokens)
  Savings  : 79.7% bytes | 79.7% est. tokens
  Breakdown: docs 5865 -> 1364 tokens | logs 5108 -> 861 tokens
  Recall   : 100% (constraint=true, defect=true, checkpoint=true)
```

## Development

```sh
npm run build
npm test
npm run bench
```

## License

MIT
