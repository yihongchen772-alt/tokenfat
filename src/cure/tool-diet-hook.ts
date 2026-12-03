import fs from 'node:fs';
import path from 'node:path';

/**
 * Pure predicate deciding whether a shell command is a safe, known-verbose command
 * eligible for automatic output dieting (preserving exact exit code + saving full log to /tmp).
 *
 * Strict safety rules: NEVER rewrites pipelines, redirects, heredocs, multiline scripts,
 * shell chains (except a single leading `cd <dir> &&`), or commands already using head/tail/wc/grep/rg/awk/jq.
 */
export function shouldAutoDietCommand(rawCommand: string): boolean {
  const cmd = rawCommand.trim();
  if (!cmd || cmd.length > 400) return false;
  if (cmd.includes('\n') || cmd.includes('\r')) return false;
  if (/^!|TOKENFAT_RAW=1|trim-exec\.mjs/.test(cmd)) return false;
  // Never touch pipes, redirects, heredocs, command substitutions, semicolons, ORs, or single-& backgrounding
  if (/[|><;`]|\$\(|(?<!&)&(?!&)|\|\|/.test(cmd)) return false;

  // Allow at most ONE leading `cd <dir> && <core>`
  let core = cmd;
  const parts = cmd.split('&&').map((s) => s.trim());
  if (parts.length > 2) return false;
  if (parts.length === 2) {
    if (!/^cd\s+/.test(parts[0])) return false;
    core = parts[1];
  }

  // Already compact flags -> leave untouched
  if (/--stat\b|--name-only\b|--oneline\b|--short\b|--porcelain\b|-n\s*\d+/.test(core)) {
    return false;
  }

  // Known verbose test / build / diff / directory / log commands
  return /^(?:(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|build|lint|typecheck)|build|install)|(?:npx\s+)?(?:vitest|jest|tsc|eslint|webpack|vite\s+build|next\s+build)|pytest|python3?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|build|clippy|check)|go\s+(?:test|build)|mvn\s+(?:test|package|compile)|\.?\/?gradlew?\s+(?:test|build)|git\s+(?:diff|log)|find\s+|tree\b|ls\s+-[a-zA-Z]*R|docker\s+logs|kubectl\s+logs)\b/.test(
    core
  );
}

const NOISE_FILE_REGEX = /(?:^|[/\\])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|.*\.min\.(?:js|css)|.*\.js\.map|.*\.css\.map)$/i;

export function isNoiseLockOrBundleFile(filePath: string): boolean {
  return NOISE_FILE_REGEX.test(filePath.trim());
}

/**
 * Generates ~/.tokenfat/trim-exec.mjs:
 * Runs the exact base64-encoded shell command, preserves its EXACT exit code,
 * passes small outputs through 100% verbatim, and smart-trims giant outputs (>80 lines or >6000 chars)
 * while saving the full raw log to /tmp/tokenfat-logs/ and recording live token savings.
 */
export function buildTrimExecScript(homeDir: string): string {
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Auto-Diet Shell Wrapper: exact exit code, full log saved to /tmp)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
const MAX_LINES = 80;
const MAX_CHARS = 6000;

const idx = process.argv.indexOf('--b64');
if (idx === -1 || !process.argv[idx + 1]) {
  process.stderr.write('[tokenfat trim-exec] missing --b64 command\\n');
  process.exit(1);
}

const cmd = Buffer.from(process.argv[idx + 1], 'base64').toString('utf8');
const isWin = process.platform === 'win32';
const res = spawnSync(isWin ? 'cmd' : '/bin/sh', isWin ? ['/c', cmd] : ['-c', cmd], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  env: process.env,
});

const combined = (res.stdout || '') + (res.stderr || '');
const exitCode = typeof res.status === 'number' ? res.status : 1;
const lines = combined.split('\\n');

if (lines.length <= MAX_LINES && combined.length <= MAX_CHARS) {
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(exitCode);
}

// Save 100% complete raw output to /tmp/tokenfat-logs/
const logDir = path.join(os.tmpdir(), 'tokenfat-logs');
let logPath = '';
try {
  fs.mkdirSync(logDir, { recursive: true });
  logPath = path.join(logDir, \`cmd-\${Date.now()}-\${Math.random().toString(36).slice(2, 6)}.log\`);
  fs.writeFileSync(logPath, combined, 'utf8');
} catch {}

// Smart digest: top 15 lines + unique error/fail lines (up to 25) + last 45 lines
const head = lines.slice(0, 15);
const middle = lines.slice(15, Math.max(15, lines.length - 45));
const tail = lines.slice(Math.max(15, lines.length - 45));

const errorLines = [];
const seenErr = new Set();
for (const l of middle) {
  if (/\\b(error|fail|failed|exception|traceback|panic|fatal|assert|ts\\d{4}:|err!)\\b/i.test(l)) {
    const k = l.trim().slice(0, 100);
    if (k && !seenErr.has(k)) {
      seenErr.add(k);
      errorLines.push(l);
      if (errorLines.length >= 25) break;
    }
  }
}

const parts = [...head];
if (errorLines.length > 0) {
  parts.push(\`... [tokenfat: showing \${errorLines.length} key error/fail lines from \${middle.length} omitted middle lines] ...\`);
  parts.push(...errorLines);
} else if (middle.length > 0) {
  parts.push(\`... [tokenfat: omitted \${middle.length} middle lines] ...\`);
}
parts.push(...tail);

let digest = parts.join('\\n');
if (digest.length > 7500) {
  digest = digest.slice(0, 2200) + '\\n... [tokenfat: middle truncated] ...\\n' + digest.slice(-4800);
}

const rawChars = combined.length;
const keptChars = digest.length;
const savedChars = Math.max(0, rawChars - keptChars);
const savedTokens = Math.round(savedChars / 3.8);
const pct = rawChars > 0 ? Math.round((savedChars / rawChars) * 100) : 0;

// Record live active-cure savings locally
try {
  fs.mkdirSync(path.dirname(SAVINGS_FILE), { recursive: true });
  fs.appendFileSync(
    SAVINGS_FILE,
    JSON.stringify({
      ts: Date.now(),
      kind: 'shell-trim',
      target: cmd.slice(0, 80),
      rawChars,
      keptChars,
      savedTokens,
    }) + '\\n',
    'utf8'
  );
} catch {}

const footer = \`\\n[tokenfat auto-diet: trimmed \${lines.length} lines (\${(rawChars / 1000).toFixed(1)}K chars) -> ~\${pct}% smaller (saved ~\${savedTokens} tok). Full log: \${logPath || 'unavailable'}]\\n\`;
process.stdout.write(digest + footer);
process.exit(exitCode);
`;
}

function buildSharedMatcherInlineCode(): string {
  return `
const NOISE_FILE_REGEX = /(?:^|[/\\\\])(?:package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|Cargo\\.lock|poetry\\.lock|composer\\.lock|.*\\.min\\.(?:js|css)|.*\\.js\\.map|.*\\.css\\.map)$/i;
const BINARY_MEDIA_REGEX = /\\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?|pdf|mp4|mov|webm|mp3|wav|m4a|zip|tar|gz|dmg|woff2?|ttf|otf|sqlite3?|db)$/i;
const HUGE_FILE_BYTES = 250 * 1024;

function shouldAutoDietCommand(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd || cmd.length > 400) return false;
  if (cmd.includes('\\n') || cmd.includes('\\r')) return false;
  if (/^!|TOKENFAT_RAW=1|trim-exec\\.mjs/.test(cmd)) return false;
  if (/[|><;\`]|\\$\\(|(?<!&)&(?!&)|\\|\\|/.test(cmd)) return false;
  let core = cmd;
  const parts = cmd.split('&&').map((s) => s.trim());
  if (parts.length > 2) return false;
  if (parts.length === 2) {
    if (!/^cd\\s+/.test(parts[0])) return false;
    core = parts[1];
  }
  if (/--stat\\b|--name-only\\b|--oneline\\b|--short\\b|--porcelain\\b|-n\\s*\\d+/.test(core)) return false;
  return /^(?:(?:npm|pnpm|yarn|bun)\\s+(?:test|run\\s+(?:test|build|lint|typecheck)|build|install)|(?:npx\\s+)?(?:vitest|jest|tsc|eslint|webpack|vite\\s+build|next\\s+build)|pytest|python3?\\s+-m\\s+(?:pytest|unittest)|cargo\\s+(?:test|build|clippy|check)|go\\s+(?:test|build)|mvn\\s+(?:test|package|compile)|\\.?\\/?gradlew?\\s+(?:test|build)|git\\s+(?:diff|log)|find\\s+|tree\\b|ls\\s+-[a-zA-Z]*R|docker\\s+logs|kubectl\\s+logs)\\b/.test(core);
}
`;
}

/**
 * Generates ~/.tokenfat/claude-tool-diet.mjs (Claude Code PreToolUse hook for Bash + Read).
 * IMPORTANT: Omits `permissionDecision` on `updatedInput` so default permission checks work cleanly.
 */
export function buildClaudeToolDietHookScript(homeDir: string, nodeExecPath: string): string {
  const trimExecPath = path.join(homeDir, '.tokenfat', 'trim-exec.mjs');
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Claude Code PreToolUse Auto-Diet for Bash & Read)
import fs from 'node:fs';
import path from 'node:path';

const TRIM_EXEC = ${JSON.stringify(trimExecPath)};
const NODE_BIN = ${JSON.stringify(nodeExecPath)};
const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
${buildSharedMatcherInlineCode()}

function logSaving(kind, target, savedTokens) {
  try {
    fs.mkdirSync(path.dirname(SAVINGS_FILE), { recursive: true });
    fs.appendFileSync(SAVINGS_FILE, JSON.stringify({ ts: Date.now(), kind, target: String(target).slice(0, 80), savedTokens }) + '\\n', 'utf8');
  } catch {}
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.exit(0); }
let event = {};
try { event = JSON.parse(raw || '{}'); } catch { process.exit(0); }

const toolName = String(event.tool_name || '');
const toolInput = (event.tool_input && typeof event.tool_input === 'object') ? event.tool_input : {};

if (toolName === 'Bash' && typeof toolInput.command === 'string') {
  if (shouldAutoDietCommand(toolInput.command)) {
    const b64 = Buffer.from(toolInput.command, 'utf8').toString('base64');
    const wrapped = \`"\${NODE_BIN}" "\${TRIM_EXEC}" --b64 \${b64}\`;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...toolInput, command: wrapped }
      }
    }));
  }
  process.exit(0);
}

if (toolName === 'Read' && typeof toolInput.file_path === 'string') {
  const fp = toolInput.file_path;
  const hasLimit = typeof toolInput.limit === 'number' && toolInput.limit > 0 && toolInput.limit <= 400;

  if (NOISE_FILE_REGEX.test(fp) && !hasLimit) {
    let kb = 0;
    try { kb = Math.round(fs.statSync(fp).size / 1024); } catch {}
    logSaving('noise-file-block', fp, Math.max(2000, Math.round((kb * 1024) / 3.8)));
    process.stderr.write(\`[tokenfat auto-diet] Blocked full read of lockfile/bundle \${path.basename(fp)} (\${kb} KB). Use Grep or pass an explicit small limit.\\n\`);
    process.exit(2);
  }

  if (!hasLimit && !BINARY_MEDIA_REGEX.test(fp) && fs.existsSync(fp)) {
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && st.size > HUGE_FILE_BYTES) {
        const estSaved = Math.max(5000, Math.round((st.size - 16000) / 3.8));
        logSaving('huge-file-cap', fp, estSaved);
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            updatedInput: { ...toolInput, offset: toolInput.offset || 1, limit: 200 }
          }
        }));
      }
    } catch {}
  }
  process.exit(0);
}

process.exit(0);
`;
}

/**
 * Generates ~/.tokenfat/agy-tool-diet.mjs (Antigravity PreToolUse hook for run_command + read_file).
 * Uses Antigravity's official `overwrite` contract with `decision: "ask"` (respects Always Allow cache!).
 */
export function buildAntigravityToolDietHookScript(homeDir: string, nodeExecPath: string): string {
  const trimExecPath = path.join(homeDir, '.tokenfat', 'trim-exec.mjs');
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Antigravity PreToolUse Auto-Diet for run_command & read_file)
import fs from 'node:fs';
import path from 'node:path';

const TRIM_EXEC = ${JSON.stringify(trimExecPath)};
const NODE_BIN = ${JSON.stringify(nodeExecPath)};
const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
${buildSharedMatcherInlineCode()}

function logSaving(kind, target, savedTokens) {
  try {
    fs.mkdirSync(path.dirname(SAVINGS_FILE), { recursive: true });
    fs.appendFileSync(SAVINGS_FILE, JSON.stringify({ ts: Date.now(), kind, target: String(target).slice(0, 80), savedTokens }) + '\\n', 'utf8');
  } catch {}
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.stdout.write(JSON.stringify({ decision: 'ask' })); process.exit(0); }
let event = {};
try { event = JSON.parse(raw || '{}'); } catch { process.stdout.write(JSON.stringify({ decision: 'ask' })); process.exit(0); }

const tc = event.toolCall || {};
const name = String(tc.name || '');
const args = (tc.args && typeof tc.args === 'object') ? tc.args : {};

if (name === 'run_command' && typeof args.CommandLine === 'string') {
  if (shouldAutoDietCommand(args.CommandLine)) {
    const b64 = Buffer.from(args.CommandLine, 'utf8').toString('base64');
    const wrapped = \`"\${NODE_BIN}" "\${TRIM_EXEC}" --b64 \${b64}\`;
    process.stdout.write(JSON.stringify({
      decision: 'ask',
      overwrite: { CommandLine: wrapped }
    }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ decision: 'ask' }));
  process.exit(0);
}

if (name === 'read_file' && typeof args.Path === 'string') {
  const fp = args.Path;
  const hasBoundedRange = typeof args.EndLine === 'number' && args.EndLine > 0 && (args.EndLine - (Number(args.StartLine) || 1)) <= 400;

  if (NOISE_FILE_REGEX.test(fp) && !hasBoundedRange) {
    let kb = 0;
    try { kb = Math.round(fs.statSync(fp).size / 1024); } catch {}
    logSaving('noise-file-block', fp, Math.max(2000, Math.round((kb * 1024) / 3.8)));
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: \`[tokenfat auto-diet] Blocked full read of lockfile/bundle \${path.basename(fp)} (\${kb} KB). Specify a narrow StartLine/EndLine or search targeted lines.\`
    }));
    process.exit(0);
  }

  if (!hasBoundedRange && !BINARY_MEDIA_REGEX.test(fp) && fs.existsSync(fp)) {
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && st.size > HUGE_FILE_BYTES) {
        const estSaved = Math.max(5000, Math.round((st.size - 16000) / 3.8));
        logSaving('huge-file-cap', fp, estSaved);
        process.stdout.write(JSON.stringify({
          decision: 'ask',
          overwrite: { StartLine: Number(args.StartLine) || 1, EndLine: (Number(args.StartLine) || 1) + 199 }
        }));
        process.exit(0);
      }
    } catch {}
  }
}

process.stdout.write(JSON.stringify({ decision: 'ask' }));
process.exit(0);
`;
}

const CLAUDE_TOOL_MARKER = 'tokenfat/claude-tool-diet.mjs';

export function installToolDietHooks(homeDir: string): {
  trimExecPath: string;
  claudeToolHookPath: string;
  agyToolHookPath: string;
  claudeSettingsUpdated: boolean;
} {
  const tokenfatDir = path.join(homeDir, '.tokenfat');
  fs.mkdirSync(tokenfatDir, { recursive: true });

  const trimExecPath = path.join(tokenfatDir, 'trim-exec.mjs');
  const claudeToolHookPath = path.join(tokenfatDir, 'claude-tool-diet.mjs');
  const agyToolHookPath = path.join(tokenfatDir, 'agy-tool-diet.mjs');

  fs.writeFileSync(trimExecPath, buildTrimExecScript(homeDir), { encoding: 'utf8', mode: 0o755 });
  fs.writeFileSync(claudeToolHookPath, buildClaudeToolDietHookScript(homeDir, process.execPath), {
    encoding: 'utf8',
    mode: 0o755,
  });
  fs.writeFileSync(agyToolHookPath, buildAntigravityToolDietHookScript(homeDir, process.execPath), {
    encoding: 'utf8',
    mode: 0o755,
  });

  // Register PreToolUse in ~/.claude/settings.json
  const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
  let claudeSettingsUpdated = false;
  if (fs.existsSync(path.dirname(claudeSettingsPath))) {
    let settings: Record<string, unknown> = {};
    if (fs.existsSync(claudeSettingsPath)) {
      try {
        settings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as Record<string, unknown>;
      } catch {
        settings = {};
      }
    }
    const hooks = (settings.hooks && typeof settings.hooks === 'object'
      ? { ...(settings.hooks as Record<string, unknown>) }
      : {}) as Record<string, unknown>;
    const existingPre = Array.isArray(hooks.PreToolUse)
      ? [...(hooks.PreToolUse as Array<Record<string, unknown>>)]
      : [];
    const filtered = existingPre.filter((e) => !JSON.stringify(e).includes(CLAUDE_TOOL_MARKER));
    filtered.push({
      matcher: 'Bash|Read',
      hooks: [
        {
          type: 'command',
          command: `"${process.execPath}" "${claudeToolHookPath}"`,
          timeout: 5,
        },
      ],
    });
    hooks.PreToolUse = filtered;
    settings.hooks = hooks;
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    claudeSettingsUpdated = true;
  }

  return { trimExecPath, claudeToolHookPath, agyToolHookPath, claudeSettingsUpdated };
}

export function uninstallToolDietHooks(homeDir: string): string[] {
  const removed: string[] = [];
  for (const name of ['trim-exec.mjs', 'claude-tool-diet.mjs', 'agy-tool-diet.mjs']) {
    const p = path.join(homeDir, '.tokenfat', name);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      removed.push(p);
    }
  }

  const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
  if (fs.existsSync(claudeSettingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as Record<string, unknown>;
      const hooks = settings.hooks as Record<string, unknown> | undefined;
      if (hooks && Array.isArray(hooks.PreToolUse)) {
        const before = hooks.PreToolUse.length;
        const after = hooks.PreToolUse.filter((e) => !JSON.stringify(e).includes(CLAUDE_TOOL_MARKER));
        if (after.length !== before) {
          hooks.PreToolUse = after;
          if (after.length === 0) delete hooks.PreToolUse;
          fs.writeFileSync(claudeSettingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
          removed.push(`${claudeSettingsPath} (PreToolUse)`);
        }
      }
    } catch {
      // ignore
    }
  }

  return removed;
}
