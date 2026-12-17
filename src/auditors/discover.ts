import type { NormalizedSession } from '../types.js';
import { detectCompressor } from '../diet/compressors/index.js';
import { isSelfTrimmedCommand } from '../utils/shell-trim.js';
import { isAlreadyCompactDietCommand, shouldAutoDietCommand, splitLeadingCd } from '../cure/tool-diet-hook.js';

/**
 * `tokenfat discover`: scans real session history for shell commands whose raw output
 * entered the context uncompressed, ranked by tokens, so you know (a) what shell-diet is
 * missing on your machine and (b) which compressors are worth writing next.
 */

export type DiscoverStatus =
  /** A dedicated compressor exists, but this run was not compressed (diet off / not allow-listed). */
  | 'missed'
  /** Eligible, but only the generic head/tail/error fallback applies: candidate for a new compressor. */
  | 'generic-only'
  /** Not on the auto-diet whitelist (unknown tool, or a shape the hook never rewrites). */
  | 'uncovered'
  /** Deliberate content reads (cat/sed/grep/ls...): the output IS the point, never compressed. */
  | 'content-read'
  /** Whitelisted tool already run with compact flags (`git status -s`, `git log --oneline`): nothing to win. */
  | 'compact';

export interface DiscoverRow {
  signature: string;
  status: DiscoverStatus;
  compressor: string;
  calls: number;
  rawTokens: number;
  avgTokens: number;
  example: string;
}

export interface DiscoverReport {
  sessionsScanned: number;
  shellCalls: number;
  alreadyCompressed: number;
  selfTrimmed: number;
  rows: DiscoverRow[];
  missedTokens: number;
  genericOnlyTokens: number;
  uncoveredTokens: number;
  contentReadTokens: number;
  compactTokens: number;
}

/** Wrapper prefixes that don't identify the real tool (`npx vitest` -> `vitest`). */
const RUNNER_PREFIXES = new Set(['npx', 'pnpx', 'bunx', 'sudo', 'time', 'nice', 'env', 'command', 'exec']);

/** Tools whose first argument is the meaningful verb (`git status`, `npm test`, `cargo build`). */
const VERB_TOOLS = new Set([
  'git', 'gh', 'npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'docker', 'kubectl', 'helm', 'terraform',
  'aws', 'gcloud', 'az', 'pip', 'pip3', 'uv', 'poetry', 'dotnet', 'mvn', 'gradle', './gradlew', 'make',
  'swift', 'xcodebuild', 'brew', 'deno', 'rails', 'bundle', 'composer', 'php', 'mix', 'flutter',
]);

/** Normalizes a command into a short, groupable signature such as `git status` or `vitest`. */
const LEADING_SETUP_RE =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*cd\s+(?:"[^"]*"|'[^']*'|\S+)|export\s+[^&;|\n]+|source\s+\S+|\.\s+\S+|set\s+-[a-z]+)\s*(?:&&|;|\n)\s*/;

/** First words that mean a multi-line inline script rather than one tool. */
const SCRIPT_START_RE = /^(?:for|while|if|until|case|function|const|let|var|import|def|\\|\{|\()$/;

/** Tools whose output is the file/dir content the agent asked for: never a compression target. */
const CONTENT_READ_TOOLS = new Set([
  'cat', 'sed', 'grep', 'rg', 'ag', 'head', 'tail', 'less', 'ls', 'tree', 'wc', 'diff', 'awk', 'jq', 'nl', 'stat', 'file', 'du', 'echo', 'printf', 'which',
]);

export function commandSignature(raw: string): string {
  let cmd = String(raw || '').trim();
  // Peel off any number of leading `cd X &&`, `export A=B;`, `source env &&` setup steps
  for (let guard = 0; guard < 6; guard++) {
    const next = cmd.replace(LEADING_SETUP_RE, '');
    if (next === cmd) break;
    cmd = next;
  }
  // Drop leading env assignments: `CI=1 FOO=bar npm test`
  cmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '');
  // Only the first pipeline/sequence segment identifies the tool
  cmd = cmd.split(/\s*(?:\|\||&&|\||;|\n)\s*/)[0] ?? cmd;
  const words = cmd.split(/\s+/).filter(Boolean);
  if (words.length > 0 && SCRIPT_START_RE.test(words[0])) return 'inline script';
  while (words.length > 1 && RUNNER_PREFIXES.has(words[0])) words.shift();
  if (words.length === 0) return '';
  // `"/opt/homebrew/bin/python3"` -> `python3`
  let tool = words[0].replace(/^["']|["']$/g, '').replace(/^.*\//, (m) => (m === './' ? m : ''));
  if (/^python3(?:\.\d+)?$/.test(tool)) tool = 'python';
  if (tool === 'python' || tool === 'python3') {
    const mIdx = words.indexOf('-m');
    if (mIdx >= 0 && words[mIdx + 1]) return `python -m ${words[mIdx + 1]}`;
    // `python -c '...'` / `python - <<EOF`: a one-off inline script, not a tool worth a compressor
    if (words[1] === '-c' || words[1] === '-') return 'python -c';
    return 'python';
  }
  if (tool === 'node' && words.slice(1).some((w) => w === '-e' || w === '--eval' || w === '-p' || w === '-')) {
    return 'node -e';
  }
  if ((tool === 'uv' || tool === 'poetry') && words[1] === 'run' && words[2]) {
    tool = words[2];
    return VERB_TOOLS.has(tool) && words[3] && !words[3].startsWith('-') ? `${tool} ${words[3]}` : tool;
  }
  if ((tool === 'npm' || tool === 'pnpm' || tool === 'yarn' || tool === 'bun') && words[1] === 'run' && words[2]) {
    return `${tool} run ${words[2]}`;
  }
  if (VERB_TOOLS.has(tool) && words[1] && !words[1].startsWith('-')) return `${tool} ${words[1]}`;
  return tool;
}

function isAlreadyCompressed(cmd: string): boolean {
  return /trim-exec\.mjs|\btokenfat\s+run\b/.test(cmd);
}


export function discoverMissedSavings(
  sessions: NormalizedSession[],
  opts?: { minTokens?: number; limit?: number }
): DiscoverReport {
  const minTokens = opts?.minTokens ?? 300;
  const limit = opts?.limit ?? 20;
  const groups = new Map<string, DiscoverRow>();
  let shellCalls = 0;
  let alreadyCompressed = 0;
  let selfTrimmed = 0;

  for (const session of sessions) {
    for (const turn of session.turns) {
      for (const call of turn.toolCalls) {
        if (!call.command) continue;
        shellCalls++;
        const cmd = call.command;
        if (isAlreadyCompressed(cmd)) {
          alreadyCompressed++;
          continue;
        }
        if (isSelfTrimmedCommand(cmd)) {
          selfTrimmed++;
          continue;
        }
        if (call.resultTokens < minTokens) continue;

        const signature = commandSignature(cmd);
        if (!signature) continue;
        let status: DiscoverStatus = 'uncovered';
        let compressor = '-';
        if (CONTENT_READ_TOOLS.has(signature.split(' ')[0])) {
          status = 'content-read';
        } else if (isAlreadyCompactDietCommand(cmd)) {
          status = 'compact';
        } else if (shouldAutoDietCommand(cmd)) {
          const core = splitLeadingCd(cmd)?.core ?? cmd;
          compressor = detectCompressor(core, call.preview ?? '');
          status = compressor === 'generic' ? 'generic-only' : 'missed';
        }
        const key = `${status}:${signature}`;
        const row = groups.get(key) ?? {
          signature,
          status,
          compressor,
          calls: 0,
          rawTokens: 0,
          avgTokens: 0,
          example: cmd.replace(/\s+/g, ' ').slice(0, 90),
        };
        row.calls++;
        row.rawTokens += call.resultTokens;
        groups.set(key, row);
      }
    }
  }

  const all = [...groups.values()].map((r) => ({ ...r, avgTokens: Math.round(r.rawTokens / r.calls) }));
  const sum = (s: DiscoverStatus) => all.filter((r) => r.status === s).reduce((a, r) => a + r.rawTokens, 0);
  return {
    sessionsScanned: sessions.length,
    shellCalls,
    alreadyCompressed,
    selfTrimmed,
    rows: all
      .filter((r) => r.status !== 'content-read' && r.status !== 'compact')
      .sort((a, b) => b.rawTokens - a.rawTokens)
      .slice(0, limit),
    missedTokens: sum('missed'),
    genericOnlyTokens: sum('generic-only'),
    uncoveredTokens: sum('uncovered'),
    contentReadTokens: sum('content-read'),
    compactTokens: sum('compact'),
  };
}
