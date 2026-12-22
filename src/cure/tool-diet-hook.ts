import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveStableNodeBin, safeReadJsonObject } from '../utils/paths.js';
import { formatNodeHookCommand } from './guard-hook.js';
import { redactInlineSecrets } from '../utils/redact.js';
import { buildPermissionMatchInlineCode } from './permission-match.js';

const INTERACTIVE_OR_STREAMING_FLAG_REGEX =
  /(?:^|\s)(?:-f|--follow|-w|--watch|--watchAll|--ui|--interactive|-it|-ti)(?:\s|$)/i;

const ALREADY_COMPACT_FLAG_REGEX =
  /--stat\b|--name-only\b|--name-status\b|--oneline\b|--short\b|--porcelain\b|-n\s*\d+/;

/**
 * Safe whitelist of verbose, non-streaming commands covered by M4's 20+ deterministic semantic compressors.
 * Includes safe read-only `git diff` (semantic compressor only folds lockfiles/minified/maps and preserves 100% of business code diffs),
 * `git status`, `git log`, package installs (`npm/pnpm/yarn/bun`, `pip/uv`), test runners, linters, builds, file trees, and container build/logs/describe.
 */
const AUTO_DIET_COMMAND_REGEX =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:test|t|run\s+(?:test|build|lint|typecheck|check)|build|lint|typecheck|install|ci|add|i|update|audit)|(?:(?:npx|pnpx|bunx)\s+|\.\/node_modules\/\.bin\/)?(?:vitest|jest|mocha|tsc|eslint|biome|webpack|vite\s+build|next\s+build)|node\s+(?:.*\s)?--test(?:\s|$)|pytest|py\.test|python3?\s+-m\s+(?:pytest|unittest|pip\s+install)|pip3?\s+install|uv\s+(?:pip\s+install|sync|add)|poetry\s+install|cargo\s+(?:test|nextest|build|clippy|check)|go\s+(?:test|build|vet)|golangci-lint|\.?\/?mvnw?\s+(?:test|package|compile|verify|install)|\.?\/?gradlew?\s+(?:test|build|check|assemble)|git\s+(?:status|log|diff)|find\s+|tree\b|fd\s+|ls\s+-[a-zA-Z]*R|docker(?:\s+compose)?\s+(?:build|logs)|kubectl\s+(?:logs|describe)|git\s+show|swift\s+(?:test|build)|xcodebuild|ruff\s+check|mypy|python3?\s+-m\s+(?:mypy|ruff\s+check))\b/;

/** Inline env assignments before the tool (`PATH="/x:$PATH" CI=1 npm test`); `$(`/backticks are rejected earlier. */
const INLINE_ENV_PREFIX_REGEX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"']*)\s+)+/;

const NOISE_FILE_REGEX =
  /(?:^|[/\\])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|.*\.min\.(?:js|css)|.*\.js\.map|.*\.css\.map)$/i;

const SAFE_LEADING_EXPORT_REGEX =
  /^export\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s&|;<>`]+)(?:\s+|$))+$/;

/** `cd <dir>`, optionally behind inline env (`PATH="/x:$PATH" cd /repo`, an Antigravity habit), or `export A=b`. */
function isSafeLeadingShellPrefix(part: string): boolean {
  return /^cd\s+\S+/.test(part.replace(INLINE_ENV_PREFIX_REGEX, '')) || SAFE_LEADING_EXPORT_REGEX.test(part);
}

/** Every `"` / `'` in a segment is closed inside that same segment (so no split landed inside a quoted string). */
function hasBalancedQuotes(part: string): boolean {
  let quote = '';
  for (let i = 0; i < part.length; i++) {
    const ch = part[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '\\') i++;
    else if (ch === '"' || ch === "'") quote = ch;
  }
  return quote === '';
}

/**
 * Pure predicate deciding whether a shell command is a safe, known-verbose command
 * eligible for opt-in (`--shell-diet`) semantic dieting (preserving exact exit code + Shadow Spill).
 *
 * Strict safety rules:
 * - NEVER rewrites pipes, redirects, heredocs, command substitutions, semicolons, ORs, or backgrounding.
 * - NEVER intercepts streaming/follow/watch/interactive flags (-f, --follow, -w, --watch, --ui, -it).
 * - Preserves leading `export VAR=... &&` and `cd <dir> &&` OUTSIDE the wrapper so persistent shells
 *   keep their updated env/cwd while only the core command runs through `trim-exec.mjs`!
 * - Leading steps may also sit on their own lines (`export PATH=...⏎npm test`); the newline is kept
 *   as-is (`joiner`), so a failing prefix line behaves exactly like it did before the rewrite.
 */
export function splitLeadingCd(
  rawCommand: string
): { cdPrefix: string; core: string; joiner?: '\n' } | null {
  const cmd = rawCommand.trim();
  if (!cmd || cmd.length > 400) return null;
  if (cmd.includes('\r') || /\\\n/.test(cmd)) return null;
  if (/^!|TOKENFAT_RAW=1|TOKENFAT_NO_TRIM=1|trim-exec\.mjs|\btokenfat\s+(?:run|recall)\b/.test(cmd)) {
    return null;
  }
  // Never touch pipes, redirects, heredocs, command substitutions, semicolons, ORs, or single-& backgrounding
  if (/[|><;`]|\$\(|(?<!&)&(?!&)|\|\|/.test(cmd)) return null;

  // Split on `&&` and newlines, remembering each separator so the rewrite keeps the original semantics.
  const pieces = cmd.split(/[ \t]*(&&|\n)\s*/);
  const parts = pieces.filter((_, i) => i % 2 === 0);
  const seps = pieces.filter((_, i) => i % 2 === 1);
  if (parts.length > 4 || parts.some((p) => !p)) return null;
  if (parts.length >= 2) {
    const leading = parts.slice(0, -1);
    const core = parts[parts.length - 1];
    if (!parts.every(hasBalancedQuotes) || !leading.every((p) => isSafeLeadingShellPrefix(p))) return null;
    const cdPrefix = leading.map((p, i) => (i === 0 ? p : `${seps[i - 1] === '\n' ? '\n' : ' && '}${p}`)).join('');
    return seps[seps.length - 1] === '\n' ? { cdPrefix, core, joiner: '\n' } : { cdPrefix, core };
  }
  return { cdPrefix: '', core: cmd };
}

export function shouldAutoDietCommand(rawCommand: string): boolean {
  const split = splitLeadingCd(rawCommand);
  if (!split) return false;
  const core = split.core.replace(INLINE_ENV_PREFIX_REGEX, '');

  // Never intercept follow / watch / interactive / TTY / UI commands that stream indefinitely!
  if (INTERACTIVE_OR_STREAMING_FLAG_REGEX.test(core)) {
    return false;
  }

  // Already compact flags -> leave untouched
  if (ALREADY_COMPACT_FLAG_REGEX.test(core)) {
    return false;
  }
  if (/^git\s+status\b/.test(core) && /(?:^|\s)-s(?:\s|$)/.test(core)) {
    return false;
  }

  return AUTO_DIET_COMMAND_REGEX.test(core);
}

/**
 * A whitelisted tool that the hook leaves alone only because its flags already make the output
 * compact (`git status -s`, `git log --oneline`, `git diff --stat`): nothing left to win there.
 */
export function isAlreadyCompactDietCommand(rawCommand: string): boolean {
  const split = splitLeadingCd(rawCommand);
  if (!split) return false;
  const core = split.core.replace(INLINE_ENV_PREFIX_REGEX, '');
  if (!AUTO_DIET_COMMAND_REGEX.test(core) || INTERACTIVE_OR_STREAMING_FLAG_REGEX.test(core)) return false;
  return (
    ALREADY_COMPACT_FLAG_REGEX.test(core) ||
    (/^git\s+status\b/.test(core) && /(?:^|\s)-s(?:\s|$)/.test(core))
  );
}

export function isNoiseLockOrBundleFile(filePath: string): boolean {
  return NOISE_FILE_REGEX.test(filePath.trim());
}

/**
 * Locates the standalone zero-dependency `dist/trim-exec.mjs` bundle built by tsup,
 * eliminating duplicated inline script templates.
 */
export function resolveBundledTrimExecPath(): string | null {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const thisDir = path.dirname(thisFile);
    const candidates = [
      path.join(thisDir, 'trim-exec.mjs'),
      path.resolve(thisDir, '..', 'dist', 'trim-exec.mjs'),
      path.resolve(thisDir, '..', '..', 'dist', 'trim-exec.mjs'),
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
 * Returns the standalone `trim-exec.mjs` source:
 * prefers the pre-built zero-dependency `dist/trim-exec.mjs` bundle (single source of truth with `src/diet/exec.ts`),
 * with a minimal graceful fallback when running before `npm run build`.
 */
export function buildTrimExecScript(homeDir: string): string {
  const bundled = resolveBundledTrimExecPath();
  if (bundled) {
    try {
      return fs.readFileSync(bundled, 'utf8');
    } catch {
      // fall through to minimal fallback
    }
  }

  const spillDir = path.join(homeDir, '.tokenfat', 'spill');
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  return `#!/usr/bin/env node
// Minimal fallback trim-exec (used only if dist/trim-exec.mjs is unavailable; run \`npm run build\` for full 20+ semantic compressors)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SPILL_DIR = ${JSON.stringify(spillDir)};
const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
const redactInlineSecrets = ${redactInlineSecrets.toString()};
const idx = process.argv.indexOf('--b64');
if (idx === -1 || !process.argv[idx + 1]) {
  process.stderr.write('[tokenfat trim-exec] missing --b64 command\\n');
  process.exit(1);
}
const cmd = Buffer.from(process.argv[idx + 1], 'base64').toString('utf8');
const isWin = process.platform === 'win32';
const shell = !isWin && process.env.SHELL && /(?:bash|zsh|sh)$/i.test(process.env.SHELL) && fs.existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh';
const res = spawnSync(cmd, { shell: isWin ? true : shell, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: process.env });
const exitCode = typeof res.status === 'number' ? res.status : 1;
const stdoutStr = res.stdout || '';
const stderrStr = res.stderr || '';
const combined = stdoutStr && stderrStr ? stdoutStr + (stdoutStr.endsWith('\\n') ? '' : '\\n') + stderrStr : stdoutStr + stderrStr;
const lines = combined.split('\\n');
if (process.env.TOKENFAT_RAW === '1' || process.env.TOKENFAT_NO_TRIM === '1' || (lines.length <= 50 && combined.length <= 3000)) {
  if (stdoutStr) process.stdout.write(stdoutStr);
  if (stderrStr) process.stderr.write(stderrStr);
  process.exit(exitCode);
}
const id = crypto.randomBytes(4).toString('hex');
const ERR_RE = /(?:\\b(?:error|fail|failed|exception|traceback|panic|fatal|assert)\\b|\\bTS\\d{4}:|\\bERR!)/i;
const head = lines.slice(0, 12);
const middle = lines.slice(12, Math.max(12, lines.length - 25));
const tail = lines.slice(Math.max(12, lines.length - 25));
const errs = middle.map((l, i) => ERR_RE.test(l) ? \`[L\${i + 13}] \${l}\` : '').filter(Boolean).slice(0, 30);
const digest = [...head, ...errs, ...tail].join('\\n');
const rawTokens = Math.max(1, Math.round(combined.length / 3.7));
const keptTokens = Math.max(1, Math.round(digest.length / 3.7));
const savedTokens = Math.max(0, rawTokens - keptTokens);
const pct = rawTokens > 0 ? Math.round((savedTokens / rawTokens) * 100) : 0;
try {
  fs.mkdirSync(SPILL_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(SPILL_DIR, 0o700); } catch {}
  fs.writeFileSync(path.join(SPILL_DIR, \`\${id}.log\`), \`# tokenfat-spill v1\\n# id: \${id}\\n# cmd: \${redactInlineSecrets(cmd)}\\n# compressor: generic\\n# exitCode: \${exitCode}\\n# rawTokens: \${rawTokens}\\n# keptTokens: \${keptTokens}\\n# createdAt: \${new Date().toISOString()}\\n# --- RAW OUTPUT ---\\n\${redactInlineSecrets(combined)}\`, { encoding: 'utf8', mode: 0o600 });
  fs.mkdirSync(path.dirname(SAVINGS_FILE), { recursive: true });
  fs.appendFileSync(SAVINGS_FILE, JSON.stringify({ ts: Date.now(), kind: 'command-compress', compressor: 'generic', target: cmd.slice(0, 160), rawChars: combined.length, keptChars: digest.length, rawTokens, keptTokens, savedTokens, spillId: id }) + '\\n', 'utf8');
} catch {}
process.stdout.write(\`\${digest}\\n[tokenfat: \${rawTokens.toLocaleString('en-US')}t → \${keptTokens.toLocaleString('en-US')}t (-\${pct}%) · generic | recall: tokenfat recall \${id} --grep <pat> --lines 1-80]\\n\`);
process.exit(exitCode);
`;
}

/** Exported for the TS <-> inline-hook parity test only. */
export function buildSharedMatcherInlineCode(): string {
  return `
const NOISE_FILE_REGEX = ${NOISE_FILE_REGEX.toString()};
const INTERACTIVE_FLAG_REGEX = ${INTERACTIVE_OR_STREAMING_FLAG_REGEX.toString()};
const COMPACT_FLAG_REGEX = ${ALREADY_COMPACT_FLAG_REGEX.toString()};
const AUTO_DIET_COMMAND_REGEX = ${AUTO_DIET_COMMAND_REGEX.toString()};
const INLINE_ENV_PREFIX_REGEX = ${INLINE_ENV_PREFIX_REGEX.toString()};
const SAFE_LEADING_EXPORT_REGEX = ${SAFE_LEADING_EXPORT_REGEX.toString()};

function isSafeLeadingShellPrefix(part) {
  return /^cd\\s+\\S+/.test(part.replace(INLINE_ENV_PREFIX_REGEX, '')) || SAFE_LEADING_EXPORT_REGEX.test(part);
}

function hasBalancedQuotes(part) {
  let quote = '';
  for (let i = 0; i < part.length; i++) {
    const ch = part[i];
    if (quote) {
      if (ch === '\\\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '\\\\') i++;
    else if (ch === '"' || ch === "'") quote = ch;
  }
  return quote === '';
}

function splitLeadingCd(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd || cmd.length > 400) return null;
  if (cmd.includes('\\r') || /\\\\\\n/.test(cmd)) return null;
  if (/^!|TOKENFAT_RAW=1|TOKENFAT_NO_TRIM=1|trim-exec\\.mjs|\\btokenfat\\s+(?:run|recall)\\b/.test(cmd)) return null;
  if (/[|><;\`]|\\$\\(|(?<!&)&(?!&)|\\|\\|/.test(cmd)) return null;
  const pieces = cmd.split(/[ \\t]*(&&|\\n)\\s*/);
  const parts = pieces.filter((_, i) => i % 2 === 0);
  const seps = pieces.filter((_, i) => i % 2 === 1);
  if (parts.length > 4 || parts.some((p) => !p)) return null;
  if (parts.length >= 2) {
    const leading = parts.slice(0, -1);
    const core = parts[parts.length - 1];
    if (!parts.every(hasBalancedQuotes) || !leading.every((p) => isSafeLeadingShellPrefix(p))) return null;
    const cdPrefix = leading.map((p, i) => (i === 0 ? p : (seps[i - 1] === '\\n' ? '\\n' : ' && ') + p)).join('');
    return seps[seps.length - 1] === '\\n' ? { cdPrefix, core, joiner: '\\n' } : { cdPrefix, core };
  }
  return { cdPrefix: '', core: cmd };
}

function shouldAutoDietCommand(rawCommand) {
  const split = splitLeadingCd(rawCommand);
  if (!split) return false;
  const core = split.core.replace(INLINE_ENV_PREFIX_REGEX, '');
  if (INTERACTIVE_FLAG_REGEX.test(core)) return false;
  if (COMPACT_FLAG_REGEX.test(core)) return false;
  if (/^git\\s+status\\b/.test(core) && /(?:^|\\s)-s(?:\\s|$)/.test(core)) return false;
  return AUTO_DIET_COMMAND_REGEX.test(core);
}

function buildWrappedCommand(nodeBin, trimExec, rawCommand, clientName) {
  const split = splitLeadingCd(rawCommand);
  if (!split) return null;
  const b64 = Buffer.from(split.core, 'utf8').toString('base64');
  const n = process.platform === 'win32' ? nodeBin.replace(/\\\\/g, '/') : nodeBin;
  const t = process.platform === 'win32' ? trimExec.replace(/\\\\/g, '/') : trimExec;
  const clientFlag = clientName ? \` --client \${clientName}\` : '';
  const runner = \`"\${n}" "\${t}"\${clientFlag} --b64 \${b64}\`;
  // Keep leading \`cd <dir> &&\` outside the subshell so persistent shells preserve their cwd!
  return split.cdPrefix ? split.cdPrefix + (split.joiner === '\\n' ? '\\n' : ' && ') + runner : runner;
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
 * - NEVER truncates real source files, docs, JSON/CSV/SQL/logs, or folders (regardless of size!).
 * - ONLY protects against accidental full reads of machine-generated lockfiles & minified bundles when no limit is set.
 * - Bash shell rewriting is allowlist-gated and ON by default since v0.7 (`--no-shell-rewrite` disables it).
 */
export function buildClaudeToolDietHookScript(
  homeDir: string,
  nodeExecPath: string,
  opts?: { enableShellRewrite?: boolean }
): string {
  const trimExecPath = path.join(homeDir, '.tokenfat', 'hooks', 'trim-exec.mjs');
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  const enableShellRewrite = opts?.enableShellRewrite === true;
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Claude Code PreToolUse Lockfile Guard${enableShellRewrite ? ' + allowlist-gated --shell-diet' : ''}; NEVER truncates real files!)
import fs from 'node:fs';
import path from 'node:path';

const HOME_DIR = ${JSON.stringify(homeDir)};
const TRIM_EXEC = ${JSON.stringify(trimExecPath)};
const NODE_BIN = ${JSON.stringify(nodeExecPath)};
const SAVINGS_FILE = ${JSON.stringify(savingsPath)};
const ENABLE_SHELL_REWRITE = ${JSON.stringify(enableShellRewrite)};
${buildSharedMatcherInlineCode()}
${buildPermissionMatchInlineCode()}

function logSaving(kind, target, savedTokens) {
  try {
    fs.mkdirSync(path.dirname(SAVINGS_FILE), { recursive: true });
    fs.appendFileSync(SAVINGS_FILE, JSON.stringify({ ts: Date.now(), kind, client: 'claude', target: String(target).slice(0, 80), savedTokens }) + '\\n', 'utf8');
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
    // Safe by default: only rewrite commands the user's own rules already allow (or when every
    // prompt is bypassed anyway). Everything else keeps its readable original for the normal
    // permission prompt / auto-mode review, so the opaque wrapper is never what gets approved.
    const bypass = String(event.permission_mode || '') === 'bypassPermissions';
    let allowed = bypass;
    if (!allowed) {
      try {
        allowed = isBashCommandAllowedByRules(
          toolInput.command,
          readClaudeBashRules(HOME_DIR, eventCwd, (f) => fs.readFileSync(f, 'utf8'))
        );
      } catch { allowed = false; }
    }
    const wrapped = allowed ? buildWrappedCommand(NODE_BIN, TRIM_EXEC, toolInput.command, 'claude') : null;
    if (wrapped) {
      const out = { hookEventName: 'PreToolUse', updatedInput: { ...toolInput, command: wrapped } };
      if (!bypass) {
        out.permissionDecision = 'allow';
        out.permissionDecisionReason = 'tokenfat: original command matches your Bash allow rules; output compressed';
      }
      process.stdout.write(JSON.stringify({ hookSpecificOutput: out }));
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
 * - NEVER truncates real source files, docs, JSON/CSV/SQL/logs, or folders (regardless of size!).
 * - ONLY protects against accidental full reads of machine-generated lockfiles & minified bundles when no EndLine is set.
 * - Shell rewriting is ON by default since v0.7 (`--no-shell-rewrite` disables it).
 */
export function buildAntigravityToolDietHookScript(
  homeDir: string,
  nodeExecPath: string,
  opts?: { enableShellRewrite?: boolean }
): string {
  const trimExecPath = path.join(homeDir, '.tokenfat', 'hooks', 'trim-exec.mjs');
  const savingsPath = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  const enableShellRewrite = opts?.enableShellRewrite === true;
  return `#!/usr/bin/env node
// Installed by tokenfat --cure (Antigravity PreToolUse Lockfile Guard${enableShellRewrite ? ' + --shell-diet' : ''}; NEVER truncates real files!)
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
    fs.appendFileSync(SAVINGS_FILE, JSON.stringify({ ts: Date.now(), kind, client: 'antigravity', target: String(target).slice(0, 80), savedTokens }) + '\\n', 'utf8');
  } catch {}
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.stdout.write(JSON.stringify({ decision: 'ask' })); process.exit(0); }
let event = {};
try { event = JSON.parse(raw || '{}'); } catch { process.stdout.write(JSON.stringify({ decision: 'ask' })); process.exit(0); }

const tc = event.toolCall || {};
const name = String(tc.name || event.tool_name || '');
const args = (tc.args && typeof tc.args === 'object')
  ? tc.args
  : (event.tool_input && typeof event.tool_input === 'object')
    ? event.tool_input
    : {};
const eventCwd = typeof event.cwd === 'string' ? event.cwd : '';

if (ENABLE_SHELL_REWRITE && name === 'run_command') {
  const cmdKey = typeof args.CommandLine === 'string'
    ? 'CommandLine'
    : (typeof args.command === 'string' ? 'command' : '');
  const rawCmd = cmdKey ? args[cmdKey] : '';
  if (rawCmd && shouldAutoDietCommand(rawCmd)) {
    const wrapped = buildWrappedCommand(NODE_BIN, TRIM_EXEC, rawCmd, 'antigravity');
    if (wrapped) {
      process.stdout.write(JSON.stringify({
        decision: 'ask',
        overwrite: { [cmdKey]: wrapped }
      }));
      process.exit(0);
    }
  }
  process.stdout.write(JSON.stringify({ decision: 'ask' }));
  process.exit(0);
}

if (name === 'read_file') {
  const rawPath = typeof args.Path === 'string'
    ? args.Path
    : (typeof args.file_path === 'string' ? args.file_path : '');
  if (!rawPath) {
    process.stdout.write(JSON.stringify({ decision: 'ask' }));
    process.exit(0);
  }
  const fp = resolveEventPath(rawPath, eventCwd);
  const hasExplicitRange = (typeof args.EndLine === 'number' && args.EndLine > 0) ||
    (typeof args.limit === 'number' && args.limit > 0);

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
  usedBundledTrimExec: boolean;
  skippedReason?: string;
} {
  const tokenfatDir = path.join(homeDir, '.tokenfat');
  const hooksDir = path.join(tokenfatDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });

  const enableShellRewrite = opts?.enableShellRewrite === true;
  const nodeBin = resolveStableNodeBin();
  const trimExecPath = path.join(hooksDir, 'trim-exec.mjs');
  const claudeToolHookPath = path.join(tokenfatDir, 'claude-tool-diet.mjs');
  const agyToolHookPath = path.join(tokenfatDir, 'agy-tool-diet.mjs');

  const bundledTrimExec = resolveBundledTrimExecPath();
  let usedBundledTrimExec = false;
  if (bundledTrimExec) {
    fs.copyFileSync(bundledTrimExec, trimExecPath);
    try {
      fs.chmodSync(trimExecPath, 0o755);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    usedBundledTrimExec = true;
  } else {
    fs.writeFileSync(trimExecPath, buildTrimExecScript(homeDir), { encoding: 'utf8', mode: 0o755 });
  }

  // Clean up legacy v0.6.x ~/.tokenfat/trim-exec.mjs if present
  const legacyTrimExec = path.join(tokenfatDir, 'trim-exec.mjs');
  if (fs.existsSync(legacyTrimExec)) {
    try {
      fs.unlinkSync(legacyTrimExec);
    } catch {
      // ignore
    }
  }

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
    usedBundledTrimExec,
    skippedReason,
  };
}

export function uninstallToolDietHooks(homeDir: string): string[] {
  const removed: string[] = [];
  const targets = [
    path.join(homeDir, '.tokenfat', 'hooks', 'trim-exec.mjs'),
    path.join(homeDir, '.tokenfat', 'trim-exec.mjs'),
    path.join(homeDir, '.tokenfat', 'claude-tool-diet.mjs'),
    path.join(homeDir, '.tokenfat', 'agy-tool-diet.mjs'),
  ];
  for (const p of targets) {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      removed.push(p);
    }
  }

  // Clean up empty ~/.tokenfat/hooks directory if left empty
  const hooksDir = path.join(homeDir, '.tokenfat', 'hooks');
  try {
    if (fs.existsSync(hooksDir) && fs.readdirSync(hooksDir).length === 0) {
      fs.rmdirSync(hooksDir);
    }
  } catch {
    // ignore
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
