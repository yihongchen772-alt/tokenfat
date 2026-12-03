---
name: tokenfat
description: Audit local AI coding agent token waste (Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode, Cursor), expose compounding tool bombs, cache misses, fattest sessions, zombie MCPs, and apply reversible context diet fixes.
---

# tokenfat — Context Fat Autopsy & Diet Skill

Use this skill when the user wants to understand why their AI coding agent is burning too many tokens, experiencing context rot, or wants to trim bloated rules, MCPs, and ignored files.

## Instructions

1. Run a zero-network, read-only local forensic autopsy first:
   ```bash
   npx tokenfat --days 30
   ```
   (Add `--zh` if the user speaks Chinese, `--agent claude,antigravity` to scope to specific tools, or `--status` to check active guard hooks & live savings.)

2. Inspect the top waste drivers reported:
   - **Top Fattest Sessions**: Highlight specific sessions that blew past 180K context.
   - **Tool Output Compounding Bombs**: Check which commands (`npm test`, etc.) or noise files (`package-lock.json`, build logs) are carried across many turns.
   - **Cache Miss Penalties**: Identify TTL expirations and expensive single prompts.
   - **Zombie MCPs & Unused Skills**: Highlight servers/skills configured with 0 calls over the lookback window.
   - **Secret Leaks**: If `.claude/settings.local.json` flags plaintext credentials, alert the user immediately without printing raw secrets.

3. Preview the full Active Cure Suite (Guard Hook + PreToolUse Auto-Diet + `/handoff` + Context Hygiene + MCP) before modifying files:
   ```bash
   npx tokenfat --cure
   ```

4. Only after user confirmation, install the treatment cleanly (detected clients only, 100% reversible via `npx tokenfat --uncure`):
   ```bash
   npx tokenfat --cure --apply
   ```
   (Add `--strict` to block accidental short throwaway prompts on expired >150K caches, `--no-shell-rewrite` to install file-shield only without wrapping Bash commands, or `--prune-zombies` to safely archive 0-call unused skills.)

5. If the user wants a shareable scorecard or interactive drill-down, run:
   ```bash
   npx tokenfat --card tokenfat-card.png --redact
   npx tokenfat --html tokenfat-report.html
   ```
