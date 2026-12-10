import fs from 'node:fs';
import path from 'node:path';
import type { Lang } from '../types.js';
import { resolveStableNodeBin, safeReadJsonObject } from '../utils/paths.js';

export interface GuardConfig {
  warnTokens: number; // default 180_000 (first reminder milestone)
  critTokens: number; // default 240_000 (critical milestone, then +stepTokens)
  stepTokens?: number; // default 60_000 (+60K staircase)
  resetTokens?: number; // default 120_000 (auto-reset after /compact or /clear)
  anchorTokens?: number; // default 150_000 (first silent anchor refresh)
  /** @deprecated Removed in v0.6.0 — tokenfat never blocks user prompts. */
  strictCacheBlock?: boolean;
  /** @deprecated Retained for backwards compatibility. */
  ttlMinutes?: number;
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
  warnTokens: 180_000,
  critTokens: 240_000,
  stepTokens: 60_000,
  resetTokens: 120_000,
  anchorTokens: 150_000,
  strictCacheBlock: false,
  ttlMinutes: 5,
};

export interface GuardEvaluation {
  action: 'allow' | 'warn';
  contextTokens: number;
  turns: number;
  idleMinutes: number;
  estimatedRebuildUsd: number;
  milestone: number;
  anchorMilestone: number;
  shouldRefreshAnchor: boolean;
  message?: string;
}

export function isGuardBypassPrompt(userPrompt: string): boolean {
  const trimmed = userPrompt.trim();
  return (
    trimmed.startsWith('/handoff') ||
    trimmed.startsWith('/clear') ||
    trimmed.startsWith('/compact') ||
    trimmed.startsWith('!')
  );
}

export function computeStaircaseMilestone(
  contextTokens: number,
  config: GuardConfig = DEFAULT_GUARD_CONFIG
): number {
  const warn = config.warnTokens || 180_000;
  const crit = Math.max(warn, config.critTokens || 240_000);
  const step = Math.max(10_000, config.stepTokens || 60_000);
  if (contextTokens < warn) return 0;
  if (contextTokens < crit) return warn;
  return crit + Math.floor((contextTokens - crit) / step) * step;
}

export function computeAnchorMilestone(
  contextTokens: number,
  config: GuardConfig = DEFAULT_GUARD_CONFIG
): number {
  const anchorStart = config.anchorTokens ?? 150_000;
  if (contextTokens < anchorStart) return 0;
  const reminderMilestone = computeStaircaseMilestone(contextTokens, config);
  return reminderMilestone > 0 ? reminderMilestone : anchorStart;
}

/**
 * Pure evaluator for unit tests and 100% logic parity with the standalone hook script.
 * v0.6.0: NEVER blocks user prompts; uses staircase deduplication (180K / 240K / +60K, reset <120K).
 */
export function evaluateGuardTranscript(
  transcriptContent: string,
  userPrompt: string,
  nowMs: number,
  config: GuardConfig = DEFAULT_GUARD_CONFIG,
  prevState?: { lastNotifiedMilestone?: number; lastAnchorMilestone?: number }
): GuardEvaluation {
  if (isGuardBypassPrompt(userPrompt)) {
    return {
      action: 'allow',
      contextTokens: 0,
      turns: 0,
      idleMinutes: 0,
      estimatedRebuildUsd: 0,
      milestone: 0,
      anchorMilestone: 0,
      shouldRefreshAnchor: false,
    };
  }

  const lines = transcriptContent.split('\n');
  let lastContextTokens = 0;
  let lastAssistantTs = 0;
  let assistantTurns = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      const u = msg.usage as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        assistantTurns++;
        const totalIn =
          Number(u.input_tokens || 0) +
          Number(u.cache_read_input_tokens || 0) +
          Number(u.cache_creation_input_tokens || 0);
        if (totalIn > 0) lastContextTokens = totalIn;
        const ts =
          typeof obj.timestamp === 'string'
            ? Date.parse(obj.timestamp)
            : typeof obj.timestamp === 'number'
              ? obj.timestamp
              : 0;
        if (ts > 0) lastAssistantTs = ts;
      }
    }
  }

  const idleMinutes =
    lastAssistantTs > 0 && nowMs > lastAssistantTs
      ? Math.round(((nowMs - lastAssistantTs) / 60_000) * 10) / 10
      : 0;
  const estimatedRebuildUsd = (lastContextTokens / 1_000_000) * 5.5;

  const resetTokens = config.resetTokens ?? 120_000;
  const prevNotified = lastContextTokens < resetTokens ? 0 : (prevState?.lastNotifiedMilestone ?? 0);
  const prevAnchor = lastContextTokens < resetTokens ? 0 : (prevState?.lastAnchorMilestone ?? 0);

  const milestone = computeStaircaseMilestone(lastContextTokens, config);
  const anchorMilestone = computeAnchorMilestone(lastContextTokens, config);
  const shouldRefreshAnchor = anchorMilestone > 0 && anchorMilestone > prevAnchor;

  if (milestone > 0 && milestone > prevNotified) {
    const k = Math.round(lastContextTokens / 1000);
    const perTurnUsd = ((lastContextTokens / 1_000_000) * 0.5).toFixed(2);
    const crit = config.critTokens || 240_000;
    const isCritical = lastContextTokens >= crit;
    return {
      action: 'warn',
      contextTokens: lastContextTokens,
      turns: assistantTurns,
      idleMinutes,
      estimatedRebuildUsd,
      milestone,
      anchorMilestone,
      shouldRefreshAnchor,
      message: isCritical
        ? `[tokenfat] Context crossed ${k}K tokens (${assistantTurns} turns; ~${k}K ctx ≈ $${perTurnUsd}/turn). Lossless anchor & .tokenfat-handoff.md refreshed. Add a 1-line note reminding the user that .tokenfat-handoff.md is ready so /clear (or /compact) keeps context sharp.`
        : `[tokenfat] Context crossed ${k}K tokens (${assistantTurns} turns; ~${k}K ctx ≈ $${perTurnUsd}/turn). Lossless anchor & .tokenfat-handoff.md prepared. Add a 1-line note that .tokenfat-handoff.md is ready so /clear (or /compact) keeps the session lean.`,
    };
  }

  return {
    action: 'allow',
    contextTokens: lastContextTokens,
    turns: assistantTurns,
    idleMinutes,
    estimatedRebuildUsd,
    milestone,
    anchorMilestone,
    shouldRefreshAnchor,
  };
}

/**
 * Generates a standalone, zero-dependency, <5ms Node ESM hook script installed at ~/.tokenfat/guard-hook.mjs
 * - Zero prompt blocking (NEVER exits with code 2).
 * - Staircase deduplication stored in guard-state.json (180K, 240K, +60K; auto-resets <120K).
 * - Silently refreshes deterministic session anchor at 150K / 180K / 240K (+60K) with 0 model tokens.
 * - Fail-open on any I/O or JSON error. Widens tail read up to 2MB if a giant tool output trails the file.
 */
export function buildGuardHookScript(
  config: GuardConfig = DEFAULT_GUARD_CONFIG,
  lang: Lang = 'en'
): string {
  const isZh = lang === 'zh';
  const safeConfig = {
    warnTokens: config.warnTokens || 180_000,
    critTokens: config.critTokens || 240_000,
    stepTokens: config.stepTokens || 60_000,
    resetTokens: config.resetTokens ?? 120_000,
    anchorTokens: config.anchorTokens ?? 150_000,
  };

  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Zero-Friction Staircase Guard + Silent Anchor/Handoff Refresh, <5ms, NEVER blocks prompts)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONFIG = ${JSON.stringify(safeConfig)};
const IS_ZH = ${JSON.stringify(isZh)};
const TOKENFAT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME_DIR = path.dirname(TOKENFAT_DIR);
const STATE_FILE = path.join(TOKENFAT_DIR, 'guard-state.json');
const ANCHORS_DIR = path.join(TOKENFAT_DIR, 'anchors');
const ANCHOR_MODULE = path.join(TOKENFAT_DIR, 'compact-anchor.mjs');

function readTail(filePath, maxBytes) {
  const st = fs.statSync(filePath);
  const start = Math.max(0, st.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString('utf8'), truncated: start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function scanLastUsage(tailText) {
  const lines = tailText.split('\\n');
  let lastContextTokens = 0;
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type === 'assistant' && obj.message && obj.message.usage) {
      const u = obj.message.usage;
      const totalIn =
        Number(u.input_tokens || 0) +
        Number(u.cache_read_input_tokens || 0) +
        Number(u.cache_creation_input_tokens || 0);
      if (totalIn > 0) lastContextTokens = totalIn;
    }
  }
  return lastContextTokens;
}

function computeReminderMilestone(ctx) {
  if (ctx < CONFIG.warnTokens) return 0;
  if (ctx < CONFIG.critTokens) return CONFIG.warnTokens;
  return CONFIG.critTokens + Math.floor((ctx - CONFIG.critTokens) / CONFIG.stepTokens) * CONFIG.stepTokens;
}

function computeAnchorMilestone(ctx) {
  if (ctx < CONFIG.anchorTokens) return 0;
  const rem = computeReminderMilestone(ctx);
  return rem > 0 ? rem : CONFIG.anchorTokens;
}

function readState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(state) {
  try {
    const entries = Object.entries(state)
      .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
      .slice(0, 100);
    const pruned = Object.fromEntries(entries);
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(pruned, null, 2) + '\\n', 'utf8');
  } catch {}
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.exit(0); }
let event = {};
try { event = JSON.parse(raw || '{}'); } catch { process.exit(0); }

const transcriptPath = event.transcript_path;
const prompt = String(event.prompt || '');
if (!transcriptPath || !fs.existsSync(transcriptPath)) process.exit(0);

const trimmed = prompt.trim();
if (
  trimmed.startsWith('/handoff') ||
  trimmed.startsWith('/clear') ||
  trimmed.startsWith('/compact') ||
  trimmed.startsWith('!')
) {
  process.exit(0);
}

let lastContextTokens = 0;
try {
  const first = readTail(transcriptPath, 262144);
  lastContextTokens = scanLastUsage(first.text);
  if (lastContextTokens === 0 && first.truncated) {
    const wider = readTail(transcriptPath, 2 * 1024 * 1024);
    lastContextTokens = scanLastUsage(wider.text);
  }
} catch {
  process.exit(0);
}

const sessionKey = path.resolve(transcriptPath);
const state = readState();
const prev = state[sessionKey] && typeof state[sessionKey] === 'object' ? state[sessionKey] : { lastNotified: 0, lastAnchor: 0 };

// Auto-reset staircase after /compact or /clear drops context below 120K
if (lastContextTokens < CONFIG.resetTokens) {
  if ((prev.lastNotified || 0) > 0 || (prev.lastAnchor || 0) > 0) {
    state[sessionKey] = { lastNotified: 0, lastAnchor: 0, updatedAt: Date.now() };
    writeState(state);
  }
  process.exit(0);
}

const reminderMilestone = computeReminderMilestone(lastContextTokens);
const anchorMilestone = computeAnchorMilestone(lastContextTokens);
let stateChanged = false;
let nextNotified = Number(prev.lastNotified || 0);
let nextAnchor = Number(prev.lastAnchor || 0);

const eventCwd = typeof event.cwd === 'string' ? event.cwd : '';
const crossedReminder = reminderMilestone > nextNotified;
let refreshedAnchor = null;
let handoffWritten = false;

// Silent zero-token deterministic anchor refresh at 150K / 180K / 240K (+60K)
// + silent .tokenfat-handoff.md refresh in valid project dirs when crossing >=180K
if ((anchorMilestone > nextAnchor || crossedReminder) && fs.existsSync(ANCHOR_MODULE)) {
  if (anchorMilestone > nextAnchor) {
    nextAnchor = anchorMilestone;
    stateChanged = true;
  }
  try {
    const mod = await import(pathToFileURL(ANCHOR_MODULE).href);
    if (typeof mod.refreshAnchorFromTranscript === 'function') {
      refreshedAnchor = mod.refreshAnchorFromTranscript({
        transcriptPath,
        sessionId: typeof event.session_id === 'string' ? event.session_id : '',
        cwd: eventCwd,
        agent: 'claude',
        homeDir: HOME_DIR,
        anchorsDir: ANCHORS_DIR,
        logEvent: false,
        lang: IS_ZH ? 'zh' : 'en',
      });
    }
    if (crossedReminder && refreshedAnchor && typeof mod.writeSilentHandoffFromAnchor === 'function') {
      handoffWritten = Boolean(
        mod.writeSilentHandoffFromAnchor(refreshedAnchor, eventCwd || refreshedAnchor.cwd, {
          homeDir: HOME_DIR,
          lang: IS_ZH ? 'zh' : 'en',
        })
      );
    }
  } catch {}
} else if (anchorMilestone > nextAnchor) {
  nextAnchor = anchorMilestone;
  stateChanged = true;
}

// Staircase deduplicated non-blocking reminder ONLY when crossing 180K, 240K, +60K
if (crossedReminder) {
  nextNotified = reminderMilestone;
  stateChanged = true;
  const k = Math.round(lastContextTokens / 1000);
  const perTurnUsd = ((lastContextTokens / 1_000_000) * 0.5).toFixed(2);
  const ctxMsg = handoffWritten
    ? (IS_ZH
      ? \`[tokenfat] 当前上下文已跨过 \${k}K Token（~\${k}K ctx ≈ $\${perTurnUsd}/轮）。已静默备好 .tokenfat-handoff.md 与无损锚点。请在回复末尾附 1 行提示：已备好 .tokenfat-handoff.md，随时 /clear 即可无痛换场（或 /compact 自动恢复锚点）。\`
      : \`[tokenfat] Context crossed \${k}K tokens (~\${k}K ctx ≈ $\${perTurnUsd}/turn). Silently prepared .tokenfat-handoff.md + lossless anchor. At the end of your reply, add 1 short line noting .tokenfat-handoff.md is ready so /clear (or /compact) switches seamlessly.\`)
    : (IS_ZH
      ? \`[tokenfat] 当前上下文已跨过 \${k}K Token（~\${k}K ctx ≈ $\${perTurnUsd}/轮）。已静默保存无损锚点。请在回复末尾附 1 行提示：可用 /handoff + /clear 无痛换场，或 /compact 自动恢复锚点。\`
      : \`[tokenfat] Context crossed \${k}K tokens (~\${k}K ctx ≈ $\${perTurnUsd}/turn). Lossless anchor saved. At the end of your reply, add 1 short line noting /handoff + /clear or /compact keeps context lean.\`);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: ctxMsg,
    },
  }));
}

if (stateChanged) {
  state[sessionKey] = { lastNotified: nextNotified, lastAnchor: nextAnchor, updatedAt: Date.now() };
  writeState(state);
}

process.exit(0);
`;
}

// OS-agnostic marker (matches both POSIX `/` and Windows `\\` paths!)
const HOOK_MARKER = 'guard-hook.mjs';

export function getGuardHookPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'guard-hook.mjs');
}

export function formatNodeHookCommand(nodeBin: string, scriptPath: string): string {
  // Normalize backslashes on Windows so commands work under both Git Bash and cmd.exe
  const cleanNode = process.platform === 'win32' ? nodeBin.replace(/\\/g, '/') : nodeBin;
  const cleanScript = process.platform === 'win32' ? scriptPath.replace(/\\/g, '/') : scriptPath;
  return `"${cleanNode}" "${cleanScript}"`;
}

export function installClaudeGuardHook(
  homeDir: string,
  config: GuardConfig = DEFAULT_GUARD_CONFIG,
  opts?: { onlyIfClaudeExists?: boolean; lang?: Lang }
): { hookPath: string; settingsPath: string; updated: boolean; skippedReason?: string } {
  const hookPath = getGuardHookPath(homeDir);
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');

  if (opts?.onlyIfClaudeExists && !fs.existsSync(path.dirname(settingsPath))) {
    return { hookPath, settingsPath, updated: false, skippedReason: 'Claude Code directory not detected' };
  }

  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, buildGuardHookScript(config, opts?.lang ?? 'en'), { encoding: 'utf8', mode: 0o755 });

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  const parsed = safeReadJsonObject(settingsPath);
  if (!parsed.ok) {
    // NEVER clobber a JSONC / malformed user settings.json!
    return {
      hookPath,
      settingsPath,
      updated: false,
      skippedReason: `Skipped updating ${settingsPath} to preserve existing file: ${parsed.error}`,
    };
  }

  const settings = parsed.data;
  const hooks = (settings.hooks && typeof settings.hooks === 'object'
    ? { ...(settings.hooks as Record<string, unknown>) }
    : {}) as Record<string, unknown>;
  const existingList = Array.isArray(hooks.UserPromptSubmit)
    ? [...(hooks.UserPromptSubmit as Array<Record<string, unknown>>)]
    : [];

  // Remove any previous tokenfat hook entry cleanly (OS-agnostic) before inserting updated one
  const filtered = existingList.filter((entry) => !JSON.stringify(entry).includes(HOOK_MARKER));
  const nodeBin = resolveStableNodeBin();
  filtered.push({
    hooks: [
      {
        type: 'command',
        command: formatNodeHookCommand(nodeBin, hookPath),
        timeout: 5,
      },
    ],
  });

  hooks.UserPromptSubmit = filtered;
  settings.hooks = hooks;
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');

  return { hookPath, settingsPath, updated: true };
}

export function uninstallClaudeGuardHook(homeDir: string): { removed: boolean; settingsPath: string } {
  const hookPath = getGuardHookPath(homeDir);
  const statePath = path.join(homeDir, '.tokenfat', 'guard-state.json');
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  let removed = false;

  if (fs.existsSync(hookPath)) {
    fs.unlinkSync(hookPath);
    removed = true;
  }
  if (fs.existsSync(statePath)) {
    try {
      fs.unlinkSync(statePath);
    } catch {
      // ignore
    }
  }

  if (fs.existsSync(settingsPath)) {
    const parsed = safeReadJsonObject(settingsPath);
    if (parsed.ok) {
      const settings = parsed.data;
      const hooks = settings.hooks as Record<string, unknown> | undefined;
      if (hooks && Array.isArray(hooks.UserPromptSubmit)) {
        const before = hooks.UserPromptSubmit.length;
        const after = hooks.UserPromptSubmit.filter(
          (entry) => !JSON.stringify(entry).includes(HOOK_MARKER)
        );
        if (after.length !== before) {
          hooks.UserPromptSubmit = after;
          if (after.length === 0) delete hooks.UserPromptSubmit;
          if (Object.keys(hooks).length === 0) delete settings.hooks;
          fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
          removed = true;
        }
      }
    }
  }

  return { removed, settingsPath };
}
