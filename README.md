<div align="center">

# ⚡ tokenfat

**Zero-friction context compression & token-waste forensics for AI coding agents.**

100% local, zero-network, `$0` LLM cost: **Lossless Auto-Compaction Anchors** (`PreCompact` + `SessionStart`), **Whole-Folder / Large-File Smart Digest** (`--digest` / MCP `tokenfat_digest`), **Startup Tax Audit**, **Verified Before-vs-After Proof** (`--compare`), and Apple Health **Token Nutrition Facts** cards for **Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode & Cursor**.

**Never blocks your prompts. Never truncates real files or folders you ask to read.**

[English](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.md) · [简体中文](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/tokenfat?style=flat-square&color=cb3837)](https://www.npmjs.com/package/tokenfat)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
[![100% Local](https://img.shields.io/badge/privacy-100%25%20local%20%E2%80%A2%200%20network-10b981?style=flat-square)](#privacy--zero-telemetry)
[![Zero LLM Cost](https://img.shields.io/badge/API%20cost-%240%20deterministic-f59e0b?style=flat-square)](#why-tokenfat)

```bash
npx tokenfat                    # 1. Local autopsy across all 7 AI clients (<2s, offline)
npx tokenfat --cure --apply     # 2. Install Lossless Compaction Anchors + Digest MCP + Lockfile Shield
npx tokenfat --digest ./src     # 3. Line-indexed skeleton of a whole folder or huge file (10x smaller)
npx tokenfat --compare          # 4. Real Before-vs-After proof from your own local logs
```

</div>

---

> **`ccusage`** shows your credit card bill.  
> **`rtk`** aggressively rewrites shell output (easy to hit the "compression trap" or break `permissions.allow`).  
> **`tokenfat`** fixes the four real reasons long coding sessions burn money—**without ever blocking your messages or truncating real files**: lossless `PreCompact` + `SessionStart` anchors so you can compact freely without amnesia, 10x smaller whole-folder/large-file digests, 0-risk startup-tax cleanup, and real Before-vs-After numbers from your own logs.

---

## Visual Preview (Apple iOS Style)

### 1. Context Health Autopsy & Zero-Friction Compression

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-cover-en.png" alt="tokenfat Overview" width="880" />
</p>

### 2. Shareable "Token Nutrition Facts" Card (`npx tokenfat --card`)

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/demo-card-en.png" alt="tokenfat Token Nutrition Facts Card" width="520" />
</p>

### 3. Four-Layer Compression Suite: Before vs After

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-bento-en.png" alt="tokenfat Before vs After Effect" width="880" />
</p>

---

## Why `tokenfat`?

Most token-saving tools fail in practice for one of three reasons: prompt rules get ignored once context grows, aggressive shell proxies hide stack traces and break permission whitelists, or strict prompt blockers interrupt your flow.

`tokenfat` focuses strictly on deterministic savings that never get in your way:

1. **Lossless Auto-Compaction Anchors (`PreCompact` + `SessionStart(compact)`)**
   - The main reason sessions bloat past 200K–500K tokens isn't that developers forget `/compact`—it's that compaction drops edited file paths, failed commands, and user constraints, forcing the model to re-read 15 files afterward.
   - Right before manual `/compact` or auto-compaction, `tokenfat` deterministically extracts a `<=35`-line factual anchor (modified files, recent command errors, explicit user constraints, git status) into `~/.tokenfat/anchors/` (never dirtying `git status`), then re-injects it automatically via `SessionStart(compact)`.
   - Works across Antigravity / Codex / Gemini CLI too via `npx tokenfat --anchor` and the `tokenfat_anchor` MCP tool.
2. **Whole-Folder & Large-File Smart Digest (`--digest` + MCP `tokenfat_digest`)**
   - When you *want* the agent to inspect an entire folder or a huge file, `tokenfat` **never blocks or truncates your read**.
   - Instead, `tokenfat_digest` scans the whole folder or large file in milliseconds (skipping `.git`, `node_modules`, lockfiles, and binaries) and returns a **line-indexed structural map** (exports, classes, functions, headings, JSON keys, log error line numbers) at **5×–15× fewer tokens**, so the agent sees everything first and opens exact line ranges on demand.
3. **Zero-Friction Guardrails (Never Blocks Prompts, Never Breaks Whitelists)**
   - **Zero prompt blocking**: `--strict` hard-blocking was permanently removed in `v0.6.0`. Guard hooks only emit a quiet, non-blocking reminder once per 60K milestone (`180K`, `240K`, `300K`) while silently refreshing your session anchor in the background.
   - **Lockfile-only Read Shield**: `PreToolUse` blocks accidental full reads of pure machine-generated lockfiles/minified bundles/sourcemaps when no line range is specified—real source files, docs, large JSONs, and directories always pass untouched.
   - **Bash commands untouched by default**: Preserves 100% of your Claude Code `permissions.allow` rules. If you want live shell log trimming, opt in explicitly with `--shell-diet` (includes **Error Line Indexing** so the model jumps straight to `Errors at raw lines: L42, L189` in `/tmp/tokenfat-logs/`).
4. **Startup Tax Audit & Verified Before-vs-After Proof (`--compare`)**
   - Cross-audits configured MCP servers & skills against 30-day real tool logs (including Claude `Skill` / slash commands, underscore MCP names, and Antigravity `call_mcp_tool`) so you can safely archive 0-call zombie skills (`--prune-zombies`, reversible with `--restore-zombies`).
   - Records your `installedAt` baseline in `~/.tokenfat/install-manifest.json` so `npx tokenfat --compare` measures **real** before-vs-after average context/turn, elephant-session share, cost/session, and logged hook actions—never fabricated percentages.

---

## Supported Clients (7 Tools Out of the Box)

| Client | Mode | Local Sources & Active Integrations |
| :--- | :--- | :--- |
| **Claude Code** | Full Forensic + Compaction Anchors + Hooks + Skill + `/handoff` | `~/.claude/projects/**/*.jsonl`, `PreCompact` + `SessionStart(compact)` + non-blocking `UserPromptSubmit` + lockfile `PreToolUse`, secret leak scan |
| **Antigravity** | Full Forensic + 0-Token Hooks + MCP + Skill | `~/.gemini/antigravity*/brain/*/transcript.jsonl`, `PreInvocation` (`invocationNum === 1`, 0-token `user_markdown`, silent anchor refresh), `PreToolUse`, MCP (`tokenfat_digest`, `tokenfat_anchor`, `tokenfat_audit`) |
| **Codex (Desktop & CLI)** | Full Forensic + MCP + Skill + `/handoff` | `~/.codex/sessions/**/*.jsonl` + `~/.codex/state_*.sqlite` fallback, `AGENTS.md`, `config.toml` MCP |
| **Claude Desktop** | Native Chat MCP | Auto-registers `tokenfat` MCP server (`tokenfat_digest`, `tokenfat_anchor`, `tokenfat_audit`, `tokenfat_export_card`) in `claude_desktop_config.json` |
| **Gemini CLI** | Full Forensic + Skill + `/handoff` | `~/.gemini/tmp/*/chats/*.json(l)`, `GEMINI.md`, `.gemini/commands/handoff.toml` |
| **OpenCode** | Full Forensic | Read-only `opencode.db` (`node:sqlite` on Node >=22.5 or automatic `sqlite3` CLI fallback on Node 20) |
| **Cursor** | Honest Lite | Zero cookie scraping, zero fake zombie MCPs; audits `.cursor/rules` & `state.vscdb` disk bloat |

---

## Quick Start & CLI Reference

```bash
# 1. Instant local autopsy across all detected clients (zero install)
npx tokenfat

# 2. Build a 10x smaller line-indexed map of an entire folder or large file
npx tokenfat --digest ./src
npx tokenfat --digest ./large-spec.md --max-tokens 3000

# 3. Preview & install the zero-friction compression suite (detected clients only)
npx tokenfat --cure
npx tokenfat --cure --apply

# 4. Extract a <=35-line deterministic lossless session anchor anytime
npx tokenfat --anchor

# 5. Measure real Before-vs-After impact from your own logs
npx tokenfat --compare

# 6. Export shareable PNG card or offline interactive HTML drill-down
npx tokenfat --redact --card tokenfat-card.png
npx tokenfat --html tokenfat-report.html

# 7. Check active components or roll back 100% cleanly
npx tokenfat --status
npx tokenfat --uncure
```

| Flag | Description |
| :--- | :--- |
| `--demo` | Run with realistic multi-agent demo dataset |
| `--digest <path>` | Line-indexed structural skeleton of a folder or large file (`--max-tokens <n>`) |
| `--anchor [file]` | Extract `<=35`-line lossless anchor from active workspace or explicit transcript |
| `--compare` / `--since <date>` | Real Before-vs-After comparison against install date or custom ISO date |
| `--agent <list>` | `all` or comma-separated: `claude,antigravity,codex,gemini,opencode,cursor` |
| `--days <n>` | Lookback window in days, 1–365 (default: `30`) |
| `--project <name>` | Filter sessions by project path substring |
| `--lang <en\|zh>` / `--zh` | Switch between English and Chinese |
| `--card [path]` | Export 2x Retina PNG (or `.svg` fallback) Token Nutrition Facts card |
| `--html [path]` | Export offline single-file interactive HTML report (with Fattest Sessions curves) |
| `--status` / `--doctor` | Inspect detected clients, active hooks/MCPs, SQLite engine & Before/After summary |
| `--cure` / `--apply` | Preview or install compression suite (only for detected clients; manifest-tracked) |
| `--shell-diet` | Opt-in with `--cure --apply`: error-indexed shell log trimming (default: Bash untouched) |
| `--prune-zombies` / `--restore-zombies` | Safely archive 0-call unused skills (100% reversible) |
| `--uncure` | Cleanly roll back all hooks (including `PreCompact`/`SessionStart`), MCPs, hygiene & workspace patches |
| `--mcp` | Run as a zero-dependency Stdio MCP server |
| `--redact` / `--json` | Mask prompt snippets / emit machine-readable JSON |

---

## Privacy & Zero Telemetry

- **100% Local**: Only reads local log/config/workspace files on your disk.
- **Zero Network Calls**: No telemetry, no analytics, no cloud uploads, no browser cookie scraping.
- **Zero LLM Cost**: Pure deterministic local analysis—runs in `< 2s` and costs **\$0.00**.

## License

[MIT](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
