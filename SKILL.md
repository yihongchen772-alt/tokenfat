---
name: tokenfat
description: Zero-friction context compression & token waste forensics across Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode, and Cursor. Provides whole-folder/large-file structural digests (tokenfat_digest), lossless compaction anchors (tokenfat_anchor), startup tax audits, and verified before/after savings.
---

# tokenfat — Zero-Friction Context Compression & Autopsy Skill

Use this skill when the user wants to save tokens in long sessions, inspect a large folder or huge file without blowing up context, prepare a lossless `/compact` or `/handoff` anchor, or audit token waste.

## Instructions

1. **Reading a whole folder or a large file (NEVER refuse or skip user-requested reads!)**:
   - Start with `tokenfat_digest` MCP tool (or `npx tokenfat --digest <path>`) to get a complete, line-indexed skeleton map at 5×–15× lower token cost.
   - Then read exact line ranges in full as needed, or delegate full-text deep reads to a subagent so 100% of the content is covered without dumping 150K raw tokens permanently into the main chat.

2. **Lossless compaction or fresh-chat handoff**:
   - Call `tokenfat_anchor` MCP tool (or `npx tokenfat --anchor`) to pull deterministic hard facts (modified files, recent command errors, explicit user constraints, git status) in `<=35` lines before running `/compact` or writing `.tokenfat-handoff.md`.

3. **Run a zero-network local forensic autopsy**:
   ```bash
   npx tokenfat --days 30
   ```
   (Add `--zh` for Chinese, `--compare` for real Before-vs-After proof, or `--status` to check active `PreCompact`/`SessionStart` hooks and live savings.)

4. **Preview and install the zero-friction compression suite** (only after user confirmation; 100% reversible via `npx tokenfat --uncure`; never blocks prompts or truncates real large files):
   ```bash
   npx tokenfat --cure
   npx tokenfat --cure --apply
   ```
   (Optional: add `--shell-diet` for opt-in error-indexed shell log trimming, or `--prune-zombies` to safely archive 0-call unused skills.)

5. **Shareable card or offline HTML drill-down**:
   ```bash
   npx tokenfat --card tokenfat-card.png --redact
   npx tokenfat --html tokenfat-report.html
   ```
