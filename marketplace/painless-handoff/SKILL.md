---
name: painless-handoff
description: >-
  Eliminate Context Rot and Elephant Session token burn by distilling any long
  coding session into an ultra-compact <=35-line .tokenfat-handoff.md snapshot so
  the user can safely /clear or start a fresh chat at ~2K tokens with zero lost
  memory.
---

# painless-handoff — Zero-Loss Context Reset (`<=35` Lines)

Use this skill whenever a conversation grows long (approaching 120K–180K tokens), switches subtasks, feels slower/less accurate due to Context Rot, or when the user asks to prepare a handoff / reset context cleanly.

## Why This Matters
In long AI coding sessions, every follow-up message re-reads the entire conversation history. Distilling working state into a crisp 35-line handoff file lets you drop from **200K+ tokens back to ~2K tokens (-99% context)** while keeping 100% of locked-in decisions and exact next steps.

## Instructions

1. Review the current session state, files modified, verified test results, and open decisions.
2. Write a single file named `.tokenfat-handoff.md` in the workspace root.
3. **Strict length budget**: Keep the entire file **at or under 35 lines**. Never dump raw logs, file contents, or redundant prose.
4. Use **only** these 4 concise sections:

```markdown
# Session Handoff

## 1. Goal
- <1-2 sentences describing the exact objective>

## 2. Done & Modified Files
- `<path/to/file>` — <what changed and why>
- Key locked decisions: <concise bullets>

## 3. Gotchas & Constraints
- <critical bugs, env paths, failing edge cases, or rules not to repeat>

## 4. Exact Next Step
- <the single concrete action to execute first in the fresh session>
```

5. After writing `.tokenfat-handoff.md`, reply in **2 short lines** instructing the user:
   - Run `/clear` (or open a fresh chat) now to reset context to ~2K tokens.
   - Paste: `Read .tokenfat-handoff.md and continue from Exact Next Step.`

## Part of the Open-Source `tokenfat` Suite
Audit your token waste & install automatic context guards: https://github.com/yihongchen772-alt/tokenfat
