import fs from 'node:fs';
import path from 'node:path';
import { resolveStableNodeBin, safeReadJsonObject } from '../utils/paths.js';
import { formatNodeHookCommand } from './guard-hook.js';

/**
 * Pure predicate deciding whether a shell command is a safe, known-verbose command
 * eligible for opt-in (`--shell-diet`) output dieting (preserving exact exit code + saving full log to /tmp).
 *
 * Strict safety rules:
 * - NEVER rewrites pipes, redirects, heredocs, command substitutions, semicolons, ORs, or backgrounding.
 * - NEVER intercepts streaming/follow/watch/interactive flags (-f, --follow, -w, --watch, --ui, -it).
 * - NEVER intercepts `git diff` (diff truncation hurts code review!) or `npm/pnpm/yarn/bun install`.
 * - Preserves leading `cd <dir> &&` OUTSIDE the wrapper so persistent shells keep their updated cwd!
 */
export function splitLeadingCd(rawCommand: string): { cdPrefix: string; core: string } | null {
  const cmd = rawCommand.trim();
  if (!cmd || cmd.length > 400) return null;
  if (cmd.includes('\n') || cmd.includes('\r')) return null;
  if (/^!|TOKENFAT_RAW=1|TOKENFAT_NO_TRIM=1|trim-exec\.mjs/.test(cmd)) return null;
  // Never touch pipes, redirects, heredocs, command substitutions, semicolons, ORs, or single-& backgrounding
  if (/[|><;`]|\$\(|(?<!&)&(?!&)|\|\|/.test(cmd)) return null;

  const parts = cmd.split('&&').map((s) => s.trim());
  if (parts.length > 2) return null;
  if (parts.length === 2) {
    if (!/^cd\s+/.test(parts[0])) return null;
    return { cdPrefix: parts[0], core: parts[1] };
  }
  return { cdPrefix: '', core: cmd };
}

export function shouldAutoDietCommand(rawCommand: string): boolean {
  const split = splitLeadingCd(rawCommand);
  if (!split) return false;
  const { core } = split;

  // Never intercept follow / watch / interactive / TTY / UI commands that stream indefinitely!
  if (/(?:^|\s)(?:-f|--follow|-w|--watch|--ui|--interactive|-it|-ti)(?:\s|$)/i.test(core)) {
    return false;
  }

  // Already compact flags -> leave untouched
  if (/--stat\b|--name-only\b|--oneline\b|--short\b|--porcelain\b|-n\s*\d+/.test(core)) {
    return false;
  }

  // Known verbose non-streaming test / build / lint / log / tree commands (deliberately excludes `git diff` & `* install`!)
  return /^(?:(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|build|lint|typecheck)|build)|(?:npx\s+)?(?:vitest|jest|tsc|eslint|webpack|vite\s+build|next\s+build)|pytest|python3?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|build|clippy|check)|go\s+(?:test|build)|mvn\s+(?:test|package|compile)|\.?\/?gradlew?\s+(?:test|build)|git\s+log|find\s+|tree\b|ls\s+-[a-zA-Z]*R|docker\s+logs|kubectl\s+logs)\b/.test(
    core
  );
}

const NOISE_FILE_REGEX =
  /(?:^|[/\\])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|.*\.min\.(?:js|css)|.*\.js\.map|.*\.css\.map)$/i;

export function isNoiseLockOrBundleFile(filePath: string): boolean {
  return NOISE_FILE_REGEX.test(filePath.trim());
}

/**
 * Generates ~/.tokenfat/trim-exec.mjs:
 * Runs the exact base64-encoded shell command in the user's shell, preserves its EXACT exit code,
 * passes small outputs through 100% verbatim, smart-trims giant outputs (>80 lines or >6000 chars)
 * with exact 1-based Error Line Indexing, saves the full raw log to /tmp/tokenfat-logs/, and records live savings.
 */
export function buildTrimExecScript(homeDir: string): string {
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Opt-in --shell-diet Trimmer: exact exit code, Error Line Indexing, full log saved to /tmp)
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
const posixShell =
  !isWin && process.env.SHELL && /(?:bash|zsh|sh)$/i.test(process.env.SHELL) && fs.existsSync(process.env.SHELL)
    ? process.env.SHELL
    : '/bin/sh';

const res = spawnSync(cmd, {
  shell: isWin ? true : posixShell,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  env: process.env,
});

if (res.error && res.error.code === 'ENOBUFS') {
  process.stderr.write('[tokenfat auto-diet] Command output exceeded 32MB buffer; re-run with TOKENFAT_RAW=1 or redirect output to a file.\\n');
  process.exit(typeof res.status === 'number' ? res.status : 1);
}

const stdoutStr = res.stdout || '';
const stderrStr = res.stderr || '';
const combined = stdoutStr && stderrStr ? stdoutStr + (stdoutStr.endsWith('\\n') ? '' : '\\n') + stderrStr : stdoutStr + stderrStr;
const exitCode = typeof res.status === 'number' ? res.status : 1;
const lines = combined.split('\\n');

if (process.env.TOKENFAT_RAW === '1' || process.env.TOKENFAT_NO_TRIM === '1' || (lines.length <= MAX_LINES && combined.length <= MAX_CHARS)) {
  if (stdoutStr) process.stdout.write(stdoutStr);
  if (stderrStr) process.stderr.write(stderrStr);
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

// Build full Error Line Index (exact 1-based line numbers in raw log file)
const ERR_REGEX = /(?:\\b(?:error|fail|failed|exception|traceback|panic|fatal|assert)\\b|\\bTS\\d{4}:|\\bERR!)/i;
const allErrorLineNums = [];
for (let i = 0; i < lines.length; i++) {
  if (ERR_REGEX.test(lines[i])) {
    allErrorLineNums.push(i + 1);
  }
}

// Smart digest: top 15 lines + unique error/fail lines (+1 context line each, up to 30 lines) + last 45 lines
const headEnd = 15;
const tailStart = Math.max(headEnd, lines.length - 45);
const head = lines.slice(0, headEnd);
const middle = lines.slice(headEnd, tailStart);
const tail = lines.slice(tailStart);

const errorLines = [];
const seenErr = new Set();
for (let i = 0; i < middle.length; i++) {
  const l = middle[i];
  const rawLineNo = headEnd + i + 1;
  if (ERR_REGEX.test(l)) {
    const k = l.trim().slice(0, 100);
    if (k && !seenErr.has(k)) {
      seenErr.add(k);
      errorLines.push(\`[L\${rawLineNo}] \${l}\`);
      // Keep 1 trailing context line (often holds expected/actual or file:line)
      if (i + 1 < middle.length && middle[i + 1].trim() && errorLines.length < 30) {
        const nextK = middle[i + 1].trim().slice(0, 100);
        if (!seenErr.has(nextK)) {
          seenErr.add(nextK);
          errorLines.push(\`[L\${rawLineNo + 1}] \${middle[i + 1]}\`);
        }
      }
      if (errorLines.length >= 30) break;
    }
  }
}

const parts = [...head];
if (errorLines.length > 0) {
  parts.push(\`... [tokenfat: showing \${errorLines.length} key error/context lines from \${middle.length} omitted middle lines] ...\`);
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

let errorIndexPart = '';
if (allErrorLineNums.length > 0) {
  const shown = allErrorLineNums.slice(0, 12).join(', ');
  const extra = allErrorLineNums.length > 12 ? \` (+\${allErrorLineNums.length - 12} more)\` : '';
  errorIndexPart = \`Errors at raw lines: \${shown}\${extra} · \`;
}

const footer = \`\\n[tokenfat auto-diet: trimmed \${lines.length} lines (\${(rawChars / 1000).toFixed(1)}K chars) -> ~\${pct}% smaller (saved ~\${savedTokens} tok). \${errorIndexPart}Full log (\${lines.length.toLocaleString('en-US')} lines): \${logPath || 'unavailable'}]\\n\`;
process.stdout.write(digest + footer);
process.exit(exitCode);
`;
}

function buildSharedMatcherInlineCode(): string {
  return `
const NOISE_FILE_REGEX = /(?:^|[/\\\\])(?:package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|Cargo\\.lock|poetry\\.lock|composer\\.lock|Gemfile\\.lock|.*\\.min\\.(?:js|css)|.*\\.js\\.map|.*\\.css\\.map)$/i;

function splitLeadingCd(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd || cmd.length > 400) return null;
  if (cmd.includes('\\n') || cmd.includes('\\r')) return null;
  if (/^!|TOKENFAT_RAW=1|TOKENFAT_NO_TRIM=1|trim-exec\\.mjs/.test(cmd)) return null;
  if (/[|><;\`]|\\$\\(|(?<!&)&(?!&)|\\|\\|/.test(cmd)) return null;
  const parts = cmd.split('&&').map((s) => s.trim());
  if (parts.length > 2) return null;
  if (parts.length === 2) {
    if (!/^cd\\s+/.test(parts[0])) return null;
    return { cdPrefix: parts[0], core: parts[1] };
  }
  return { cdPrefix: '', core: cmd };
}

function shouldAutoDietCommand(rawCommand) {
  const split = splitLeadingCd(rawCommand);
  if (!split) return false;
  const core = split.core;
  if (/(?:^|\\s)(?:-f|--follow|-w|--watch|--ui|--interactive|-it|-ti)(?:\\s|$)/i.test(core)) return false;
  if (/--stat\\b|--name-only\\b|--oneline\\b|--short\\b|--porcelain\\b|-n\\s*\\d+/.test(core)) return false;
  return /^(?:(?:npm|pnpm|yarn|bun)\\s+(?:test|run\\s+(?:test|build|lint|typecheck)|build)|(?:npx\\s+)?(?:vitest|jest|tsc|eslint|webpack|vite\\s+build|next\\s+build)|pytest|python3?\\s+-m\\s+(?:pytest|unittest)|cargo\\s+(?:test|build|clippy|check)|go\\s+(?:test|build)|mvn\\s+(?:test|package|compile)|\\.?\\/?gradlew?\\s+(?:test|build)|git\\s+log|find\\s+|tree\\b|ls\\s+-[a-zA-Z]*R|docker\\s+logs|kubectl\\s+logs)\\b/.test(core);
}

function buildWrappedCommand(nodeBin, trimExec, rawCommand) {
  const split = splitLeadingCd(rawCommand);
  if (!split) return null;
  const b64 = Buffer.from(split.core, 'utf8').toString('base64');
  const n = process.platform === 'win32' ? nodeBin.replace(/\\\\/g, '/') : nodeBin;
  const t = process.platform === 'win32' ? trimExec.replace(/\\\\/g, '/') : trimExec;
  const runner = \`"\${n}" "\${t}" --b64 \${b64}\`;
  // Keep leading \`cd <dir> &&\` outside the subshell so persistent shells preserve their cwd!
  return split.cdPrefix ? \`\${split.cdPrefix} && \${runner}\` : runner;
}

function resolveEventPath(fp, eventCwd) {
  if (!fp) return fp;
  if (path.isAbsolute(fp)) return fp;
  return eventCwd ? path.resolve(eventCwd, fp) : path.resolve(fp);
}
`;
}

/**
 * Generates ~/.tokenfat/claude-tool-diet.mjs (Claude Code PreToolUse hook).
 * v0.6.0:
 * - NEVER truncates real source files, docs, JSON/CSV/SQL/logs, or folders (regardless of size!).
 * - ONLY protects against accidental full reads of machine-generated lockfiles & minified bundles when no limit is set.
 * - Bash shell rewriting is OPT-IN (`enableShellRewrite: true` via `--shell-diet`), preserving permissions.allow by default.
 */
export function buildClaudeToolDietHookScript(
  homeDir: string,
  nodeExecPath: string,
  opts?: { enableShellRewrite?: boolean }
): string {
  const trimExecPath = path.join(homeDir, '.tokenfat', 'trim-exec.mjs');
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  const enableShellRewrite = opts?.enableShellRewrite === true;
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Claude Code PreToolUse Lockfile Guard${enableShellRewrite ? ' + Opt-in --shell-diet' : ''}; NEVER truncates real files!)
import fs from 'node:fs';
import path from 'node:path';

const TRIM_EXEC = ${JSON.stringify(trimExecPath)};
const NODE_BIN = ${JSON.stringify(nodeExecPath)};
const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
const ENABLE_SHELL_REWRITE = ${JSON.stringify(enableShellRewrite)};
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
const eventCwd = typeof event.cwd === 'string' ? event.cwd : '';

if (ENABLE_SHELL_REWRITE && toolName === 'Bash' && typeof toolInput.command === 'string') {
  if (shouldAutoDietCommand(toolInput.command)) {
    const wrapped = buildWrappedCommand(NODE_BIN, TRIM_EXEC, toolInput.command);
    if (wrapped) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          updatedInput: { ...toolInput, command: wrapped }
        }
      }));
    }
  }
  process.exit(0);
}

if (toolName === 'Read' && typeof toolInput.file_path === 'string') {
  const fp = resolveEventPath(toolInput.file_path, eventCwd);
  const hasExplicitLimit = typeof toolInput.limit === 'number' && toolInput.limit > 0;

  // ONLY guard accidental full reads of machine-generated lockfiles & minified/sourcemap bundles.
  // Real source files, large docs, JSON/CSV/SQL/logs, and folders ALWAYS pass through untouched!
  if (NOISE_FILE_REGEX.test(fp) && !hasExplicitLimit) {
    let kb = 0;
    try { kb = Math.round(fs.statSync(fp).size / 1024); } catch {}
    logSaving('noise-file-block', fp, Math.max(2000, Math.round((kb * 1024) / 3.8)));
    process.stderr.write(\`[tokenfat] Blocked accidental full read of machine-generated lockfile/bundle \${path.basename(fp)} (\${kb} KB). Use Grep or pass an explicit offset/limit if you really need a slice.\\n\`);
    process.exit(2);
  }
  process.exit(0);
}

process.exit(0);
`;
}

/**
 * Generates ~/.tokenfat/agy-tool-diet.mjs (Antigravity PreToolUse hook).
 * v0.6.0:
 * - NEVER truncates real source files, docs, JSON/CSV/SQL/logs, or folders (regardless of size!).
 * - ONLY protects against accidental full reads of machine-generated lockfiles & minified bundles when no EndLine is set.
 * - Shell rewriting is OPT-IN (`enableShellRewrite: true` via `--shell-diet`).
 */
export function buildAntigravityToolDietHookScript(
  homeDir: string,
  nodeExecPath: string,
  opts?: { enableShellRewrite?: boolean }
): string {
  const trimExecPath = path.join(homeDir, '.tokenfat', 'trim-exec.mjs');
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  const enableShellRewrite = opts?.enableShellRewrite === true;
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Antigravity PreToolUse Lockfile Guard${enableShellRewrite ? ' + Opt-in --shell-diet' : ''}; NEVER truncates real files!)
import fs from 'node:fs';
import path from 'node:path';

const TRIM_EXEC = ${JSON.stringify(trimExecPath)};
const NODE_BIN = ${JSON.stringify(nodeExecPath)};
const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
const ENABLE_SHELL_REWRITE = ${JSON.stringify(enableShellRewrite)};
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
const eventCwd = typeof event.cwd === 'string' ? event.cwd : '';

if (ENABLE_SHELL_REWRITE && name === 'run_command' && typeof args.CommandLine === 'string') {
  if (shouldAutoDietCommand(args.CommandLine)) {
    const wrapped = buildWrappedCommand(NODE_BIN, TRIM_EXEC, args.CommandLine);
    if (wrapped) {
      process.stdout.write(JSON.stringify({
        decision: 'ask',
        overwrite: { CommandLine: wrapped }
      }));
      process.exit(0);
    }
  }
  process.stdout.write(JSON.stringify({ decision: 'ask' }));
  process.exit(0);
}

if (name === 'read_file' && typeof args.Path === 'string') {
  const fp = resolveEventPath(args.Path, eventCwd);
  const hasExplicitRange = typeof args.EndLine === 'number' && args.EndLine > 0;

  // ONLY guard accidental full reads of machine-generated lockfiles & minified/sourcemap bundles.
  // Real source files, large docs, JSON/CSV/SQL/logs, and folders ALWAYS pass through untouched!
  if (NOISE_FILE_REGEX.test(fp) && !hasExplicitRange) {
    let kb = 0;
    try { kb = Math.round(fs.statSync(fp).size / 1024); } catch {}
    logSaving('noise-file-block', fp, Math.max(2000, Math.round((kb * 1024) / 3.8)));
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: \`[tokenfat] Blocked accidental full read of machine-generated lockfile/bundle \${path.basename(fp)} (\${kb} KB). Specify StartLine/EndLine or search targeted lines.\`
    }));
    process.exit(0);
  }
}

process.stdout.write(JSON.stringify({ decision: 'ask' }));
process.exit(0);
`;
}

// OS-agnostic marker (matches both POSIX `/` and Windows `\\` paths!)
const CLAUDE_TOOL_MARKER = 'claude-tool-diet.mjs';

export function installToolDietHooks(
  homeDir: string,
  opts?: { enableShellRewrite?: boolean; onlyIfClaudeExists?: boolean }
): {
  trimExecPath: string;
  claudeToolHookPath: string;
  agyToolHookPath: string;
  claudeSettingsUpdated: boolean;
  shellDietEnabled: boolean;
  skippedReason?: string;
} {
  const tokenfatDir = path.join(homeDir, '.tokenfat');
  fs.mkdirSync(tokenfatDir, { recursive: true });

  const enableShellRewrite = opts?.enableShellRewrite === true;
  const nodeBin = resolveStableNodeBin();
  const trimExecPath = path.join(tokenfatDir, 'trim-exec.mjs');
  const claudeToolHookPath = path.join(tokenfatDir, 'claude-tool-diet.mjs');
  const agyToolHookPath = path.join(tokenfatDir, 'agy-tool-diet.mjs');

  fs.writeFileSync(trimExecPath, buildTrimExecScript(homeDir), { encoding: 'utf8', mode: 0o755 });
  fs.writeFileSync(
    claudeToolHookPath,
    buildClaudeToolDietHookScript(homeDir, nodeBin, { enableShellRewrite }),
    { encoding: 'utf8', mode: 0o755 }
  );
  fs.writeFileSync(
    agyToolHookPath,
    buildAntigravityToolDietHookScript(homeDir, nodeBin, { enableShellRewrite }),
    { encoding: 'utf8', mode: 0o755 }
  );

  // Register PreToolUse in ~/.claude/settings.json ONLY if ~/.claude exists
  const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
  let claudeSettingsUpdated = false;
  let skippedReason: string | undefined;
  if (fs.existsSync(path.dirname(claudeSettingsPath))) {
    const parsed = safeReadJsonObject(claudeSettingsPath);
    if (!parsed.ok) {
      skippedReason = `Skipped updating ${claudeSettingsPath} to preserve existing file: ${parsed.error}`;
    } else {
      const settings = parsed.data;
      const hooks = (settings.hooks && typeof settings.hooks === 'object'
        ? { ...(settings.hooks as Record<string, unknown>) }
        : {}) as Record<string, unknown>;
      const existingPre = Array.isArray(hooks.PreToolUse)
        ? [...(hooks.PreToolUse as Array<Record<string, unknown>>)]
        : [];
      const filtered = existingPre.filter((e) => !JSON.stringify(e).includes(CLAUDE_TOOL_MARKER));
      filtered.push({
        matcher: enableShellRewrite ? 'Bash|Read' : 'Read',
        hooks: [
          {
            type: 'command',
            command: formatNodeHookCommand(nodeBin, claudeToolHookPath),
            timeout: 5,
          },
        ],
      });
      hooks.PreToolUse = filtered;
      settings.hooks = hooks;
      fs.writeFileSync(claudeSettingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
      claudeSettingsUpdated = true;
    }
  }

  return {
    trimExecPath,
    claudeToolHookPath,
    agyToolHookPath,
    claudeSettingsUpdated,
    shellDietEnabled: enableShellRewrite,
    skippedReason,
  };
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
    const parsed = safeReadJsonObject(claudeSettingsPath);
    if (parsed.ok) {
      const settings = parsed.data;
      const hooks = settings.hooks as Record<string, unknown> | undefined;
      if (hooks && Array.isArray(hooks.PreToolUse)) {
        const before = hooks.PreToolUse.length;
        const after = hooks.PreToolUse.filter((e) => !JSON.stringify(e).includes(CLAUDE_TOOL_MARKER));
        if (after.length !== before) {
          hooks.PreToolUse = after;
          if (after.length === 0) delete hooks.PreToolUse;
          if (Object.keys(hooks).length === 0) delete settings.hooks;
          fs.writeFileSync(claudeSettingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
          removed.push(`${claudeSettingsPath} (PreToolUse)`);
        }
      }
    }
  }

  return removed;
}
