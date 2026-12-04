import fs from 'node:fs';
import path from 'node:path';
import type {
  ConfiguredMcpServer,
  NormalizedSession,
  NormalizedTurn,
  SecretLeakFinding,
  StaticConfigItem,
  ToolCallRecord,
} from '../types.js';
import { addUsage, calculateUsageCost, emptyUsage } from '../pricing.js';
import { estimateMcpSchemaTokens, estimateTokens } from '../utils/tokens.js';
import {
  getClaudeDesktopConfigPath,
  getClaudeProjectsDir,
  projectNameFromPath,
  safeReadText,
  safeStat,
  walkFiles,
} from '../utils/paths.js';
import { parseJsonMcpServerEntry, parseJsonObjectLenient } from '../utils/mcp-config.js';
import { redactText } from '../utils/format.js';

export interface StaticContribution {
  items: StaticConfigItem[];
  mcpServers: ConfiguredMcpServer[];
  skills: Array<{ agent: 'claude'; name: string; sourcePath: string; estimatedTokens: number }>;
  secretLeaks: SecretLeakFinding[];
}

function extractMcpServer(toolName: string): string | undefined {
  // Claude Code MCP tools look like: mcp__github__list_issues or mcp__google_drive__search
  const m = /^mcp__(.+?)__/i.exec(toolName);
  return m ? m[1] : undefined;
}

function extractCommandNames(raw: string): string[] {
  const names: string[] = [];
  const regex = /<command-name>\s*\/?([a-zA-Z0-9._:-]+)\s*<\/command-name>/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(raw)) !== null) {
    if (m[1]) names.push(m[1].toLowerCase());
  }
  return names;
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (typeof b.text === 'string') parts.push(b.text);
        else if (typeof b.content === 'string') parts.push(b.content);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function cleanUserPrompt(raw: string): string {
  // Strip system-reminder and command XML wrappers that Claude Code injects
  const cleaned = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, '')
    .trim();
  return cleaned;
}

function decodeClaudeProjectSlug(slug: string): string {
  // Encoded dirs look like "-Users-alice-projects-myapp"
  if (slug.startsWith('-')) {
    return slug.replace(/-/g, '/');
  }
  return slug;
}

export function parseClaudeSessionContent(
  content: string,
  fallbackSessionId: string,
  fallbackProjectPath: string,
  sourceFile?: string
): NormalizedSession | null {
  const lines = content.split('\n');
  let sessionId = fallbackSessionId;
  let projectPath = fallbackProjectPath;

  // Deduplicate streaming assistant events by message.id (keep final state)
  interface RawAssistantEntry {
    order: number;
    timestamp: number;
    model: string;
    usage: ReturnType<typeof emptyUsage>;
    toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }>;
    precedingUserPrompt?: string;
    invokedSkills?: string[];
  }

  const assistantByMsgId = new Map<string, RawAssistantEntry>();
  const toolResultsById = new Map<string, { chars: number; tokens: number; isError: boolean; preview: string }>();

  let latestUserPrompt: string | undefined;
  let latestInvokedSkills: string[] = [];
  let orderCounter = 0;

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof obj.sessionId === 'string' && obj.sessionId) {
      sessionId = obj.sessionId;
    }
    if (typeof obj.cwd === 'string' && obj.cwd) {
      projectPath = obj.cwd;
    }

    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : typeof obj.timestamp === 'number' ? obj.timestamp : 0;
    const type = obj.type;
    const msg = obj.message as Record<string, unknown> | undefined;

    if (type === 'user' && msg) {
      const c = msg.content;
      if (typeof c === 'string') {
        const cmds = extractCommandNames(c);
        if (cmds.length > 0) latestInvokedSkills.push(...cmds);
        const cleaned = cleanUserPrompt(c);
        if (cleaned) latestUserPrompt = cleaned;
      } else if (Array.isArray(c)) {
        const textChunks: string[] = [];
        for (const block of c) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            const text = extractContentText(b.content);
            const chars = text.length;
            // Handle externalized tool output hints like "saved to /tmp/..."
            const extMatch = /(\d{4,})\s*(?:bytes|chars|characters)/i.exec(text);
            const effectiveChars = extMatch ? Math.max(chars, Number(extMatch[1])) : chars;
            toolResultsById.set(b.tool_use_id, {
              chars: effectiveChars,
              tokens: estimateTokens(text) || Math.round(effectiveChars / 3.8),
              isError: Boolean(b.is_error),
              preview: text.slice(0, 120),
            });
          } else if (b.type === 'text' && typeof b.text === 'string') {
            const cmds = extractCommandNames(b.text);
            if (cmds.length > 0) latestInvokedSkills.push(...cmds);
            const cleaned = cleanUserPrompt(b.text);
            if (cleaned) textChunks.push(cleaned);
          }
        }
        if (textChunks.length > 0) {
          latestUserPrompt = textChunks.join(' ');
        }
      }
    } else if (type === 'assistant' && msg && msg.usage && typeof msg.usage === 'object') {
      const u = msg.usage as Record<string, unknown>;
      const model = typeof msg.model === 'string' ? msg.model : 'claude-sonnet-4-5';
      const msgId = typeof msg.id === 'string' && msg.id ? msg.id : `anon-${orderCounter}`;

      const usage = emptyUsage();
      usage.inputTokens = Number(u.input_tokens || 0);
      usage.outputTokens = Number(u.output_tokens || 0);
      usage.cacheReadTokens = Number(u.cache_read_input_tokens || 0);

      // Accurately split 5m vs 1h ephemeral cache creation tokens if present
      const cacheCreationDetail = u.cache_creation as Record<string, unknown> | undefined;
      if (cacheCreationDetail && typeof cacheCreationDetail === 'object') {
        const w5 = Number(cacheCreationDetail.ephemeral_5m_input_tokens || 0);
        const w1h = Number(cacheCreationDetail.ephemeral_1h_input_tokens || 0);
        if (w5 > 0 || w1h > 0) {
          usage.cacheWrite5mTokens = w5;
          usage.cacheWrite1hTokens = w1h;
        } else {
          usage.cacheWrite5mTokens = Number(u.cache_creation_input_tokens || 0);
        }
      } else {
        usage.cacheWrite5mTokens = Number(u.cache_creation_input_tokens || 0);
      }

      const outDetails = u.output_tokens_details as Record<string, unknown> | undefined;
      if (outDetails && typeof outDetails === 'object') {
        // In Anthropic API, output_tokens generally includes thinking tokens already,
        // so track thinking separately only if output_tokens doesn't exceed it or record 0 extra.
        // We avoid double-billing by keeping thinkingTokens = 0 when output_tokens >= thinking.
        const thinking = Number(outDetails.thinking_tokens || 0);
        if (thinking > usage.outputTokens) {
          usage.thinkingTokens = thinking - usage.outputTokens;
        }
      }

      const toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && typeof block === 'object') {
            const b = block as Record<string, unknown>;
            if (b.type === 'tool_use' && typeof b.name === 'string') {
              toolUses.push({
                id: typeof b.id === 'string' ? b.id : `tool-${orderCounter}`,
                name: b.name,
                input: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>,
              });
            }
          }
        }
      }

      const existing = assistantByMsgId.get(msgId);
      if (existing) {
        // Keep final streaming snapshot (higher outputTokens / merged toolUses)
        if (usage.outputTokens >= existing.usage.outputTokens) {
          existing.usage = usage;
          existing.timestamp = ts || existing.timestamp;
          existing.model = model || existing.model;
        }
        for (const tu of toolUses) {
          if (!existing.toolUses.some((x) => x.id === tu.id)) {
            existing.toolUses.push(tu);
          }
        }
      } else {
        assistantByMsgId.set(msgId, {
          order: orderCounter++,
          timestamp: ts,
          model,
          usage,
          toolUses,
          precedingUserPrompt: latestUserPrompt,
          invokedSkills: latestInvokedSkills.length > 0 ? [...new Set(latestInvokedSkills)] : undefined,
        });
        // Consume prompt so subsequent tool-loop assistant turns don't repeat the same user prompt
        latestUserPrompt = undefined;
        latestInvokedSkills = [];
      }
    }
  }

  const entries = [...assistantByMsgId.values()].sort((a, b) => a.order - b.order);
  if (entries.length === 0) return null;

  const totalUsage = emptyUsage();
  let totalCostUsd = 0;
  const turns: NormalizedTurn[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const toolCalls: ToolCallRecord[] = e.toolUses.map((tu) => {
      const res = toolResultsById.get(tu.id);
      const filePath =
        typeof tu.input.file_path === 'string'
          ? tu.input.file_path
          : typeof tu.input.path === 'string'
            ? tu.input.path
            : undefined;
      const command = typeof tu.input.command === 'string' ? tu.input.command : undefined;
      const skillName =
        tu.name.toLowerCase() === 'skill'
          ? typeof tu.input.skill === 'string'
            ? tu.input.skill
            : typeof tu.input.name === 'string'
              ? tu.input.name
              : undefined
          : undefined;
      const offset = typeof tu.input.offset === 'number' ? tu.input.offset : undefined;
      const limit = typeof tu.input.limit === 'number' ? tu.input.limit : undefined;
      const lineRange =
        offset !== undefined || limit !== undefined ? `${offset ?? 1}:${limit ?? 'end'}` : undefined;
      return {
        id: tu.id,
        name: tu.name,
        mcpServer: extractMcpServer(tu.name),
        skillName,
        filePath,
        lineRange,
        command,
        resultChars: res?.chars ?? 0,
        resultTokens: res?.tokens ?? 0,
        isError: res?.isError ?? false,
        preview: res?.preview,
      };
    });

    const costUsd = calculateUsageCost(e.usage, e.model);
    const contextWindowUsed =
      e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWrite5mTokens + e.usage.cacheWrite1hTokens;

    addUsage(totalUsage, e.usage);
    totalCostUsd += costUsd;

    turns.push({
      index: i,
      timestamp: e.timestamp,
      model: e.model,
      userPrompt: e.precedingUserPrompt,
      userPromptChars: e.precedingUserPrompt?.length ?? 0,
      invokedSkills: e.invokedSkills,
      usage: e.usage,
      costUsd,
      isEstimatedCost: false,
      toolCalls,
      contextWindowUsed,
    });
  }

  const validTimestamps = turns.map((t) => t.timestamp).filter((t) => t > 0);
  const startedAt = validTimestamps.length > 0 ? Math.min(...validTimestamps) : 0;
  const endedAt = validTimestamps.length > 0 ? Math.max(...validTimestamps) : 0;

  return {
    id: sessionId,
    agent: 'claude',
    mode: 'forensic',
    projectPath,
    projectName: projectNameFromPath(projectPath),
    startedAt,
    endedAt,
    model: turns[turns.length - 1]?.model ?? 'claude-sonnet-4-5',
    turns,
    totalUsage,
    totalCostUsd,
    isEstimatedCost: false,
    sourceFile,
  };
}

export function scanClaudeSessions(homeDir: string, cutoffMs: number, projectFilter?: string): NormalizedSession[] {
  const projectsDir = getClaudeProjectsDir(homeDir);
  if (!fs.existsSync(projectsDir)) return [];

  const files = walkFiles(projectsDir, (p) => p.endsWith('.jsonl'), 4, 2500);
  const sessions: NormalizedSession[] = [];

  for (const file of files) {
    const st = safeStat(file);
    if (!st || st.mtimeMs < cutoffMs) continue;

    let text: string;
    try {
      // Guard against huge multi-hundred-MB outlier files
      if (st.size > 50_000_000) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    const rel = path.relative(projectsDir, file);
    const slug = rel.split(path.sep)[0] || 'unknown';
    const fallbackProjectPath = decodeClaudeProjectSlug(slug);
    const fallbackSessionId = path.basename(file, '.jsonl');

    const session = parseClaudeSessionContent(text, fallbackSessionId, fallbackProjectPath, file);
    if (!session) continue;

    // Filter by actual timestamp if available
    if (session.endedAt > 0 && session.endedAt < cutoffMs) continue;
    if (projectFilter && !session.projectPath.toLowerCase().includes(projectFilter.toLowerCase())) {
      continue;
    }

    sessions.push(session);
  }

  return sessions;
}

const SECRET_PATTERNS: Array<{ kind: string; regex: RegExp }> = [
  { kind: 'Anthropic / OpenAI API Key', regex: /\bsk-(?:ant-|proj-)?[a-zA-Z0-9_-]{20,}\b/ },
  { kind: 'Google API Key', regex: /\bAIza[0-9A-Za-z\-_]{25,}\b/ },
  { kind: 'GitHub PAT', regex: /\b(?:ghp_[a-zA-Z0-9]{25,}|github_pat_[a-zA-Z0-9_]{25,})\b/ },
  { kind: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: 'Slack Token', regex: /\bxox[baprs]-[a-zA-Z0-9-]{14,}\b/ },
  {
    kind: 'Inline Bearer / Secret Env',
    regex: /["']?(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|DATABASE_URL|STRIPE_SECRET|SUPABASE_SERVICE_ROLE_KEY)["']?\s*[:=]\s*['"]?(\$\{[^}]+\}|[^\s'",}]+)['"]?/i,
  },
];

const PLACEHOLDER_SECRET_VALUE = /^(?:\$\{[^}]+\}|\$[A-Z0-9_]+|<[^>]+>|YOUR_[A-Z0-9_]+|REDACTED|\*+|x{6,}|placeholder|changeme|postgres:\/\/[^@]*@localhost|mysql:\/\/[^@]*@localhost)/i;

export function scanFileForSecrets(filePath: string, content: string): SecretLeakFinding[] {
  const findings: SecretLeakFinding[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const pat of SECRET_PATTERNS) {
      const m = pat.regex.exec(line);
      if (m) {
        if (m[1]) {
          if (m[1].length < 12 || PLACEHOLDER_SECRET_VALUE.test(m[1])) continue;
        }
        findings.push({
          filePath,
          lineNumber: i + 1,
          kind: pat.kind,
          redactedPreview: redactText(line.trim()).slice(0, 90),
        });
        break;
      }
    }
  }
  return findings;
}

export function scanClaudeStatic(homeDir: string, cwd: string): StaticContribution {
  const items: StaticConfigItem[] = [];
  const mcpServers: StaticContribution['mcpServers'] = [];
  const skills: StaticContribution['skills'] = [];
  const secretLeaks: SecretLeakFinding[] = [];
  const seenMcp = new Set<string>();
  const seenFiles = new Set<string>();

  function addDocFile(filePath: string, kind: StaticConfigItem['kind'], name: string): void {
    const resolved = path.resolve(filePath);
    if (seenFiles.has(`doc:${resolved}`)) return;
    const text = safeReadText(filePath);
    if (text === null) return;
    seenFiles.add(`doc:${resolved}`);
    items.push({
      agent: 'claude',
      kind,
      name,
      path: filePath,
      bytes: Buffer.byteLength(text, 'utf8'),
      estimatedTokens: estimateTokens(text),
      lines: text.split('\n').length,
    });
  }

  function collectServerMap(
    serversObj: Record<string, unknown>,
    filePath: string,
    configKeyPath: string,
    activeNames: string[]
  ): void {
    const resolvedFile = path.resolve(filePath);
    for (const [name, rawVal] of Object.entries(serversObj)) {
      const parsed = parseJsonMcpServerEntry(rawVal);
      if (parsed.disabled) continue;

      const dedupKey = `claude\0${name}\0${resolvedFile}`;
      if (seenMcp.has(dedupKey)) continue;
      seenMcp.add(dedupKey);
      activeNames.push(name);
      mcpServers.push({
        agent: 'claude',
        name,
        sourcePath: filePath,
        estimatedSchemaTokens: estimateMcpSchemaTokens(name),
        configFormat: 'json',
        configKeyPath,
        command: parsed.command,
        args: parsed.args,
        env: parsed.env,
        url: parsed.url,
        disabled: false,
        rawEntry: parsed.rawEntry,
        measurementSource: 'heuristic',
      });
    }
  }

  function addMcpJson(filePath: string, label: string): void {
    const resolved = path.resolve(filePath);
    if (seenFiles.has(`mcp:${resolved}`)) return;
    const text = safeReadText(filePath);
    if (!text) return;
    seenFiles.add(`mcp:${resolved}`);

    const json = parseJsonObjectLenient(text);
    if (!json) return;

    const activeNames: string[] = [];
    const serversObj = json.mcpServers;
    if (serversObj && typeof serversObj === 'object' && !Array.isArray(serversObj)) {
      collectServerMap(serversObj as Record<string, unknown>, filePath, 'mcpServers', activeNames);
    }

    // Also check per-project mcpServers inside ~/.claude.json (including symlink/realpath match on macOS)
    if (json.projects && typeof json.projects === 'object' && !Array.isArray(json.projects)) {
      const projMap = json.projects as Record<string, unknown>;
      const resolvedCwd = path.resolve(cwd);
      let matchedKey =
        cwd in projMap ? cwd : resolvedCwd in projMap ? resolvedCwd : undefined;
      if (!matchedKey) {
        let realCwd = resolvedCwd;
        try {
          realCwd = fs.realpathSync(resolvedCwd);
        } catch {
          // ignore
        }
        if (realCwd in projMap) {
          matchedKey = realCwd;
        } else {
          for (const k of Object.keys(projMap)) {
            try {
              if (fs.realpathSync(k) === realCwd) {
                matchedKey = k;
                break;
              }
            } catch {
              // ignore non-existent historical project paths
            }
          }
        }
      }
      if (matchedKey) {
        const cwdEntry = projMap[matchedKey];
        if (cwdEntry && typeof cwdEntry === 'object' && !Array.isArray(cwdEntry)) {
          const projServers = (cwdEntry as Record<string, unknown>).mcpServers;
          if (projServers && typeof projServers === 'object' && !Array.isArray(projServers)) {
            collectServerMap(
              projServers as Record<string, unknown>,
              filePath,
              `projects.${matchedKey}.mcpServers`,
              activeNames
            );
          }
        }
      }
    }

    if (activeNames.length > 0) {
      items.push({
        agent: 'claude',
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

  // Global & workspace rules / memory
  addDocFile(path.join(homeDir, '.claude', 'CLAUDE.md'), 'rules', '~/.claude/CLAUDE.md');
  addDocFile(path.join(cwd, 'CLAUDE.md'), 'rules', 'CLAUDE.md');
  addDocFile(path.join(cwd, '.claude', 'CLAUDE.md'), 'rules', '.claude/CLAUDE.md');
  addDocFile(path.join(cwd, 'MEMORY.md'), 'memory', 'MEMORY.md');

  // MCP configs (Claude Code + Claude Desktop)
  addMcpJson(path.join(homeDir, '.claude.json'), '~/.claude.json');
  addMcpJson(path.join(homeDir, '.claude', 'settings.json'), '~/.claude/settings.json');
  addMcpJson(path.join(cwd, '.mcp.json'), '.mcp.json');
  addMcpJson(path.join(cwd, '.claude', 'settings.json'), '.claude/settings.json');
  addMcpJson(getClaudeDesktopConfigPath(homeDir), 'claude_desktop_config.json');

  // Scan settings.local.json for accidental plaintext secrets
  for (const localPath of [
    path.join(cwd, '.claude', 'settings.local.json'),
    path.join(homeDir, '.claude', 'settings.local.json'),
  ]) {
    const text = safeReadText(localPath);
    if (text) {
      secretLeaks.push(...scanFileForSecrets(localPath, text));
    }
  }

  // Scan skills
  for (const skillsRoot of [path.join(homeDir, '.claude', 'skills'), path.join(cwd, '.claude', 'skills')]) {
    const skillFiles = walkFiles(skillsRoot, (p) => path.basename(p) === 'SKILL.md', 3, 200);
    for (const sf of skillFiles) {
      const text = safeReadText(sf);
      if (!text) continue;
      const skillName = path.basename(path.dirname(sf));
      const tokens = estimateTokens(text);
      skills.push({ agent: 'claude', name: skillName, sourcePath: sf, estimatedTokens: tokens });
      items.push({
        agent: 'claude',
        kind: 'skill',
        name: `skill:${skillName}`,
        path: sf,
        bytes: Buffer.byteLength(text, 'utf8'),
        estimatedTokens: tokens,
        lines: text.split('\n').length,
      });
    }
  }

  return { items, mcpServers, skills, secretLeaks };
}
