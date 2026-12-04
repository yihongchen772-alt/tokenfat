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
  getGeminiTmpDir,
  projectNameFromPath,
  safeReadText,
  safeStat,
  walkFiles,
} from '../utils/paths.js';
import { parseJsonMcpServerEntry, parseJsonObjectLenient } from '../utils/mcp-config.js';

export interface GeminiStaticContribution {
  items: StaticConfigItem[];
  mcpServers: ConfiguredMcpServer[];
  skills: Array<{ agent: 'gemini'; name: string; sourcePath: string; estimatedTokens: number }>;
}

function extractGeminiToolCalls(rawToolCalls: unknown): ToolCallRecord[] {
  if (!Array.isArray(rawToolCalls)) return [];
  const results: ToolCallRecord[] = [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc = rawToolCalls[i] as Record<string, unknown>;
    if (!tc || typeof tc !== 'object') continue;
    const name = typeof tc.name === 'string' ? tc.name : 'unknown_tool';
    const args = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>;

    let resultText = '';
    if (typeof tc.result === 'string') {
      resultText = tc.result;
    } else if (Array.isArray(tc.result)) {
      resultText = JSON.stringify(tc.result);
    } else if (tc.result && typeof tc.result === 'object') {
      resultText = JSON.stringify(tc.result);
    } else if (typeof tc.resultDisplay === 'string') {
      resultText = tc.resultDisplay;
    }

    const filePath =
      typeof args.file_path === 'string'
        ? args.file_path
        : typeof args.path === 'string'
          ? args.path
          : typeof args.absolute_path === 'string'
            ? args.absolute_path
            : undefined;
    const command = typeof args.command === 'string' ? args.command : undefined;
    const mcpMatch = /^mcp__(.+?)__/i.exec(name) || /^([a-z0-9_-]+)__/i.exec(name);
    const offset = typeof args.offset === 'number' ? args.offset : typeof args.start_line === 'number' ? args.start_line : undefined;
    const limit = typeof args.limit === 'number' ? args.limit : typeof args.end_line === 'number' ? args.end_line : undefined;
    const lineRange = offset !== undefined || limit !== undefined ? `${offset ?? 1}:${limit ?? 'end'}` : undefined;

    results.push({
      id: typeof tc.id === 'string' ? tc.id : `gtool-${i}`,
      name,
      mcpServer: mcpMatch ? mcpMatch[1] : undefined,
      filePath,
      lineRange,
      command,
      resultChars: resultText.length,
      resultTokens: estimateTokens(resultText),
      isError: tc.status === 'error' || Boolean(tc.error),
      preview: resultText.slice(0, 120),
    });
  }
  return results;
}

function parseGeminiMessagesArray(
  messages: Array<Record<string, unknown>>,
  sessionId: string,
  projectPath: string,
  sourceFile?: string
): NormalizedSession | null {
  const turns: NormalizedTurn[] = [];
  const totalUsage = emptyUsage();
  let totalCostUsd = 0;
  let lastUserPrompt: string | undefined;

  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const msgType = String(m.type ?? m.role ?? '').toLowerCase();
    const ts =
      typeof m.timestamp === 'string'
        ? Date.parse(m.timestamp)
        : typeof m.timestamp === 'number'
          ? m.timestamp
          : 0;

    if (msgType === 'user') {
      const content =
        typeof m.content === 'string'
          ? m.content
          : Array.isArray(m.content)
            ? m.content
                .map((b: unknown) =>
                  typeof b === 'string' ? b : (b as Record<string, unknown>)?.text ?? ''
                )
                .join(' ')
            : '';
      if (content.trim()) lastUserPrompt = content.trim();
      continue;
    }

    if (msgType === 'gemini' || msgType === 'model' || msgType === 'assistant') {
      const tok = (m.tokens ?? m.usageMetadata ?? m.usage) as Record<string, unknown> | undefined;
      if (!tok || typeof tok !== 'object') continue;

      const model = typeof m.model === 'string' ? m.model : 'gemini-2.5-pro';
      const cached = Number(tok.cached ?? tok.cachedContentTokenCount ?? 0);
      const rawInput = Number(tok.input ?? tok.promptTokenCount ?? 0);
      // Gemini CLI reports total input including cached tokens in many versions; prevent double count
      const nonCachedInput = rawInput >= cached ? rawInput - cached : rawInput;

      const usage = emptyUsage();
      usage.inputTokens = Math.max(0, nonCachedInput);
      usage.cacheReadTokens = Math.max(0, cached);
      usage.outputTokens = Number(tok.output ?? tok.candidatesTokenCount ?? 0);
      usage.thinkingTokens = Number(tok.thoughts ?? tok.thoughtsTokenCount ?? 0);
      usage.toolTokens = Number(tok.tool ?? tok.toolUsePromptTokenCount ?? 0);

      // If cached tokens appeared for the first time (no prior cached read on previous turn),
      // treat them cleanly; Gemini implicit caching charges cacheRead rate for cached portion.
      const toolCalls = extractGeminiToolCalls(m.toolCalls);
      const costUsd = calculateUsageCost(usage, model);
      const contextWindowUsed = usage.inputTokens + usage.cacheReadTokens + usage.toolTokens;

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
        isEstimatedCost: true, // Many Gemini CLI users run on free OAuth -> API equivalent
        toolCalls,
        contextWindowUsed,
      });
      lastUserPrompt = undefined;
    }
  }

  if (turns.length === 0) return null;

  const validTs = turns.map((t) => t.timestamp).filter((t) => t > 0);
  return {
    id: sessionId,
    agent: 'gemini',
    mode: 'forensic',
    projectPath,
    projectName: projectNameFromPath(projectPath),
    startedAt: validTs.length > 0 ? Math.min(...validTs) : 0,
    endedAt: validTs.length > 0 ? Math.max(...validTs) : 0,
    model: turns[turns.length - 1]?.model ?? 'gemini-2.5-pro',
    turns,
    totalUsage,
    totalCostUsd,
    isEstimatedCost: true,
    sourceFile,
  };
}

/**
 * Supports BOTH legacy Gemini CLI single JSON objects (`{ sessionId, projectHash, messages: [...] }`)
 * AND current JSONL transcripts (`*.jsonl`).
 */
export function parseGeminiSessionContent(
  content: string,
  fallbackSessionId: string,
  fallbackProjectPath: string,
  sourceFile?: string
): NormalizedSession | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  // Try legacy JSON object format first
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (Array.isArray(parsed.messages)) {
        const sid = typeof parsed.sessionId === 'string' ? parsed.sessionId : fallbackSessionId;
        const proj =
          typeof parsed.projectPath === 'string'
            ? parsed.projectPath
            : typeof parsed.cwd === 'string'
              ? parsed.cwd
              : fallbackProjectPath;
        return parseGeminiMessagesArray(
          parsed.messages as Array<Record<string, unknown>>,
          sid,
          proj,
          sourceFile
        );
      }
    } catch {
      // Fall through to JSONL parsing
    }
  }

  // JSONL format
  const messages: Array<Record<string, unknown>> = [];
  let sid = fallbackSessionId;
  let proj = fallbackProjectPath;
  for (const line of trimmed.split('\n')) {
    if (!line || line[0] !== '{') continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (typeof obj.sessionId === 'string') sid = obj.sessionId;
      if (typeof obj.cwd === 'string') proj = obj.cwd;
      if (typeof obj.projectPath === 'string') proj = obj.projectPath;
      messages.push(obj);
    } catch {
      continue;
    }
  }

  return parseGeminiMessagesArray(messages, sid, proj, sourceFile);
}

export function scanGeminiSessions(homeDir: string, cutoffMs: number, projectFilter?: string): NormalizedSession[] {
  const tmpDir = getGeminiTmpDir(homeDir);
  if (!fs.existsSync(tmpDir)) return [];

  const files = walkFiles(
    tmpDir,
    (p) =>
      p.includes(`${path.sep}chats${path.sep}`) &&
      (p.endsWith('.json') || p.endsWith('.jsonl')),
    4,
    2000
  );

  const sessions: NormalizedSession[] = [];
  for (const file of files) {
    const st = safeStat(file);
    if (!st || st.mtimeMs < cutoffMs || st.size > 40_000_000) continue;

    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    // ~/.gemini/tmp/<project_hash>/chats/<session>.json
    const chatsDir = path.dirname(file);
    const projectHashDir = path.basename(path.dirname(chatsDir));
    const fallbackProjectPath = `gemini:${projectHashDir.slice(0, 12)}`;
    const fallbackSessionId = path.basename(file).replace(/\.(jsonl|json)$/, '');

    const session = parseGeminiSessionContent(text, fallbackSessionId, fallbackProjectPath, file);
    if (!session) continue;
    if (session.endedAt > 0 && session.endedAt < cutoffMs) continue;
    if (projectFilter && !session.projectPath.toLowerCase().includes(projectFilter.toLowerCase())) {
      continue;
    }

    sessions.push(session);
  }

  return sessions;
}

export function scanGeminiStatic(homeDir: string, cwd: string): GeminiStaticContribution {
  const items: StaticConfigItem[] = [];
  const mcpServers: GeminiStaticContribution['mcpServers'] = [];
  const skills: GeminiStaticContribution['skills'] = [];
  const seenMcp = new Set<string>();
  const seenFiles = new Set<string>();

  function addDoc(filePath: string, name: string): void {
    const resolved = path.resolve(filePath);
    if (seenFiles.has(`doc:${resolved}`)) return;
    const text = safeReadText(filePath);
    if (text === null) return;
    seenFiles.add(`doc:${resolved}`);
    items.push({
      agent: 'gemini',
      kind: 'rules',
      name,
      path: filePath,
      bytes: Buffer.byteLength(text, 'utf8'),
      estimatedTokens: estimateTokens(text),
      lines: text.split('\n').length,
    });
  }

  function addSettings(filePath: string, name: string): void {
    const resolved = path.resolve(filePath);
    if (seenFiles.has(`mcp:${resolved}`)) return;
    const text = safeReadText(filePath);
    if (!text) return;
    seenFiles.add(`mcp:${resolved}`);

    const json = parseJsonObjectLenient(text);
    const servers = json?.mcpServers;
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      const activeNames: string[] = [];
      for (const [s, rawVal] of Object.entries(servers as Record<string, unknown>)) {
        const parsed = parseJsonMcpServerEntry(rawVal);
        if (parsed.disabled) continue;
        const dedupKey = `gemini\0${s}\0${resolved}`;
        if (seenMcp.has(dedupKey)) continue;
        seenMcp.add(dedupKey);
        activeNames.push(s);
        mcpServers.push({
          agent: 'gemini',
          name: s,
          sourcePath: filePath,
          estimatedSchemaTokens: estimateMcpSchemaTokens(s),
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
          agent: 'gemini',
          kind: 'mcp',
          name,
          path: filePath,
          bytes: Buffer.byteLength(text, 'utf8'),
          estimatedTokens: activeNames.reduce((acc, n) => acc + estimateMcpSchemaTokens(n), 0),
          serverCount: activeNames.length,
          mcpServers: activeNames,
        });
      }
    }
  }

  addDoc(path.join(homeDir, '.gemini', 'GEMINI.md'), '~/.gemini/GEMINI.md');
  addDoc(path.join(cwd, 'GEMINI.md'), 'GEMINI.md');
  addDoc(path.join(cwd, '.gemini', 'GEMINI.md'), '.gemini/GEMINI.md');

  addSettings(path.join(homeDir, '.gemini', 'settings.json'), '~/.gemini/settings.json');
  addSettings(path.join(cwd, '.gemini', 'settings.json'), '.gemini/settings.json');

  for (const skillsRoot of [
    path.join(homeDir, '.gemini', 'skills'),
    path.join(cwd, '.gemini', 'skills'),
  ]) {
    const skillFiles = walkFiles(skillsRoot, (p) => path.basename(p) === 'SKILL.md', 3, 200);
    for (const sf of skillFiles) {
      const text = safeReadText(sf);
      if (!text) continue;
      const skillName = path.basename(path.dirname(sf));
      const tokens = estimateTokens(text);
      skills.push({ agent: 'gemini', name: skillName, sourcePath: sf, estimatedTokens: tokens });
      items.push({
        agent: 'gemini',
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
