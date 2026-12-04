---
name: tokenfat
description: Local token audit, folder digest, symbol read, semantic run/recall, lazy MCP proxy & zero-LLM handoff via CLI.
---

# tokenfat — Zero-Friction Context Compression & Autopsy Skill

Use this skill when the user wants to save tokens in long sessions, inspect large folders/files or exact symbols, compress noisy shell output losslessly, cut MCP startup tax, generate a zero-LLM `/handoff`, or audit token waste.

## Instructions

1. **Whole folder, large file, or exact symbol read (NEVER refuse or skip user-requested reads!)**:
   - Run `npx tokenfat --digest <path>` for a complete, line-indexed skeleton map + dependency graph at 5×–15× fewer tokens.
   - Read exact symbols or ranges with `npx tokenfat read <file#Symbol>` (or `npx tokenfat read <file> --symbol <Symbol> --with-imports`, or `<file:10-45>`).

2. **Lossless compaction or zero-LLM `/handoff`**:
   - Run `npx tokenfat handoff` (or `--stdout` / `--zh` / `--redact`) to generate a `<=35`-line `.tokenfat-handoff.md` locally in milliseconds at `$0` LLM cost.
   - Run `npx tokenfat --anchor` to extract an Anchor v2 snapshot across Claude Code, Antigravity, Codex, Gemini CLI, or Cursor.

3. **Semantic shell compression & lossless recall**:
   - Run `npx tokenfat run -- <cmd>` (20+ compressors, exact exit code, full output saved to Shadow Spill) and retrieve slices via `npx tokenfat recall latest --grep <pat> -C 2`.

4. **Forensic audit & Net Verified Savings**:
   - Run `npx tokenfat --days 30` (add `--zh`, `--redact`, `--probe-mcp`, `--status`, `--card tokenfat-card.png`, or `--html tokenfat-report.html`).
   - Run `npx tokenfat gain` (or `gain --compare` / `--snapshot`) for net savings after subtracting self-overhead.

5. **Install suite or diet heavy MCPs (always preview first; 100% reversible)**:
   - `npx tokenfat --cure` → `npx tokenfat --cure --apply` (0 persistent MCP by default; optional `--with-mcp`, `--shell-diet`, `--prune-zombies`, `--prune-mcp`; undo with `--uncure`).
   - `npx tokenfat --diet-mcp` → `npx tokenfat --diet-mcp --apply` (proxy heavy stdio MCPs behind 2 meta-tools `<=160` tok; undo with `--undiet-mcp`).
