import fs from 'node:fs';
import path from 'node:path';

const CLAUDE_HANDOFF_MD = `---
description: Write a compact <=35-line handoff note so you can safely /clear without losing context (installed by tokenfat)
---

Summarize our current working state into a crisp, ultra-compact file named \`.tokenfat-handoff.md\` in the workspace root (strictly <= 35 lines).

Include ONLY these 4 sections:
1. **Goal**: 1-2 sentences on what we are building/fixing.
2. **Done & Modified Files**: Bullet list of key files touched and decisions locked in.
3. **Gotchas / Constraints**: Only critical bugs, env details, or constraints to avoid repeating mistakes.
4. **Exact Next Step**: The single concrete action to run immediately in the fresh session.

After writing \`.tokenfat-handoff.md\`, reply in 2 lines telling the user:
- Run \`/clear\` now
- Then start the fresh session with: \`Read .tokenfat-handoff.md and continue from Exact Next Step.\`
`;

const GEMINI_HANDOFF_TOML = `description = "Write a compact <=35-line handoff note so you can safely /clear without losing context (installed by tokenfat)"
prompt = """
Summarize our current working state into a crisp, ultra-compact file named \`.tokenfat-handoff.md\` in the workspace root (strictly <= 35 lines).

Include ONLY these 4 sections:
1. **Goal**: 1-2 sentences on what we are building/fixing.
2. **Done & Modified Files**: Bullet list of key files touched and decisions locked in.
3. **Gotchas / Constraints**: Only critical bugs, env details, or constraints to avoid repeating mistakes.
4. **Exact Next Step**: The single concrete action to run immediately in the fresh session.

Optional user focus: {{args}}

After writing \`.tokenfat-handoff.md\`, tell the user to start a fresh chat and run:
\`@.tokenfat-handoff.md Continue from Exact Next Step.\`
"""
`;

export function installHandoffCommands(
  homeDir: string,
  targets?: { claude?: boolean; gemini?: boolean }
): string[] {
  const installed: string[] = [];
  const wantClaude = targets ? Boolean(targets.claude) : true;
  const wantGemini = targets ? Boolean(targets.gemini) : true;

  if (wantClaude) {
    const claudeCmdPath = path.join(homeDir, '.claude', 'commands', 'handoff.md');
    fs.mkdirSync(path.dirname(claudeCmdPath), { recursive: true });
    fs.writeFileSync(claudeCmdPath, CLAUDE_HANDOFF_MD, 'utf8');
    installed.push(claudeCmdPath);
  }

  if (wantGemini) {
    const geminiCmdPath = path.join(homeDir, '.gemini', 'commands', 'handoff.toml');
    fs.mkdirSync(path.dirname(geminiCmdPath), { recursive: true });
    fs.writeFileSync(geminiCmdPath, GEMINI_HANDOFF_TOML, 'utf8');
    installed.push(geminiCmdPath);
  }

  return installed;
}

export function uninstallHandoffCommands(homeDir: string): string[] {
  const removed: string[] = [];
  for (const p of [
    path.join(homeDir, '.claude', 'commands', 'handoff.md'),
    path.join(homeDir, '.gemini', 'commands', 'handoff.toml'),
  ]) {
    if (fs.existsSync(p)) {
      const text = fs.readFileSync(p, 'utf8');
      if (text.includes('installed by tokenfat')) {
        fs.unlinkSync(p);
        removed.push(p);
        // Remove empty `commands/` directory if we left it empty
        try {
          const dir = path.dirname(p);
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
        } catch {
          // ignore
        }
      }
    }
  }
  return removed;
}
