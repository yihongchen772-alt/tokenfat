import fs from 'node:fs';
import path from 'node:path';

const START_MARKER = '<!-- tokenfat:hygiene:start -->';
const END_MARKER = '<!-- tokenfat:hygiene:end -->';

export const HYGIENE_BLOCK = `${START_MARKER}
## Context Hygiene (managed by tokenfat)
- **Avoid log compounding bombs**: Never dump full test/build logs or giant directory trees into main context. Pipe verbose commands through \`| tail -n 60\` or filter to failing lines only.
- **Isolate noisy exploration**: Delegate web browsing, broad codebase search, and reading huge reference files to subagents so raw outputs do not compound across turns.
- **Skip noise files**: Do not read lockfiles (\`package-lock.json\`, \`pnpm-lock.yaml\`, \`yarn.lock\`), build bundles (\`dist/\`, \`build/\`), or giant logs directly.
- **Prevent Context Rot**: If a session gets long or changes topic, suggest \`/handoff\` + \`/clear\`.
${END_MARKER}`;

export function injectHygieneIntoFile(filePath: string): 'created' | 'updated' | 'unchanged' {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, HYGIENE_BLOCK + '\n', 'utf8');
    return 'created';
  }

  const current = fs.readFileSync(filePath, 'utf8');
  const startIdx = current.indexOf(START_MARKER);
  const endIdx = current.indexOf(END_MARKER);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const existingBlock = current.slice(startIdx, endIdx + END_MARKER.length);
    if (existingBlock === HYGIENE_BLOCK) return 'unchanged';
    const next =
      current.slice(0, startIdx) + HYGIENE_BLOCK + current.slice(endIdx + END_MARKER.length);
    fs.writeFileSync(filePath, next, 'utf8');
    return 'updated';
  }

  const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(filePath, `${current}${sep}${HYGIENE_BLOCK}\n`, 'utf8');
  return 'updated';
}

export function removeHygieneFromFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const current = fs.readFileSync(filePath, 'utf8');
  const startIdx = current.indexOf(START_MARKER);
  const endIdx = current.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return false;

  const before = current.slice(0, startIdx).replace(/\n+$/, '');
  const after = current.slice(endIdx + END_MARKER.length).replace(/^\n+/, '');
  const next = [before, after].filter(Boolean).join('\n\n');
  fs.writeFileSync(filePath, next ? next + '\n' : '', 'utf8');
  return true;
}

export function installGlobalHygieneRules(homeDir: string): string[] {
  const modified: string[] = [];
  const targets = [
    path.join(homeDir, '.claude', 'CLAUDE.md'),
    path.join(homeDir, '.gemini', 'GEMINI.md'),
  ];
  for (const target of targets) {
    // Only touch agent home dir if parent agent dir exists or it's ~/.claude
    if (fs.existsSync(path.dirname(target)) || target.includes(`${path.sep}.claude${path.sep}`)) {
      const status = injectHygieneIntoFile(target);
      if (status !== 'unchanged') modified.push(target);
    }
  }
  return modified;
}

export function uninstallGlobalHygieneRules(homeDir: string): string[] {
  const removed: string[] = [];
  for (const target of [
    path.join(homeDir, '.claude', 'CLAUDE.md'),
    path.join(homeDir, '.gemini', 'GEMINI.md'),
  ]) {
    if (removeHygieneFromFile(target)) removed.push(target);
  }
  return removed;
}
