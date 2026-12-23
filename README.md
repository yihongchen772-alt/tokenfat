<div align="center">

# ⚡ tokenfat

**Zero-friction context compression, lazy MCP diet, semantic shell trimming & token-waste forensics for AI coding agents.**

100% local, zero-network, `$0` LLM cost: **Zero Startup Tax (`0` default MCP)**, **Net Verified Savings Ledger (`gain` + `--snapshot` + `--compare`)**, **29 Semantic Shell Compressors + Shadow Spill (`run` / `recall`)**, **0-Dep Lexer Digest & Symbol Reader (`--digest` / `read`)**, **Lazy MCP Proxy (`--diet-mcp` / `mcp-proxy`)**, **5-Client Lossless Anchor v2 & Zero-LLM `/handoff`**, and Apple Health **Token Nutrition Facts** cards for **Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode & Cursor**.

**Never blocks your prompts. Never truncates real files or folders you ask to read.**

[English](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.md) · [简体中文](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/tokenfat?style=flat-square&color=cb3837)](https://www.npmjs.com/package/tokenfat)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
[![100% Local](https://img.shields.io/badge/privacy-100%25%20local%20%E2%80%A2%200%20network-10b981?style=flat-square)](#privacy--zero-telemetry)
[![Zero LLM Cost](https://img.shields.io/badge/API%20cost-%240%20deterministic-f59e0b?style=flat-square)](#why-tokenfat)

```bash
npx tokenfat                                      # 1. Forensic autopsy across 7 AI clients (<2s, offline)
npx tokenfat --cure --apply                       # 2. Install Anchor v2 (5 clients) + Lockfile Shield (0 default MCP tax)
npx tokenfat --digest ./src                       # 3. Line-indexed folder skeleton + dep graph (~99% smaller)
npx tokenfat read src/cure/handoff.ts --symbol generateDeterministicHandoff
npx tokenfat run -- npm test                      # 4. 29 semantic compressors + lossless `recall`
npx tokenfat --diet-mcp                           # 5. Preview collapsing heavy stdio MCPs to <=160 tok/turn
npx tokenfat handoff                              # 6. Zero-LLM <=35-line `.tokenfat-handoff.md` in <150ms
npx tokenfat gain --compare                       # 7. Real Net Verified Savings (model pricing − self-overhead)
```

</div>

---

> **`ccusage`** shows your credit card bill.  
> **`rtk`** aggressively rewrites shell commands (risking the "compression trap" or breaking `permissions.allow`).  
> **`tokenfat`** eliminates every major source of AI coding token burn **deterministically at `$0` LLM cost**—with **0 default MCP startup tax**, lossless `recall` for compressed logs, exact symbol reads, a 2-tool Lazy MCP Proxy, 5-client lossless compaction anchors, and honest Net Verified Savings that actively subtract `tokenfat`'s own overhead.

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

## Why `tokenfat`? (Core Architecture)

1. **Zero Startup Tax by Default (M1)**
   - `--cure --apply` installs **0 persistent MCP servers by default** and automatically cleans up legacy `tokenfat` MCP entries so `tokenfat` never burns more tokens than it saves.
   - Hygiene rules are kept ultra-lean (`<=60` tokens); if you explicitly want an MCP interface, `--with-mcp` registers a compact single-tool `tokenfat` router (`<=120` tokens total).
2. **Real MCP Schema Probing & Safe Zombie Pruning (M2)**
   - Cross-audits configured MCP servers & skills against real local session logs; opt in with `--probe-mcp` (L2 stdio `initialize` + `tools/list`, 3s timeout, 24h disk cache) for measured tool counts & schema token tax.
   - Safely archive 0-call zombie skills & MCP servers with `--prune-zombies --apply` or `--prune-mcp --apply` (100% reversible via `--restore-zombies`).
3. **Net Verified Savings Ledger & Permanent Baselines (M3)**
   - `tokenfat gain` computes **Net Savings = Direct + Conservative 4-turn Compounding − Self-Overhead** using your actual dominant model pricing, with automatic self-tax diagnostics if legacy MCPs are still active.
   - `tokenfat --snapshot [label]` freezes baseline metrics permanently in `~/.tokenfat/baselines.json` so `--compare` and `gain --compare` stay accurate even after 30-day client log rotation.
4. **29 Semantic Shell Compressors + Private Redacted Shadow Spill (`run` / `recall` / `discover`, M4)**
   - `tokenfat run -- <cmd>` runs commands with exact exit-code passthrough, folds noisy passing test/build/git/pkg/container logs (including Swift/`xcodebuild`/`ruff`/`mypy`, preserving 100% of errors and verbatim business diffs), and spills secret-redacted raw output privately to `~/.tokenfat/spill/` (`0700`/`0600`, 24h TTL + 20MB ring cap).
   - Retrieve any exact slice anytime via `tokenfat recall <id|latest> --grep <pat> -C 2` or `--lines 1-80`.
   - Since v0.7, `--cure --apply` enables allowlist-gated shell compression by default (Claude Code only rewrites commands your own `permissions.allow` rules already permit); pass `--no-shell-rewrite` to disable it. Run `tokenfat discover` to rank uncompressed shell output from real session history.
5. **0-Dep Lexer Code Digest & Exact Symbol Reader (`--digest` / `read`, M5)**
   - Built-in zero-dependency Tier-0 lexer parses TS/JS/Python/Go/Rust/Java/C/C++ accurately across multiline signatures, comments, and nested blocks.
   - `--digest <path>` builds a line-indexed folder/file skeleton + import dependency graph (`~95%–99%` smaller).
   - `tokenfat read` extracts exact symbols or line ranges (`file.ts#Symbol`, `file.ts#Class.method`, `file.ts --symbol Name`, `file.ts:10-45`, `--with-imports`, `-C 2`) with fuzzy suggestions if a symbol name misses.
6. **Lazy MCP Proxy One-Click Diet (`--diet-mcp` / `mcp-proxy`, M6)**
   - Collapses high-tax stdio MCP servers (`>=1500 tok/turn` by default) behind one `tokenfat-proxy` exposing only **2 meta-tools** (`mcp_search` + `mcp_call`, `<=160 tok/turn` total—cutting MCP startup tax by `90%–99%`).
   - Upstream servers spawn lazily on first `mcp_call` and are reclaimed automatically after 120s idle. Atomic backup to `~/.tokenfat/mcp-diet-backup.json`; 100% reversible via `--undiet-mcp` or `--uncure`.
7. **Unified 5-Client Anchor v2 & Zero-LLM `/handoff` (M7)**
   - Single-source `<=35`-line Anchor v2 (`PreCompact` / `PreCompress` / `SessionStart` hooks across **Claude Code, Antigravity, Codex, Gemini CLI & Cursor**) preserves modified files, decisions, constraints, verification pass/fail state, and exact resume point across compaction without dirtying `git status`.
   - `tokenfat handoff` combines live git branch/diffstat/commits with Anchor v2 state to write `.tokenfat-handoff.md` locally in `<150ms` at `$0` LLM cost.

---

## Supported Clients (7 Tools Out of the Box)

| Client | Mode | Local Sources & Active Integrations |
| :--- | :--- | :--- |
| **Claude Code** | Full Forensic + Anchor v2 + Hooks + `/handoff` + Lazy Proxy | `~/.claude/projects/**/*.jsonl`, `PreCompact` + `SessionStart(compact)` + non-blocking `UserPromptSubmit` + lockfile `PreToolUse`, secret leak scan, `--diet-mcp` |
| **Antigravity** | Full Forensic + 0-Token Hooks + Anchor v2 + `/handoff` + Lazy Proxy | `~/.gemini/antigravity*/brain/*/transcript.jsonl`, `PreInvocation` (0-token `user_markdown` + silent anchor refresh), `PreToolUse` (prefix-safe shell compression for `export PATH=... && npm test` / `PATH=... cd /x && cmd`), `--diet-mcp`, optional single-tool MCP |
| **Codex (Desktop & CLI)** | Full Forensic + Anchor v2 + `/handoff` + Lazy Proxy | `~/.codex/sessions/**/*.jsonl` + `state_*.sqlite` fallback, `hooks.json`, `AGENTS.md`, `config.toml` (`--diet-mcp` & optional single-tool MCP) |
| **Gemini CLI** | Full Forensic + Anchor v2 + `/handoff` | `~/.gemini/tmp/*/chats/*.json(l)`, `PreCompress`/`SessionStart` hooks, `GEMINI.md`, `.gemini/commands/handoff.toml` |
| **Cursor** | Honest Lite + Anchor v2 + `/handoff` | Zero cookie scraping; audits `.cursor/rules` & `state.vscdb` bloat, installs `hooks.json` Anchor v2 & `.cursor/commands/handoff.md` |
| **Claude Desktop** | Lazy MCP Proxy + Optional Single-Tool MCP | `--diet-mcp` / `--undiet-mcp` in `claude_desktop_config.json`, optional `--with-mcp` |
| **OpenCode** | Full Forensic | Read-only `opencode.db` (`node:sqlite` on Node >=22.5 or automatic `sqlite3` CLI fallback on Node 20) |

---

## CLI Reference

### First-Class Subcommands

| Command | Description |
| :--- | :--- |
| `npx tokenfat read <spec> [--symbol <name>] [-i] [-C <n>]` | Exact symbol or line-range reader (`file#Sym`, `file#Class.m`, `file --symbol Sym`, `file:10-45`) |
| `npx tokenfat run [--compressor <id>] [--raw] -- <cmd...>` | Execute through 29 semantic compressors (exact exit code + Shadow Spill) |
| `npx tokenfat recall <id\|latest> [--grep <pat>] [--lines <a-b>]` | Losslessly retrieve slices from Shadow Spill (`recall --list` to browse) |
| `npx tokenfat gain [--compare] [--days <n\|all>] [--zh]` | Live Net Verified Savings ledger (real model pricing − self-overhead; alias: `--gain`) |
| `npx tokenfat handoff [--stdout] [--out <f>] [--next <txt>] [--redact]` | Zero-LLM `<=35`-line `.tokenfat-handoff.md` generator in milliseconds (alias: `--handoff`) |
| `npx tokenfat discover [--days 30] [--limit 20] [--min-tokens 300] [--json]` | Rank uncompressed shell output from real sessions by tokens (missed savings, next compressors) |
| `npx tokenfat mcp-proxy [--config <f>] [--idle-ms <n>]` | Run the 2-meta-tool Lazy MCP aggregator proxy (`mcp_search` + `mcp_call`, `<=160 tok`) |

### Core Flags

| Flag | Description |
| :--- | :--- |
| `--demo` | Run with realistic multi-agent demo dataset |
| `--agent <list>` / `--days <n\|all>` / `--project <name>` | Scope forensic audit (`claude,antigravity,gemini,codex,opencode,cursor`; default 30d) |
| `--lang <en\|zh>` / `--zh` | Switch between English and Chinese |
| `--digest <path>` / `--max-tokens <n>` | Line-indexed folder/file skeleton + dependency graph (0-dep Tier-0 lexer) |
| `--anchor [file]` | Extract `<=35`-line Anchor v2 snapshot for current workspace or explicit transcript |
| `--snapshot [label]` / `--compare` / `--since <YYYY-MM-DD>` | Freeze permanent baseline & run Before-vs-After proof immune to 30d log rotation |
| `--probe-mcp` | Opt-in L2 stdio MCP schema probe (3s timeout, 24h cache) |
| `--cure` / `--cure --apply` | Preview or install compression suite (0 default MCP; allowlist-gated shell diet on by default; `--no-shell-rewrite`, `--with-mcp`) |
| `--diet-mcp [--apply]` / `--undiet-mcp` | Preview/migrate heavy stdio MCPs behind `tokenfat-proxy` (`--min-tokens`, `--servers`) or restore |
| `--prune-zombies` / `--prune-mcp` / `--restore-zombies` | Safely archive 0-call zombie skills & MCPs (add `--apply`; 100% reversible) |
| `--status` / `--doctor` | Check clients, hooks, Anchor v2, Lazy MCP Proxy, SQLite engine & live savings |
| `--uncure` | Cleanly roll back all hooks, `/handoff`, hygiene rules, MCPs, proxy & workspace patches |
| `--card [file]` / `--html [file]` / `--redact` / `--json` | Export Retina PNG card, offline HTML drill-down, redacted output, or JSON |
| `--mcp` / `--mcp-legacy-tools` | Run Stdio MCP server (single-tool `tokenfat` router `<=120 tok`, or legacy 6-tool mode) |

---

## What's New in v0.7.3

- **Consistent dominant-model pricing**: `--status`, `gain`, `--compare`, and MCP audit responses now price live savings with the same resolved dominant model; `--compare` displays the pricing model tag and any legacy/other hook event count.
- **Multi-day active session window**: `computeNetGainReport` includes sessions spanning the window cutoff (`startedAt`, `endedAt`, or any in-window turn) and filters turns by timestamp for dominant-model pricing and command counts.
- **Permission matcher parity**: `permission-match.ts` now supports newline-separated segments, per-segment quote-balance checks, quoted `cd` paths, inline env prefixes (`PATH=... cd`), and safe `export` validation (rejecting command substitution).
- **Local `.bin/` auto-diet detection**: `PreToolUse` recognizes `./node_modules/.bin/` executables (e.g., `vitest`, `jest`, `tsc`, `eslint`, `biome`) to match the compressor router.
- **Expanded secret redaction**: `redact.ts` covers Stripe live/test keys, GitHub `gh[pousr]_` tokens, credentialed DB/Redis/AMQP URIs, `STRIPE_SECRET_KEY`, `AWS_SECRET_ACCESS_KEY`, Vercel `vcp_` tokens, and case-insensitive / prefix-free `PASSWORD`/`PASS`/`API_KEY`/`TOKEN` assignments.
- **Accurate `py-lint` / `mypy` folded count**: Fatal syntax errors (kept verbatim) and skipped overflow notes no longer skew the folded finding count.
- **Anchor v2 / `handoff` noise cleanup**: Strips `<local-command-stdout/stderr>` and `<bash-input/stdout/stderr>` wrapper blocks and tracks Claude tool names by ID during command extraction.
- **Docs & help parity**: Fixed `discover` / `handoff` help alignment (including `--min-tokens 300`) and aligned docs with v0.7+ default allowlist-gated shell compression (`--no-shell-rewrite` to disable) and 29 specialized semantic compressors (`generic` fallback excluded). Builds on v0.7.2 lower self-tax and prefix-safe Antigravity shell diet.

---

## Privacy & Zero Telemetry

- **100% Local**: Only reads local log/config/workspace files on your disk.
- **Zero Network Calls**: No telemetry, no analytics, no cloud uploads, no browser cookie scraping.
- **Zero LLM Cost**: Pure deterministic local algorithms—runs in `< 2s` and costs **\$0.00**.

## License

[MIT](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
