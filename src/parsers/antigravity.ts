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
  getAntigravityBrainDirs,
  getAntigravityConfigDir,
  safeReadText,
  safeStat,
  walkFiles,
} from '../utils/paths.js';
import { parseJsonMcpServerEntry, parseJsonObjectLenient } from '../utils/mcp-config.js';

export interface AntigravityStaticContribution {
  items: StaticConfigItem[];
  mcpServers: ConfiguredMcpServer[];
  skills: Array<{ agent: 'antigravity'; name: string; sourcePath: string; estimatedTokens: number }>;
}

/**
 * Antigravity transcripts sometimes store string tool arguments JSON-stringified a second time
 * (e.g. `args.Path === '"/Users/alice/repo/file.ts"'`). Unwrap cleanly when valid JSON string.
 */
function unwrapPossiblyJsonString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
    } catch {
      // Keep original if not valid JSON
    }
  }
  return trimmed;
}

/**
 * Parses Google Antigravity transcript.jsonl files located at:
 *   ~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
 *
 * Verified schema:
 * - USER_INPUT: { type: "USER_INPUT", content: "...", created_at: ISO }
 * - PLANNER_RESPONSE: { input_tokens (non-cached), cache_read_tokens, output_tokens, tool_calls: [{ name, args }], created_at }
 * - GENERIC: { content: "...", created_at } (captures subsequent tool response sizes)
 */
export function parseAntigravityTranscriptContent(
  content: string,
  conversationId: string,
  sourceFile?: string
): NormalizedSession | null {
  const lines = content.split('\n');
  const turns: NormalizedTurn[] = [];
  const totalUsage = emptyUsage();
  let totalCostUsd = 0;
  let lastUserPrompt: string | undefined;
  let projectName = `agy:${conversationId.slice(0, 8)}`;

  const parsedLines: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    try {
      parsedLines.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue;
    }
  }

  for (let i = 0; i < parsedLines.length; i++) {
    const obj = parsedLines[i];
    const type = String(obj.type ?? '');
    const ts =
      typeof obj.created_at === 'string'
        ? Date.parse(obj.created_at)
        : typeof obj.created_at === 'number'
          ? obj.created_at
          : 0;

    if (type === 'USER_INPUT' && typeof obj.content === 'string') {
      const cleaned = obj.content
        .replace(/<\/?USER_REQUEST>/gi, '')
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
        .trim();
      if (cleaned) lastUserPrompt = cleaned;
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const nonCachedIn = Number(obj.input_tokens || 0);
      const cacheRead = Number(obj.cache_read_tokens || 0);
      const output = Number(obj.output_tokens || 0);
      if (nonCachedIn === 0 && cacheRead === 0 && output === 0) continue;

      const model =
        typeof obj.model === 'string'
          ? obj.model
          : typeof obj.model_name === 'string'
            ? obj.model_name
            : 'gemini-3-pro';

      const usage = emptyUsage();
      usage.inputTokens = nonCachedIn;
      usage.cacheReadTokens = cacheRead;
      usage.outputTokens = output;

      // Pair tool_calls with immediately following GENERIC tool outputs
      const rawCalls = Array.isArray(obj.tool_calls) ? (obj.tool_calls as Array<Record<string, unknown>>) : [];
      const toolCalls: ToolCallRecord[] = [];

      // Collect following GENERIC steps until the next PLANNER_RESPONSE or USER_INPUT
      const followingGenerics: Array<Record<string, unknown>> = [];
      for (let j = i + 1; j < parsedLines.length; j++) {
        const nt = String(parsedLines[j].type ?? '');
        if (nt === 'PLANNER_RESPONSE' || nt === 'USER_INPUT') break;
        if (nt === 'GENERIC') followingGenerics.push(parsedLines[j]);
      }

      for (let k = 0; k < rawCalls.length; k++) {
        const tc = rawCalls[k];
        const name = String(tc.name ?? 'tool');
        const args = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>;
        const gen = followingGenerics[k];
        const resultText = typeof gen?.content === 'string' ? gen.content : '';

        const filePath =
          unwrapPossiblyJsonString(args.Path) ??
          unwrapPossiblyJsonString(args.file_path) ??
          unwrapPossiblyJsonString(args.path);
        const command =
          unwrapPossiblyJsonString(args.CommandLine) ??
          unwrapPossiblyJsonString(args.command);

        if (filePath && projectName.startsWith('agy:')) {
          const normalized = filePath.replace(/^"+|"+$/g, '').replace(/\\/g, '/');
          const parts = normalized.split('/').filter(Boolean);
          // Skip home/system prefixes (/Users/<user>/..., /home/<user>/..., C:/Users/<user>/...)
          const skipRoots = new Set(['users', 'home', 'var', 'tmp', 'private', 'etc', 'opt']);
          let idx = 0;
          if (/^[a-z]:$/i.test(parts[0] ?? '')) idx = 1;
          if (skipRoots.has((parts[idx] ?? '').toLowerCase())) idx += 2;
          const candidate = parts[idx]?.replace(/^"+|"+$/g, '').trim();
          if (
            candidate &&
            !candidate.startsWith('.') &&
            candidate.toLowerCase() !== 'library' &&
            /[a-zA-Z0-9\u4e00-\u9fff]/.test(candidate)
          ) {
            projectName = candidate;
          }
        }

        let mcpServer: string | undefined;
        if (name === 'call_mcp_tool') {
          const srv = args.ServerName ?? args.serverName ?? args.server_name;
          if (typeof srv === 'string' && srv.trim()) mcpServer = srv.trim();
        } else {
          const mcpMatch = /^mcp__(.+?)__/i.exec(name);
          if (mcpMatch) mcpServer = mcpMatch[1];
        }
        const startLine = typeof args.StartLine === 'number' ? args.StartLine : undefined;
        const endLine = typeof args.EndLine === 'number' ? args.EndLine : undefined;
        const lineRange =
          startLine !== undefined || endLine !== undefined
            ? `${startLine ?? 1}-${endLine ?? 'end'}`
            : undefined;
        const skillMatch = filePath ? /[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/i.exec(filePath) : null;
        toolCalls.push({
          id: `agy-${i}-${k}`,
          name,
          mcpServer,
          skillName: skillMatch ? skillMatch[1] : undefined,
          filePath,
          lineRange,
          command,
          resultChars: resultText.length,
          resultTokens: estimateTokens(resultText),
          isError: gen?.status === 'ERROR' || /Command exited with code [1-9]/i.test(resultText.slice(0, 200)),
          preview: resultText.slice(0, 120),
        });
      }

      const costUsd = calculateUsageCost(usage, model);
      addUsage(totalUsage, usage);
      totalCostUsd += costUsd;

      turns.push({
        index: turns.length,
        timestamp: ts,
        model,
        userPrompt: lastUserPrompt,
        userPromptChars: lastUserPrompt?.length ?? 0,
        usage,
        costUsd,
        isEstimatedCost: true, // Antigravity uses plan/API-equivalent pricing
        toolCalls,
        contextWindowUsed: usage.inputTokens + usage.cacheReadTokens,
      });
      lastUserPrompt = undefined;
    }
  }

  if (turns.length === 0) return null;
  const validTs = turns.map((t) => t.timestamp).filter((t) => t > 0);
  return {
    id: conversationId,
    agent: 'antigravity',
    mode: 'forensic',
    projectPath: projectName,
    projectName,
    startedAt: validTs.length > 0 ? Math.min(...validTs) : 0,
    endedAt: validTs.length > 0 ? Math.max(...validTs) : 0,
    model: turns[turns.length - 1]?.model ?? 'gemini-3-pro',
    turns,
    totalUsage,
    totalCostUsd,
    isEstimatedCost: true,
    sourceFile,
  };
}

export function scanAntigravitySessions(
  homeDir: string,
  cutoffMs: number,
  projectFilter?: string
): NormalizedSession[] {
  const sessions: NormalizedSession[] = [];
  const seenIds = new Set<string>();

  for (const brainDir of getAntigravityBrainDirs(homeDir)) {
    if (!fs.existsSync(brainDir)) continue;

    let convDirs: fs.Dirent[];
    try {
      convDirs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const d of convDirs) {
      if (!d.isDirectory() || seenIds.has(d.name)) continue;
      const transcriptPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      const st = safeStat(transcriptPath);
      if (!st || st.mtimeMs < cutoffMs || st.size > 40_000_000) continue;

      let text: string;
      try {
        text = fs.readFileSync(transcriptPath, 'utf8');
      } catch {
        continue;
      }

      const session = parseAntigravityTranscriptContent(text, d.name, transcriptPath);
      if (!session) continue;
      if (session.endedAt > 0 && session.endedAt < cutoffMs) continue;
      if (projectFilter && !session.projectPath.toLowerCase().includes(projectFilter.toLowerCase())) {
        continue;
      }
      seenIds.add(d.name);
      sessions.push(session);
    }
  }

  return sessions;
}

export function scanAntigravityStatic(homeDir: string, cwd: string): AntigravityStaticContribution {
  const items: StaticConfigItem[] = [];
  const mcpServers: AntigravityStaticContribution['mcpServers'] = [];
  const skills: AntigravityStaticContribution['skills'] = [];
  const seenMcp = new Set<string>();
  const cfgDir = getAntigravityConfigDir(homeDir);

  // 1. ~/.gemini/config/mcp_config.json
  const mcpPath = path.join(cfgDir, 'mcp_config.json');
  const mcpText = safeReadText(mcpPath);
  if (mcpText && mcpText.trim()) {
    const json = parseJsonObjectLenient(mcpText);
    const servers = json?.mcpServers;
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      const resolvedPath = path.resolve(mcpPath);
      const activeNames: string[] = [];
      for (const [name, rawVal] of Object.entries(servers as Record<string, unknown>)) {
        const parsed = parseJsonMcpServerEntry(rawVal);
        if (parsed.disabled) continue;
        const dedupKey = `antigravity\0${name}\0${resolvedPath}`;
        if (seenMcp.has(dedupKey)) continue;
        seenMcp.add(dedupKey);
        activeNames.push(name);
        mcpServers.push({
          agent: 'antigravity',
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
          agent: 'antigravity',
          kind: 'mcp',
          name: '~/.gemini/config/mcp_config.json',
          path: mcpPath,
          bytes: Buffer.byteLength(mcpText, 'utf8'),
          estimatedTokens: activeNames.reduce((s, n) => s + estimateMcpSchemaTokens(n), 0),
          serverCount: activeNames.length,
          mcpServers: activeNames,
        });
      }
    }
  }

  // 2. ~/.gemini/config/rules/*.md & .agents/rules/*.md
  for (const rulesDir of [path.join(cfgDir, 'rules'), path.join(cwd, '.agents', 'rules')]) {
    const ruleFiles = walkFiles(rulesDir, (p) => p.endsWith('.md'), 2, 100);
    for (const rf of ruleFiles) {
      const text = safeReadText(rf);
      if (!text) continue;
      items.push({
        agent: 'antigravity',
        kind: 'rules',
        name: `rule:${path.basename(rf)}`,
        path: rf,
        bytes: Buffer.byteLength(text, 'utf8'),
        estimatedTokens: estimateTokens(text),
        lines: text.split('\n').length,
      });
    }
  }

  // 3. ~/.gemini/config/skills/*/SKILL.md & .agents/skills/*/SKILL.md
  for (const skillsRoot of [path.join(cfgDir, 'skills'), path.join(cwd, '.agents', 'skills')]) {
    const skillFiles = walkFiles(skillsRoot, (p) => path.basename(p) === 'SKILL.md', 3, 200);
    for (const sf of skillFiles) {
      const text = safeReadText(sf);
      if (!text) continue;
      const skillName = path.basename(path.dirname(sf));
      const tokens = estimateTokens(text);
      skills.push({ agent: 'antigravity', name: skillName, sourcePath: sf, estimatedTokens: tokens });
      items.push({
        agent: 'antigravity',
        kind: 'skill',
        name: `skill:${skillName}`,
        path: sf,
        bytes: Buffer.byteLength(text, 'utf8'),
        estimatedTokens: tokens,
        lines: text.split('\n').length,
      });
    }
  }

  return { items, mcpServers, skills };
}
