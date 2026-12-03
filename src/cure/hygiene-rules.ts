import fs from 'node:fs';
import path from 'node:path';

const START_MARKER = '<!-- tokenfat:hygiene:start -->';
const END_MARKER = '<!-- tokenfat:hygiene:end -->';

export const HYGIENE_BLOCK = `${START_MARKER}
## Context Hygiene (managed by tokenfat)
- **Large files & whole folders (NEVER refuse or skip)**: When the user asks to inspect an entire directory or a large file, start with \`tokenfat_digest\` (or \`npx tokenfat --digest <path>\`) for a complete line-indexed structural map at ~10x fewer tokens, then read exact target sections in full — or delegate full-text deep reads to a subagent so 100% of the content is covered without permanently bloating the main chat.
- **Avoid log compounding bombs**: Never dump full verbose test/build logs into main context. Pipe verbose commands through \`| tail -n 60\` or filter to failing lines only.
- **Skip machine-generated junk**: Do not full-read lockfiles (\`package-lock.json\`, \`pnpm-lock.yaml\`, \`yarn.lock\`, \`Cargo.lock\`) or minified bundles/sourcemaps (\`*.min.js\`, \`*.map\`).
- **Keep sessions sharp**: When context grows large or switches tasks, use \`/compact\` (auto-restores tokenfat lossless anchor) or \`/handoff\` + \`/clear\`.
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

export function removeHygieneFromFile(filePath: string, deleteIfEmpty = false): boolean {
  if (!fs.existsSync(filePath)) return false;
  const current = fs.readFileSync(filePath, 'utf8');
  const startIdx = current.indexOf(START_MARKER);
  const endIdx = current.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return false;

  const before = current.slice(0, startIdx).replace(/\n+$/, '');
  const after = current.slice(endIdx + END_MARKER.length).replace(/^\n+/, '');
  const next = [before, after].filter(Boolean).join('\n\n');
  if (!next && deleteIfEmpty) {
    fs.unlinkSync(filePath);
    return true;
  }
  fs.writeFileSync(filePath, next ? next + '\n' : '', 'utf8');
  return true;
}

export function installGlobalHygieneRules(
  homeDir: string,
  targets?: { claude?: boolean; gemini?: boolean }
): { modified: string[]; created: string[] } {
  const modified: string[] = [];
  const created: string[] = [];
  const wantClaude = targets ? Boolean(targets.claude) : fs.existsSync(path.join(homeDir, '.claude'));
  const wantGemini = targets ? Boolean(targets.gemini) : fs.existsSync(path.join(homeDir, '.gemini'));

  const list: string[] = [];
  if (wantClaude) list.push(path.join(homeDir, '.claude', 'CLAUDE.md'));
  if (wantGemini) list.push(path.join(homeDir, '.gemini', 'GEMINI.md'));

  for (const target of list) {
    const status = injectHygieneIntoFile(target);
    if (status !== 'unchanged') modified.push(target);
    if (status === 'created') created.push(target);
  }
  return { modified, created };
}

export function uninstallGlobalHygieneRules(homeDir: string, createdSet?: Set<string>): string[] {
  const removed: string[] = [];
  for (const target of [
    path.join(homeDir, '.claude', 'CLAUDE.md'),
    path.join(homeDir, '.gemini', 'GEMINI.md'),
  ]) {
    const deleteIfEmpty = createdSet ? createdSet.has(target) : true;
    if (removeHygieneFromFile(target, deleteIfEmpty)) removed.push(target);
  }
  return removed;
}
