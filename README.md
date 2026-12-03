<div align="center">

# ⚡ tokenfat

**Diagnose AND cure AI coding token waste in one command.**

Zero-config, 100% local forensic waste autopsy, **Top 5 Fattest Sessions** drill-down, Apple Health **Token Nutrition Facts** scorecard, live **`PreToolUse` auto-diet trimmer**, real-time **Elephant Session & Cache-Miss Guard Hook**, painless **`/handoff`**, and built-in **MCP Server** for **Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode & Cursor**.

[English](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.md) · [简体中文](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/tokenfat?style=flat-square&color=cb3837)](https://www.npmjs.com/package/tokenfat)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
[![100% Local](https://img.shields.io/badge/privacy-100%25%20local%20%E2%80%A2%200%20network-10b981?style=flat-square)](#privacy--zero-telemetry)
[![Zero LLM Cost](https://img.shields.io/badge/API%20cost-%240%20deterministic-f59e0b?style=flat-square)](#why-tokenfat)

```bash
npx tokenfat                          # 1. Diagnose which 40%+ of your bill is pure waste
npx tokenfat --cure --apply --strict  # 2. Activate live auto-diet + Guard Hooks + /handoff + MCP
npx tokenfat --status                 # 3. Verify active hooks, MCPs, SQLite engine & live savings
```

</div>

---

> **`ccusage`** tells you how much you spent (your credit card bill).  
> **`rtk`** / **`context-mode`** are diet pills.  
> **`tokenfat`** is the **1-second forensic doctor + automated treatment suite**: it shows you *which 40–60% was pure fat*—down to the exact cache miss, fattest session, giant log dump, and zombie MCP—and actively trims future waste while you chat.

---

## Visual Preview & Real-World Effect (Apple iOS Style)

### 1. Context Health Autopsy & Live In-Chat Active Cure

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-cover-en.png" alt="tokenfat Apple iOS Style Overview" width="880" />
</p>

### 2. Shareable "Token Nutrition Facts" Card (`npx tokenfat --card`)

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/demo-card-en.png" alt="tokenfat Apple Health Token Nutrition Facts Card" width="520" />
</p>

### 3. Four Automated Guardrails: Before vs After (`npx tokenfat --cure --apply --strict`)

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-bento-en.png" alt="tokenfat Apple Bento Before vs After Effect" width="880" />
</p>

---

## Why `tokenfat`?

Heavy AI coding users aren't shocked by their total bill anymore—they're shocked when they see **how much of it was pure avoidable fat**:

1. **Elephant Sessions (>180K Context Rot) & Top 5 Fattest Sessions** — Pinpoints the exact chats that bloated past 180K turns and visualizes their context growth curves in the offline HTML report.
2. **Cache Miss Penalties & "Most Expensive Single Message"** — Walk away for 10 minutes, come back, type `"continue"`, and burn **\$1.84–\$9.23** on a single word because the prompt cache expired.
3. **Tool Output Compounding Bombs** — Running `npm test --verbose` or reading `package-lock.json` dumps 30K–45K tokens into context. Carry that across 20 follow-up turns (respecting `/compact` boundaries) and you silently burned **700K+ compounded tokens**—while normal source-code reads are never falsely shamed.
4. **Static Config × Real Log Cross-Audit (Zombie MCPs & Skills)** — Cross-checks configured MCP servers & skills against real tool invocations (including Claude `Skill` / slash commands, underscore MCP names, and Antigravity `call_mcp_tool`) to expose truly unused startup tax.
5. **Bonus Security Red Light** — Flags accidental plaintext API keys/tokens stored in `.claude/settings.local.json` (JSON & env formats, ignoring `${VAR}` placeholders, always redacted in output).

---

## Active Cure Suite (`--cure`) — Works Automatically While You Chat

Running `npx tokenfat --cure --apply --strict` installs a **zero-proxy, `<5ms`, detected-clients-only, 100% manifest-reversible** active defense:

1. **Real-Time Elephant Session & Cache-Miss Guard Hook**
   - **Antigravity (`PreInvocation`)**: Fires strictly once per user turn (`invocationNum === 1`) and injects inline `user_markdown` warnings at **150K / 220K** tokens using **0 extra model tokens**.
   - **Claude Code (`UserPromptSubmit`)**: Warns cleanly at **150K / 220K** tokens (widens tail scans up to 2MB if giant tool outputs sit at the end).
   - **`--strict` Shield**: Blocks accidental short throwaway prompts (`"continue"`, `"ok"`) when idle `>=5m` on a `>150K` expired cache *before* billing—prefix any prompt with `!` to force-send anytime.
2. **Live `PreToolUse` Auto-Diet Shield (Claude Code + Antigravity)**
   - **Smart Shell Trimmer**: Safely wraps known verbose non-streaming test/build/log commands (`npm test`, `pytest`, `tsc`, `cargo test`, `find`, `git log`, etc.) while **deliberately skipping `git diff`, `npm install`, pipes/redirects, and streaming `-f`/`--follow`/`--watch` flags**, and keeping leading `cd <dir> &&` outside the subshell so persistent shell `cwd` works cleanly:
     - Outputs `<= 80` lines pass through **100% verbatim**.
     - Giant outputs trim to **top 15 lines + all unique error/FAIL/`ERR!`/`TSxxxx:` lines (+1 context line) + tail 45 lines**, preserving the **exact exit code** and saving the **100% raw log to `/tmp/tokenfat-logs/`**.
     - Pass `--no-shell-rewrite` to install Read file-shield only without touching Bash commands or `permissions.allow` matchers.
   - **Lockfile Block & Giant Text File Cap**: Blocks accidental full reads of lockfiles/minified bundles and caps unread `>250KB` text files to the first 200 lines (**automatically skips binary/media files** like `.png`/`.pdf`/`.svg`/`.xlsx` and **always honors explicit line limits**).
   - **Live Savings Proof**: Logs every trimmed output into `~/.tokenfat/savings.jsonl` so subsequent runs and `--status` display **exact live tokens & dollars saved**.
3. **Painless `/handoff` Command & Skill**
   - Installed only for clients actually detected on your machine (Claude Code, Antigravity, Codex, Gemini CLI). Type `/handoff` → writes a crisp `<=35`-line `.tokenfat-handoff.md` → `/clear` / fresh chat → resume at **2K tokens instead of 220K**.
4. **Safe Config Merging & Workspace Guardrails**
   - Never clobbers JSONC (commented/trailing-comma) user configs; uses stable Node binary resolution so `brew upgrade node` never breaks hooks; only denies verified lockfiles/logs/build artifacts (never `package.json` or source files).
5. **Built-in Zero-Dep Stdio MCP Server (`--mcp`)**
   - JSON-RPC 2.0 compliant (supports both NDJSON and case-insensitive `Content-Length` framing, protocol negotiation up to `2025-06-18`, silent notifications, English default with `lang: "zh"` option). Auto-registered in detected **Claude Desktop**, **Antigravity**, and **Codex**.

Check health or roll back 100% of global + workspace changes cleanly at any time:
```bash
npx tokenfat --status
npx tokenfat --uncure
```

---

## FAQ: Will Auto-Trimming Hurt My Task Quality?

**No — in practice it improves reasoning quality while cutting avoidable cost:**

- **Zero lost error signals**: Small outputs (`<=80` lines) are untouched; large outputs keep the header, **every Error/FAIL/`ERR!`/`TSxxxx:` line + context**, the tail summary, **exact exit code**, AND save the **complete raw log in `/tmp/tokenfat-logs/`** (printed right in the footer).
- **Zero broken diffs or streams**: `git diff`, `npm install`, piped commands, and `-f`/`--follow`/`--watch` streams are never rewritten.
- **Zero broken code or media reads**: Normal source files (`<250KB`), binary/media files (`.png`, `.pdf`, `.svg`, `.xlsx`, etc.), and explicit line-range reads are untouched.
- **No blind blocking**: `--strict` only guards tiny `<=28`-char throwaway replies (`"continue"`, `"ok"`) on the first invocation of a turn after a `>=5m` cache expiration on a `>150K` session, and prefixing `!` bypasses immediately.

---

## Supported Clients (7 Tools Out of the Box)

| Client | Mode | Local Sources & Active Integrations |
| :--- | :--- | :--- |
| **Claude Code** | Full Forensic + Hooks + Skill + `/handoff` | `~/.claude/projects/**/*.jsonl`, `UserPromptSubmit` + `PreToolUse` hooks, `permissions.deny`, secret leak scan |
| **Antigravity** | Full Forensic + 0-Token Hooks + MCP + Skill | `~/.gemini/antigravity*/brain/*/transcript.jsonl`, `PreInvocation` (`user_markdown`) + `PreToolUse` hooks, MCP server |
| **Codex (Desktop & CLI)** | Full Forensic + MCP + Skill + `/handoff` | `~/.codex/sessions/**/*.jsonl` + `~/.codex/state_*.sqlite` summary fallback, `AGENTS.md`, `config.toml` MCP |
| **Claude Desktop** | Native Chat MCP | Auto-registers `tokenfat` MCP server in `claude_desktop_config.json` |
| **Gemini CLI** | Full Forensic + Skill + `/handoff` | `~/.gemini/tmp/*/chats/*.json(l)`, `GEMINI.md`, `.gemini/commands/handoff.toml` |
| **OpenCode** | Full Forensic | Read-only `opencode.db` (`node:sqlite` on Node >=22.5 or automatic `sqlite3` CLI fallback on Node 20), prevents `cache.read` double-counting |
| **Cursor** | Honest Lite | Zero cookie scraping! Audits `.cursor/rules`, MCPs, and **GB-scale `state.vscdb` disk obesity** |

---

## Quick Start & CLI Reference

```bash
# 1. Instant local autopsy across all detected clients (zero install!)
npx tokenfat

# 2. Preview built-in multi-agent demo dataset
npx tokenfat --demo

# 3. Export high-DPI "Token Nutrition Facts" PNG card (with prompt redaction)
npx tokenfat --redact --card tokenfat-card.png

# 4. Export offline single-file interactive HTML drill-down report (with Fattest Sessions curves!)
npx tokenfat --html tokenfat-report.html

# 5. Preview & install full Active Cure Suite (Guard + PreToolUse Auto-Diet + /handoff + MCP)
npx tokenfat --cure
npx tokenfat --cure --apply --strict

# 6. Check installed hooks, MCPs, SQLite engine & live savings
npx tokenfat --status

# 7. Cleanly uninstall everything (global + workspace patches)
npx tokenfat --uncure
```

| Flag | Description |
| :--- | :--- |
| `--demo` | Run with realistic multi-agent demo dataset |
| `--agent <list>` | `all` or comma-separated: `claude,antigravity,codex,gemini,opencode,cursor` |
| `--days <n>` | Lookback window in days, 1–365 (default: `30`) |
| `--project <name>` | Filter sessions by project path substring |
| `--lang <en\|zh>` / `--zh` | Switch between English and Chinese |
| `--card [path]` | Export 2x Retina PNG (or `.svg` fallback) Token Nutrition Facts card |
| `--html [path]` | Export zero-backend offline interactive HTML report |
| `--status` / `--doctor` | Inspect detected clients, active hooks/MCPs, SQLite engine & live savings |
| `--cure` / `--apply` | Preview or install Active Cure Suite for detected clients only |
| `--strict` | Enable pre-send Cache-Miss Shield for short prompts on expired `>150K` caches |
| `--no-shell-rewrite` | With `--cure --apply`: install Read file-shield only (leave Bash commands untouched) |
| `--prune-zombies` / `--restore-zombies` | Safely archive 0-call unused skills (100% reversible) |
| `--uncure` | Cleanly roll back all hooks, commands, MCP entries, hygiene rules & workspace patches |
| `--mcp` | Run as a zero-dependency Stdio MCP server |
| `--redact` | Mask prompt text snippets for public screenshots |
| `--json` | Emit machine-readable JSON audit summary |

---

## Privacy & Zero Telemetry

- **100% Local**: Only reads local log/config files on your disk.
- **Zero Network Calls**: No telemetry, no analytics, no cloud uploads, no browser cookie scraping.
- **Zero LLM Cost**: Pure deterministic local analysis—runs in `< 2s` and costs **\$0.00**.

## License

[MIT](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
