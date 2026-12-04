import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, NormalizedSession, ScanOptions, StaticAuditSnapshot } from '../types.js';
import { scanClaudeSessions, scanClaudeStatic } from './claude-code.js';
import { scanAntigravitySessions, scanAntigravityStatic } from './antigravity.js';
import { scanGeminiSessions, scanGeminiStatic } from './gemini-cli.js';
import { scanCodexSessions, scanCodexStatic } from './codex.js';
import { scanOpenCodeSessions, scanOpenCodeStatic } from './opencode.js';
import { scanCursorLite } from './cursor-lite.js';
import { enrichStaticAuditWithMcpMeasurements } from '../auditors/mcp-probe.js';
import { getCursorStateDbCandidates, getOpenCodeDbCandidates } from '../utils/paths.js';
import { getSqliteEngineStatus } from '../utils/sqlite.js';

export interface ScanBundle {
  sessions: NormalizedSession[];
  staticAudit: StaticAuditSnapshot;
  scannedAgents: AgentId[];
  warnings: string[];
}

export async function scanAllAgents(options: ScanOptions): Promise<ScanBundle> {
  const cutoffMs = Date.now() - options.days * 24 * 60 * 60 * 1000;
  const sessions: NormalizedSession[] = [];
  const warnings: string[] = [];
  const staticAudit: StaticAuditSnapshot = {
    items: [],
    configuredMcpServers: [],
    configuredSkills: [],
    secretLeaks: [],
    totalStaticTokens: 0,
  };

  const wanted = new Set<AgentId>(options.agents);

  if (wanted.has('claude')) {
    sessions.push(...scanClaudeSessions(options.homeDir, cutoffMs, options.projectPath));
    const st = scanClaudeStatic(options.homeDir, options.cwd);
    staticAudit.items.push(...st.items);
    staticAudit.configuredMcpServers.push(...st.mcpServers);
    staticAudit.configuredSkills.push(...st.skills);
    staticAudit.secretLeaks.push(...st.secretLeaks);
  }

  if (wanted.has('antigravity')) {
    sessions.push(...scanAntigravitySessions(options.homeDir, cutoffMs, options.projectPath));
    const st = scanAntigravityStatic(options.homeDir, options.cwd);
    staticAudit.items.push(...st.items);
    staticAudit.configuredMcpServers.push(...st.mcpServers);
    staticAudit.configuredSkills.push(...st.skills);
  }

  if (wanted.has('gemini')) {
    sessions.push(...scanGeminiSessions(options.homeDir, cutoffMs, options.projectPath));
    const st = scanGeminiStatic(options.homeDir, options.cwd);
    staticAudit.items.push(...st.items);
    staticAudit.configuredMcpServers.push(...st.mcpServers);
    staticAudit.configuredSkills.push(...st.skills);
  }

  if (wanted.has('codex')) {
    sessions.push(...(await scanCodexSessions(options.homeDir, cutoffMs, options.projectPath)));
    const st = scanCodexStatic(options.homeDir, options.cwd);
    staticAudit.items.push(...st.items);
    staticAudit.configuredMcpServers.push(...st.mcpServers);
    staticAudit.configuredSkills.push(...st.skills);
  }

  if (wanted.has('opencode')) {
    sessions.push(...(await scanOpenCodeSessions(options.homeDir, cutoffMs, options.projectPath)));
    const st = scanOpenCodeStatic(options.homeDir, options.cwd);
    staticAudit.items.push(...st.items);
    staticAudit.configuredMcpServers.push(...st.mcpServers);
  }

  if (wanted.has('cursor')) {
    const cur = await scanCursorLite(options.homeDir, options.cwd);
    staticAudit.items.push(...cur.items);
    staticAudit.configuredMcpServers.push(...cur.mcpServers);
    staticAudit.cursorDisk = cur.diskHealth;
  }

  // Deduplicate configuredMcpServers by (agent, name, resolved sourcePath)
  const seenMcpKeys = new Set<string>();
  staticAudit.configuredMcpServers = staticAudit.configuredMcpServers.filter((srv) => {
    if (srv.disabled) return false;
    const key = `${srv.agent}\0${srv.name}\0${path.resolve(srv.sourcePath)}`;
    if (seenMcpKeys.has(key)) return false;
    seenMcpKeys.add(key);
    return true;
  });

  // Two-tier zero-side-effect MCP schema measurement (L1 disk/24h cache always on; L2 stdio probe opt-in via --probe-mcp)
  if (!options.demo && staticAudit.configuredMcpServers.length > 0) {
    await enrichStaticAuditWithMcpMeasurements(staticAudit, {
      homeDir: options.homeDir,
      enableStdioProbe: options.probeMcp === true,
    });
  }

  // Warn clearly if a local SQLite DB exists (OpenCode/Codex/Cursor) on Node <22.5 without sqlite3 CLI
  const codexDir = path.join(options.homeDir, '.codex');
  const hasCodexSqlite =
    wanted.has('codex') &&
    fs.existsSync(codexDir) &&
    (() => {
      try {
        return fs.readdirSync(codexDir).some((f) => /^state_\d+\.sqlite$/i.test(f));
      } catch {
        return false;
      }
    })();
  const hasSqliteDb =
    (wanted.has('opencode') && getOpenCodeDbCandidates(options.homeDir).some((p) => fs.existsSync(p))) ||
    (wanted.has('cursor') && getCursorStateDbCandidates(options.homeDir).some((p) => fs.existsSync(p))) ||
    hasCodexSqlite;
  if (hasSqliteDb && (await getSqliteEngineStatus()) === 'unavailable') {
    warnings.push(
      'Local SQLite database detected (OpenCode/Codex/Cursor), but neither Node >=22.5 (node:sqlite) nor `sqlite3` CLI is available; SQLite history was skipped.'
    );
  }

  staticAudit.totalStaticTokens = staticAudit.items.reduce((sum, item) => sum + item.estimatedTokens, 0);

  return {
    sessions,
    staticAudit,
    scannedAgents: [...wanted],
    warnings,
  };
}
