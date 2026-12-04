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
  getCodexSessionsDir,
  projectNameFromPath,
  safeReadText,
  safeStat,
  walkFiles,
} from '../utils/paths.js';
import { parseCodexTomlMcpServers } from '../utils/mcp-config.js';
import { openReadOnlySqlite } from '../utils/sqlite.js';

export interface CodexStaticContribution {
  items: StaticConfigItem[];
  mcpServers: ConfiguredMcpServer[];
  skills: Array<{ agent: 'codex'; name: string; sourcePath: string; estimatedTokens: number }>;
}

/**
 * Parses Codex CLI rollout JSONL logs.
 * CRITICAL PITFALL HANDLED: Codex `token_count` events contain BOTH cumulative `total_token_usage`
 * and incremental `last_token_usage`. We ALWAYS prefer `last_token_usage` or take adjacent deltas
 * so cumulative totals are NEVER double-summed.
 */
export function parseCodexSessionContent(
  content: string,
  fallbackSessionId: string,
  sourceFile?: string
): NormalizedSession | null {
  const lines = content.split('\n');
  let sessionId = fallbackSessionId;
  let projectPath = 'unknown';
  let currentModel = 'gpt-5-codex';
  let latestUserPrompt: string | undefined;

  const pendingTools = new Map<string, { name: string; filePath?: string; command?: string }>();
  let turnToolCalls: ToolCallRecord[] = [];

  let prevTotal = { input: 0, cached: 0, output: 0, reasoning: 0 };
  const turns: NormalizedTurn[] = [];
  const totalUsage = emptyUsage();
  let totalCostUsd = 0;

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const ts =
      typeof obj.timestamp === 'string'
        ? Date.parse(obj.timestamp)
        : typeof obj.timestamp === 'number'
          ? obj.timestamp
          : 0;
    const type = obj.type;
    const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : obj) as Record<
      string,
      unknown
    >;

    if (type === 'session_meta') {
      if (typeof payload.id === 'string') sessionId = payload.id;
      if (typeof payload.cwd === 'string') projectPath = payload.cwd;
      if (typeof payload.model === 'string') currentModel = payload.model;
      continue;
    }

    if (type === 'turn_context') {
      if (typeof payload.cwd === 'string') projectPath = payload.cwd;
      if (typeof payload.model === 'string') currentModel = payload.model;
      continue;
    }

    if (type === 'response_item') {
      const pType = payload.type;
      if (pType === 'message' && payload.role === 'user') {
        const contentBlocks = payload.content;
        if (Array.isArray(contentBlocks)) {
          const text = contentBlocks
            .map((b: unknown) =>
              typeof b === 'string' ? b : String((b as Record<string, unknown>)?.text ?? '')
            )
            .join(' ')
            .trim();
          if (text) latestUserPrompt = text;
        }
      } else if (pType === 'function_call' && typeof payload.call_id === 'string') {
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        let args: Record<string, unknown> = {};
        if (typeof payload.arguments === 'string') {
          try {
            args = JSON.parse(payload.arguments);
          } catch {
            // ignore
          }
        }
        pendingTools.set(payload.call_id, {
          name,
          filePath: typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : undefined,
          command: typeof args.command === 'string' ? args.command : Array.isArray(args.cmd) ? args.cmd.join(' ') : undefined,
        });
      } else if (pType === 'function_call_output' && typeof payload.call_id === 'string') {
        const meta = pendingTools.get(payload.call_id);
        const output = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '');
        const toolName = meta?.name ?? 'shell';
        const mcpMatch = /^mcp__(.+?)__/i.exec(toolName);
        turnToolCalls.push({
          id: payload.call_id,
          name: toolName,
          mcpServer: mcpMatch ? mcpMatch[1] : undefined,
          filePath: meta?.filePath,
          command: meta?.command,
          resultChars: output.length,
          resultTokens: estimateTokens(output),
          isError: /exit code [1-9]|error:|traceback/i.test(output.slice(0, 240)),
          preview: output.slice(0, 120),
        });
      }
      continue;
    }

    if (type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info as Record<string, unknown> | undefined;
      if (!info || typeof info !== 'object') continue;

      const last = info.last_token_usage as Record<string, unknown> | undefined;
      const tot = info.total_token_usage as Record<string, unknown> | undefined;

      let dInput = 0;
      let dCached = 0;
      let dOutput = 0;
      let dReasoning = 0;

      if (tot && typeof tot === 'object') {
        const curIn = Number(tot.input_tokens || 0);
        const curCached = Number(tot.cached_input_tokens || 0);
        const curOut = Number(tot.output_tokens || 0);
        const curReason = Number(tot.reasoning_output_tokens || 0);

        // Skip duplicate/heartbeat token_count snapshots where cumulative totals did not advance!
        if (
          curIn === prevTotal.input &&
          curCached === prevTotal.cached &&
          curOut === prevTotal.output &&
          curReason === prevTotal.reasoning
        ) {
          continue;
        }

        const monotonic =
          curIn >= prevTotal.input && curCached >= prevTotal.cached && curOut >= prevTotal.output;

        if (monotonic) {
          const rawDeltaIn = Math.max(0, curIn - prevTotal.input);
          dCached = Math.max(0, curCached - prevTotal.cached);
          dInput = rawDeltaIn >= dCached ? rawDeltaIn - dCached : rawDeltaIn;
          dOutput = Math.max(0, curOut - prevTotal.output);
          dReasoning = Math.max(0, curReason - prevTotal.reasoning);
        } else if (last && typeof last === 'object') {
          const rawIn = Number(last.input_tokens || 0);
          dCached = Number(last.cached_input_tokens || 0);
          dInput = rawIn >= dCached ? rawIn - dCached : rawIn;
          dOutput = Number(last.output_tokens || 0);
          dReasoning = Number(last.reasoning_output_tokens || 0);
        }

        prevTotal = { input: curIn, cached: curCached, output: curOut, reasoning: curReason };
      } else if (last && typeof last === 'object') {
        const rawIn = Number(last.input_tokens || 0);
        dCached = Number(last.cached_input_tokens || 0);
        dInput = rawIn >= dCached ? rawIn - dCached : rawIn;
        dOutput = Number(last.output_tokens || 0);
        dReasoning = Number(last.reasoning_output_tokens || 0);
      } else {
        continue;
      }

      if (dInput === 0 && dCached === 0 && dOutput === 0) continue;

      const usage = emptyUsage();
      usage.inputTokens = dInput;
      usage.cacheReadTokens = dCached;
      usage.outputTokens = dOutput;
      // Avoid double counting if reasoning is already rolled into output_tokens
      if (dReasoning > dOutput) {
        usage.thinkingTokens = dReasoning - dOutput;
      }

      const costUsd = calculateUsageCost(usage, currentModel);
      addUsage(totalUsage, usage);
      totalCostUsd += costUsd;

      turns.push({
        index: turns.length,
        timestamp: ts,
        model: currentModel,
        userPrompt: latestUserPrompt,
        userPromptChars: latestUserPrompt?.length ?? 0,
        usage,
        costUsd,
        isEstimatedCost: false,
        toolCalls: turnToolCalls,
        contextWindowUsed: usage.inputTokens + usage.cacheReadTokens,
      });

      latestUserPrompt = undefined;
      turnToolCalls = [];
    }
  }

  if (turns.length === 0) return null;
  const validTs = turns.map((t) => t.timestamp).filter((t) => t > 0);
  return {
    id: sessionId,
    agent: 'codex',
    mode: 'forensic',
    projectPath,
    projectName: projectNameFromPath(projectPath),
    startedAt: validTs.length > 0 ? Math.min(...validTs) : 0,
    endedAt: validTs.length > 0 ? Math.max(...validTs) : 0,
    model: currentModel,
    turns,
    totalUsage,
    totalCostUsd,
    isEstimatedCost: false,
    sourceFile,
  };
}

export async function scanCodexSessions(
  homeDir: string,
  cutoffMs: number,
  projectFilter?: string
): Promise<NormalizedSession[]> {
  const dir = getCodexSessionsDir(homeDir);
  const sessions: NormalizedSession[] = [];
  const seenIds = new Set<string>();

  if (fs.existsSync(dir)) {
    const files = walkFiles(dir, (p) => p.endsWith('.jsonl'), 5, 2000);
    for (const file of files) {
      const st = safeStat(file);
      if (!st || st.mtimeMs < cutoffMs || st.size > 40_000_000) continue;

      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }

      const session = parseCodexSessionContent(text, path.basename(file, '.jsonl'), file);
      if (!session) continue;
      if (session.endedAt > 0 && session.endedAt < cutoffMs) continue;
      if (projectFilter && !session.projectPath.toLowerCase().includes(projectFilter.toLowerCase())) {
        continue;
      }

      seenIds.add(session.id);
      sessions.push(session);
    }
  }

  // Codex Desktop fallback: read threads from newest ~/.codex/state_*.sqlite when rollout JSONLs were pruned
  const codexRoot = path.join(homeDir, '.codex');
  let stateDbPath: string | undefined;
  if (fs.existsSync(codexRoot)) {
    try {
      const candidates = fs
        .readdirSync(codexRoot)
        .filter((f) => /^state_\d+\.sqlite$/i.test(f))
        .sort((a, b) => {
          const na = Number(/\d+/.exec(a)?.[0] ?? 0);
          const nb = Number(/\d+/.exec(b)?.[0] ?? 0);
          return nb - na;
        });
      if (candidates.length > 0) stateDbPath = path.join(codexRoot, candidates[0]);
    } catch {
      // ignore
    }
  }
  if (stateDbPath && fs.existsSync(stateDbPath)) {
    const db = await openReadOnlySqlite(stateDbPath);
    if (db) {
      try {
        const rows = db
          .prepare(
            'SELECT id, cwd, model, tokens_used, created_at_ms, updated_at_ms, first_user_message FROM threads WHERE updated_at_ms >= ? AND tokens_used > 0 ORDER BY updated_at_ms DESC LIMIT 200'
          )
          .all(cutoffMs);

        for (const r of rows) {
          const sid = String(r.id ?? '');
          if (!sid || seenIds.has(sid)) continue;
          const cwd = String(r.cwd ?? 'unknown');
          if (projectFilter && !cwd.toLowerCase().includes(projectFilter.toLowerCase())) continue;

          const model = String(r.model ?? 'gpt-5-codex');
          const totalTokens = Number(r.tokens_used || 0);
          if (totalTokens <= 0) continue;

          const usage = emptyUsage();
          usage.cacheReadTokens = Math.round(totalTokens * 0.78);
          usage.inputTokens = Math.round(totalTokens * 0.17);
          usage.outputTokens = Math.max(1, totalTokens - usage.cacheReadTokens - usage.inputTokens);

          const costUsd = calculateUsageCost(usage, model);
          const created = Number(r.created_at_ms || r.updated_at_ms || 0);
          const updated = Number(r.updated_at_ms || created);
          const prompt = typeof r.first_user_message === 'string' ? r.first_user_message : undefined;

          // Honest single summary turn (mode: 'lite') so totals/cost are accurate WITHOUT
          // fabricating fake multi-turn gaps that would trigger false Cache Miss or Elephant findings!
          sessions.push({
            id: sid,
            agent: 'codex',
            mode: 'lite',
            projectPath: cwd,
            projectName: projectNameFromPath(cwd),
            startedAt: created,
            endedAt: updated,
            model,
            turns: [
              {
                index: 0,
                timestamp: updated || created,
                model,
                userPrompt: prompt,
                userPromptChars: prompt?.length ?? 0,
                usage,
                costUsd,
                isEstimatedCost: true,
                toolCalls: [],
                contextWindowUsed: Math.min(200_000, usage.inputTokens + usage.cacheReadTokens),
              },
            ],
            totalUsage: usage,
            totalCostUsd: costUsd,
            isEstimatedCost: true,
            sourceFile: stateDbPath,
          });
        }
      } catch {
        // ignore query error on differing schema
      } finally {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  return sessions;
}

export function scanCodexStatic(homeDir: string, cwd: string): CodexStaticContribution {
  const items: StaticConfigItem[] = [];
  const mcpServers: CodexStaticContribution['mcpServers'] = [];
  const skills: CodexStaticContribution['skills'] = [];

  for (const [p, label] of [
    [path.join(homeDir, '.codex', 'AGENTS.md'), '~/.codex/AGENTS.md'],
    [path.join(cwd, 'AGENTS.md'), 'AGENTS.md'],
  ] as const) {
    const text = safeReadText(p);
    if (text !== null) {
      items.push({
        agent: 'codex',
        kind: 'rules',
        name: label,
        path: p,
        bytes: Buffer.byteLength(text, 'utf8'),
        estimatedTokens: estimateTokens(text),
        lines: text.split('\n').length,
      });
    }
  }

  const configTomlPath = path.join(homeDir, '.codex', 'config.toml');
  const toml = safeReadText(configTomlPath);
  if (toml) {
    const parsedServers = parseCodexTomlMcpServers(toml);
    const seenMcp = new Set<string>();
    const resolvedToml = path.resolve(configTomlPath);
    const activeNames: string[] = [];

    for (const s of parsedServers) {
      if (s.disabled) continue;
      const dedupKey = `codex\0${s.name}\0${resolvedToml}`;
      if (seenMcp.has(dedupKey)) continue;
      seenMcp.add(dedupKey);
      activeNames.push(s.name);
      mcpServers.push({
        agent: 'codex',
        name: s.name,
        sourcePath: configTomlPath,
        estimatedSchemaTokens: estimateMcpSchemaTokens(s.name),
        configFormat: 'toml',
        configKeyPath: `mcp_servers.${s.name}`,
        command: s.command,
        args: s.args,
        env: s.env,
        url: s.url,
        disabled: false,
        rawTomlBlock: s.rawTomlBlock,
        measurementSource: 'heuristic',
      });
    }

    if (activeNames.length > 0) {
      items.push({
        agent: 'codex',
        kind: 'mcp',
        name: '~/.codex/config.toml',
        path: configTomlPath,
        bytes: Buffer.byteLength(toml, 'utf8'),
        estimatedTokens: activeNames.reduce((acc, n) => acc + estimateMcpSchemaTokens(n), 0),
        serverCount: activeNames.length,
        mcpServers: activeNames,
      });
    }
  }

  const skillsRoot = path.join(homeDir, '.codex', 'skills');
  const skillFiles = walkFiles(skillsRoot, (p) => path.basename(p) === 'SKILL.md', 3, 200);
  for (const sf of skillFiles) {
    const text = safeReadText(sf);
    if (!text) continue;
    const skillName = path.basename(path.dirname(sf));
    const tokens = estimateTokens(text);
    skills.push({ agent: 'codex', name: skillName, sourcePath: sf, estimatedTokens: tokens });
    items.push({
      agent: 'codex',
      kind: 'skill',
      name: `skill:${skillName}`,
      path: sf,
      bytes: Buffer.byteLength(text, 'utf8'),
      estimatedTokens: tokens,
      lines: text.split('\n').length,
    });
  }

  return { items, mcpServers, skills };
}
