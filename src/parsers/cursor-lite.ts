import fs from 'node:fs';
import path from 'node:path';
import type { ConfiguredMcpServer, CursorDiskHealth, StaticConfigItem } from '../types.js';
import { estimateMcpSchemaTokens, estimateTokens } from '../utils/tokens.js';
import {
  getCursorStateDbCandidates,
  safeReadText,
  safeStat,
  walkFiles,
} from '../utils/paths.js';
import { parseJsonMcpServerEntry, parseJsonObjectLenient } from '../utils/mcp-config.js';
import { openReadOnlySqlite } from '../utils/sqlite.js';

export interface CursorLiteContribution {
  items: StaticConfigItem[];
  mcpServers: ConfiguredMcpServer[];
  diskHealth?: CursorDiskHealth;
}

/**
 * Honest Cursor Lite Mode:
 * - Zero cloud cookie scraping, zero network requests.
 * - Audits `.cursor/rules/*.mdc`, `.cursorrules`, `.cursorignore`, `~/.cursor/mcp.json`,
 *   and checks `state.vscdb` disk obesity (commonly swells to 5-30 GB on heavy setups).
 */
export async function scanCursorLite(homeDir: string, cwd: string): Promise<CursorLiteContribution> {
  const items: StaticConfigItem[] = [];
  const mcpServers: CursorLiteContribution['mcpServers'] = [];
  const seenMcp = new Set<string>();
  let rulesTokens = 0;

  // 1. Scan .cursorrules & .cursor/rules/*.mdc
  const legacyRules = path.join(cwd, '.cursorrules');
  const legacyText = safeReadText(legacyRules);
  if (legacyText !== null) {
    const tok = estimateTokens(legacyText);
    rulesTokens += tok;
    items.push({
      agent: 'cursor',
      kind: 'rules',
      name: '.cursorrules',
      path: legacyRules,
      bytes: Buffer.byteLength(legacyText, 'utf8'),
      estimatedTokens: tok,
      lines: legacyText.split('\n').length,
    });
  }

  const rulesDir = path.join(cwd, '.cursor', 'rules');
  const ruleFiles = walkFiles(rulesDir, (p) => p.endsWith('.mdc') || p.endsWith('.md'), 2, 100);
  for (const rf of ruleFiles) {
    const text = safeReadText(rf);
    if (!text) continue;
    const tok = estimateTokens(text);
    rulesTokens += tok;
    items.push({
      agent: 'cursor',
      kind: 'rules',
      name: `.cursor/rules/${path.basename(rf)}`,
      path: rf,
      bytes: Buffer.byteLength(text, 'utf8'),
      estimatedTokens: tok,
      lines: text.split('\n').length,
    });
  }

  // 2. Scan MCP configs
  const seenFiles = new Set<string>();
  for (const mcpPath of [
    path.join(homeDir, '.cursor', 'mcp.json'),
    path.join(cwd, '.cursor', 'mcp.json'),
  ]) {
    const resolved = path.resolve(mcpPath);
    if (seenFiles.has(resolved)) continue;
    const text = safeReadText(mcpPath);
    if (!text) continue;
    seenFiles.add(resolved);

    const json = parseJsonObjectLenient(text);
    const servers = json?.mcpServers;
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      const activeNames: string[] = [];
      for (const [name, rawVal] of Object.entries(servers as Record<string, unknown>)) {
        const parsed = parseJsonMcpServerEntry(rawVal);
        if (parsed.disabled) continue;
        const dedupKey = `cursor\0${name}\0${resolved}`;
        if (seenMcp.has(dedupKey)) continue;
        seenMcp.add(dedupKey);
        activeNames.push(name);
        mcpServers.push({
          agent: 'cursor',
          name,
          sourcePath: mcpPath,
          estimatedSchemaTokens: estimateMcpSchemaTokens(name),
          configFormat: 'json',
          configKeyPath: 'mcpServers',
          command: parsed.command,
          args: parsed.args,
          env: parsed.env,
          url: parsed.url,
          disabled: false,
          rawEntry: parsed.rawEntry,
          measurementSource: 'heuristic',
        });
      }
      if (activeNames.length > 0) {
        items.push({
          agent: 'cursor',
          kind: 'mcp',
          name: mcpPath.startsWith(homeDir) ? '~/.cursor/mcp.json' : '.cursor/mcp.json',
          path: mcpPath,
          bytes: Buffer.byteLength(text, 'utf8'),
          estimatedTokens: activeNames.reduce((acc, n) => acc + estimateMcpSchemaTokens(n), 0),
          serverCount: activeNames.length,
          mcpServers: activeNames,
        });
      }
    }
  }

  // 3. Check state.vscdb disk bloat (strictly read-only stat + optional count)
  let diskHealth: CursorDiskHealth | undefined;
  const dbPath = getCursorStateDbCandidates(homeDir).find((p) => fs.existsSync(p));
  if (dbPath) {
    const st = safeStat(dbPath);
    if (st) {
      let estimatedSessions = 0;
      const db = await openReadOnlySqlite(dbPath);
      if (db) {
        try {
          const row = db
            .prepare("SELECT COUNT(*) as cnt FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
            .get();
          estimatedSessions = Number(row?.cnt ?? 0);
        } catch {
          estimatedSessions = Math.max(1, Math.round(st.size / (4 * 1024 * 1024)));
        } finally {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      } else {
        estimatedSessions = Math.max(1, Math.round(st.size / (4 * 1024 * 1024)));
      }

      const mb = st.size / (1024 * 1024);
      diskHealth = {
        dbPath,
        sizeBytes: st.size,
        status: mb >= 2048 ? 'critical' : mb >= 512 ? 'bloated' : 'healthy',
        estimatedSessions,
        rulesTokens,
        mcpCount: mcpServers.length,
      };
    }
  }

  return { items, mcpServers, diskHealth };
}
