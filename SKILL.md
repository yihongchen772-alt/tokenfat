---
name: tokenfat
description: Audit local AI coding agent token waste (Claude Code, Gemini CLI, Codex CLI, OpenCode, Cursor), expose compounding tool bombs, cache misses, zombie MCPs, and apply safe context diet fixes.
---

# tokenfat — Context Fat Autopsy & Diet Skill

Use this skill when the user wants to understand why their AI coding agent is burning too many tokens, experiencing context rot, or wants to trim bloated rules, MCPs, and ignored files.

## Instructions

1. Run a zero-network, read-only local forensic autopsy first:
   ```bash
   npx tokenfat --days 30
   ```
   (Add `--lang zh` if the user speaks Chinese, or `--agent claude,gemini` to scope to specific tools.)

2. Inspect the top waste drivers reported:
   - **Tool Output Compounding Bombs**: Check which commands (`npm test`, `git diff`, etc.) or giant files (`package-lock.json`, build logs) are carried across many turns.
   - **Cache Miss Penalties**: Identify TTL expirations and expensive single prompts.
   - **Zombie MCPs & Unused Skills**: Highlight servers configured with 0 calls over the lookback window.
   - **Elephant Sessions (>180K)**: Recommend `/compact` or `/clear` discipline.
   - **Secret Leaks**: If `.claude/settings.local.json` flags plaintext credentials, alert the user immediately without printing raw secrets.

3. Preview the full Active Cure Suite (Guard Hook + `/handoff` + Context Hygiene + `permissions.deny` + reversible Zombie Skill archive) before modifying files:
   ```bash
   npx tokenfat --cure
   ```

4. Only after user confirmation, install the treatment cleanly (100% reversible via `npx tokenfat --uncure`):
   ```bash
   npx tokenfat --cure --apply
   ```
   (Add `--strict` to block accidental short throwaway prompts on expired >150K caches, and `--prune-zombies` to safely archive 0-call unused skills.)

5. If the user wants a shareable scorecard or interactive drill-down, run:
   ```bash
   npx tokenfat --card tokenfat-card.png --redact
   npx tokenfat --html tokenfat-report.html
   ```
