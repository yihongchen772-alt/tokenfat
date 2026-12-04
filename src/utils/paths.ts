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

export function getAntigravityBrainDirs(homeDir: string): string[] {
  return [
    path.join(homeDir, '.gemini', 'antigravity', 'brain'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'),
    path.join(homeDir, '.gemini', 'antigravity-ide', 'brain'),
  ];
}

export function getAntigravityConfigDir(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'config');
}

export function getAntigravityMcpCacheDirs(homeDir: string): string[] {
  return [
    path.join(homeDir, '.gemini', 'antigravity', 'mcp'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'mcp'),
    path.join(homeDir, '.gemini', 'antigravity-ide', 'mcp'),
  ];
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

/**
 * Resolves a stable Node.js binary path so installed hooks/MCP configs do NOT break
 * after `brew upgrade node` or switching versions in nvm/volta/asdf/mise.
 */
export function resolveStableNodeBin(execPath = process.execPath): string {
  if (process.platform === 'win32') return execPath;

  // Homebrew Cellar versioned path (e.g. /opt/homebrew/Cellar/node/26.7.0/bin/node)
  const cellarMatch = /^(.+?)\/Cellar\/node(?:@[^/]+)?\/[^/]+\/bin\/node$/i.exec(execPath);
  if (cellarMatch) {
    const stableBrew = path.join(cellarMatch[1], 'bin', 'node');
    if (fs.existsSync(stableBrew)) return stableBrew;
  }

  // Volta / asdf / mise shims
  const home = os.homedir();
  const shimCandidates = [
    path.join(home, '.volta', 'bin', 'node'),
    path.join(home, '.local', 'share', 'mise', 'shims', 'node'),
    path.join(home, '.asdf', 'shims', 'node'),
  ];
  for (const shim of shimCandidates) {
    if (execPath.includes(path.dirname(path.dirname(shim))) && fs.existsSync(shim)) {
      return shim;
    }
  }

  // Fallback check: common stable symlinks if current execPath is version-pinned
  if (/[/\\](?:Cellar|\.nvm[/\\]versions|\.fnm[/\\]node-versions)[/\\]/i.test(execPath)) {
    for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return execPath;
}

/**
 * Safely parses a JSON object file without ever clobbering JSONC (comments/trailing commas)
 * or malformed user config files.
 */
export function safeReadJsonObject(
  filePath: string
): { ok: true; exists: boolean; data: Record<string, unknown> } | { ok: false; exists: true; error: string } {
  if (!fs.existsSync(filePath)) {
    return { ok: true, exists: false, data: {} };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8').trim();
  } catch (err) {
    return { ok: false, exists: true, error: err instanceof Error ? err.message : String(err) };
  }
  if (!raw) {
    return { ok: true, exists: true, data: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, exists: true, error: 'Root JSON value is not an object' };
    }
    return { ok: true, exists: true, data: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      exists: true,
      error: `Invalid JSON or JSONC comments (${err instanceof Error ? err.message : String(err)})`,
    };
  }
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
  const cleaned = p.replace(/[/\\]+$/, '');
  const base = path.basename(cleaned);
  return base || cleaned;
}
