import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Lang } from '../types.js';
import {
  getAntigravityBrainDirs,
  getClaudeProjectsDir,
  getCodexSessionsDir,
  getGeminiTmpDir,
  resolveStableNodeBin,
  safeReadJsonObject,
  safeStat,
  walkFiles,
} from '../utils/paths.js';
import { estimateTokens } from '../utils/tokens.js';
import { formatNodeHookCommand } from './guard-hook.js';
import type { DetectedClients } from './clients.js';

export const ANCHOR_SCHEMA_VERSION = 2 as const;
export const ANCHOR_MAX_LINES = 35;
export const DEFAULT_ANCHOR_MAX_TOKENS = 450;
export const ANCHOR_SUPPORTED_CLIENTS = ['claude', 'antigravity', 'codex', 'gemini', 'cursor'] as const;

export type AnchorClientId = (typeof ANCHOR_SUPPORTED_CLIENTS)[number];
export type AnchorAgent = AnchorClientId | 'unknown';

export interface AnchorVerificationStatus {
  status: 'pass' | 'fail' | 'unknown';
  lastChecks: string[];
}

export interface AnchorData {
  schemaVersion: 2;
  sessionId: string;
  agent: AnchorAgent;
  cwd: string;
  projectName: string;
  branch: string;
  gitStatus: string[];
  timestampIso: string;
  peakContextTokens: number;
  initialGoal: string;
  latestIntents: string[];
  decisions: string[];
  constraints: string[];
  modifiedFiles: string[];
  modifiedFileCounts: Record<string, number>;
  commandSignals: string[];
  verificationStatus: AnchorVerificationStatus;
  openItems: string[];
  recoveryInstruction: string;
  lang: Lang;
  estimatedTokens: number;
  tokenBudget: number;
  markdown: string;
  lines: number;
}

export interface ParsedAnchorSummary {
  schemaVersion: 1 | 2;
  header: string;
  contextLine: string;
  projectName: string;
  agent: AnchorAgent;
  branch: string;
  goal: string;
  recentRequests: string[];
  decisions: string[];
  constraints: string[];
  modifiedFiles: string[];
  gitState: string[];
  verificationStatus: 'pass' | 'fail' | 'unknown';
  verificationChecks: string[];
  openItems: string[];
  recoveryInstruction: string;
  lines: number;
  estimatedTokens: number;
}

export interface ExtractAnchorOptions {
  sessionId?: string;
  cwd?: string;
  agent?: AnchorAgent;
  nowMs?: number;
  includeGitStatus?: boolean;
  lang?: Lang;
  maxTokens?: number;
}

export interface AnchorInstallOptions {
  onlyIfClaudeExists?: boolean;
  onlyIfDetected?: boolean;
  detected?: Partial<DetectedClients>;
  lang?: Lang;
}

export interface AnchorInstallResult {
  scriptPath: string;
  settingsPath: string;
  claudeSettingsUpdated: boolean;
  installedClients: AnchorClientId[];
  updatedConfigs: string[];
  skippedWarnings: string[];
  clientStatus: Record<AnchorClientId, boolean>;
  skippedReason?: string;
}

export interface WorkspaceAnchorLookupResult {
  found: boolean;
  anchor?: AnchorData;
  anchorPath?: string;
  sourceFile?: string;
  fromSavedCache?: boolean;
}

export interface RefreshAnchorInput {
  transcriptPath?: string;
  sessionId?: string;
  cwd?: string;
  agent?: AnchorAgent;
  homeDir?: string;
  anchorsDir?: string;
  savingsFile?: string;
  logEvent?: boolean;
  lang?: Lang;
  maxTokens?: number;
}

const ANCHOR_MARKER = 'compact-anchor.mjs';
const ANCHOR_CACHE_MAX_AGE_MS = 15 * 60 * 1000;

const CONSTRAINT_CUE_REGEX =
  /(?:不要|别|必须|不能|严禁|保持|只改|禁止|切勿|千万别|\bdon't\b|\bdo not\b|\bnever\b|\bmust\b|\bonly\b|\bavoid\b|\bkeep\b|\bwithout\b)/i;

const DECISION_CUE_REGEX =
  /(?:决定|采用|定为|统一用|统一使用|改用|选定|确认使用|方案[:：]|架构[:：]|\bdecided\b|\bchose\b|\bchoose\b|\busing\s+\S+\s+instead of\b|\block(?:ed)? in\b|\barchitecture\s*:|\bapproach\s*:)/i;

const VERIFY_CMD_REGEX =
  /\b(?:vitest|jest|mocha|pytest|py\.test|unittest|tsc\b|eslint|biome|mypy|ruff|flake8|cargo\s+(?:test|nextest|check|clippy|build)|go\s+(?:test|vet|build)|(?:npm|pnpm|yarn|bun)\s+(?:test|t|build|lint|typecheck|check|run\s+(?:test|build|lint|typecheck|check))|node\s+(?:.*\s)?--test|make\s+test|gradle|mvn\s+(?:test|verify|package))\b/i;

const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'replace',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'apply_patch',
  'create_file',
  'patch_file',
]);

const CMD_TOOL_NAMES = new Set([
  'bash',
  'run_command',
  'run_shell_command',
  'shell',
  'shell_command',
  'exec_command',
  'terminal',
]);

const ERR_SIGNAL_REGEX =
  /(?:\b(?:error|fail|failed|exception|traceback|panic|fatal|assertionerror)\b|\bTS\d{4}:|\bERR!|Command exited with code [1-9]|Exit code:\s*[1-9])/i;

const TRIVIAL_INTENT_REGEX =
  /^(?:ok|okay|yes|yep|continue|go on|go ahead|next|done|thanks|thx|继续|好的|好|行|可以|嗯|谢谢|\W+)$/i;

export function sanitizeAnchorId(id: string): string {
  const cleaned = String(id || 'session')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 80);
  return cleaned || 'session';
}

export function computeCwdHash(cwd: string): string {
  const norm = normalizeComparablePath(cwd);
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

export function normalizeComparablePath(p: string): string {
  if (!p) return '';
  let resolved = p;
  try {
    resolved = path.resolve(p);
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync(resolved);
    }
  } catch {
    // keep path.resolve fallback
  }
  return resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function getAnchorsDir(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'anchors');
}

export function getCompactAnchorScriptPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', ANCHOR_MARKER);
}

export function findGitRepoInfo(startDir?: string): { repoRoot: string; headPath: string } | null {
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
 * Optional, fail-open git working tree snapshot (1s timeout, top N entries, 0ms outside git repos).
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

export function redactInlineSecrets(raw: string): string {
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
  const noAnsi = String(raw || '').replace(/\x1b\[[0-9;]*m/g, '');
  const single = redactInlineSecrets(noAnsi).replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function cleanUserText(raw: string): string {
  return String(raw || '')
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
    const compFp = normalizeComparablePath(fp);
    const compCwd = normalizeComparablePath(cwd);
    if (compCwd && compFp.startsWith(compCwd + '/')) {
      return normFp.slice(normFp.length - (compFp.length - compCwd.length - 1));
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
  const lines = String(text || '').split('\n');
  for (const l of lines) {
    const t = l.trim();
    if (!t) continue;
    if (ERR_SIGNAL_REGEX.test(t)) return cleanSingleLine(t, 90);
  }
  const firstNonEmpty = lines.find((l) => l.trim().length > 0) || '';
  return cleanSingleLine(firstNonEmpty, 90);
}

function extractPatchFiles(patchText: string): string[] {
  const files: string[] = [];
  const regex = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(patchText)) !== null) {
    const fp = m[1].trim();
    if (fp) files.push(fp);
  }
  return files;
}

function unwrapPossiblyJsonString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // Keep original string when not valid JSON
    }
  }
  return trimmed;
}

function summarizeShellCommand(raw: string, maxLen = 75): string {
  const unwrapped = unwrapPossiblyJsonString(raw);
  if (!unwrapped) return '';
  const lines = unwrapped
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  if (lines.length > 1) {
    // Skip boilerplate shell setup lines (export PATH=..., cd ..., set -e) when a real command follows
    const firstSubstantive = lines.find(
      (l) => !/^(?:export\s+PATH=|cd\s+|set\s+-[a-zA-Z]+|source\s+|eval\s+)/.test(l)
    );
    if (firstSubstantive) {
      return cleanSingleLine(firstSubstantive, maxLen);
    }
  }
  return cleanSingleLine(unwrapped, maxLen);
}

function extractFilePathFromArgs(args: Record<string, unknown>): string {
  for (const key of ['Path', 'TargetFile', 'file_path', 'filePath', 'absolute_path', 'path', 'notebook_path']) {
    const v = unwrapPossiblyJsonString(args[key]);
    if (v) return v;
  }
  return '';
}

function extractCommandFromArgs(args: Record<string, unknown>): string {
  const cli = unwrapPossiblyJsonString(args.CommandLine);
  if (cli) return cli;
  const cmd = unwrapPossiblyJsonString(args.command);
  if (cmd) return cmd;
  const c2 = unwrapPossiblyJsonString(args.cmd);
  if (c2) return c2;
  if (Array.isArray(args.cmd)) {
    const joined = args.cmd.filter((x): x is string => typeof x === 'string').join(' ').trim();
    if (joined) return joined;
  }
  if (Array.isArray(args.command)) {
    const joined = args.command.filter((x): x is string => typeof x === 'string').join(' ').trim();
    if (joined) return joined;
  }
  return '';
}

interface RawCmdEntry {
  id: string;
  cmd: string;
  isError: boolean;
  snippet: string;
}

interface RenderSectionsInput {
  lang: Lang;
  projectName: string;
  agent: AnchorAgent;
  branch: string;
  peakStr: string;
  shortTs: string;
  initialGoal: string;
  latestIntents: string[];
  decisions: string[];
  constraints: string[];
  gitStatus: string[];
  modifiedFiles: string[];
  modifiedFileCounts: Record<string, number>;
  commandSignals: string[];
  verificationStatus: AnchorVerificationStatus;
  openItems: string[];
  recoveryInstruction: string;
}

function renderAnchorV2Lines(data: RenderSectionsInput): string[] {
  const isZh = data.lang === 'zh';
  const fmtFile = (f: string) => {
    const cnt = data.modifiedFileCounts[f] ?? 1;
    return cnt > 1 ? `\`${f}\` (×${cnt})` : `\`${f}\``;
  };

  const out: string[] = [];
  out.push(
    isZh
      ? '# 会话无损锚点 v2 (tokenfat 0 模型成本)'
      : '# Session Anchor v2 (tokenfat lossless, 0 LLM tokens)'
  );

  const clientTag = data.agent !== 'unknown' ? ` · ${data.agent}` : '';
  const branchTag = data.branch ? ` · branch \`${data.branch}\`` : '';
  out.push(
    `- **Context**: \`${data.projectName}\`${clientTag}${branchTag} · peak \`${data.peakStr}\` tok · \`${data.shortTs}\``
  );

  if (data.initialGoal) {
    out.push(`- **${isZh ? '目标 (Goal)' : 'Goal'}**: ${data.initialGoal}`);
  }
  if (data.latestIntents.length > 0) {
    out.push(`- **${isZh ? '近期诉求 (Recent Requests)' : 'Recent Requests'}**:`);
    for (const intent of data.latestIntents) out.push(`  - ${intent}`);
  }
  if (data.decisions.length > 0) {
    out.push(`- **${isZh ? '关键决策 (Decisions)' : 'Decisions'}**:`);
    for (const dec of data.decisions) out.push(`  - ${dec}`);
  }
  if (data.constraints.length > 0) {
    out.push(`- **${isZh ? '硬性约束 (Constraints)' : 'Constraints'}**:`);
    for (const con of data.constraints) out.push(`  - ${con}`);
  }
  if (data.gitStatus.length > 0) {
    const compact = data.gitStatus.map((entry) => `\`${entry}\``).join(', ');
    out.push(`- **${isZh ? 'Git 状态' : 'Git State'}** (${data.gitStatus.length}): ${compact}`);
  }
  if (data.modifiedFiles.length > 0) {
    const estRemaining =
      1 +
      data.modifiedFiles.length +
      (data.verificationStatus.lastChecks.length > 0 ? 1 : 0) +
      (data.commandSignals.length > 0 ? 1 + data.commandSignals.length : 0) +
      (data.openItems.length > 0 ? 1 + data.openItems.length : 0) +
      1;
    out.push(`- **${isZh ? '近期变更文件 (Modified Files)' : 'Modified Files'}**:`);
    if (out.length + estRemaining <= ANCHOR_MAX_LINES) {
      for (const f of data.modifiedFiles) out.push(`  - ${fmtFile(f)}`);
    } else {
      for (let i = 0; i < data.modifiedFiles.length; i += 2) {
        const pair = data.modifiedFiles.slice(i, i + 2).map(fmtFile).join(', ');
        out.push(`  - ${pair}`);
      }
    }
  }
  if (data.verificationStatus.status !== 'unknown' || data.verificationStatus.lastChecks.length > 0) {
    const badge = data.verificationStatus.status.toUpperCase();
    const checks = data.verificationStatus.lastChecks.join('; ');
    out.push(
      `- **${isZh ? '验证状态 (Verification)' : 'Verification'}**: \`${badge}\`${checks ? ` — ${checks}` : ''}`
    );
  }
  if (data.commandSignals.length > 0) {
    out.push(`- **${isZh ? '近期命令与报错 (Commands & Errors)' : 'Commands & Errors'}**:`);
    for (const sig of data.commandSignals) out.push(`  - ${sig}`);
  }
  if (data.openItems.length > 0) {
    out.push(`- **${isZh ? '未完事项 (Open Items)' : 'Open Items'}**:`);
    for (const item of data.openItems) out.push(`  - ${item}`);
  }
  if (data.recoveryInstruction) {
    out.push(`- **${isZh ? '恢复指令 (Resume)' : 'Resume'}**: ${data.recoveryInstruction}`);
  }
  return out;
}

function fitAnchorToBudget(
  input: RenderSectionsInput,
  tokenBudget: number
): { lines: string[]; markdown: string; estimatedTokens: number } {
  const state: RenderSectionsInput = {
    ...input,
    latestIntents: [...input.latestIntents],
    decisions: [...input.decisions],
    constraints: [...input.constraints],
    gitStatus: [...input.gitStatus],
    modifiedFiles: [...input.modifiedFiles],
    commandSignals: [...input.commandSignals],
    verificationStatus: {
      status: input.verificationStatus.status,
      lastChecks: [...input.verificationStatus.lastChecks],
    },
    openItems: [...input.openItems],
  };

  const fits = (lines: string[]): { ok: boolean; md: string; tok: number } => {
    const md = lines.join('\n') + '\n';
    const tok = estimateTokens(md);
    return { ok: lines.length <= ANCHOR_MAX_LINES && tok <= tokenBudget, md, tok };
  };

  // Deterministically trim lowest-priority tail items while preserving Header, Context, Goal, Constraints, Open Items & Resume!
  const trimSteps: Array<() => boolean> = [
    // 1. Trim older passing command signals first (keep failures!)
    () => {
      const idx = [...state.commandSignals].reverse().findIndex((s) => s.startsWith('[OK]'));
      if (idx === -1) return false;
      state.commandSignals.splice(state.commandSignals.length - 1 - idx, 1);
      return true;
    },
    // 2. Trim extra git status entries beyond 5
    () => {
      if (state.gitStatus.length <= 5) return false;
      state.gitStatus.pop();
      return true;
    },
    // 3. Trim older modified files beyond 6
    () => {
      if (state.modifiedFiles.length <= 6) return false;
      state.modifiedFiles.pop();
      return true;
    },
    // 4. Trim older recent requests
    () => {
      if (state.latestIntents.length <= 1) return false;
      state.latestIntents.shift();
      return true;
    },
    // 5. Trim extra verification checks beyond 1
    () => {
      if (state.verificationStatus.lastChecks.length <= 1) return false;
      state.verificationStatus.lastChecks.pop();
      return true;
    },
    // 6. Trim remaining command signals down to 2
    () => {
      if (state.commandSignals.length <= 2) return false;
      state.commandSignals.pop();
      return true;
    },
    // 7. Trim decisions beyond 2
    () => {
      if (state.decisions.length <= 2) return false;
      state.decisions.pop();
      return true;
    },
    // 8. Trim modified files down to 4
    () => {
      if (state.modifiedFiles.length <= 4) return false;
      state.modifiedFiles.pop();
      return true;
    },
    // 9. Trim remaining git status
    () => {
      if (state.gitStatus.length === 0) return false;
      state.gitStatus.pop();
      return true;
    },
    // 10. Trim constraints beyond 3
    () => {
      if (state.constraints.length <= 3) return false;
      state.constraints.pop();
      return true;
    },
    // 11. Trim latestIntents completely if still tight
    () => {
      if (state.latestIntents.length === 0) return false;
      state.latestIntents.pop();
      return true;
    },
    // 12. Trim decisions completely if still tight
    () => {
      if (state.decisions.length === 0) return false;
      state.decisions.pop();
      return true;
    },
    // 13. Trim commandSignals down to 1
    () => {
      if (state.commandSignals.length <= 1) return false;
      state.commandSignals.pop();
      return true;
    },
    // 14. Trim openItems beyond 1
    () => {
      if (state.openItems.length <= 1) return false;
      state.openItems.pop();
      return true;
    },
    // 15. Trim modifiedFiles down to 2
    () => {
      if (state.modifiedFiles.length <= 2) return false;
      state.modifiedFiles.pop();
      return true;
    },
    // 16. Trim constraints down to 1
    () => {
      if (state.constraints.length <= 1) return false;
      state.constraints.pop();
      return true;
    },
  ];

  let lines = renderAnchorV2Lines(state);
  let check = fits(lines);
  let guard = 0;
  while (!check.ok && guard++ < 80) {
    let trimmed = false;
    for (const step of trimSteps) {
      if (step()) {
        trimmed = true;
        break;
      }
    }
    if (!trimmed) break;
    lines = renderAnchorV2Lines(state);
    check = fits(lines);
  }

  // Final hard guard: guarantee <= 35 lines and <= tokenBudget even under extreme tiny custom budgets
  if (lines.length > ANCHOR_MAX_LINES) {
    const resumeLine = lines.find((l) => /^- \*\*(?:恢复指令|Resume)/.test(l));
    lines = lines.slice(0, resumeLine ? ANCHOR_MAX_LINES - 1 : ANCHOR_MAX_LINES);
    if (resumeLine && !lines.includes(resumeLine)) {
      lines.push(resumeLine);
    }
  }
  let md = lines.join('\n') + '\n';
  let tok = estimateTokens(md);
  while (tok > tokenBudget && lines.length > 3) {
    // Drop the second-to-last line so Resume stays intact at the end
    lines.splice(lines.length - 2, 1);
    md = lines.join('\n') + '\n';
    tok = estimateTokens(md);
  }

  return { lines, markdown: md, estimatedTokens: tok };
}

/**
 * Pure deterministic Anchor v2 extractor supporting all 5 coding clients:
 * Claude Code, Antigravity, Codex, Gemini CLI, and Cursor transcripts.
 * Strictly <= 35 lines and <= tokenBudget (default 450 tok), 0 LLM cost, <20ms.
 */
export function extractAnchorFromTranscriptContent(
  content: string,
  opts?: ExtractAnchorOptions
): AnchorData {
  const lang: Lang = opts?.lang === 'zh' ? 'zh' : 'en';
  const tokenBudget = Math.max(120, Math.min(1200, Math.round(opts?.maxTokens ?? DEFAULT_ANCHOR_MAX_TOKENS)));
  let sessionId = opts?.sessionId || 'session';
  let cwd = opts?.cwd || '';
  let agent: AnchorAgent = opts?.agent ?? 'unknown';
  let peakContextTokens = 0;

  const userMessages: string[] = [];
  const assistantStatements: string[] = [];
  const modifiedFilesOrdered: string[] = []; // oldest -> newest
  const rawCommands: RawCmdEntry[] = [];
  const claudeCmdIndexById = new Map<string, number>();
  const codexCmdIndexById = new Map<string, number>();

  const trimmedContent = content.trim();

  // Handle single-JSON session objects (e.g. Gemini CLI `{ sessionId, projectPath, messages: [...] }` or generic `{ messages: [...] }`)
  let parsedObjs: Array<Record<string, unknown>> = [];
  let singleJsonHandled = false;
  if (trimmedContent.startsWith('{') && trimmedContent.endsWith('}')) {
    try {
      const root = JSON.parse(trimmedContent) as Record<string, unknown>;
      if (Array.isArray(root.messages)) {
        singleJsonHandled = true;
        if (typeof root.sessionId === 'string' && root.sessionId) sessionId = root.sessionId;
        if (typeof root.projectPath === 'string' && root.projectPath) cwd = root.projectPath;
        else if (typeof root.cwd === 'string' && root.cwd) cwd = root.cwd;
        if (agent === 'unknown') {
          agent =
            'projectHash' in root ||
            (root.messages as Array<Record<string, unknown>>).some(
              (m) => m && typeof m === 'object' && (m.type === 'gemini' || m.tokens !== undefined)
            )
              ? 'gemini'
              : 'cursor';
        }
        parsedObjs = (root.messages as unknown[]).filter(
          (m): m is Record<string, unknown> => Boolean(m) && typeof m === 'object' && !Array.isArray(m)
        );
      }
    } catch {
      // fall through to JSONL parsing
    }
  }

  if (!singleJsonHandled) {
    for (const line of content.split('\n')) {
      if (!line || line[0] !== '{') continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsedObjs.push(obj as Record<string, unknown>);
        }
      } catch {
        continue;
      }
    }
  }

  for (let idx = 0; idx < parsedObjs.length; idx++) {
    const obj = parsedObjs[idx];
    const type = String(obj.type ?? '');
    const role = String(obj.role ?? '').toLowerCase();

    if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
    if (typeof obj.session_id === 'string' && obj.session_id) sessionId = obj.session_id;
    if (typeof obj.conversation_id === 'string' && obj.conversation_id) sessionId = obj.conversation_id;
    if (typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;
    if (typeof obj.projectPath === 'string' && obj.projectPath) cwd = obj.projectPath;

    // 1. Antigravity JSONL format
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
      if (typeof obj.content === 'string' && obj.content.trim()) {
        assistantStatements.push(obj.content);
      }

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

        const fp = extractFilePathFromArgs(args);
        if (!cwd && fp && path.isAbsolute(fp)) {
          const info = findGitRepoInfo(path.dirname(fp));
          if (info) cwd = info.repoRoot;
        }

        if (EDIT_TOOL_NAMES.has(name) && fp) {
          modifiedFilesOrdered.push(fp);
        }

        if (CMD_TOOL_NAMES.has(name)) {
          const cmd = extractCommandFromArgs(args);
          if (cmd) {
            const head = resultText.slice(0, 800);
            const explicitExitZero =
              gen?.status !== 'ERROR' && /Command exited with code 0\b/i.test(head);
            const isErr =
              gen?.status === 'ERROR' ||
              /Command exited with code [1-9]/i.test(head) ||
              (!explicitExitZero && ERR_SIGNAL_REGEX.test(resultText.slice(0, 4000)));
            rawCommands.push({
              id: `agy-${idx}-${k}`,
              cmd: summarizeShellCommand(cmd, 75),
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

    // 2. Codex CLI rollout JSONL format
    if (type === 'session_meta' || type === 'turn_context') {
      agent = 'codex';
      const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : obj) as Record<string, unknown>;
      if (typeof payload.id === 'string' && payload.id) sessionId = payload.id;
      if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd;
      continue;
    }

    if (type === 'response_item') {
      agent = 'codex';
      const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : obj) as Record<string, unknown>;
      const pType = String(payload.type ?? '');
      if (pType === 'message' && payload.role === 'user') {
        const text = cleanUserText(extractTextBlock(payload.content));
        if (text) userMessages.push(text);
      } else if (pType === 'message' && payload.role === 'assistant') {
        const text = extractTextBlock(payload.content);
        if (text.trim()) assistantStatements.push(text);
      } else if (pType === 'function_call' && typeof payload.call_id === 'string') {
        const name = String(payload.name ?? '').toLowerCase();
        let args: Record<string, unknown> = {};
        if (typeof payload.arguments === 'string') {
          try {
            const parsed = JSON.parse(payload.arguments);
            if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
          } catch {
            // raw patch string for apply_patch
            if (name === 'apply_patch') {
              modifiedFilesOrdered.push(...extractPatchFiles(payload.arguments));
            }
          }
        } else if (payload.arguments && typeof payload.arguments === 'object') {
          args = payload.arguments as Record<string, unknown>;
        }

        if (name === 'apply_patch') {
          const patchStr =
            typeof args.patch === 'string'
              ? args.patch
              : typeof args.input === 'string'
                ? args.input
                : typeof payload.arguments === 'string'
                  ? payload.arguments
                  : '';
          modifiedFilesOrdered.push(...extractPatchFiles(patchStr));
        } else {
          const fp = extractFilePathFromArgs(args);
          if (EDIT_TOOL_NAMES.has(name) && fp) {
            modifiedFilesOrdered.push(fp);
          }
        }

        if (CMD_TOOL_NAMES.has(name)) {
          const cmd = extractCommandFromArgs(args);
          if (cmd && !codexCmdIndexById.has(payload.call_id)) {
            codexCmdIndexById.set(payload.call_id, rawCommands.length);
            rawCommands.push({
              id: payload.call_id,
              cmd: summarizeShellCommand(cmd, 75),
              isError: false,
              snippet: '',
            });
          }
        }
      } else if (pType === 'function_call_output' && typeof payload.call_id === 'string') {
        const outText =
          typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '');
        const explicitExitZero = /(?:exit code|exited with code)[:\s]+0\b/i.test(outText.slice(0, 320));
        const isErr =
          /(?:exit code|exited with code)[:\s]+[1-9]/i.test(outText.slice(0, 320)) ||
          (!explicitExitZero && ERR_SIGNAL_REGEX.test(outText.slice(0, 4000)));
        const cmdIdx = codexCmdIndexById.get(payload.call_id);
        if (cmdIdx !== undefined && isErr) {
          rawCommands[cmdIdx].isError = true;
          rawCommands[cmdIdx].snippet = pickFirstErrorSnippet(outText);
        }
      }
      continue;
    }

    if (type === 'event_msg') {
      const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : obj) as Record<string, unknown>;
      if (payload.type === 'token_count') {
        agent = 'codex';
        const info = payload.info as Record<string, unknown> | undefined;
        const last = info?.last_token_usage as Record<string, unknown> | undefined;
        const tot = info?.total_token_usage as Record<string, unknown> | undefined;
        const ctx = last
          ? Number(last.input_tokens || 0) + Number(last.cached_input_tokens || 0)
          : tot
            ? Number(tot.input_tokens || 0)
            : 0;
        if (ctx > peakContextTokens) peakContextTokens = ctx;
      }
      continue;
    }

    // 3. Claude Code format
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
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            assistantStatements.push(b.text);
          }
          if (b.type !== 'tool_use' || typeof b.name !== 'string') continue;
          const name = b.name.toLowerCase();
          const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
          const fp = extractFilePathFromArgs(input);
          if (EDIT_TOOL_NAMES.has(name) && fp) {
            modifiedFilesOrdered.push(fp);
          }
          if (CMD_TOOL_NAMES.has(name)) {
            const cmd = extractCommandFromArgs(input);
            if (cmd) {
              const tuId = typeof b.id === 'string' ? b.id : `cc-${idx}`;
              if (!claudeCmdIndexById.has(tuId)) {
                claudeCmdIndexById.set(tuId, rawCommands.length);
                rawCommands.push({
                  id: tuId,
                  cmd: cleanSingleLine(cmd, 75),
                  isError: false,
                  snippet: '',
                });
              }
            }
          }
        }
      }
      continue;
    }

    // 4. Gemini CLI & 5. Cursor generic chat message formats
    const lowerType = type.toLowerCase();
    if (lowerType === 'user' || (!type && role === 'user')) {
      if (agent === 'unknown') agent = 'cursor';
      const text = cleanUserText(extractTextBlock(obj.content ?? obj.text));
      if (text) userMessages.push(text);
      continue;
    }

    if (
      lowerType === 'gemini' ||
      lowerType === 'model' ||
      lowerType === 'assistant' ||
      (!type && (role === 'assistant' || role === 'model'))
    ) {
      if (lowerType === 'gemini' || obj.tokens !== undefined || obj.usageMetadata !== undefined) {
        agent = 'gemini';
      } else if (agent === 'unknown') {
        agent = 'cursor';
      }

      const text = extractTextBlock(obj.content ?? obj.text);
      if (text.trim()) assistantStatements.push(text);

      const tok = (obj.tokens ?? obj.usageMetadata ?? obj.usage) as Record<string, unknown> | undefined;
      if (tok && typeof tok === 'object') {
        const rawIn = Number(tok.input ?? tok.promptTokenCount ?? tok.input_tokens ?? 0);
        const cached = Number(tok.cached ?? tok.cachedContentTokenCount ?? tok.cache_read_input_tokens ?? 0);
        const toolTok = Number(tok.tool ?? tok.toolUsePromptTokenCount ?? 0);
        const ctx = rawIn >= cached ? rawIn + toolTok : rawIn + cached + toolTok;
        if (ctx > peakContextTokens) peakContextTokens = ctx;
      }

      const rawToolCalls = Array.isArray(obj.toolCalls)
        ? (obj.toolCalls as Array<Record<string, unknown>>)
        : Array.isArray(obj.tool_calls)
          ? (obj.tool_calls as Array<Record<string, unknown>>)
          : [];
      for (let k = 0; k < rawToolCalls.length; k++) {
        const tc = rawToolCalls[k];
        if (!tc || typeof tc !== 'object') continue;
        const name = String(tc.name ?? '').toLowerCase();
        const args = (tc.args && typeof tc.args === 'object'
          ? tc.args
          : tc.arguments && typeof tc.arguments === 'object'
            ? tc.arguments
            : {}) as Record<string, unknown>;
        const fp = extractFilePathFromArgs(args);
        if (!cwd && fp && path.isAbsolute(fp)) {
          const info = findGitRepoInfo(path.dirname(fp));
          if (info) cwd = info.repoRoot;
        }
        if (EDIT_TOOL_NAMES.has(name) && fp) {
          modifiedFilesOrdered.push(fp);
        }
        if (CMD_TOOL_NAMES.has(name)) {
          const cmd = extractCommandFromArgs(args);
          const resText =
            typeof tc.result === 'string'
              ? tc.result
              : typeof tc.resultDisplay === 'string'
                ? tc.resultDisplay
                : tc.result
                  ? JSON.stringify(tc.result)
                  : '';
          if (cmd) {
            const isErr =
              tc.status === 'error' || Boolean(tc.error) || ERR_SIGNAL_REGEX.test(resText.slice(0, 4000));
            rawCommands.push({
              id: `gc-${idx}-${k}`,
              cmd: cleanSingleLine(cmd, 75),
              isError: isErr,
              snippet: isErr ? pickFirstErrorSnippet(resText) : '',
            });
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
  const failingRaw: RawCmdEntry[] = [];
  const verifyEntries: RawCmdEntry[] = [];

  for (let i = rawCommands.length - 1; i >= 0; i--) {
    const entry = rawCommands[i];
    if (VERIFY_CMD_REGEX.test(entry.cmd) && verifyEntries.length < 3) {
      verifyEntries.push(entry);
    }
    const lineStr = entry.isError
      ? `[FAIL] \`${entry.cmd}\`${entry.snippet ? ` -> ${entry.snippet}` : ''}`
      : `[OK] \`${entry.cmd}\``;
    const dedupKey = `${entry.isError ? 'E' : 'O'}:${entry.cmd.toLowerCase()}:${entry.snippet.slice(0, 40).toLowerCase()}`;
    if (seenCmdKeys.has(dedupKey)) continue;
    seenCmdKeys.add(dedupKey);
    if (entry.isError) {
      if (failingCmds.length < 5) {
        failingCmds.push(lineStr);
        failingRaw.push(entry);
      }
    } else if (passingCmds.length < 5) {
      passingCmds.push(lineStr);
    }
  }
  const commandSignals = [...failingCmds, ...passingCmds].slice(0, 5);

  // Derive deterministic Verification Status from recent test/build/typecheck/lint commands
  const verificationStatus: AnchorVerificationStatus = {
    status:
      verifyEntries.length === 0
        ? 'unknown'
        : verifyEntries[0].isError
          ? 'fail'
          : 'pass',
    lastChecks: verifyEntries.slice(0, 2).map((e) => `${e.isError ? 'FAIL' : 'PASS'} \`${cleanSingleLine(e.cmd, 45)}\``),
  };

  // Extract initial goal, latest 3 substantial non-slash intents (<=115 chars each)
  const substantialMsgs = userMessages.filter((m) => {
    const trimmed = m.trim();
    if (!trimmed || trimmed.startsWith('/')) return false;
    if (TRIVIAL_INTENT_REGEX.test(trimmed)) return false;
    return true;
  });

  const initialGoal = substantialMsgs.length > 0 ? cleanSingleLine(substantialMsgs[0], 115) : '';

  const latestIntents: string[] = [];
  const seenIntents = new Set<string>();
  if (initialGoal) seenIntents.add(initialGoal.toLowerCase());
  for (let i = substantialMsgs.length - 1; i >= 0; i--) {
    const cleaned = cleanSingleLine(substantialMsgs[i], 115);
    const key = cleaned.toLowerCase();
    if (!cleaned || seenIntents.has(key)) continue;
    seenIntents.add(key);
    latestIntents.push(cleaned);
    if (latestIntents.length >= 3) break;
  }
  latestIntents.reverse();

  const splitIntoClauses = (text: string): string[] =>
    text
      .split(/(?:[\n;。；]+|(?<!(?:^|\s)\d{1,2})\.(?:\s+|$))/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);

  const HARD_CONSTRAINT_REGEX =
    /(?:不要|别|必须|不能|严禁|只改|禁止|切勿|千万别|\bdon't\b|\bdo not\b|\bnever\b|\bmust\b|\bavoid\b|\bwithout\b)/i;

  // Extract locked-in decisions from user + concise assistant statements (max 3)
  const decisions: string[] = [];
  const seenDecisions = new Set<string>();
  const decisionSources = [...userMessages, ...assistantStatements.slice(-12)];
  for (let i = decisionSources.length - 1; i >= 0; i--) {
    const text = decisionSources[i].replace(/```[\s\S]*?```/g, ' ');
    const clauses = splitIntoClauses(text).filter((s) => s.length >= 6 && s.length <= 220);
    for (const clause of clauses) {
      if (!DECISION_CUE_REGEX.test(clause)) continue;
      const cleaned = cleanSingleLine(clause, 110);
      const key = cleaned.toLowerCase();
      if (!cleaned || seenDecisions.has(key)) continue;
      seenDecisions.add(key);
      decisions.push(cleaned);
      if (decisions.length >= 3) break;
    }
    if (decisions.length >= 3) break;
  }

  // Extract explicit constraints (max 5)
  const constraints: string[] = [];
  const seenConstraints = new Set<string>();
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const clauses = splitIntoClauses(userMessages[i]);
    for (const clause of clauses) {
      if (!CONSTRAINT_CUE_REGEX.test(clause)) continue;
      const cleaned = cleanSingleLine(clause, 110);
      const key = cleaned.toLowerCase();
      if (!cleaned || seenConstraints.has(key)) continue;
      if (seenDecisions.has(key) && !HARD_CONSTRAINT_REGEX.test(clause)) continue;
      seenConstraints.add(key);
      constraints.push(cleaned);
      if (constraints.length >= 5) break;
    }
    if (constraints.length >= 5) break;
  }

  const projectName = cwd ? path.basename(cwd.replace(/[/\\]+$/, '')) || cwd : 'workspace';
  const branch = readGitBranchFast(cwd);
  const gitStatus = opts?.includeGitStatus !== false ? readGitWorkingStatusFast(cwd, 10) : [];

  // Derive concise open items (unresolved failures -> latest pending request -> dirty files)
  const openItems: string[] = [];
  const seenOpen = new Set<string>();
  for (const fail of failingRaw.slice(0, 2)) {
    const item = cleanSingleLine(
      lang === 'zh'
        ? `修复失败命令 \`${fail.cmd}\`${fail.snippet ? `: ${fail.snippet}` : ''}`
        : `Fix failing \`${fail.cmd}\`${fail.snippet ? `: ${fail.snippet}` : ''}`,
      110
    );
    if (!seenOpen.has(item.toLowerCase())) {
      seenOpen.add(item.toLowerCase());
      openItems.push(item);
    }
  }
  if (openItems.length === 0 && latestIntents.length > 0) {
    openItems.push(cleanSingleLine(latestIntents[latestIntents.length - 1], 110));
  } else if (openItems.length === 0 && gitStatus.length > 0) {
    openItems.push(
      lang === 'zh'
        ? `检查并验证当前 ${gitStatus.length} 个未提交变更文件`
        : `Verify and finalize ${gitStatus.length} uncommitted workspace change(s)`
    );
  }

  const topFile = modifiedFiles[0];
  const recoveryInstruction =
    lang === 'zh'
      ? failingRaw.length > 0
        ? `勿盲目重读未改文件；直接从修复 \`${failingRaw[0].cmd}\`${topFile ? `（重点看 \`${topFile}\`）` : ''} 继续。`
        : topFile
          ? `勿重读未改文件；直接基于 \`${topFile}\` 与上述目标/约束继续推进。`
          : '直接按上述目标与约束继续，必要时用 `tokenfat --digest` 或 `tokenfat read` 精准读取。'
      : failingRaw.length > 0
        ? `Do not re-read unchanged files; resume by fixing \`${failingRaw[0].cmd}\`${topFile ? ` (start in \`${topFile}\`)` : ''}.`
        : topFile
          ? `Do not re-read unchanged files; continue directly from \`${topFile}\` honoring the goal & constraints above.`
          : 'Continue directly from the goal & constraints above; use `tokenfat --digest` or `tokenfat read` for targeted reads.';

  const nowIso = new Date(opts?.nowMs ?? Date.now()).toISOString();
  const shortTs = nowIso.slice(0, 16).replace('T', ' ') + ' UTC';
  const peakStr = peakContextTokens >= 1000 ? `${Math.round(peakContextTokens / 1000)}K` : `${peakContextTokens}`;

  const fitted = fitAnchorToBudget(
    {
      lang,
      projectName,
      agent,
      branch,
      peakStr,
      shortTs,
      initialGoal,
      latestIntents,
      decisions,
      constraints,
      gitStatus,
      modifiedFiles,
      modifiedFileCounts,
      commandSignals,
      verificationStatus,
      openItems,
      recoveryInstruction,
    },
    tokenBudget
  );

  return {
    schemaVersion: ANCHOR_SCHEMA_VERSION,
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
    decisions,
    constraints,
    modifiedFiles,
    modifiedFileCounts,
    commandSignals,
    verificationStatus,
    openItems,
    recoveryInstruction,
    lang,
    estimatedTokens: fitted.estimatedTokens,
    tokenBudget,
    markdown: fitted.markdown,
    lines: fitted.lines.length,
  };
}

/**
 * Builds a deterministic Anchor v2 directly from workspace git state when a client hook
 * (such as Cursor's `preCompact`) does not expose a readable transcript file.
 */
export function buildWorkspaceFallbackAnchor(opts: {
  cwd: string;
  sessionId?: string;
  agent?: AnchorAgent;
  goal?: string;
  peakContextTokens?: number;
  lang?: Lang;
  maxTokens?: number;
  nowMs?: number;
}): AnchorData {
  const synthetic = opts.goal
    ? JSON.stringify({ role: 'user', content: opts.goal }) + '\n'
    : '';
  const anchor = extractAnchorFromTranscriptContent(synthetic, {
    sessionId: opts.sessionId || `cwd-${computeCwdHash(opts.cwd)}`,
    cwd: opts.cwd,
    agent: opts.agent ?? 'unknown',
    nowMs: opts.nowMs,
    includeGitStatus: true,
    lang: opts.lang,
    maxTokens: opts.maxTokens,
  });
  if (opts.peakContextTokens && opts.peakContextTokens > anchor.peakContextTokens) {
    anchor.peakContextTokens = opts.peakContextTokens;
  }
  return anchor;
}

/**
 * Deterministic parser for Anchor v1 and v2 markdown (round-trip safe for EN & ZH).
 */
export function parseAnchorMarkdown(markdown: string): ParsedAnchorSummary {
  const rawLines = markdown
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  const header = rawLines[0] ?? '';
  const schemaVersion: 1 | 2 = /\bv2\b/i.test(header) ? 2 : 1;

  let contextLine = '';
  let projectName = '';
  let agent: AnchorAgent = 'unknown';
  let branch = '';
  let goal = '';
  const recentRequests: string[] = [];
  const decisions: string[] = [];
  const constraints: string[] = [];
  const modifiedFiles: string[] = [];
  const gitState: string[] = [];
  let verificationStatus: 'pass' | 'fail' | 'unknown' = 'unknown';
  const verificationChecks: string[] = [];
  const openItems: string[] = [];
  let recoveryInstruction = '';

  type Section =
    | 'none'
    | 'requests'
    | 'decisions'
    | 'constraints'
    | 'files'
    | 'commands'
    | 'open';
  let section: Section = 'none';

  for (const line of rawLines.slice(1)) {
    const topMatch = /^-\s+\*\*(.+?)\*\*(?:\s*\(\d+\))?:\s*(.*)$/.exec(line);
    if (topMatch) {
      const label = topMatch[1].toLowerCase();
      const rest = topMatch[2].trim();
      section = 'none';

      if (label.includes('context')) {
        contextLine = rest;
        const projM = /^`([^`]+)`/.exec(rest);
        if (projM) projectName = projM[1];
        const branchM = /branch\s+`([^`]+)`/i.exec(rest);
        if (branchM) branch = branchM[1];
        for (const candidate of ANCHOR_SUPPORTED_CLIENTS) {
          if (new RegExp(`·\\s*${candidate}\\b`, 'i').test(rest)) {
            agent = candidate;
            break;
          }
        }
      } else if (label.includes('goal') || label.includes('目标')) {
        goal = rest;
      } else if (label.includes('recent') && (label.includes('request') || label.includes('诉求'))) {
        section = 'requests';
      } else if (label.includes('decision') || label.includes('决策')) {
        section = 'decisions';
      } else if (label.includes('constraint') || label.includes('约束')) {
        section = 'constraints';
      } else if (label.includes('git')) {
        const matches = [...rest.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        gitState.push(...matches);
      } else if (label.includes('modified files') || label.includes('变更文件')) {
        section = 'files';
      } else if (label.includes('verification') || label.includes('验证')) {
        if (/`PASS`/i.test(rest)) verificationStatus = 'pass';
        else if (/`FAIL`/i.test(rest)) verificationStatus = 'fail';
        const afterDash = rest.split(/—|--/).slice(1).join('—').trim();
        if (afterDash) {
          verificationChecks.push(...afterDash.split(/;\s*/).filter(Boolean));
        }
      } else if (label.includes('command') || label.includes('命令')) {
        section = 'commands';
      } else if (label.includes('open item') || label.includes('未完')) {
        section = 'open';
      } else if (label.includes('resume') || label.includes('恢复')) {
        recoveryInstruction = rest;
      }
      continue;
    }

    const subMatch = /^\s+-\s+(.+)$/.exec(line);
    if (subMatch) {
      const val = subMatch[1].trim();
      if (section === 'requests') recentRequests.push(val);
      else if (section === 'decisions') decisions.push(val);
      else if (section === 'constraints') constraints.push(val);
      else if (section === 'files') {
        const backticks = [...val.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        if (backticks.length > 0) modifiedFiles.push(...backticks);
        else modifiedFiles.push(val);
      } else if (section === 'open') {
        openItems.push(val);
      } else if (section === 'commands') {
        verificationChecks.push(val);
      }
    }
  }

  return {
    schemaVersion,
    header,
    contextLine,
    projectName,
    agent,
    branch,
    goal,
    recentRequests,
    decisions,
    constraints,
    modifiedFiles,
    gitState,
    verificationStatus,
    verificationChecks,
    openItems,
    recoveryInstruction,
    lines: rawLines.length,
    estimatedTokens: estimateTokens(markdown),
  };
}

export function extractAnchorFromTranscriptFile(
  transcriptPath: string,
  opts?: ExtractAnchorOptions
): AnchorData | null {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const text = readTranscriptWindow(transcriptPath);
    const inferredSessionId =
      opts?.sessionId || path.basename(transcriptPath).replace(/\.(?:jsonl|json)$/i, '');
    return extractAnchorFromTranscriptContent(text, {
      ...opts,
      sessionId: inferredSessionId,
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
  anchor: AnchorData,
  anchorsDirOverride?: string
): { sessionAnchorPath: string; cwdAnchorPath?: string } {
  const anchorsDir = anchorsDirOverride || getAnchorsDir(homeDir);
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

function appendSavingsEvent(savingsFile: string, payload: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(savingsFile), { recursive: true });
    fs.appendFileSync(savingsFile, JSON.stringify({ ts: Date.now(), ...payload }) + '\n', 'utf8');
  } catch {
    // fail-open
  }
}

/**
 * Finds the most relevant local transcript for the workspace (or `--project`) across ALL 5 clients
 * (Claude Code, Antigravity, Codex, Gemini CLI, Cursor cached anchors) and builds Anchor v2.
 */
export function findAndBuildWorkspaceAnchor(
  homeDir: string,
  cwd: string,
  projectFilter?: string,
  opts?: { lang?: Lang; maxTokens?: number; includeGitStatus?: boolean; preferredAgent?: AnchorAgent; persist?: boolean }
): WorkspaceAnchorLookupResult {
  const candidates: Array<{ file: string; mtimeMs: number; agent: AnchorAgent; sessionId: string }> = [];

  // 1. Claude Code (~/.claude/projects/**/*.jsonl)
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

  // 2. Antigravity (~/.gemini/antigravity*/brain/<id>/.system_generated/logs/transcript.jsonl)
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

  // 3. Codex CLI (~/.codex/sessions/**/*.jsonl)
  const codexDir = getCodexSessionsDir(homeDir);
  if (fs.existsSync(codexDir)) {
    const files = walkFiles(codexDir, (p) => p.endsWith('.jsonl'), 5, 1500);
    for (const f of files) {
      const st = safeStat(f);
      if (st && st.size > 0 && st.size <= 50_000_000) {
        candidates.push({ file: f, mtimeMs: st.mtimeMs, agent: 'codex', sessionId: path.basename(f, '.jsonl') });
      }
    }
  }

  // 4. Gemini CLI (~/.gemini/tmp/*/chats/*.{json,jsonl})
  const geminiTmpDir = getGeminiTmpDir(homeDir);
  if (fs.existsSync(geminiTmpDir)) {
    const files = walkFiles(
      geminiTmpDir,
      (p) => p.includes(`${path.sep}chats${path.sep}`) && (p.endsWith('.json') || p.endsWith('.jsonl')),
      4,
      1500
    );
    for (const f of files) {
      const st = safeStat(f);
      if (st && st.size > 0 && st.size <= 40_000_000) {
        candidates.push({
          file: f,
          mtimeMs: st.mtimeMs,
          agent: 'gemini',
          sessionId: path.basename(f).replace(/\.(?:jsonl|json)$/i, ''),
        });
      }
    }
  }

  // 5. Cursor optional local transcripts (~/.cursor/transcripts/*.{json,jsonl})
  const cursorTranscriptsDir = path.join(homeDir, '.cursor', 'transcripts');
  if (fs.existsSync(cursorTranscriptsDir)) {
    const files = walkFiles(cursorTranscriptsDir, (p) => p.endsWith('.json') || p.endsWith('.jsonl'), 3, 500);
    for (const f of files) {
      const st = safeStat(f);
      if (st && st.size > 0 && st.size <= 40_000_000) {
        candidates.push({
          file: f,
          mtimeMs: st.mtimeMs,
          agent: 'cursor',
          sessionId: path.basename(f).replace(/\.(?:jsonl|json)$/i, ''),
        });
      }
    }
  }

  candidates.sort((a, b) => {
    if (opts?.preferredAgent && opts.preferredAgent !== 'unknown') {
      const aPref = a.agent === opts.preferredAgent ? 1 : 0;
      const bPref = b.agent === opts.preferredAgent ? 1 : 0;
      if (aPref !== bPref) return bPref - aPref;
    }
    return b.mtimeMs - a.mtimeMs;
  });

  const normCwd = normalizeComparablePath(cwd);
  const cwdBase = path.basename(normCwd);
  const filterLower = projectFilter?.trim().toLowerCase();

  let fallbackAnchor: { anchor: AnchorData; file: string } | undefined;

  for (const cand of candidates.slice(0, 40)) {
    const anchor = extractAnchorFromTranscriptFile(cand.file, {
      sessionId: cand.sessionId,
      agent: cand.agent,
      lang: opts?.lang,
      maxTokens: opts?.maxTokens,
      includeGitStatus: opts?.includeGitStatus,
    });
    if (!anchor) continue;
    const anchorCwdNorm = normalizeComparablePath(anchor.cwd);
    const anchorProjLower = anchor.projectName.toLowerCase();

    if (filterLower) {
      if (
        anchorCwdNorm.includes(filterLower) ||
        anchorProjLower.includes(filterLower) ||
        cand.file.toLowerCase().includes(filterLower)
      ) {
        const saved = opts?.persist !== false ? saveAnchorToDisk(homeDir, anchor) : undefined;
        return { found: true, anchor, anchorPath: saved?.sessionAnchorPath, sourceFile: cand.file };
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
      const saved = opts?.persist !== false ? saveAnchorToDisk(homeDir, anchor) : undefined;
      return { found: true, anchor, anchorPath: saved?.sessionAnchorPath, sourceFile: cand.file };
    }
  }

  // Fallback: cached workspace anchor (~/.tokenfat/anchors/cwd-<hash>.md)
  if (!filterLower) {
    const cachedPath = path.join(getAnchorsDir(homeDir), `cwd-${computeCwdHash(cwd)}.md`);
    if (fs.existsSync(cachedPath)) {
      try {
        const md = fs.readFileSync(cachedPath, 'utf8');
        const parsed = parseAnchorMarkdown(md);
        return {
          found: true,
          anchorPath: cachedPath,
          fromSavedCache: true,
          anchor: {
            schemaVersion: ANCHOR_SCHEMA_VERSION,
            sessionId: `cwd-${computeCwdHash(cwd)}`,
            agent: parsed.agent,
            cwd,
            projectName: parsed.projectName || path.basename(cwd) || cwd,
            branch: parsed.branch || readGitBranchFast(cwd),
            gitStatus: parsed.gitState.length > 0 ? parsed.gitState : readGitWorkingStatusFast(cwd, 10),
            timestampIso: new Date(fs.statSync(cachedPath).mtimeMs).toISOString(),
            peakContextTokens: 0,
            initialGoal: parsed.goal,
            latestIntents: parsed.recentRequests,
            decisions: parsed.decisions,
            constraints: parsed.constraints,
            modifiedFiles: parsed.modifiedFiles,
            modifiedFileCounts: {},
            commandSignals: parsed.verificationChecks,
            verificationStatus: {
              status: parsed.verificationStatus,
              lastChecks: parsed.verificationChecks.slice(0, 2),
            },
            openItems: parsed.openItems,
            recoveryInstruction: parsed.recoveryInstruction,
            lang: opts?.lang ?? 'en',
            estimatedTokens: parsed.estimatedTokens,
            tokenBudget: opts?.maxTokens ?? DEFAULT_ANCHOR_MAX_TOKENS,
            markdown: md,
            lines: parsed.lines,
          },
        };
      } catch {
        // ignore
      }
    }

    if (fallbackAnchor) {
      const saved = opts?.persist !== false ? saveAnchorToDisk(homeDir, fallbackAnchor.anchor) : undefined;
      return {
        found: true,
        anchor: fallbackAnchor.anchor,
        anchorPath: saved?.sessionAnchorPath,
        sourceFile: fallbackAnchor.file,
      };
    }
  }

  return { found: false };
}

/**
 * Shared single-source-of-truth refresh helper invoked by:
 * - PreCompact / PreCompress / preCompact / Stop hooks across all 5 clients
 * - `guard-hook.mjs` & `agy-guard-hook.mjs` silent refreshes at 150K/180K/240K
 */
export function refreshAnchorFromTranscript(input: RefreshAnchorInput = {}): AnchorData | null {
  const homeDir = input.homeDir || (input.anchorsDir ? path.dirname(path.dirname(input.anchorsDir)) : os.homedir());
  const anchorsDir = input.anchorsDir || getAnchorsDir(homeDir);
  const savingsFile = input.savingsFile || path.join(homeDir, '.tokenfat', 'savings.jsonl');

  let anchor: AnchorData | null = null;
  if (input.transcriptPath && fs.existsSync(input.transcriptPath)) {
    anchor = extractAnchorFromTranscriptFile(input.transcriptPath, {
      sessionId: input.sessionId,
      cwd: input.cwd,
      agent: input.agent,
      lang: input.lang,
      maxTokens: input.maxTokens,
    });
  } else if (input.cwd) {
    const lookup = findAndBuildWorkspaceAnchor(homeDir, input.cwd, undefined, {
      preferredAgent: input.agent,
      lang: input.lang,
      maxTokens: input.maxTokens,
    });
    if (lookup.found && lookup.anchor) {
      anchor = lookup.anchor;
      if (input.sessionId) anchor.sessionId = input.sessionId;
    } else {
      anchor = buildWorkspaceFallbackAnchor({
        cwd: input.cwd,
        sessionId: input.sessionId,
        agent: input.agent,
        lang: input.lang,
        maxTokens: input.maxTokens,
      });
    }
  }

  if (!anchor) return null;

  try {
    saveAnchorToDisk(homeDir, anchor, anchorsDir);
    if (input.logEvent) {
      appendSavingsEvent(savingsFile, {
        kind: 'compact-anchor',
        client: anchor.agent,
        target: anchor.projectName.slice(0, 80),
        savedTokens: 0,
        lines: anchor.lines,
        peakTokens: anchor.peakContextTokens,
      });
    }
  } catch {
    // fail-open
  }

  return anchor;
}

export function loadSavedAnchor(opts: {
  sessionId?: string;
  cwd?: string;
  transcriptPath?: string;
  homeDir?: string;
  anchorsDir?: string;
  maxAgeMs?: number;
  agent?: AnchorAgent;
}): string {
  const homeDir = opts.homeDir || (opts.anchorsDir ? path.dirname(path.dirname(opts.anchorsDir)) : os.homedir());
  const anchorsDir = opts.anchorsDir || getAnchorsDir(homeDir);
  const maxAgeMs = opts.maxAgeMs ?? ANCHOR_CACHE_MAX_AGE_MS;

  try {
    if (opts.sessionId) {
      const bySess = path.join(anchorsDir, `${sanitizeAnchorId(opts.sessionId)}.md`);
      if (fs.existsSync(bySess)) return fs.readFileSync(bySess, 'utf8');
    }
    if (opts.cwd) {
      const byCwd = path.join(anchorsDir, `cwd-${computeCwdHash(opts.cwd)}.md`);
      if (fs.existsSync(byCwd)) {
        const st = fs.statSync(byCwd);
        if (Date.now() - st.mtimeMs <= maxAgeMs) {
          return fs.readFileSync(byCwd, 'utf8');
        }
      }
    }
    if (opts.transcriptPath && fs.existsSync(opts.transcriptPath)) {
      const fresh = extractAnchorFromTranscriptFile(opts.transcriptPath, {
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        agent: opts.agent,
      });
      if (fresh) return fresh.markdown;
    }
  } catch {
    // fail-open
  }
  return '';
}

/**
 * Unified fail-open Hook CLI runner shared by all 5 clients (compiled into `dist/compact-anchor.mjs`).
 * Zero duplicated code between TS library and installed hook runtime!
 */
export function runCompactAnchorHookCli(
  argv: string[] = process.argv.slice(2),
  opts?: { homeDir?: string; stdinText?: string }
): { stdout: string; exitCode: number } {
  const getFlag = (name: string): string => {
    const idx = argv.indexOf(name);
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : '';
  };

  const phase = getFlag('--phase');
  const mode = getFlag('--mode');
  const clientRaw = getFlag('--client').toLowerCase();
  const explicitHome = getFlag('--home');
  const langRaw = getFlag('--lang').toLowerCase();

  const client: AnchorAgent = (ANCHOR_SUPPORTED_CLIENTS as readonly string[]).includes(clientRaw)
    ? (clientRaw as AnchorClientId)
    : 'claude';
  const lang: Lang = langRaw === 'zh' ? 'zh' : 'en';
  const isPre = phase === 'pre' || mode === 'pre-compact';
  const isPost = phase === 'post' || mode === 'post-compact';

  const homeDir = opts?.homeDir || explicitHome || os.homedir();
  const anchorsDir = getAnchorsDir(homeDir);
  const savingsFile = path.join(homeDir, '.tokenfat', 'savings.jsonl');

  let raw = '';
  if (typeof opts?.stdinText === 'string') {
    raw = opts.stdinText;
  } else {
    try {
      raw = fs.readFileSync(0, 'utf8');
    } catch {
      return { stdout: '', exitCode: 0 };
    }
  }

  let event: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      event = parsed as Record<string, unknown>;
    }
  } catch {
    return { stdout: '', exitCode: 0 };
  }

  const sessionId =
    typeof event.session_id === 'string' && event.session_id
      ? event.session_id
      : typeof event.conversation_id === 'string' && event.conversation_id
        ? event.conversation_id
        : typeof event.thread_id === 'string' && event.thread_id
          ? event.thread_id
          : typeof event.conversationId === 'string' && event.conversationId
            ? event.conversationId
            : '';

  const transcriptPath =
    typeof event.transcript_path === 'string' && event.transcript_path
      ? event.transcript_path
      : typeof event.transcriptPath === 'string' && event.transcriptPath
        ? event.transcriptPath
        : '';

  const workspaceRoots = Array.isArray(event.workspace_roots)
    ? event.workspace_roots.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  const cwd =
    typeof event.cwd === 'string' && event.cwd
      ? event.cwd
      : workspaceRoots[0] || '';

  if (isPre) {
    refreshAnchorFromTranscript({
      transcriptPath,
      sessionId,
      cwd,
      agent: client,
      homeDir,
      anchorsDir,
      savingsFile,
      logEvent: true,
      lang,
    });
    return { stdout: '', exitCode: 0 };
  }

  if (isPost) {
    const md = loadSavedAnchor({
      sessionId,
      cwd,
      transcriptPath,
      homeDir,
      anchorsDir,
      agent: client,
    });
    if (md && md.trim()) {
      appendSavingsEvent(savingsFile, {
        kind: 'compact-anchor-restore',
        client,
        target: (cwd ? path.basename(cwd) : sessionId || 'session').slice(0, 80),
        savedTokens: 0,
        lines: md.trim().split('\n').length,
      });

      if (client === 'cursor') {
        return {
          stdout: JSON.stringify({ additional_context: md.trim() }),
          exitCode: 0,
        };
      }
      if (client === 'antigravity') {
        return {
          stdout: JSON.stringify({
            injectSteps: [{ systemMessage: { systemMessage: md.trim() } }],
          }),
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: md.trim(),
          },
        }),
        exitCode: 0,
      };
    }
  }

  return { stdout: '', exitCode: 0 };
}

/**
 * Locates the compiled zero-dependency `dist/compact-anchor.mjs` bundle built by tsup
 * from `src/cure/compact-anchor-entry.ts` — single source of truth, ZERO duplicated JS template!
 */
export function resolveBundledCompactAnchorPath(): string | null {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const thisDir = path.dirname(thisFile);
    const candidates = [
      path.join(thisDir, 'compact-anchor.mjs'),
      path.resolve(thisDir, '..', 'dist', 'compact-anchor.mjs'),
      path.resolve(thisDir, '..', '..', 'dist', 'compact-anchor.mjs'),
      path.resolve(process.cwd(), 'dist', 'compact-anchor.mjs'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Returns the standalone zero-dependency `compact-anchor.mjs` bundle compiled from this exact TS module.
 * Eliminates all dual-code drift between `src/cure/compact-anchor.ts` and the installed hook script.
 */
export function buildCompactAnchorScript(_homeDir?: string): string {
  const bundled = resolveBundledCompactAnchorPath();
  if (!bundled) {
    throw new Error(
      'Compiled dist/compact-anchor.mjs bundle not found. Run `npm run build` to build single-source-of-truth hook artifacts.'
    );
  }
  return fs.readFileSync(bundled, 'utf8');
}

function detectAnchorTargets(
  homeDir: string,
  opts?: AnchorInstallOptions
): Record<AnchorClientId, boolean> {
  if (opts?.detected) {
    return {
      claude: Boolean(opts.detected.claudeCode),
      antigravity: Boolean(opts.detected.antigravity),
      codex: Boolean(opts.detected.codex),
      gemini: Boolean(opts.detected.geminiCli),
      cursor: Boolean(opts.detected.cursor),
    };
  }

  const claudeDetected = fs.existsSync(path.join(homeDir, '.claude'));
  const agyDetected =
    fs.existsSync(path.join(homeDir, '.gemini', 'config')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'antigravity')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-ide'));
  const codexDetected = fs.existsSync(path.join(homeDir, '.codex'));
  const geminiDetected =
    fs.existsSync(path.join(homeDir, '.gemini', 'tmp')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'settings.json')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'GEMINI.md'));
  const cursorDetected =
    fs.existsSync(path.join(homeDir, '.cursor')) ||
    fs.existsSync(path.join(homeDir, 'Library', 'Application Support', 'Cursor')) ||
    fs.existsSync(path.join(homeDir, '.config', 'Cursor')) ||
    fs.existsSync(path.join(homeDir, 'AppData', 'Roaming', 'Cursor'));

  if (!opts?.onlyIfClaudeExists && !opts?.onlyIfDetected) {
    // Backwards-compatible default: if caller passes no options at all, ensure Claude is enabled
    return {
      claude: true,
      antigravity: agyDetected,
      codex: codexDetected,
      gemini: geminiDetected,
      cursor: cursorDetected,
    };
  }

  return {
    claude: claudeDetected,
    antigravity: agyDetected,
    codex: codexDetected,
    gemini: geminiDetected,
    cursor: cursorDetected,
  };
}

function upsertHookArrayEntry(
  hooksObj: Record<string, unknown>,
  eventKey: string,
  newEntry: Record<string, unknown>
): void {
  const existing = Array.isArray(hooksObj[eventKey])
    ? [...(hooksObj[eventKey] as Array<Record<string, unknown>>)]
    : [];
  const filtered = existing.filter((e) => !JSON.stringify(e).includes(ANCHOR_MARKER));
  filtered.push(newEntry);
  hooksObj[eventKey] = filtered;
}

function stripHookEntriesFromJsonFile(
  filePath: string,
  eventKeys: readonly string[],
  removed: string[],
  opts?: { deleteEmptyFileIfOnlyVersion?: boolean }
): void {
  if (!fs.existsSync(filePath)) return;
  const parsed = safeReadJsonObject(filePath);
  if (!parsed.ok) return;

  const root = parsed.data;
  const hooks = root.hooks as Record<string, unknown> | undefined;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return;

  let dirty = false;
  for (const eventKey of eventKeys) {
    if (Array.isArray(hooks[eventKey])) {
      const before = (hooks[eventKey] as unknown[]).length;
      const after = (hooks[eventKey] as unknown[]).filter((e) => !JSON.stringify(e).includes(ANCHOR_MARKER));
      if (after.length !== before) {
        if (after.length === 0) delete hooks[eventKey];
        else hooks[eventKey] = after;
        dirty = true;
        removed.push(`${filePath} (${eventKey})`);
      }
    }
  }

  if (!dirty) return;

  if (Object.keys(hooks).length === 0) {
    delete root.hooks;
  }

  const remainingKeys = Object.keys(root);
  const onlyEmptyOrVersion =
    remainingKeys.length === 0 ||
    (opts?.deleteEmptyFileIfOnlyVersion === true &&
      remainingKeys.every((k) => k === 'version'));

  if (opts?.deleteEmptyFileIfOnlyVersion && onlyEmptyOrVersion) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch {
      // fall through to write
    }
  }

  fs.writeFileSync(filePath, JSON.stringify(root, null, 2) + '\n', 'utf8');
}

/**
 * Installs single-source-of-truth Anchor v2 (`~/.tokenfat/compact-anchor.mjs`) and native hooks
 * across all 5 supported coding clients (ONLY for detected clients; 0 persistent startup tokens):
 * 1. Claude Code (`~/.claude/settings.json`: PreCompact + SessionStart[compact])
 * 2. Antigravity (`~/.tokenfat/compact-anchor.mjs` imported by `agy-guard-hook.mjs`)
 * 3. Codex (`~/.codex/hooks.json`: Stop + SessionStart[compact])
 * 4. Gemini CLI (`~/.gemini/settings.json`: PreCompress + SessionStart[compact])
 * 5. Cursor (`~/.cursor/hooks.json`: preCompact + sessionStart)
 */
export function installCompactAnchorHooks(
  homeDir: string,
  opts?: AnchorInstallOptions
): AnchorInstallResult {
  const scriptPath = getCompactAnchorScriptPath(homeDir);
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  const targets = detectAnchorTargets(homeDir, opts);

  const clientStatus: Record<AnchorClientId, boolean> = {
    claude: false,
    antigravity: false,
    codex: false,
    gemini: false,
    cursor: false,
  };
  const updatedConfigs: string[] = [];
  const skippedWarnings: string[] = [];

  // Always write the single-source-of-truth compiled bundle when any client is targeted (or direct call)
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, buildCompactAnchorScript(homeDir), { encoding: 'utf8', mode: 0o755 });

  const nodeBin = resolveStableNodeBin();
  const baseCmd = formatNodeHookCommand(nodeBin, scriptPath);
  const langSuffix = opts?.lang === 'zh' ? ' --lang zh' : '';

  let claudeSkippedReason: string | undefined;

  // 1. Claude Code (~/.claude/settings.json)
  if (targets.claude) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const parsed = safeReadJsonObject(settingsPath);
    if (!parsed.ok) {
      claudeSkippedReason = `Skipped updating ${settingsPath} to preserve existing file: ${parsed.error}`;
      skippedWarnings.push(claudeSkippedReason);
    } else {
      const settings = parsed.data;
      const hooks = (settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
        ? { ...(settings.hooks as Record<string, unknown>) }
        : {}) as Record<string, unknown>;

      upsertHookArrayEntry(hooks, 'PreCompact', {
        matcher: 'auto|manual',
        hooks: [
          {
            type: 'command',
            command: `${baseCmd} --client claude --phase pre${langSuffix}`,
            timeout: 5,
          },
        ],
      });
      upsertHookArrayEntry(hooks, 'SessionStart', {
        matcher: 'compact',
        hooks: [
          {
            type: 'command',
            command: `${baseCmd} --client claude --phase post${langSuffix}`,
            timeout: 5,
          },
        ],
      });

      settings.hooks = hooks;
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
      clientStatus.claude = true;
      updatedConfigs.push(settingsPath);
    }
  }

  // 2. Antigravity (shares ~/.tokenfat/compact-anchor.mjs imported by agy-guard-hook.mjs)
  if (targets.antigravity) {
    clientStatus.antigravity = true;
  }

  // 3. Codex (~/.codex/hooks.json)
  if (targets.codex) {
    const codexHooksPath = path.join(homeDir, '.codex', 'hooks.json');
    fs.mkdirSync(path.dirname(codexHooksPath), { recursive: true });
    const parsed = safeReadJsonObject(codexHooksPath);
    if (!parsed.ok) {
      skippedWarnings.push(`Skipped updating ${codexHooksPath} to preserve existing file: ${parsed.error}`);
    } else {
      const cfg = parsed.data;
      const hooks = (cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks)
        ? { ...(cfg.hooks as Record<string, unknown>) }
        : {}) as Record<string, unknown>;

      upsertHookArrayEntry(hooks, 'Stop', {
        hooks: [
          {
            type: 'command',
            command: `${baseCmd} --client codex --phase pre${langSuffix}`,
            timeout: 5,
          },
        ],
      });
      upsertHookArrayEntry(hooks, 'SessionStart', {
        matcher: 'compact',
        hooks: [
          {
            type: 'command',
            command: `${baseCmd} --client codex --phase post${langSuffix}`,
            timeout: 5,
          },
        ],
      });

      cfg.hooks = hooks;
      fs.writeFileSync(codexHooksPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      clientStatus.codex = true;
      updatedConfigs.push(codexHooksPath);
    }
  }

  // 4. Gemini CLI (~/.gemini/settings.json: PreCompress + SessionStart[compact])
  if (targets.gemini) {
    const geminiSettingsPath = path.join(homeDir, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(geminiSettingsPath), { recursive: true });
    const parsed = safeReadJsonObject(geminiSettingsPath);
    if (!parsed.ok) {
      skippedWarnings.push(`Skipped updating ${geminiSettingsPath} to preserve existing file: ${parsed.error}`);
    } else {
      const cfg = parsed.data;
      const hooks = (cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks)
        ? { ...(cfg.hooks as Record<string, unknown>) }
        : {}) as Record<string, unknown>;

      upsertHookArrayEntry(hooks, 'PreCompress', {
        matcher: 'auto|manual',
        hooks: [
          {
            type: 'command',
            command: `${baseCmd} --client gemini --phase pre${langSuffix}`,
            timeout: 5,
          },
        ],
      });
      upsertHookArrayEntry(hooks, 'SessionStart', {
        matcher: 'compact',
        hooks: [
          {
            type: 'command',
            command: `${baseCmd} --client gemini --phase post${langSuffix}`,
            timeout: 5,
          },
        ],
      });

      cfg.hooks = hooks;
      fs.writeFileSync(geminiSettingsPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      clientStatus.gemini = true;
      updatedConfigs.push(geminiSettingsPath);
    }
  }

  // 5. Cursor (~/.cursor/hooks.json: preCompact + sessionStart)
  if (targets.cursor) {
    const cursorHooksPath = path.join(homeDir, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(cursorHooksPath), { recursive: true });
    const parsed = safeReadJsonObject(cursorHooksPath);
    if (!parsed.ok) {
      skippedWarnings.push(`Skipped updating ${cursorHooksPath} to preserve existing file: ${parsed.error}`);
    } else {
      const cfg = parsed.data;
      if (cfg.version === undefined) cfg.version = 1;
      const hooks = (cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks)
        ? { ...(cfg.hooks as Record<string, unknown>) }
        : {}) as Record<string, unknown>;

      upsertHookArrayEntry(hooks, 'preCompact', {
        command: `${baseCmd} --client cursor --phase pre${langSuffix}`,
      });
      upsertHookArrayEntry(hooks, 'sessionStart', {
        command: `${baseCmd} --client cursor --phase post${langSuffix}`,
      });

      cfg.hooks = hooks;
      fs.writeFileSync(cursorHooksPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      clientStatus.cursor = true;
      updatedConfigs.push(cursorHooksPath);
    }
  }

  const installedClients = ANCHOR_SUPPORTED_CLIENTS.filter((c) => clientStatus[c]);

  return {
    scriptPath,
    settingsPath,
    claudeSettingsUpdated: clientStatus.claude,
    installedClients,
    updatedConfigs,
    skippedWarnings,
    clientStatus,
    ...(claudeSkippedReason ? { skippedReason: claudeSkippedReason } : {}),
  };
}

/**
 * Losslessly removes `compact-anchor.mjs` and strips ONLY tokenfat's anchor hooks
 * across all 5 clients while preserving 100% of user settings & custom hooks.
 */
export function uninstallCompactAnchorHooks(homeDir: string): string[] {
  const removed: string[] = [];
  const scriptPath = getCompactAnchorScriptPath(homeDir);
  if (fs.existsSync(scriptPath)) {
    fs.unlinkSync(scriptPath);
    removed.push(scriptPath);
  }

  // 1. Claude Code
  stripHookEntriesFromJsonFile(
    path.join(homeDir, '.claude', 'settings.json'),
    ['PreCompact', 'SessionStart'],
    removed
  );

  // 2. Codex
  stripHookEntriesFromJsonFile(
    path.join(homeDir, '.codex', 'hooks.json'),
    ['Stop', 'SessionStart'],
    removed,
    { deleteEmptyFileIfOnlyVersion: true }
  );

  // 3. Gemini CLI
  stripHookEntriesFromJsonFile(
    path.join(homeDir, '.gemini', 'settings.json'),
    ['PreCompress', 'SessionStart'],
    removed
  );

  // 4. Cursor
  stripHookEntriesFromJsonFile(
    path.join(homeDir, '.cursor', 'hooks.json'),
    ['preCompact', 'sessionStart'],
    removed,
    { deleteEmptyFileIfOnlyVersion: true }
  );

  return removed;
}
