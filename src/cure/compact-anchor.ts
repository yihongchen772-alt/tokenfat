import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  getAntigravityBrainDirs,
  getClaudeProjectsDir,
  resolveStableNodeBin,
  safeReadJsonObject,
  safeStat,
  walkFiles,
} from '../utils/paths.js';
import { formatNodeHookCommand } from './guard-hook.js';

export interface AnchorData {
  sessionId: string;
  agent: 'claude' | 'antigravity' | 'unknown';
  cwd: string;
  projectName: string;
  branch: string;
  gitStatus: string[];
  timestampIso: string;
  peakContextTokens: number;
  initialGoal: string;
  latestIntents: string[];
  constraints: string[];
  modifiedFiles: string[];
  modifiedFileCounts: Record<string, number>;
  commandSignals: string[];
  markdown: string;
  lines: number;
}

export interface AnchorInstallResult {
  scriptPath: string;
  settingsPath: string;
  claudeSettingsUpdated: boolean;
  skippedReason?: string;
}

export interface WorkspaceAnchorLookupResult {
  found: boolean;
  anchor?: AnchorData;
  anchorPath?: string;
  sourceFile?: string;
  fromSavedCache?: boolean;
}

const ANCHOR_MARKER = 'compact-anchor.mjs';
const CONSTRAINT_CUE_REGEX =
  /(?:不要|别|必须|不能|严禁|保持|只改|禁止|切勿|千万别|\bdon't\b|\bdo not\b|\bnever\b|\bmust\b|\bonly\b|\bavoid\b|\bkeep\b|\bwithout\b)/i;
const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);
const CMD_TOOL_NAMES = new Set(['bash', 'run_command', 'run_shell_command', 'shell']);
const ERR_SIGNAL_REGEX =
  /(?:\b(?:error|fail|failed|exception|traceback|panic|fatal|assertionerror)\b|\bTS\d{4}:|\bERR!|Command exited with code [1-9])/i;
const TRIVIAL_INTENT_REGEX =
  /^(?:ok|okay|yes|yep|continue|go on|go ahead|next|done|thanks|thx|继续|好的|好|行|可以|嗯|谢谢|\W+)$/i;

export function sanitizeAnchorId(id: string): string {
  const cleaned = String(id || 'session')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 80);
  return cleaned || 'session';
}

export function computeCwdHash(cwd: string): string {
  const norm = path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

export function getAnchorsDir(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'anchors');
}

export function getCompactAnchorScriptPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', ANCHOR_MARKER);
}

function findGitRepoInfo(startDir?: string): { repoRoot: string; headPath: string } | null {
  if (!startDir) return null;
  let dir: string;
  try {
    dir = path.resolve(startDir);
  } catch {
    return null;
  }
  for (let depth = 0; depth < 6; depth++) {
    const dotGit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotGit);
      let headPath = '';
      if (st.isDirectory()) {
        headPath = path.join(dotGit, 'HEAD');
      } else if (st.isFile()) {
        const ptr = fs.readFileSync(dotGit, 'utf8').trim();
        const m = /^gitdir:\s*(.+)$/i.exec(ptr);
        if (m) {
          const resolvedGitDir = path.isAbsolute(m[1].trim())
            ? m[1].trim()
            : path.resolve(dir, m[1].trim());
          headPath = path.join(resolvedGitDir, 'HEAD');
        }
      }
      if (headPath && fs.existsSync(headPath)) {
        return { repoRoot: dir, headPath };
      }
    } catch {
      // climb
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Fast, zero-spawn git branch reader directly inspecting `.git/HEAD` up to 6 ancestor dirs.
 */
export function readGitBranchFast(startDir?: string): string {
  const info = findGitRepoInfo(startDir);
  if (!info) return '';
  try {
    const head = fs.readFileSync(info.headPath, 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/i.exec(head);
    if (refMatch) return refMatch[1].trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 8);
  } catch {
    // ignore
  }
  return '';
}

/**
 * Optional, fail-open git working tree snapshot (1s timeout, top 10 entries, 0ms outside git repos).
 */
export function readGitWorkingStatusFast(startDir?: string, maxEntries = 10): string[] {
  const info = findGitRepoInfo(startDir);
  if (!info) return [];
  try {
    const raw = execFileSync('git', ['status', '--short'], {
      cwd: info.repoRoot,
      timeout: 1000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return raw
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0)
      .slice(0, maxEntries)
      .map((l) => l.trim().replace(/\s+/g, ' '));
  } catch {
    return [];
  }
}

function redactInlineSecrets(raw: string): string {
  return raw
    .replace(/\b(sk-(?:ant-|proj-)?[a-zA-Z0-9_-]{12,})\b/g, '***REDACTED***')
    .replace(/\b(AIza[0-9A-Za-z\-_]{20,})\b/g, '***REDACTED***')
    .replace(/\b(ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/g, '***REDACTED***')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, '***REDACTED***')
    .replace(/\b(xox[baprs]-[a-zA-Z0-9-]{12,})\b/g, '***REDACTED***')
    .replace(/\bBearer\s+[a-zA-Z0-9._\-]{16,}\b/gi, 'Bearer ***REDACTED***')
    .replace(
      /\b((?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|DATABASE_URL|STRIPE_SECRET|SUPABASE_SERVICE_ROLE_KEY)\s*[:=]\s*['"]?)[^\s'",}]+/gi,
      '$1***REDACTED***'
    );
}

function cleanSingleLine(raw: string, maxLen: number): string {
  const noAnsi = raw.replace(/\x1b\[[0-9;]*m/g, '');
  const single = redactInlineSecrets(noAnsi).replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function cleanUserText(raw: string): string {
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .trim();
}

function extractTextBlock(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (typeof b.text === 'string') parts.push(b.text);
        else if (typeof b.content === 'string') parts.push(b.content);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function relativizePath(fp: string, cwd: string): string {
  if (!fp) return fp;
  const normFp = fp.replace(/\\/g, '/');
  if (cwd) {
    const normCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normFp.startsWith(normCwd + '/')) {
      return normFp.slice(normCwd.length + 1);
    }
  }
  return normFp;
}

function readTranscriptWindow(filePath: string): string {
  const st = fs.statSync(filePath);
  const MAX_FULL = 2_500_000;
  if (st.size <= MAX_FULL) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const headBytes = 128 * 1024;
  const tailBytes = 2 * 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  try {
    const headBuf = Buffer.alloc(headBytes);
    fs.readSync(fd, headBuf, 0, headBytes, 0);
    const tailStart = Math.max(headBytes, st.size - tailBytes);
    const tailLen = st.size - tailStart;
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
    return headBuf.toString('utf8') + '\n' + tailBuf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function pickFirstErrorSnippet(text: string): string {
  const lines = text.split('\n');
  for (const l of lines) {
    const t = l.trim();
    if (!t) continue;
    if (ERR_SIGNAL_REGEX.test(t)) return cleanSingleLine(t, 95);
  }
  const firstNonEmpty = lines.find((l) => l.trim().length > 0) || '';
  return cleanSingleLine(firstNonEmpty, 95);
}

/**
 * Pure deterministic anchor extractor for both Claude Code JSONL and Antigravity JSONL.
 * Strictly <= 35 lines, 0 LLM cost, <20ms.
 */
export function extractAnchorFromTranscriptContent(
  content: string,
  opts?: { sessionId?: string; cwd?: string; nowMs?: number; includeGitStatus?: boolean }
): AnchorData {
  const lines = content.split('\n');
  let sessionId = opts?.sessionId || 'session';
  let cwd = opts?.cwd || '';
  let agent: 'claude' | 'antigravity' | 'unknown' = 'unknown';
  let peakContextTokens = 0;

  const userMessages: string[] = [];
  const modifiedFilesOrdered: string[] = []; // oldest -> newest
  const rawCommands: Array<{ id: string; cmd: string; isError: boolean; snippet: string }> = [];
  const claudeCmdIndexById = new Map<string, number>();

  const parsedObjs: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    try {
      parsedObjs.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue;
    }
  }

  for (let idx = 0; idx < parsedObjs.length; idx++) {
    const obj = parsedObjs[idx];
    const type = String(obj.type ?? '');

    if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
    if (typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;

    // Antigravity format
    if (type === 'USER_INPUT') {
      agent = 'antigravity';
      if (typeof obj.content === 'string') {
        const cleaned = cleanUserText(obj.content);
        if (cleaned) userMessages.push(cleaned);
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      agent = 'antigravity';
      const ctx = Number(obj.input_tokens || 0) + Number(obj.cache_read_tokens || 0);
      if (ctx > peakContextTokens) peakContextTokens = ctx;

      const rawCalls = Array.isArray(obj.tool_calls) ? (obj.tool_calls as Array<Record<string, unknown>>) : [];
      const followingGenerics: Array<Record<string, unknown>> = [];
      for (let j = idx + 1; j < parsedObjs.length; j++) {
        const nt = String(parsedObjs[j].type ?? '');
        if (nt === 'PLANNER_RESPONSE' || nt === 'USER_INPUT') break;
        if (nt === 'GENERIC') followingGenerics.push(parsedObjs[j]);
      }

      for (let k = 0; k < rawCalls.length; k++) {
        const tc = rawCalls[k];
        const name = String(tc.name ?? '').toLowerCase();
        const args = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>;
        const gen = followingGenerics[k];
        const resultText = typeof gen?.content === 'string' ? gen.content : '';

        const fp =
          typeof args.Path === 'string'
            ? args.Path
            : typeof args.TargetFile === 'string'
              ? args.TargetFile
              : typeof args.file_path === 'string'
                ? args.file_path
                : typeof args.path === 'string'
                  ? args.path
                  : '';

        if (!cwd && fp && path.isAbsolute(fp)) {
          const info = findGitRepoInfo(path.dirname(fp));
          if (info) cwd = info.repoRoot;
        }

        if (EDIT_TOOL_NAMES.has(name) && fp) {
          modifiedFilesOrdered.push(fp);
        }

        if (CMD_TOOL_NAMES.has(name)) {
          const cmd =
            typeof args.CommandLine === 'string'
              ? args.CommandLine
              : typeof args.command === 'string'
                ? args.command
                : '';
          if (cmd) {
            const isErr =
              gen?.status === 'ERROR' ||
              /Command exited with code [1-9]/i.test(resultText.slice(0, 260)) ||
              ERR_SIGNAL_REGEX.test(resultText.slice(0, 4000));
            rawCommands.push({
              id: `agy-${idx}-${k}`,
              cmd: cleanSingleLine(cmd, 75),
              isError: isErr,
              snippet: isErr ? pickFirstErrorSnippet(resultText) : '',
            });
          }
        } else if (gen?.status === 'ERROR' && resultText) {
          rawCommands.push({
            id: `agy-err-${idx}-${k}`,
            cmd: cleanSingleLine(name || 'tool', 40),
            isError: true,
            snippet: pickFirstErrorSnippet(resultText),
          });
        }
      }
      continue;
    }

    // Claude Code format
    if (type === 'user' && obj.message && typeof obj.message === 'object') {
      if (agent === 'unknown') agent = 'claude';
      const msg = obj.message as Record<string, unknown>;
      const c = msg.content;
      if (typeof c === 'string') {
        const cleaned = cleanUserText(c);
        if (cleaned) userMessages.push(cleaned);
      } else if (Array.isArray(c)) {
        const textChunks: string[] = [];
        for (const block of c) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            const cleaned = cleanUserText(b.text);
            if (cleaned) textChunks.push(cleaned);
          } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            const outText = extractTextBlock(b.content);
            const isErr = Boolean(b.is_error) || ERR_SIGNAL_REGEX.test(outText.slice(0, 4000));
            const cmdIdx = claudeCmdIndexById.get(b.tool_use_id);
            if (cmdIdx !== undefined) {
              if (isErr) {
                rawCommands[cmdIdx].isError = true;
                rawCommands[cmdIdx].snippet = pickFirstErrorSnippet(outText);
              }
            } else if (Boolean(b.is_error) && outText) {
              rawCommands.push({
                id: b.tool_use_id,
                cmd: 'tool_result',
                isError: true,
                snippet: pickFirstErrorSnippet(outText),
              });
            }
          }
        }
        if (textChunks.length > 0) userMessages.push(textChunks.join('\n'));
      }
      continue;
    }

    if (type === 'assistant' && obj.message && typeof obj.message === 'object') {
      if (agent === 'unknown') agent = 'claude';
      const msg = obj.message as Record<string, unknown>;
      const u = msg.usage as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        const ctx =
          Number(u.input_tokens || 0) +
          Number(u.cache_read_input_tokens || 0) +
          Number(u.cache_creation_input_tokens || 0);
        if (ctx > peakContextTokens) peakContextTokens = ctx;
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type !== 'tool_use' || typeof b.name !== 'string') continue;
          const name = b.name.toLowerCase();
          const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
          const fp =
            typeof input.file_path === 'string'
              ? input.file_path
              : typeof input.path === 'string'
                ? input.path
                : typeof input.notebook_path === 'string'
                  ? input.notebook_path
                  : '';
          if (EDIT_TOOL_NAMES.has(name) && fp) {
            modifiedFilesOrdered.push(fp);
          }
          if (CMD_TOOL_NAMES.has(name) && typeof input.command === 'string') {
            const tuId = typeof b.id === 'string' ? b.id : `cc-${idx}`;
            if (!claudeCmdIndexById.has(tuId)) {
              claudeCmdIndexById.set(tuId, rawCommands.length);
              rawCommands.push({
                id: tuId,
                cmd: cleanSingleLine(input.command, 75),
                isError: false,
                snippet: '',
              });
            }
          }
        }
      }
    }
  }

  // Count edits per unique file and keep most-recent-first, max 12
  const editCountsByKey = new Map<string, number>();
  for (const fp of modifiedFilesOrdered) {
    const rel = relativizePath(fp, cwd);
    if (!rel) continue;
    const key = rel.toLowerCase();
    editCountsByKey.set(key, (editCountsByKey.get(key) ?? 0) + 1);
  }
  const seenFiles = new Set<string>();
  const modifiedFiles: string[] = [];
  const modifiedFileCounts: Record<string, number> = {};
  for (let i = modifiedFilesOrdered.length - 1; i >= 0; i--) {
    const rel = relativizePath(modifiedFilesOrdered[i], cwd);
    const key = rel.toLowerCase();
    if (!rel || seenFiles.has(key)) continue;
    seenFiles.add(key);
    modifiedFiles.push(rel);
    modifiedFileCounts[rel] = editCountsByKey.get(key) ?? 1;
    if (modifiedFiles.length >= 12) break;
  }

  // Prioritize recent failing command/error signals, fill remaining slots (up to 5) with latest commands
  const failingCmds: string[] = [];
  const passingCmds: string[] = [];
  const seenCmdKeys = new Set<string>();
  for (let i = rawCommands.length - 1; i >= 0; i--) {
    const entry = rawCommands[i];
    const lineStr = entry.isError
      ? `[FAIL] \`${entry.cmd}\`${entry.snippet ? ` -> ${entry.snippet}` : ''}`
      : `[OK] \`${entry.cmd}\``;
    const dedupKey = `${entry.isError ? 'E' : 'O'}:${entry.cmd.toLowerCase()}:${entry.snippet.slice(0, 40).toLowerCase()}`;
    if (seenCmdKeys.has(dedupKey)) continue;
    seenCmdKeys.add(dedupKey);
    if (entry.isError) {
      if (failingCmds.length < 5) failingCmds.push(lineStr);
    } else if (passingCmds.length < 5) {
      passingCmds.push(lineStr);
    }
  }
  const commandSignals = [...failingCmds, ...passingCmds].slice(0, 5);

  // Extract initial goal, latest 3 substantial non-slash intents (<=120 chars each), and explicit constraints (max 5)
  const substantialMsgs = userMessages.filter((m) => {
    const trimmed = m.trim();
    if (!trimmed || trimmed.startsWith('/')) return false;
    if (TRIVIAL_INTENT_REGEX.test(trimmed)) return false;
    return true;
  });

  const initialGoal = substantialMsgs.length > 0 ? cleanSingleLine(substantialMsgs[0], 120) : '';

  const latestIntents: string[] = [];
  const seenIntents = new Set<string>();
  if (initialGoal) seenIntents.add(initialGoal.toLowerCase());
  for (let i = substantialMsgs.length - 1; i >= 0; i--) {
    const cleaned = cleanSingleLine(substantialMsgs[i], 120);
    const key = cleaned.toLowerCase();
    if (!cleaned || seenIntents.has(key)) continue;
    seenIntents.add(key);
    latestIntents.push(cleaned);
    if (latestIntents.length >= 3) break;
  }
  latestIntents.reverse();

  const constraints: string[] = [];
  const seenConstraints = new Set<string>();
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const clauses = userMessages[i]
      .split(/[\n;。；]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);
    for (const clause of clauses) {
      if (!CONSTRAINT_CUE_REGEX.test(clause)) continue;
      const cleaned = cleanSingleLine(clause, 115);
      const key = cleaned.toLowerCase();
      if (!cleaned || seenConstraints.has(key)) continue;
      seenConstraints.add(key);
      constraints.push(cleaned);
      if (constraints.length >= 5) break;
    }
    if (constraints.length >= 5) break;
  }

  const projectName = cwd ? path.basename(cwd.replace(/[/\\]+$/, '')) || cwd : 'workspace';
  const branch = readGitBranchFast(cwd);
  const gitStatus = opts?.includeGitStatus !== false ? readGitWorkingStatusFast(cwd, 10) : [];
  const nowIso = new Date(opts?.nowMs ?? Date.now()).toISOString();
  const shortTs = nowIso.slice(0, 16).replace('T', ' ') + ' UTC';
  const peakStr = peakContextTokens >= 1000 ? `${Math.round(peakContextTokens / 1000)}K` : `${peakContextTokens}`;

  const formatFile = (f: string) => {
    const cnt = modifiedFileCounts[f] ?? 1;
    return cnt > 1 ? `\`${f}\` (×${cnt})` : `\`${f}\``;
  };

  // Build <=35-line deterministic anchor markdown
  const out: string[] = [];
  out.push('# Session Anchor (tokenfat lossless, 0 LLM tokens)');
  out.push(
    `- **Context**: \`${projectName}\`${branch ? ` · branch \`${branch}\`` : ''} · peak \`${peakStr}\` tok · \`${shortTs}\``
  );
  if (initialGoal) {
    out.push(`- **Goal**: ${initialGoal}`);
  }
  if (latestIntents.length > 0) {
    out.push('- **Recent User Requests**:');
    for (const intent of latestIntents) out.push(`  - ${intent}`);
  }
  if (constraints.length > 0) {
    out.push('- **Constraints**:');
    for (const con of constraints) out.push(`  - ${con}`);
  }
  if (gitStatus.length > 0) {
    const compact = gitStatus.map((entry) => `\`${entry}\``).join(', ');
    out.push(`- **Git Working State** (${gitStatus.length}): ${compact}`);
  }
  if (modifiedFiles.length > 0) {
    const projectedAfterFiles =
      out.length + 1 + modifiedFiles.length + (commandSignals.length > 0 ? 1 + commandSignals.length : 0);
    out.push('- **Modified Files** (most recent first):');
    if (projectedAfterFiles <= 35) {
      for (const f of modifiedFiles) out.push(`  - ${formatFile(f)}`);
    } else {
      for (let i = 0; i < modifiedFiles.length; i += 2) {
        const pair = modifiedFiles.slice(i, i + 2).map(formatFile).join(', ');
        out.push(`  - ${pair}`);
      }
    }
  }
  if (commandSignals.length > 0) {
    out.push('- **Recent Commands & Errors**:');
    for (const sig of commandSignals) out.push(`  - ${sig}`);
  }

  const finalLines = out.slice(0, 35);
  const markdown = finalLines.join('\n') + '\n';

  return {
    sessionId,
    agent,
    cwd,
    projectName,
    branch,
    gitStatus,
    timestampIso: nowIso,
    peakContextTokens,
    initialGoal,
    latestIntents,
    constraints,
    modifiedFiles,
    modifiedFileCounts,
    commandSignals,
    markdown,
    lines: finalLines.length,
  };
}

export function extractAnchorFromTranscriptFile(
  transcriptPath: string,
  opts?: { sessionId?: string; cwd?: string; nowMs?: number; includeGitStatus?: boolean }
): AnchorData | null {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const text = readTranscriptWindow(transcriptPath);
    return extractAnchorFromTranscriptContent(text, {
      sessionId: opts?.sessionId || path.basename(transcriptPath, '.jsonl'),
      cwd: opts?.cwd,
      nowMs: opts?.nowMs,
      includeGitStatus: opts?.includeGitStatus,
    });
  } catch {
    return null;
  }
}

function pruneOldAnchors(anchorsDir: string, maxFiles = 100): void {
  try {
    const entries = fs
      .readdirSync(anchorsDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const full = path.join(anchorsDir, f);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = maxFiles; i < entries.length; i++) {
      try {
        fs.unlinkSync(entries[i].full);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

export function saveAnchorToDisk(
  homeDir: string,
  anchor: AnchorData
): { sessionAnchorPath: string; cwdAnchorPath?: string } {
  const anchorsDir = getAnchorsDir(homeDir);
  fs.mkdirSync(anchorsDir, { recursive: true });
  const sessionAnchorPath = path.join(anchorsDir, `${sanitizeAnchorId(anchor.sessionId)}.md`);
  fs.writeFileSync(sessionAnchorPath, anchor.markdown, 'utf8');

  let cwdAnchorPath: string | undefined;
  if (anchor.cwd) {
    cwdAnchorPath = path.join(anchorsDir, `cwd-${computeCwdHash(anchor.cwd)}.md`);
    fs.writeFileSync(cwdAnchorPath, anchor.markdown, 'utf8');
  }
  pruneOldAnchors(anchorsDir, 100);
  return { sessionAnchorPath, cwdAnchorPath };
}

/**
 * Finds the most relevant local transcript for the workspace (or `--project`) and extracts a deterministic anchor.
 * Works for Claude Code and Antigravity sessions, or falls back to cached ~/.tokenfat/anchors/cwd-<hash>.md.
 */
export function findAndBuildWorkspaceAnchor(
  homeDir: string,
  cwd: string,
  projectFilter?: string
): WorkspaceAnchorLookupResult {
  const candidates: Array<{ file: string; mtimeMs: number; agent: 'claude' | 'antigravity'; sessionId: string }> = [];

  const claudeDir = getClaudeProjectsDir(homeDir);
  if (fs.existsSync(claudeDir)) {
    const files = walkFiles(claudeDir, (p) => p.endsWith('.jsonl'), 4, 1500);
    for (const f of files) {
      const st = safeStat(f);
      if (st && st.size > 0 && st.size <= 50_000_000) {
        candidates.push({ file: f, mtimeMs: st.mtimeMs, agent: 'claude', sessionId: path.basename(f, '.jsonl') });
      }
    }
  }

  for (const brainDir of getAntigravityBrainDirs(homeDir)) {
    if (!fs.existsSync(brainDir)) continue;
    let dirs: fs.Dirent[];
    try {
      dirs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const tf = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      const st = safeStat(tf);
      if (st && st.size > 0 && st.size <= 50_000_000) {
        candidates.push({ file: tf, mtimeMs: st.mtimeMs, agent: 'antigravity', sessionId: d.name });
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const normCwd = path.resolve(cwd).replace(/\\/g, '/').toLowerCase();
  const cwdBase = path.basename(normCwd);
  const filterLower = projectFilter?.trim().toLowerCase();

  let fallbackAnchor: { anchor: AnchorData; file: string } | undefined;

  for (const cand of candidates.slice(0, 40)) {
    const anchor = extractAnchorFromTranscriptFile(cand.file, { sessionId: cand.sessionId });
    if (!anchor) continue;
    const anchorCwdNorm = (anchor.cwd || '').replace(/\\/g, '/').toLowerCase();
    const anchorProjLower = anchor.projectName.toLowerCase();

    if (filterLower) {
      if (
        anchorCwdNorm.includes(filterLower) ||
        anchorProjLower.includes(filterLower) ||
        cand.file.toLowerCase().includes(filterLower)
      ) {
        const saved = saveAnchorToDisk(homeDir, anchor);
        return { found: true, anchor, anchorPath: saved.sessionAnchorPath, sourceFile: cand.file };
      }
      continue;
    }

    if (!fallbackAnchor) {
      fallbackAnchor = { anchor, file: cand.file };
    }

    if (
      (anchorCwdNorm &&
        (anchorCwdNorm === normCwd ||
          anchorCwdNorm.startsWith(normCwd + '/') ||
          normCwd.startsWith(anchorCwdNorm + '/'))) ||
      (cwdBase && anchorProjLower === cwdBase)
    ) {
      const saved = saveAnchorToDisk(homeDir, anchor);
      return { found: true, anchor, anchorPath: saved.sessionAnchorPath, sourceFile: cand.file };
    }
  }

  if (!filterLower) {
    const cachedPath = path.join(getAnchorsDir(homeDir), `cwd-${computeCwdHash(cwd)}.md`);
    if (fs.existsSync(cachedPath)) {
      try {
        const md = fs.readFileSync(cachedPath, 'utf8');
        return {
          found: true,
          anchorPath: cachedPath,
          fromSavedCache: true,
          anchor: {
            sessionId: `cwd-${computeCwdHash(cwd)}`,
            agent: 'unknown',
            cwd,
            projectName: path.basename(cwd) || cwd,
            branch: readGitBranchFast(cwd),
            gitStatus: readGitWorkingStatusFast(cwd, 10),
            timestampIso: new Date(fs.statSync(cachedPath).mtimeMs).toISOString(),
            peakContextTokens: 0,
            initialGoal: '',
            latestIntents: [],
            constraints: [],
            modifiedFiles: [],
            modifiedFileCounts: {},
            commandSignals: [],
            markdown: md,
            lines: md.trim().split('\n').length,
          },
        };
      } catch {
        // ignore
      }
    }

    if (fallbackAnchor) {
      const saved = saveAnchorToDisk(homeDir, fallbackAnchor.anchor);
      return {
        found: true,
        anchor: fallbackAnchor.anchor,
        anchorPath: saved.sessionAnchorPath,
        sourceFile: fallbackAnchor.file,
      };
    }
  }

  return { found: false };
}

/**
 * Generates the standalone zero-dependency ESM script ~/.tokenfat/compact-anchor.mjs.
 * - Runnable as Claude Code PreCompact (`--phase pre`) & SessionStart(compact) (`--phase post`) hook.
 *   (Also accepts legacy `--mode pre-compact` / `--mode post-compact`.)
 * - Importable (`refreshAnchorFromTranscript`) by guard hooks for 0-token silent refreshes at 150K/180K/240K.
 */
export function buildCompactAnchorScript(homeDir: string): string {
  const anchorsDir = getAnchorsDir(homeDir);
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');

  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Lossless Compaction Anchor: PreCompact + SessionStart(compact), 0 LLM cost, <15ms, fail-open)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ANCHORS_DIR = ${JSON.stringify(anchorsDir)};
const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
const CONSTRAINT_CUE_REGEX = /(?:不要|别|必须|不能|严禁|保持|只改|禁止|切勿|千万别|\\bdon't\\b|\\bdo not\\b|\\bnever\\b|\\bmust\\b|\\bonly\\b|\\bavoid\\b|\\bkeep\\b|\\bwithout\\b)/i;
const EDIT_TOOL_NAMES = new Set(['edit','write','multiedit','notebookedit','edit_file','write_file','replace_file_content','multi_replace_file_content','write_to_file']);
const CMD_TOOL_NAMES = new Set(['bash','run_command','run_shell_command','shell']);
const ERR_SIGNAL_REGEX = /(?:\\b(?:error|fail|failed|exception|traceback|panic|fatal|assertionerror)\\b|\\bTS\\d{4}:|\\bERR!|Command exited with code [1-9])/i;
const TRIVIAL_INTENT_REGEX = /^(?:ok|okay|yes|yep|continue|go on|go ahead|next|done|thanks|thx|继续|好的|好|行|可以|嗯|谢谢|\\W+)$/i;

function sanitizeId(id) {
  return String(id || 'session').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'session';
}

function computeCwdHash(cwd) {
  const norm = path.resolve(cwd).replace(/\\\\/g, '/').replace(/\\/+$/, '').toLowerCase();
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

function findGitRepoInfo(startDir) {
  if (!startDir) return null;
  let dir;
  try { dir = path.resolve(startDir); } catch { return null; }
  for (let depth = 0; depth < 6; depth++) {
    const dotGit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotGit);
      let headPath = '';
      if (st.isDirectory()) {
        headPath = path.join(dotGit, 'HEAD');
      } else if (st.isFile()) {
        const ptr = fs.readFileSync(dotGit, 'utf8').trim();
        const m = /^gitdir:\\s*(.+)$/i.exec(ptr);
        if (m) {
          const g = m[1].trim();
          headPath = path.join(path.isAbsolute(g) ? g : path.resolve(dir, g), 'HEAD');
        }
      }
      if (headPath && fs.existsSync(headPath)) return { repoRoot: dir, headPath };
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readGitBranchFast(startDir) {
  const info = findGitRepoInfo(startDir);
  if (!info) return '';
  try {
    const head = fs.readFileSync(info.headPath, 'utf8').trim();
    const refMatch = /^ref:\\s*refs\\/heads\\/(.+)$/i.exec(head);
    if (refMatch) return refMatch[1].trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 8);
  } catch {}
  return '';
}

function readGitWorkingStatusFast(startDir, maxEntries = 10) {
  const info = findGitRepoInfo(startDir);
  if (!info) return [];
  try {
    const raw = execFileSync('git', ['status', '--short'], {
      cwd: info.repoRoot,
      timeout: 1000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return raw.split('\\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0).slice(0, maxEntries).map((l) => l.trim().replace(/\\s+/g, ' '));
  } catch {
    return [];
  }
}

function redactInlineSecrets(raw) {
  return raw
    .replace(/\\b(sk-(?:ant-|proj-)?[a-zA-Z0-9_-]{12,})\\b/g, '***REDACTED***')
    .replace(/\\b(AIza[0-9A-Za-z\\-_]{20,})\\b/g, '***REDACTED***')
    .replace(/\\b(ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\\b/g, '***REDACTED***')
    .replace(/\\b(AKIA[0-9A-Z]{16})\\b/g, '***REDACTED***')
    .replace(/\\b(xox[baprs]-[a-zA-Z0-9-]{12,})\\b/g, '***REDACTED***')
    .replace(/\\bBearer\\s+[a-zA-Z0-9._\\-]{16,}\\b/gi, 'Bearer ***REDACTED***')
    .replace(/\\b((?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|DATABASE_URL|STRIPE_SECRET|SUPABASE_SERVICE_ROLE_KEY)\\s*[:=]\\s*['"]?)[^\\s'",}]+/gi, '$1***REDACTED***');
}

function cleanSingleLine(raw, maxLen) {
  const noAnsi = String(raw || '').replace(/\\x1b\\[[0-9;]*m/g, '');
  const single = redactInlineSecrets(noAnsi).replace(/\\s+/g, ' ').trim();
  return single.length <= maxLen ? single : single.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function cleanUserText(raw) {
  return String(raw || '')
    .replace(/<system-reminder>[\\s\\S]*?<\\/system-reminder>/gi, '')
    .replace(/<local-command-caveat>[\\s\\S]*?<\\/local-command-caveat>/gi, '')
    .replace(/<command-name>[\\s\\S]*?<\\/command-name>/gi, '')
    .replace(/<command-message>[\\s\\S]*?<\\/command-message>/gi, '')
    .replace(/<command-args>[\\s\\S]*?<\\/command-args>/gi, '')
    .replace(/<\\/?USER_REQUEST>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\\s\\S]*?<\\/ADDITIONAL_METADATA>/gi, '')
    .trim();
}

function extractTextBlock(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const b of content) {
      if (typeof b === 'string') parts.push(b);
      else if (b && typeof b === 'object') {
        if (typeof b.text === 'string') parts.push(b.text);
        else if (typeof b.content === 'string') parts.push(b.content);
      }
    }
    return parts.join('\\n');
  }
  return '';
}

function relativizePath(fp, cwd) {
  if (!fp) return fp;
  const normFp = fp.replace(/\\\\/g, '/');
  if (cwd) {
    const normCwd = cwd.replace(/\\\\/g, '/').replace(/\\/+$/, '');
    if (normFp.startsWith(normCwd + '/')) return normFp.slice(normCwd.length + 1);
  }
  return normFp;
}

function readTranscriptWindow(filePath) {
  const st = fs.statSync(filePath);
  if (st.size <= 2500000) return fs.readFileSync(filePath, 'utf8');
  const headBytes = 128 * 1024;
  const tailBytes = 2 * 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  try {
    const headBuf = Buffer.alloc(headBytes);
    fs.readSync(fd, headBuf, 0, headBytes, 0);
    const tailStart = Math.max(headBytes, st.size - tailBytes);
    const tailLen = st.size - tailStart;
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
    return headBuf.toString('utf8') + '\\n' + tailBuf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function pickFirstErrorSnippet(text) {
  const lines = String(text || '').split('\\n');
  for (const l of lines) {
    const t = l.trim();
    if (t && ERR_SIGNAL_REGEX.test(t)) return cleanSingleLine(t, 95);
  }
  return cleanSingleLine(lines.find((l) => l.trim().length > 0) || '', 95);
}

export function extractAnchorFromTranscriptFile(transcriptPath, opts = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  let content = '';
  try { content = readTranscriptWindow(transcriptPath); } catch { return null; }

  const lines = content.split('\\n');
  let sessionId = opts.sessionId || path.basename(transcriptPath, '.jsonl') || 'session';
  let cwd = opts.cwd || '';
  let peakContextTokens = 0;

  const userMessages = [];
  const modifiedFilesOrdered = [];
  const rawCommands = [];
  const claudeCmdIndexById = new Map();
  const parsedObjs = [];

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    try { parsedObjs.push(JSON.parse(line)); } catch {}
  }

  for (let idx = 0; idx < parsedObjs.length; idx++) {
    const obj = parsedObjs[idx];
    const type = String(obj.type || '');
    if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
    if (typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;

    if (type === 'USER_INPUT') {
      if (typeof obj.content === 'string') {
        const cleaned = cleanUserText(obj.content);
        if (cleaned) userMessages.push(cleaned);
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const ctx = Number(obj.input_tokens || 0) + Number(obj.cache_read_tokens || 0);
      if (ctx > peakContextTokens) peakContextTokens = ctx;
      const rawCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const followingGenerics = [];
      for (let j = idx + 1; j < parsedObjs.length; j++) {
        const nt = String(parsedObjs[j].type || '');
        if (nt === 'PLANNER_RESPONSE' || nt === 'USER_INPUT') break;
        if (nt === 'GENERIC') followingGenerics.push(parsedObjs[j]);
      }
      for (let k = 0; k < rawCalls.length; k++) {
        const tc = rawCalls[k] || {};
        const name = String(tc.name || '').toLowerCase();
        const args = (tc.args && typeof tc.args === 'object') ? tc.args : {};
        const gen = followingGenerics[k];
        const resultText = typeof gen?.content === 'string' ? gen.content : '';
        const fp = typeof args.Path === 'string' ? args.Path : typeof args.TargetFile === 'string' ? args.TargetFile : typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : '';
        if (!cwd && fp && path.isAbsolute(fp)) {
          const info = findGitRepoInfo(path.dirname(fp));
          if (info) cwd = info.repoRoot;
        }
        if (EDIT_TOOL_NAMES.has(name) && fp) modifiedFilesOrdered.push(fp);
        if (CMD_TOOL_NAMES.has(name)) {
          const cmd = typeof args.CommandLine === 'string' ? args.CommandLine : typeof args.command === 'string' ? args.command : '';
          if (cmd) {
            const isErr = gen?.status === 'ERROR' || /Command exited with code [1-9]/i.test(resultText.slice(0, 260)) || ERR_SIGNAL_REGEX.test(resultText.slice(0, 4000));
            rawCommands.push({ cmd: cleanSingleLine(cmd, 75), isError: isErr, snippet: isErr ? pickFirstErrorSnippet(resultText) : '' });
          }
        } else if (gen?.status === 'ERROR' && resultText) {
          rawCommands.push({ cmd: cleanSingleLine(name || 'tool', 40), isError: true, snippet: pickFirstErrorSnippet(resultText) });
        }
      }
      continue;
    }

    if (type === 'user' && obj.message && typeof obj.message === 'object') {
      const c = obj.message.content;
      if (typeof c === 'string') {
        const cleaned = cleanUserText(c);
        if (cleaned) userMessages.push(cleaned);
      } else if (Array.isArray(c)) {
        const textChunks = [];
        for (const b of c) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text' && typeof b.text === 'string') {
            const cleaned = cleanUserText(b.text);
            if (cleaned) textChunks.push(cleaned);
          } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            const outText = extractTextBlock(b.content);
            const isErr = Boolean(b.is_error) || ERR_SIGNAL_REGEX.test(outText.slice(0, 4000));
            const cmdIdx = claudeCmdIndexById.get(b.tool_use_id);
            if (cmdIdx !== undefined) {
              if (isErr) {
                rawCommands[cmdIdx].isError = true;
                rawCommands[cmdIdx].snippet = pickFirstErrorSnippet(outText);
              }
            } else if (Boolean(b.is_error) && outText) {
              rawCommands.push({ cmd: 'tool_result', isError: true, snippet: pickFirstErrorSnippet(outText) });
            }
          }
        }
        if (textChunks.length > 0) userMessages.push(textChunks.join('\\n'));
      }
      continue;
    }

    if (type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const u = obj.message.usage;
      if (u && typeof u === 'object') {
        const ctx = Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
        if (ctx > peakContextTokens) peakContextTokens = ctx;
      }
      if (Array.isArray(obj.message.content)) {
        for (const b of obj.message.content) {
          if (!b || typeof b !== 'object' || b.type !== 'tool_use' || typeof b.name !== 'string') continue;
          const name = b.name.toLowerCase();
          const input = (b.input && typeof b.input === 'object') ? b.input : {};
          const fp = typeof input.file_path === 'string' ? input.file_path : typeof input.path === 'string' ? input.path : typeof input.notebook_path === 'string' ? input.notebook_path : '';
          if (EDIT_TOOL_NAMES.has(name) && fp) modifiedFilesOrdered.push(fp);
          if (CMD_TOOL_NAMES.has(name) && typeof input.command === 'string') {
            const tuId = typeof b.id === 'string' ? b.id : 'cc-' + idx;
            if (!claudeCmdIndexById.has(tuId)) {
              claudeCmdIndexById.set(tuId, rawCommands.length);
              rawCommands.push({ cmd: cleanSingleLine(input.command, 75), isError: false, snippet: '' });
            }
          }
        }
      }
    }
  }

  const editCountsByKey = new Map();
  for (const fp of modifiedFilesOrdered) {
    const rel = relativizePath(fp, cwd);
    if (!rel) continue;
    const key = rel.toLowerCase();
    editCountsByKey.set(key, (editCountsByKey.get(key) || 0) + 1);
  }
  const seenFiles = new Set();
  const modifiedFiles = [];
  const modifiedFileCounts = {};
  for (let i = modifiedFilesOrdered.length - 1; i >= 0; i--) {
    const rel = relativizePath(modifiedFilesOrdered[i], cwd);
    const key = rel.toLowerCase();
    if (!rel || seenFiles.has(key)) continue;
    seenFiles.add(key);
    modifiedFiles.push(rel);
    modifiedFileCounts[rel] = editCountsByKey.get(key) || 1;
    if (modifiedFiles.length >= 12) break;
  }

  const failingCmds = [];
  const passingCmds = [];
  const seenCmdKeys = new Set();
  for (let i = rawCommands.length - 1; i >= 0; i--) {
    const e = rawCommands[i];
    const lineStr = e.isError ? \`[FAIL] \\\`\${e.cmd}\\\`\${e.snippet ? ' -> ' + e.snippet : ''}\` : \`[OK] \\\`\${e.cmd}\\\`\`;
    const dk = \`\${e.isError ? 'E' : 'O'}:\${e.cmd.toLowerCase()}:\${e.snippet.slice(0, 40).toLowerCase()}\`;
    if (seenCmdKeys.has(dk)) continue;
    seenCmdKeys.add(dk);
    if (e.isError) { if (failingCmds.length < 5) failingCmds.push(lineStr); }
    else if (passingCmds.length < 5) passingCmds.push(lineStr);
  }
  const commandSignals = [...failingCmds, ...passingCmds].slice(0, 5);

  const substantialMsgs = userMessages.filter((m) => {
    const t = m.trim();
    return t && !t.startsWith('/') && !TRIVIAL_INTENT_REGEX.test(t);
  });
  const initialGoal = substantialMsgs.length > 0 ? cleanSingleLine(substantialMsgs[0], 120) : '';
  const latestIntents = [];
  const seenIntents = new Set();
  if (initialGoal) seenIntents.add(initialGoal.toLowerCase());
  for (let i = substantialMsgs.length - 1; i >= 0; i--) {
    const cleaned = cleanSingleLine(substantialMsgs[i], 120);
    const key = cleaned.toLowerCase();
    if (!cleaned || seenIntents.has(key)) continue;
    seenIntents.add(key);
    latestIntents.push(cleaned);
    if (latestIntents.length >= 3) break;
  }
  latestIntents.reverse();

  const constraints = [];
  const seenConstraints = new Set();
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const clauses = userMessages[i].split(/[\\n;。；]+/).map((s) => s.trim()).filter((s) => s.length >= 4);
    for (const clause of clauses) {
      if (!CONSTRAINT_CUE_REGEX.test(clause)) continue;
      const cleaned = cleanSingleLine(clause, 115);
      const key = cleaned.toLowerCase();
      if (!cleaned || seenConstraints.has(key)) continue;
      seenConstraints.add(key);
      constraints.push(cleaned);
      if (constraints.length >= 5) break;
    }
    if (constraints.length >= 5) break;
  }

  const projectName = cwd ? path.basename(cwd.replace(/[/\\\\]+$/, '')) || cwd : 'workspace';
  const branch = readGitBranchFast(cwd);
  const gitStatus = readGitWorkingStatusFast(cwd, 10);
  const shortTs = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const peakStr = peakContextTokens >= 1000 ? Math.round(peakContextTokens / 1000) + 'K' : String(peakContextTokens);
  const fmtFile = (f) => (modifiedFileCounts[f] > 1 ? \`\\\`\${f}\\\` (×\${modifiedFileCounts[f]})\` : \`\\\`\${f}\\\`\`);

  const out = [];
  out.push('# Session Anchor (tokenfat lossless, 0 LLM tokens)');
  out.push(\`- **Context**: \\\`\${projectName}\\\`\${branch ? \` · branch \\\`\${branch}\\\`\` : ''} · peak \\\`\${peakStr}\\\` tok · \\\`\${shortTs}\\\`\`);
  if (initialGoal) out.push(\`- **Goal**: \${initialGoal}\`);
  if (latestIntents.length > 0) {
    out.push('- **Recent User Requests**:');
    for (const intent of latestIntents) out.push(\`  - \${intent}\`);
  }
  if (constraints.length > 0) {
    out.push('- **Constraints**:');
    for (const con of constraints) out.push(\`  - \${con}\`);
  }
  if (gitStatus.length > 0) {
    out.push(\`- **Git Working State** (\${gitStatus.length}): \${gitStatus.map((e) => \`\\\`\${e}\\\`\`).join(', ')}\`);
  }
  if (modifiedFiles.length > 0) {
    const projected = out.length + 1 + modifiedFiles.length + (commandSignals.length > 0 ? 1 + commandSignals.length : 0);
    out.push('- **Modified Files** (most recent first):');
    if (projected <= 35) {
      for (const f of modifiedFiles) out.push(\`  - \${fmtFile(f)}\`);
    } else {
      for (let i = 0; i < modifiedFiles.length; i += 2) {
        out.push('  - ' + modifiedFiles.slice(i, i + 2).map(fmtFile).join(', '));
      }
    }
  }
  if (commandSignals.length > 0) {
    out.push('- **Recent Commands & Errors**:');
    for (const sig of commandSignals) out.push(\`  - \${sig}\`);
  }

  const finalLines = out.slice(0, 35);
  return {
    sessionId,
    cwd,
    projectName,
    peakContextTokens,
    lines: finalLines.length,
    markdown: finalLines.join('\\n') + '\\n',
  };
}

function pruneOldAnchors(dir, maxFiles = 100) {
  try {
    const entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => {
      const full = path.join(dir, f);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
      return { full, mtimeMs };
    }).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = maxFiles; i < entries.length; i++) {
      try { fs.unlinkSync(entries[i].full); } catch {}
    }
  } catch {}
}

function appendSavingsEvent(payload) {
  try {
    fs.mkdirSync(path.dirname(SAVINGS_FILE), { recursive: true });
    fs.appendFileSync(SAVINGS_FILE, JSON.stringify({ ts: Date.now(), ...payload }) + '\\n', 'utf8');
  } catch {}
}

export function refreshAnchorFromTranscript({ transcriptPath, sessionId, cwd, anchorsDir = ANCHORS_DIR, logEvent = false } = {}) {
  const anchor = extractAnchorFromTranscriptFile(transcriptPath, { sessionId, cwd });
  if (!anchor) return null;
  try {
    fs.mkdirSync(anchorsDir, { recursive: true });
    const sessPath = path.join(anchorsDir, \`\${sanitizeId(anchor.sessionId)}.md\`);
    fs.writeFileSync(sessPath, anchor.markdown, 'utf8');
    if (anchor.cwd) {
      const cwdPath = path.join(anchorsDir, \`cwd-\${computeCwdHash(anchor.cwd)}.md\`);
      fs.writeFileSync(cwdPath, anchor.markdown, 'utf8');
    }
    pruneOldAnchors(anchorsDir, 100);
    if (logEvent) {
      appendSavingsEvent({
        kind: 'compact-anchor',
        target: anchor.projectName.slice(0, 80),
        savedTokens: 0,
        lines: anchor.lines,
        peakTokens: anchor.peakContextTokens,
      });
    }
  } catch {}
  return anchor;
}

function loadSavedAnchor(sessionId, cwd, transcriptPath, anchorsDir = ANCHORS_DIR) {
  try {
    if (sessionId) {
      const bySess = path.join(anchorsDir, \`\${sanitizeId(sessionId)}.md\`);
      if (fs.existsSync(bySess)) return fs.readFileSync(bySess, 'utf8');
    }
    if (cwd) {
      const byCwd = path.join(anchorsDir, \`cwd-\${computeCwdHash(cwd)}.md\`);
      if (fs.existsSync(byCwd)) {
        const st = fs.statSync(byCwd);
        if (Date.now() - st.mtimeMs <= 15 * 60 * 1000) {
          return fs.readFileSync(byCwd, 'utf8');
        }
      }
    }
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      const fresh = extractAnchorFromTranscriptFile(transcriptPath, { sessionId, cwd });
      if (fresh) return fresh.markdown;
    }
  } catch {}
  return '';
}

function runCli() {
  const phaseIdx = process.argv.indexOf('--phase');
  const modeIdx = process.argv.indexOf('--mode');
  const phase = phaseIdx !== -1 ? process.argv[phaseIdx + 1] : '';
  const mode = modeIdx !== -1 ? process.argv[modeIdx + 1] : '';
  const isPre = phase === 'pre' || mode === 'pre-compact';
  const isPost = phase === 'post' || mode === 'post-compact';

  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { process.exit(0); }
  let event = {};
  try { event = JSON.parse(raw || '{}'); } catch { process.exit(0); }

  const sessionId = typeof event.session_id === 'string' ? event.session_id : '';
  const transcriptPath = typeof event.transcript_path === 'string' ? event.transcript_path : '';
  const cwd = typeof event.cwd === 'string' ? event.cwd : '';

  if (isPre) {
    refreshAnchorFromTranscript({ transcriptPath, sessionId, cwd, logEvent: true });
    process.exit(0);
  }

  if (isPost) {
    const md = loadSavedAnchor(sessionId, cwd, transcriptPath);
    if (md && md.trim()) {
      appendSavingsEvent({
        kind: 'compact-anchor-restore',
        target: (cwd ? path.basename(cwd) : sessionId || 'session').slice(0, 80),
        savedTokens: 0,
        lines: md.trim().split('\\n').length,
      });
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: md.trim(),
        },
      }));
    }
    process.exit(0);
  }
  process.exit(0);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const resolved = fs.realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(resolved).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}
if (isExecutedDirectly()) {
  runCli();
}
`;
}

export function installCompactAnchorHooks(
  homeDir: string,
  opts?: { onlyIfClaudeExists?: boolean }
): AnchorInstallResult {
  const scriptPath = getCompactAnchorScriptPath(homeDir);
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');

  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, buildCompactAnchorScript(homeDir), { encoding: 'utf8', mode: 0o755 });

  if (opts?.onlyIfClaudeExists && !fs.existsSync(path.dirname(settingsPath))) {
    return { scriptPath, settingsPath, claudeSettingsUpdated: false };
  }

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const parsed = safeReadJsonObject(settingsPath);
  if (!parsed.ok) {
    return {
      scriptPath,
      settingsPath,
      claudeSettingsUpdated: false,
      skippedReason: `Skipped updating ${settingsPath} to preserve existing file: ${parsed.error}`,
    };
  }

  const settings = parsed.data;
  const hooks = (settings.hooks && typeof settings.hooks === 'object'
    ? { ...(settings.hooks as Record<string, unknown>) }
    : {}) as Record<string, unknown>;
  const nodeBin = resolveStableNodeBin();
  const baseCmd = formatNodeHookCommand(nodeBin, scriptPath);

  const existingPreCompact = Array.isArray(hooks.PreCompact)
    ? [...(hooks.PreCompact as Array<Record<string, unknown>>)]
    : [];
  const filteredPreCompact = existingPreCompact.filter((e) => !JSON.stringify(e).includes(ANCHOR_MARKER));
  filteredPreCompact.push({
    matcher: 'auto|manual',
    hooks: [
      {
        type: 'command',
        command: `${baseCmd} --phase pre`,
        timeout: 5,
      },
    ],
  });
  hooks.PreCompact = filteredPreCompact;

  const existingSessionStart = Array.isArray(hooks.SessionStart)
    ? [...(hooks.SessionStart as Array<Record<string, unknown>>)]
    : [];
  const filteredSessionStart = existingSessionStart.filter((e) => !JSON.stringify(e).includes(ANCHOR_MARKER));
  filteredSessionStart.push({
    matcher: 'compact',
    hooks: [
      {
        type: 'command',
        command: `${baseCmd} --phase post`,
        timeout: 5,
      },
    ],
  });
  hooks.SessionStart = filteredSessionStart;

  settings.hooks = hooks;
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');

  return { scriptPath, settingsPath, claudeSettingsUpdated: true };
}

export function uninstallCompactAnchorHooks(homeDir: string): string[] {
  const removed: string[] = [];
  const scriptPath = getCompactAnchorScriptPath(homeDir);
  if (fs.existsSync(scriptPath)) {
    fs.unlinkSync(scriptPath);
    removed.push(scriptPath);
  }

  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    const parsed = safeReadJsonObject(settingsPath);
    if (parsed.ok) {
      const settings = parsed.data;
      const hooks = settings.hooks as Record<string, unknown> | undefined;
      if (hooks && typeof hooks === 'object') {
        let dirty = false;
        for (const eventKey of ['PreCompact', 'SessionStart'] as const) {
          if (Array.isArray(hooks[eventKey])) {
            const before = (hooks[eventKey] as unknown[]).length;
            const after = (hooks[eventKey] as unknown[]).filter(
              (e) => !JSON.stringify(e).includes(ANCHOR_MARKER)
            );
            if (after.length !== before) {
              if (after.length === 0) delete hooks[eventKey];
              else hooks[eventKey] = after;
              dirty = true;
              removed.push(`${settingsPath} (${eventKey})`);
            }
          }
        }
        if (dirty) {
          if (Object.keys(hooks).length === 0) delete settings.hooks;
          fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
        }
      }
    }
  }

  return removed;
}
