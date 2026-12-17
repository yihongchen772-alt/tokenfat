import fs from 'node:fs';
import path from 'node:path';
import type { Lang } from '../types.js';

export interface HandoffInstallTargets {
  claude?: boolean;
  gemini?: boolean;
  cursor?: boolean;
  cliPath?: string;
  lang?: Lang;
}

function buildHandoffRunCmd(cliPath?: string, lang?: Lang): string {
  const base = cliPath ? `node "${cliPath}" handoff` : 'npx tokenfat handoff';
  return lang === 'zh' ? `${base} --zh` : base;
}

export function buildClaudeHandoffCommandMd(cliPath?: string, lang?: Lang): string {
  const cmd = buildHandoffRunCmd(cliPath, lang);
  // disable-model-invocation: `/handoff` still works when the user types it, but its description is
  // no longer listed in Claude's context every turn (the tokenfat skill already covers handoff).
  return `---
description: Zero-LLM <=35-line .tokenfat-handoff.md before /clear (installed by tokenfat)
disable-model-invocation: true
---

Prefer ZERO-LLM local generation first (milliseconds, $0 model tokens):

1. Run in shell:
   \`\`\`bash
   ${cmd} --next "$ARGUMENTS"
   \`\`\`
   (If \`$ARGUMENTS\` is empty, simply run \`${cmd}\`.)
2. Verify \`.tokenfat-handoff.md\` was written (strictly <= 35 lines). Only edit it if you need to add 1 critical detail not visible in git/transcripts, keeping total length <= 35 lines.
3. Fallback (ONLY if the CLI is unavailable): write \`.tokenfat-handoff.md\` (<= 35 lines) with 4 sections: Goal, Done & Modified Files, Gotchas/Constraints, Exact Next Step.

Then reply in 2 lines telling the user:
- Run \`/clear\` now
- Start the fresh session with: \`Read .tokenfat-handoff.md and continue from Exact Next Step.\`
`;
}

export function buildGeminiHandoffCommandToml(cliPath?: string, lang?: Lang): string {
  const cmd = buildHandoffRunCmd(cliPath, lang);
  return `description = "Zero-LLM <=35-line .tokenfat-handoff.md before /clear (installed by tokenfat)"
prompt = """
Prefer ZERO-LLM local generation first (milliseconds, $0 model tokens):

1. Run in shell:
   ${cmd} --next "{{args}}"
   (If {{args}} is empty, run: ${cmd})
2. Verify \`.tokenfat-handoff.md\` exists (<= 35 lines). Only patch it if 1 critical detail is missing, keeping <= 35 lines.
3. Fallback (ONLY if the CLI is unavailable): write \`.tokenfat-handoff.md\` (<= 35 lines) with Goal, Done & Modified Files, Gotchas/Constraints, and Exact Next Step.

After \`.tokenfat-handoff.md\` is ready, tell the user to start a fresh chat and run:
\`@.tokenfat-handoff.md Continue from Exact Next Step.\`
"""
`;
}

export function buildCursorHandoffCommandMd(cliPath?: string, lang?: Lang): string {
  const cmd = buildHandoffRunCmd(cliPath, lang);
  return `# /handoff — Zero-LLM Context Handoff
<!-- installed by tokenfat -->

Prefer ZERO-LLM local generation first (milliseconds, $0 model tokens):

1. Run in terminal:
   \`\`\`bash
   ${cmd}
   \`\`\`
   (Pass \`--next "<focus>"\` if the user supplied a specific next step.)
2. Confirm \`.tokenfat-handoff.md\` is written (<= 35 lines). Only make a 1-line tweak if essential.
3. Fallback (ONLY if the CLI is unavailable): write \`.tokenfat-handoff.md\` (<= 35 lines) with Goal, Done & Modified Files, Gotchas/Constraints, and Exact Next Step.

Then reply in 2 lines:
- Open a fresh chat now
- Send: \`Read .tokenfat-handoff.md and continue from Exact Next Step.\`
`;
}

export function installHandoffCommands(
  homeDir: string,
  targets?: HandoffInstallTargets
): string[] {
  const installed: string[] = [];
  const wantClaude = targets ? Boolean(targets.claude) : true;
  const wantGemini = targets ? Boolean(targets.gemini) : true;
  const wantCursor = targets ? Boolean(targets.cursor) : false;

  if (wantClaude) {
    const claudeCmdPath = path.join(homeDir, '.claude', 'commands', 'handoff.md');
    fs.mkdirSync(path.dirname(claudeCmdPath), { recursive: true });
    fs.writeFileSync(
      claudeCmdPath,
      buildClaudeHandoffCommandMd(targets?.cliPath, targets?.lang),
      'utf8'
    );
    installed.push(claudeCmdPath);
  }

  if (wantGemini) {
    const geminiCmdPath = path.join(homeDir, '.gemini', 'commands', 'handoff.toml');
    fs.mkdirSync(path.dirname(geminiCmdPath), { recursive: true });
    fs.writeFileSync(
      geminiCmdPath,
      buildGeminiHandoffCommandToml(targets?.cliPath, targets?.lang),
      'utf8'
    );
    installed.push(geminiCmdPath);
  }

  if (wantCursor) {
    const cursorCmdPath = path.join(homeDir, '.cursor', 'commands', 'handoff.md');
    fs.mkdirSync(path.dirname(cursorCmdPath), { recursive: true });
    fs.writeFileSync(
      cursorCmdPath,
      buildCursorHandoffCommandMd(targets?.cliPath, targets?.lang),
      'utf8'
    );
    installed.push(cursorCmdPath);
  }

  return installed;
}

export function uninstallHandoffCommands(homeDir: string): string[] {
  const removed: string[] = [];
  for (const p of [
    path.join(homeDir, '.claude', 'commands', 'handoff.md'),
    path.join(homeDir, '.gemini', 'commands', 'handoff.toml'),
    path.join(homeDir, '.cursor', 'commands', 'handoff.md'),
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
