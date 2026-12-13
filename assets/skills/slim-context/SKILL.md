---
name: slim-context
description: Token-saving discipline and 4-tool local MCP workflow (ctx_candidates, ctx_run, ctx_search, ctx_checkpoint) for coding agents.
---

# slim-context

Keep context small, deterministic, and high-signal.

## 1. Smallest Complete Change
- Make the minimum diff that solves the task. Skip unrequested abstractions, rewrites, and options.
- Never paste or read whole files > 200 lines when a targeted search or line range works.
- Reply concisely: what changed, verification result, and any residual risk.

## 2. On-Demand Project Docs (`ctx_candidates`)
- In an unfamiliar repo or before cross-module edits, call `ctx_candidates(project_path, task)` first.
- Open only the top returned files or sections; never bulk-read `docs/` or `README` trees.
- Skip `ctx_candidates` when the user already named the exact file and small edit.

## 3. Compress Noisy Outputs (`ctx_run` + `ctx_search`)
- Route verbose commands (test suites, builds, logs, large diffs, batch scans) through `ctx_run`.
- Outputs above the inline threshold spill to disk automatically; you get exit status, highlights, head/tail, and an `output_id`.
- Pull exact failure lines with `ctx_search(output_id, query)` or `ctx_search(output_id, start_line, end_line)` instead of re-running commands.

## 4. Loss-Aware Checkpoints (`ctx_checkpoint`)
- Before context compaction, handoff, or ending a long task, load the 8-section protocol with `ctx_checkpoint(mode="template")`.
- Record copyable verified commands (secrets redacted) and dead ends already tried so the next session never re-reads or repeats mistakes.
- Validate the draft with `ctx_checkpoint(mode="validate", content=...)` before saving.
