import fs from 'node:fs';
import path from 'node:path';
import { resolveStableNodeBin, safeReadJsonObject } from '../utils/paths.js';

export interface GuardConfig {
  warnTokens: number; // default 150_000
  critTokens: number; // default 220_000
  strictCacheBlock: boolean; // if true, exit 2 when short prompt hits expired >150K cache
  ttlMinutes: number; // default 5
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
  warnTokens: 150_000,
  critTokens: 220_000,
  strictCacheBlock: false,
  ttlMinutes: 5,
};

export interface GuardEvaluation {
  action: 'allow' | 'warn' | 'block';
  contextTokens: number;
  turns: number;
  idleMinutes: number;
  estimatedRebuildUsd: number;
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

/**
 * Pure evaluator for unit tests and 100% logic parity with the standalone hook script.
 */
export function evaluateGuardTranscript(
  transcriptContent: string,
  userPrompt: string,
  nowMs: number,
  config: GuardConfig = DEFAULT_GUARD_CONFIG
): GuardEvaluation {
  if (isGuardBypassPrompt(userPrompt)) {
    return {
      action: 'allow',
      contextTokens: 0,
      turns: 0,
      idleMinutes: 0,
      estimatedRebuildUsd: 0,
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
  // Conservative 5m/1h rebuild estimate (~$6.25/M for Opus or ~$3.75/M Sonnet -> ~$5.5/M midpoint)
  const estimatedRebuildUsd = (lastContextTokens / 1_000_000) * 5.5;
  const trimmedPrompt = userPrompt.trim();
  const isShortThrowaway =
    trimmedPrompt.length > 0 &&
    trimmedPrompt.length <= 28 &&
    !trimmedPrompt.startsWith('/');

  // 1. Strict cache-miss shield: block short throwaway prompt on huge expired cache
  if (
    config.strictCacheBlock &&
    lastContextTokens >= config.warnTokens &&
    idleMinutes >= config.ttlMinutes &&
    isShortThrowaway
  ) {
    const k = Math.round(lastContextTokens / 1000);
    return {
      action: 'block',
      contextTokens: lastContextTokens,
      turns: assistantTurns,
      idleMinutes,
      estimatedRebuildUsd,
      message:
        `[tokenfat guard] BLOCKED accidental Cache-Miss burn (~$${estimatedRebuildUsd.toFixed(2)})!\n` +
        `Context is ${k}K tokens and has been idle ${idleMinutes}m (cache expired).\n` +
        `Sending "${trimmedPrompt}" will rewrite ${k}K tokens from scratch.\n` +
        `Run /handoff then /clear, or re-send with a longer/complete prompt (or prefix with "!" to bypass).`,
    };
  }

  // 2. Critical elephant session (> 220K)
  if (lastContextTokens >= config.critTokens) {
    const k = Math.round(lastContextTokens / 1000);
    return {
      action: 'warn',
      contextTokens: lastContextTokens,
      turns: assistantTurns,
      idleMinutes,
      estimatedRebuildUsd,
      message:
        `[tokenfat guard] CRITICAL CONTEXT FAT (${k}K tokens, ${assistantTurns} turns). ` +
        `At the end of your response, add a 1-line warning advising the user to run /handoff and /clear now to avoid Context Rot & ~$${estimatedRebuildUsd.toFixed(2)} cache-miss spikes.`,
    };
  }

  // 3. Warning zone (> 150K)
  if (lastContextTokens >= config.warnTokens) {
    const k = Math.round(lastContextTokens / 1000);
    return {
      action: 'warn',
      contextTokens: lastContextTokens,
      turns: assistantTurns,
      idleMinutes,
      estimatedRebuildUsd,
      message:
        `[tokenfat guard] Context is getting heavy (${k}K tokens, ${assistantTurns} turns). ` +
        `Briefly remind the user at the end of your reply that /handoff + /clear will keep responses fast and lean.`,
    };
  }

  return {
    action: 'allow',
    contextTokens: lastContextTokens,
    turns: assistantTurns,
    idleMinutes,
    estimatedRebuildUsd,
  };
}

/**
 * Generates a standalone, zero-dependency, <5ms Node ESM hook script installed at ~/.tokenfat/guard-hook.mjs
 * Fail-open on any I/O or JSON error. Widens tail read up to 2MB if a single giant tool output exceeds 256KB.
 */
export function buildGuardHookScript(config: GuardConfig = DEFAULT_GUARD_CONFIG): string {
  return `#!/usr/bin/env node
// Installed by tokenfat --guard (100% local, zero network, <5ms, fail-open)
import fs from 'node:fs';

const CONFIG = ${JSON.stringify(config)};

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
  let lastAssistantTs = 0;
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
      const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : Number(obj.timestamp || 0);
      if (ts > 0) lastAssistantTs = ts;
    }
  }
  return { lastContextTokens, lastAssistantTs };
}

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {
  process.exit(0);
}

let event = {};
try {
  event = JSON.parse(raw || '{}');
} catch {
  process.exit(0);
}

const transcriptPath = event.transcript_path;
const prompt = String(event.prompt || '');
if (!transcriptPath || !fs.existsSync(transcriptPath)) {
  process.exit(0);
}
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
let lastAssistantTs = 0;
try {
  const first = readTail(transcriptPath, 262144);
  ({ lastContextTokens, lastAssistantTs } = scanLastUsage(first.text));
  // If a single huge >256KB tool output dominated the tail, widen once to 2MB
  if (lastContextTokens === 0 && first.truncated) {
    const wider = readTail(transcriptPath, 2 * 1024 * 1024);
    ({ lastContextTokens, lastAssistantTs } = scanLastUsage(wider.text));
  }
} catch {
  process.exit(0);
}

const nowMs = Date.now();
const idleMinutes = lastAssistantTs > 0 && nowMs > lastAssistantTs ? Math.round(((nowMs - lastAssistantTs) / 60000) * 10) / 10 : 0;
const estRebuildUsd = (lastContextTokens / 1e6) * 5.5;
const isShortThrowaway = trimmed.length > 0 && trimmed.length <= 28 && !trimmed.startsWith('/');
const k = Math.round(lastContextTokens / 1000);

if (CONFIG.strictCacheBlock && lastContextTokens >= CONFIG.warnTokens && idleMinutes >= CONFIG.ttlMinutes && isShortThrowaway) {
  process.stderr.write(
    \`[tokenfat guard] Blocked accidental Cache-Miss burn (~\$\${estRebuildUsd.toFixed(2)})! Context is \${k}K tokens and idle \${idleMinutes}m. Run /handoff then /clear, or prefix with "!" to send anyway.\\n\`
  );
  process.exit(2);
}

if (lastContextTokens >= CONFIG.critTokens) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: \`[tokenfat guard] CRITICAL: Current session context is \${k}K tokens (Elephant Session / Context Rot zone). At the end of your reply, briefly remind the user to run /handoff then /clear before costs & hallucinations spike.\`
    }
  }));
} else if (lastContextTokens >= CONFIG.warnTokens) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: \`[tokenfat guard] Notice: Current session context is \${k}K tokens. At the end of your reply, add a 1-line note that /handoff + /clear will keep the session lean.\`
    }
  }));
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
  opts?: { onlyIfClaudeExists?: boolean }
): { hookPath: string; settingsPath: string; updated: boolean; skippedReason?: string } {
  const hookPath = getGuardHookPath(homeDir);
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');

  if (opts?.onlyIfClaudeExists && !fs.existsSync(path.dirname(settingsPath))) {
    return { hookPath, settingsPath, updated: false, skippedReason: 'Claude Code directory not detected' };
  }

  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, buildGuardHookScript(config), { encoding: 'utf8', mode: 0o755 });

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
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  let removed = false;

  if (fs.existsSync(hookPath)) {
    fs.unlinkSync(hookPath);
    removed = true;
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
