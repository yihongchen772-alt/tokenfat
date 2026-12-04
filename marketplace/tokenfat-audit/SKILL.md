---
name: tokenfat-audit
description: >-
  Run a 100% local, zero-network forensic token waste audit across Claude Code,
  Antigravity, Codex, Gemini CLI, OpenCode, and Cursor. Exposes Elephant Sessions
  (>180K), Cache Miss penalties, Tool Output Compounding Bombs, Zombie MCPs/Skills,
  and generates a shareable Token Nutrition Facts scorecard & active cure plan.
---

# tokenfat-audit — AI Coding Token Waste Forensics & Nutrition Facts

Use this skill whenever the user wants to find out why their AI coding agent is burning too many tokens, audit wasted spend, inspect context bloat, export a shareable **Token Nutrition Facts** scorecard, or set up automated context dieting.

## Privacy Guarantee
- **100% Local**: Reads only local agent logs and config files on disk.
- **Zero Network Calls**: No telemetry, no cloud uploads, no browser cookie scraping.
- **Zero LLM Cost**: Deterministic local analysis runs in under 2 seconds.

## Workflow

1. **Run a local forensic audit** (redact prompt text by default if the user plans to share output):
   ```bash
   npx -y tokenfat --days 30
   ```
   - For Chinese output, add `--zh`.
   - To scope to specific tools, add `--agent claude,codex,gemini,cursor,opencode,antigravity`.
   - To mask prompt snippets for public screenshots, add `--redact`.

2. **Explain the Top 3 Actionable Waste Drivers** clearly to the user:
   - **Elephant Sessions (>180K Context Rot)**: Long sessions where every reply re-reads hundreds of thousands of tokens.
   - **Cache Miss Penalties & Most Expensive Single Message**: Idle breaks (`>5m`) followed by short throwaway replies (`"continue"`, `"ok"`) that trigger full cache rewrites.
   - **Tool Output Compounding Bombs**: Verbose shell/file outputs (`npm test`, `git diff`, lockfiles) carried across 10–100+ subsequent turns.
   - **Zombie MCPs & Unused Skills**: Configured servers/skills with 0 calls in the lookback window.
   - **Security Check**: Flag any plaintext secrets found in `.claude/settings.local.json` (never print raw secret values).

3. **Export visual reports when requested**:
   - High-DPI shareable **Token Nutrition Facts** PNG card:
     ```bash
     npx -y tokenfat --redact --card tokenfat-card.png
     ```
   - Zero-backend offline interactive HTML report:
     ```bash
     npx -y tokenfat --html tokenfat-report.html
     ```

4. **Preview the Active Cure Plan before modifying any user configuration**:
   ```bash
   npx -y tokenfat --cure
   ```
   Only if the user explicitly approves installing hooks/commands/rules, run:
   ```bash
   npx -y tokenfat --cure --apply
   ```
   Remind the user every change is 100% reversible anytime via `npx -y tokenfat --uncure`.

## Project Homepage
Open-source MIT repository: https://github.com/yihongchen772-alt/tokenfat
