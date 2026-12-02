<div align="center">

# ⚡ tokenfat

**Diagnose AND cure AI coding token waste in one command.**

Zero-config, 100% local forensic waste autopsy, viral **Token Nutrition Facts** scorecard, live **`PreToolUse` auto-diet trimmer**, real-time **Elephant Session & Cache-Miss Guard Hook**, painless **`/handoff`**, and built-in **MCP Server** for **Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode & Cursor**.

[English](./README.md) · [简体中文](./README.zh-CN.md)

[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)
[![100% Local](https://img.shields.io/badge/privacy-100%25%20local%20%E2%80%A2%200%20network-10b981?style=flat-square)](#privacy--zero-telemetry)
[![Zero LLM Cost](https://img.shields.io/badge/API%20cost-%240%20deterministic-f59e0b?style=flat-square)](#why-tokenfat)

```bash
npx tokenfat                          # 1. Diagnose which 40%+ of your bill is pure waste
npx tokenfat --cure --apply --strict  # 2. Activate live auto-diet + Guard Hooks + /handoff + MCP
```

</div>

---

> **`ccusage`** tells you how much you spent (your credit card bill).  
> **`rtk`** / **`context-mode`** are diet pills.  
> **`tokenfat`** is the **1-second forensic doctor + automated treatment suite**: it shows you *which 48% was pure fat*—down to the exact cache miss, giant log dump, and zombie MCP—and actively trims future waste while you chat.

---

## Visual Preview & Real-World Effect

### 1. Instant Forensic Autopsy in Terminal (`< 2s`, 0 Network, \$0 API Cost)

<p align="center">
  <img src="./docs/terminal-preview-en.png" alt="tokenfat Terminal Autopsy Preview" width="840" />
</p>

### 2. Shareable "Token Nutrition Facts" Card (`--card`)

<p align="center">
  <img src="./docs/demo-card-en.png" alt="tokenfat Token Nutrition Facts Card" width="520" />
</p>

### 3. Active Cure Real-World Effect: Before vs After (`--cure --apply --strict`)

<p align="center">
  <img src="./docs/cure-effect-en.png" alt="tokenfat Active Cure Before vs After Effect" width="860" />
</p>

---

## Why `tokenfat`?

Heavy AI coding users aren't shocked by their total bill anymore—they're shocked when they see **how much of it was pure avoidable fat**:

1. **Elephant Sessions (>180K Context Rot)** — Keeping one chat open for 150–600 turns forces the model to re-read hundreds of thousands of tokens on every reply, skyrocketing costs and degrading reasoning quality.
2. **Cache Miss Penalties & "Most Expensive Single Message"** — Walk away for 10 minutes, come back, type `"continue"`, and burn **$1.84–$9.23** on a single word because the prompt cache expired.
3. **Tool Output Compounding Bombs** — Running `npm test --verbose` or `Read package-lock.json` dumps 40K tokens into context. Carry that across 20 follow-up turns and you silently burned **800K+ compounded tokens**.
4. **Static Config × Real Log Cross-Audit (Zombie MCPs & Skills)** — You installed 11 MCP servers like Pokémon, called **0 of them** in 30 days, yet paid startup schema tax every session.
5. **Bonus Security Red Light** — Flags accidental plaintext API keys/tokens stored in `.claude/settings.local.json` (always redacted in output).

---

## Active Cure Suite (`--cure`) — Works Automatically While You Chat

Running `npx tokenfat --cure --apply --strict` installs a **zero-proxy, `<5ms`, 100% reversible** active defense across your AI clients:

1. **Real-Time Elephant Session & Cache-Miss Guard Hook**
   - **Antigravity (`PreInvocation`)**: Injects inline `user_markdown` warnings at **150K / 220K** tokens using **0 extra model tokens**!
   - **Claude Code (`UserPromptSubmit`)**: Warns cleanly at **150K / 220K** tokens.
   - **`--strict` Shield**: Blocks accidental short throwaway prompts (`"continue"`, `"ok"`) when idle `>=5m` on a `>150K` expired cache *before* billing—prefix any prompt with `!` to force-send anytime.
2. **Live `PreToolUse` Auto-Diet Shield (Claude Code + Antigravity)**
   - **Smart Shell Trimmer**: Automatically wraps known verbose commands (`npm test`, `pytest`, `git diff`, `tsc`, `cargo test`, `find`, etc.) when unpiped:
     - Outputs `<= 80` lines pass through **100% verbatim**.
     - Giant outputs trim to **top 15 lines + all unique error/fail lines + tail 45 lines**, preserving the **exact exit code** and saving the **100% raw log to `/tmp/tokenfat-logs/`**!
   - **Lockfile Block & Giant File Cap**: Blocks accidental full reads of lockfiles/minified bundles and auto-caps unread `>250KB` files to the first 200 lines (explicit line ranges always pass through!).
   - **Live Savings Proof**: Logs every trimmed output into `~/.tokenfat/savings.jsonl` so subsequent runs display **exact live tokens & dollars saved**.
3. **Painless `/handoff` Command (Claude Code + Antigravity + Codex + Gemini CLI)**
   - Type `/handoff` → writes a crisp `<=35`-line `.tokenfat-handoff.md` (Goal, Done & Files, Gotchas, Exact Next Step) → `/clear` / fresh chat → resume at **2K tokens instead of 220K** with zero lost context!
4. **Managed Context Hygiene & Hard `permissions.deny`**
   - Idempotently injects 4 concise hygiene rules into `CLAUDE.md`, `GEMINI.md`, `AGENTS.md`, and Antigravity rules, plus hard `permissions.deny` in `.claude/settings.json` (solving the `.claudeignore` bypass pitfall).
5. **Built-in Zero-Dep Stdio MCP Server (`--mcp`)**
   - Auto-registered in **Claude Desktop**, **Antigravity**, and **Codex** so you can ask right inside any chat: *"Run tokenfat audit"* or *"Export my Token Nutrition Facts card"*.

Roll back every single change cleanly at any time:
```bash
npx tokenfat --uncure
```

---

## FAQ: Will Auto-Trimming Hurt My Task Quality?

**No — in practice it actually *improves* reasoning quality while cutting cost 30–60%.** Here is why:

- **Zero lost error signals**: Small outputs (`<=80` lines) are untouched; large outputs keep the header, **every error/FAIL/Exception line**, the tail summary, **exact exit code**, AND save the **complete raw log in `/tmp/tokenfat-logs/`** (with the path printed right in the footer so the agent can read specific lines on demand).
- **Zero broken code reads**: Normal source files (`<250KB`) are untouched; files `>250KB` simply start with lines `1–200` instead of dumping 80K tokens at once, and the agent can always read any specific line range afterward.
- **No blind blocking**: `--strict` never blocks real prompts—only tiny `<=28`-char throwaway replies (`"continue"`, `"ok"`) after a `>=5m` cache expiration on a huge `>150K` session, and prefixing `!` bypasses it immediately.
- **Less Context Rot = Smarter AI**: Trimming 40K noise logs prevents "lost-in-the-middle" hallucinations so the model stays sharper and faster.

---

## Supported Clients (7 Tools Out of the Box)

| Client | Mode | Local Sources & Active Integrations |
| :--- | :--- | :--- |
| **Claude Code** | Full Forensic + Hooks + Skill + `/handoff` | `~/.claude/projects/**/*.jsonl`, `UserPromptSubmit` + `PreToolUse` hooks, `permissions.deny`, secret leak scan |
| **Antigravity** | Full Forensic + 0-Token Hooks + MCP + Skill | `~/.gemini/antigravity/brain/*/transcript.jsonl`, `PreInvocation` (`user_markdown`) + `PreToolUse` hooks, MCP server |
| **Codex (Desktop & CLI)** | Full Forensic + MCP + Skill + `/handoff` | `~/.codex/sessions/**/*.jsonl` + `~/.codex/state_5.sqlite` fallback, `AGENTS.md`, `config.toml` MCP |
| **Claude Desktop** | Native Chat MCP | Auto-registers `tokenfat` MCP server in `claude_desktop_config.json` |
| **Gemini CLI** | Full Forensic + Skill + `/handoff` | `~/.gemini/tmp/*/chats/*.json(l)`, `GEMINI.md`, `.gemini/commands/handoff.toml` |
| **OpenCode** | Full Forensic | Read-only `opencode.db` (`node:sqlite`), prevents `cache.read` double-counting |
| **Cursor** | Honest Lite | Zero cookie scraping! Audits `.cursor/rules`, MCPs, and **GB-scale `state.vscdb` disk obesity** |

---

## Quick Start & CLI Reference

```bash
# Run from source (or npx once published to npm)
git clone https://github.com/yihongchen772-alt/tokenfat.git
cd tokenfat && npm install && npm run build

# 1. Instant local autopsy across all detected clients
node dist/cli.js

# 2. Preview built-in multi-agent demo dataset
node dist/cli.js --demo

# 3. Export high-DPI "Token Nutrition Facts" PNG card (with prompt redaction)
node dist/cli.js --redact --card tokenfat-card.png

# 4. Export offline single-file interactive HTML drill-down report
node dist/cli.js --html tokenfat-report.html

# 5. Preview & install full Active Cure Suite (Guard + PreToolUse Auto-Diet + /handoff + MCP)
node dist/cli.js --cure
node dist/cli.js --cure --apply --strict

# 6. Cleanly uninstall everything
node dist/cli.js --uncure
```

| Flag | Description |
| :--- | :--- |
| `--demo` | Run with realistic multi-agent demo dataset |
| `--agent <list>` | `all` or comma-separated: `claude,antigravity,codex,gemini,opencode,cursor` |
| `--days <n>` | Lookback window in days (default: `30`) |
| `--project <name>` | Filter sessions by project path substring |
| `--lang <en\|zh>` / `--zh` | Switch between English and Chinese |
| `--card [path]` | Export 2x Retina PNG (or `.svg`) Token Nutrition Facts card |
| `--html [path]` | Export zero-backend offline interactive HTML report |
| `--cure` / `--apply` | Preview or install full Active Cure Suite across all clients |
| `--strict` | Enable pre-send Cache-Miss Shield for short prompts on expired `>150K` caches |
| `--prune-zombies` / `--restore-zombies` | Safely archive 0-call unused skills (100% reversible) |
| `--uncure` | Cleanly roll back all hooks, commands, MCP entries & hygiene rules |
| `--mcp` | Run as a zero-dependency Stdio MCP server |
| `--redact` | Mask prompt text snippets for public screenshots |
| `--json` | Emit machine-readable JSON audit summary |

---

## Privacy & Zero Telemetry

- **100% Local**: Only reads local log/config files on your disk.
- **Zero Network Calls**: No telemetry, no analytics, no cloud uploads, no browser cookie scraping.
- **Zero LLM Cost**: Pure deterministic local analysis—runs in `< 2s` and costs **\$0.00**.

## License

[MIT](./LICENSE)
