import fs from 'node:fs';
import path from 'node:path';
import type {
  ConfiguredMcpServer,
  NormalizedSession,
  NormalizedTurn,
  StaticConfigItem,
  ToolCallRecord,
} from '../types.js';
import { addUsage, calculateUsageCost, emptyUsage } from '../pricing.js';
import { estimateMcpSchemaTokens, estimateTokens } from '../utils/tokens.js';
import {
  getOpenCodeDbCandidates,
  projectNameFromPath,
  safeReadText,
} from '../utils/paths.js';
import { parseJsonMcpServerEntry, parseJsonObjectLenient } from '../utils/mcp-config.js';
import { openReadOnlySqlite } from '../utils/sqlite.js';

export interface OpenCodeStaticContribution {
  items: StaticConfigItem[];
  mcpServers: ConfiguredMcpServer[];
}

/**
 * Pure helper to normalize OpenCode message + part rows (used by SQLite reader and unit tests).
 * CRITICAL PITFALL HANDLED: In OpenCode, `tokens.input` ALREADY includes `cache.read`!
 * We subtract `cacheRead` from `rawInput` so input tokens are NEVER double-counted.
 */
export function buildOpenCodeSession(
  sessionId: string,
  projectPath: string,
  messages: Array<{ id: string; role?: string; createdAt?: number; data: Record<string, unknown> }>,
  partsByMessageId: Map<string, Array<Record<string, unknown>>>,
  sourceFile?: string
): NormalizedSession | null {
  const turns: NormalizedTurn[] = [];
  const totalUsage = emptyUsage();
  let totalCostUsd = 0;
  let lastUserPrompt: string | undefined;

  for (const msg of messages) {
    const data = msg.data;
    const role = String(msg.role ?? data.role ?? '').toLowerCase();
    const parts = partsByMessageId.get(msg.id) ?? [];

    if (role === 'user') {
      const text = parts
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => String(p.text))
        .join(' ')
        .trim();
      if (text) lastUserPrompt = text;
      continue;
    }

    if (role !== 'assistant') continue;
    const tok = data.tokens as Record<string, unknown> | undefined;
    if (!tok || typeof tok !== 'object') continue;

    const model = String(data.modelID ?? data.model ?? 'claude-sonnet-4-5');
    const cache = (tok.cache && typeof tok.cache === 'object' ? tok.cache : {}) as Record<string, unknown>;
    const rawInput = Number(tok.input || 0);
    const cacheRead = Number(cache.read || 0);
    const cacheWrite = Number(cache.write || 0);

    const usage = emptyUsage();
    // OpenCode `tokens.input` already includes cache.read — subtract to prevent double billing!
    usage.inputTokens = Math.max(0, rawInput - cacheRead);
    usage.cacheReadTokens = Math.max(0, cacheRead);
    usage.cacheWrite5mTokens = Math.max(0, cacheWrite);
    usage.outputTokens = Number(tok.output || 0);
    usage.thinkingTokens = Number(tok.reasoning || 0);

    const toolCalls: ToolCallRecord[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.type !== 'tool') continue;
      const name = String(p.tool ?? p.name ?? 'tool');
      const state = (p.state && typeof p.state === 'object' ? p.state : {}) as Record<string, unknown>;
      const inputObj = (state.input && typeof state.input === 'object' ? state.input : {}) as Record<string, unknown>;
      const output = typeof state.output === 'string' ? state.output : JSON.stringify(state.output ?? '');
      const mcpMatch = /^mcp__(.+?)__/i.exec(name);
      const offset = typeof inputObj.offset === 'number' ? inputObj.offset : undefined;
      const limit = typeof inputObj.limit === 'number' ? inputObj.limit : undefined;
      const lineRange = offset !== undefined || limit !== undefined ? `${offset ?? 1}:${limit ?? 'end'}` : undefined;

      toolCalls.push({
        id: String(p.callID ?? `oc-${i}`),
        name,
        mcpServer: mcpMatch ? mcpMatch[1] : undefined,
        filePath: typeof inputObj.filePath === 'string' ? inputObj.filePath : typeof inputObj.path === 'string' ? inputObj.path : undefined,
        lineRange,
        command: typeof inputObj.command === 'string' ? inputObj.command : undefined,
        resultChars: output.length,
        resultTokens: estimateTokens(output),
        isError: state.status === 'error',
        preview: output.slice(0, 120),
      });
    }

    const reportedCost = typeof data.cost === 'number' && data.cost > 0 ? data.cost : null;
    const costUsd = reportedCost ?? calculateUsageCost(usage, model);

    addUsage(totalUsage, usage);
    totalCostUsd += costUsd;

    const ts = msg.createdAt ?? Number((data.time as Record<string, unknown> | undefined)?.created ?? 0);
    turns.push({
      index: turns.length,
      timestamp: ts,
      model,
      userPrompt: lastUserPrompt,
      userPromptChars: lastUserPrompt?.length ?? 0,
      usage,
      costUsd,
      isEstimatedCost: false,
      toolCalls,
      contextWindowUsed: usage.inputTokens + usage.cacheReadTokens + usage.cacheWrite5mTokens,
    });
    lastUserPrompt = undefined;
  }

  if (turns.length === 0) return null;
  const validTs = turns.map((t) => t.timestamp).filter((t) => t > 0);
  return {
    id: sessionId,
    agent: 'opencode',
    mode: 'forensic',
    projectPath,
    projectName: projectNameFromPath(projectPath),
    startedAt: validTs.length > 0 ? Math.min(...validTs) : 0,
    endedAt: validTs.length > 0 ? Math.max(...validTs) : 0,
    model: turns[turns.length - 1]?.model ?? 'unknown',
    turns,
    totalUsage,
    totalCostUsd,
    isEstimatedCost: false,
    sourceFile,
  };
}

export async function scanOpenCodeSessions(
  homeDir: string,
  cutoffMs: number,
  projectFilter?: string
): Promise<NormalizedSession[]> {
  const dbPath = getOpenCodeDbCandidates(homeDir).find((p) => fs.existsSync(p));
  if (!dbPath) return [];

  const db = await openReadOnlySqlite(dbPath);
  if (!db) return [];
  try {
    const sessionRows = db
      .prepare('SELECT id, directory, time_updated FROM session WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT 300')
      .all(cutoffMs);

    const sessions: NormalizedSession[] = [];
    for (const sRow of sessionRows) {
      const sid = String(sRow.id ?? '');
      const dir = String(sRow.directory ?? 'unknown');
      if (projectFilter && !dir.toLowerCase().includes(projectFilter.toLowerCase())) continue;

      const msgRows = db
        .prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC')
        .all(sid);
      const partRows = db
        .prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC')
        .all(sid);

      const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
      for (const pr of partRows) {
        const mid = String(pr.message_id ?? '');
        try {
          const parsed = JSON.parse(String(pr.data ?? '{}')) as Record<string, unknown>;
          const arr = partsByMsg.get(mid) ?? [];
          arr.push(parsed);
          partsByMsg.set(mid, arr);
        } catch {
          // ignore
        }
      }

      const parsedMsgs: Array<{ id: string; createdAt?: number; data: Record<string, unknown> }> = [];
      for (const mr of msgRows) {
        try {
          parsedMsgs.push({
            id: String(mr.id ?? ''),
            createdAt: Number(mr.time_created ?? 0),
            data: JSON.parse(String(mr.data ?? '{}')) as Record<string, unknown>,
          });
        } catch {
          // ignore
        }
      }

      const session = buildOpenCodeSession(sid, dir, parsedMsgs, partsByMsg, dbPath);
      if (session) sessions.push(session);
    }

    return sessions;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function scanOpenCodeStatic(homeDir: string, cwd?: string): OpenCodeStaticContribution {
  const items: StaticConfigItem[] = [];
  const mcpServers: OpenCodeStaticContribution['mcpServers'] = [];
  const seenMcp = new Set<string>();
  const seenFiles = new Set<string>();

  const candidates: Array<{ filePath: string; label: string }> = [
    { filePath: path.join(homeDir, '.config', 'opencode', 'opencode.json'), label: '~/.config/opencode/opencode.json' },
  ];
  if (cwd) {
    candidates.push({ filePath: path.join(cwd, 'opencode.json'), label: 'opencode.json' });
  }

  for (const { filePath, label } of candidates) {
    const resolved = path.resolve(filePath);
    if (seenFiles.has(resolved)) continue;
    const text = safeReadText(filePath);
    if (!text) continue;
    seenFiles.add(resolved);

    const json = parseJsonObjectLenient(text);
    const mcp = json?.mcp;
    if (mcp && typeof mcp === 'object' && !Array.isArray(mcp)) {
      const activeNames: string[] = [];
      for (const [name, rawVal] of Object.entries(mcp as Record<string, unknown>)) {
        const parsed = parseJsonMcpServerEntry(rawVal);
        if (parsed.disabled) continue;
        const dedupKey = `opencode\0${name}\0${resolved}`;
        if (seenMcp.has(dedupKey)) continue;
        seenMcp.add(dedupKey);
        activeNames.push(name);
        mcpServers.push({
          agent: 'opencode',
          name,
          sourcePath: filePath,
          estimatedSchemaTokens: estimateMcpSchemaTokens(name),
          configFormat: 'json',
          configKeyPath: 'mcp',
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
          agent: 'opencode',
          kind: 'mcp',
          name: label,
          path: filePath,
          bytes: Buffer.byteLength(text, 'utf8'),
          estimatedTokens: activeNames.reduce((acc, n) => acc + estimateMcpSchemaTokens(n), 0),
          serverCount: activeNames.length,
          mcpServers: activeNames,
        });
      }
    }
  }

  return { items, mcpServers };
}
