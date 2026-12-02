import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export function getHomeDir(override?: string): string {
  return override || os.homedir();
}

export function getClaudeProjectsDir(homeDir: string): string {
  return path.join(homeDir, '.claude', 'projects');
}

export function getGeminiTmpDir(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'tmp');
}

export function getAntigravityBrainDir(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'antigravity', 'brain');
}

export function getAntigravityConfigDir(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'config');
}

export function getClaudeDesktopConfigPath(homeDir: string): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'win32') {
    return path.join(homeDir, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json');
  }
  return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
}

export function getCodexSessionsDir(homeDir: string): string {
  return path.join(homeDir, '.codex', 'sessions');
}

export function getOpenCodeDbCandidates(homeDir: string): string[] {
  return [
    path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db'),
    path.join(homeDir, 'Library', 'Application Support', 'opencode', 'opencode.db'),
    path.join(homeDir, 'AppData', 'Roaming', 'opencode', 'opencode.db'),
  ];
}

export function getCursorStateDbCandidates(homeDir: string): string[] {
  return [
    path.join(homeDir, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    path.join(homeDir, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    path.join(homeDir, 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
  ];
}

export function walkFiles(
  rootDir: string,
  predicate: (filePath: string) => boolean,
  maxDepth = 5,
  maxFiles = 2000
): string[] {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) return results;

  function visit(dir: string, depth: number): void {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        visit(fullPath, depth + 1);
      } else if (entry.isFile() && predicate(fullPath)) {
        results.push(fullPath);
      }
    }
  }

  visit(rootDir, 0);
  return results;
}

export function safeStat(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

export function safeReadText(filePath: string, maxBytes = 2_000_000): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function shortenHome(filePath: string, homeDir: string): string {
  if (!filePath) return '';
  if (filePath.startsWith(homeDir)) {
    return '~' + filePath.slice(homeDir.length);
  }
  return filePath;
}

export function projectNameFromPath(p: string): string {
  if (!p) return 'unknown';
  const cleaned = p.replace(/\/+$/, '');
  const base = path.basename(cleaned);
  return base || cleaned;
}
