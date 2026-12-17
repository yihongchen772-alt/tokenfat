import fs from 'node:fs';
import path from 'node:path';

const START_MARKER = '<!-- tokenfat:hygiene:start -->';
const END_MARKER = '<!-- tokenfat:hygiene:end -->';

export const HYGIENE_BLOCK = `${START_MARKER}
- Large path: \`npx tokenfat --digest <p>\`
- Logs: \`| tail -n 60\`; skip lock/\`*.min.*\`/\`*.map\`
${END_MARKER}`;

/**
 * Antigravity global rule body (`~/.gemini/config/rules/tokenfat-hygiene.md`). The whole file is sent
 * every turn, so it carries no `<!-- installed by tokenfat -->` marker (8 tok/turn); tokenfat
 * recognizes the file by its path plus this exact body instead.
 */
export const ANTIGRAVITY_HYGIENE_RULE_MD = `- Large path: \`npx tokenfat --digest <p>\`
- Logs: \`| tail -n 60\`; skip lock/\`*.min.*\`/\`*.map\`
`;

/** True for a tokenfat-written Antigravity rule file: legacy (marker) or current (exact body). */
export function isManagedAntigravityRuleText(text: string): boolean {
  return text.includes('installed by tokenfat') || text.trim() === ANTIGRAVITY_HYGIENE_RULE_MD.trim();
}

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
