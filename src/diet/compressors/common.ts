import { estimateTokens } from '../../utils/tokens.js';

export type CompressorId =
  | 'vitest'
  | 'jest'
  | 'pytest'
  | 'unittest'
  | 'cargo-test'
  | 'go-test'
  | 'mocha'
  | 'node-test'
  | 'tsc'
  | 'eslint'
  | 'biome'
  | 'vite-build'
  | 'next-build'
  | 'webpack'
  | 'cargo-build'
  | 'go-build'
  | 'maven'
  | 'gradle'
  | 'git-status'
  | 'git-log'
  | 'git-diff'
  | 'file-tree'
  | 'pkg-manager'
  | 'pip-uv'
  | 'docker'
  | 'kubectl'
  | 'swift-test'
  | 'swift-build'
  | 'py-lint'
  | 'generic';

export const ALL_COMPRESSOR_IDS: readonly CompressorId[] = [
  'vitest',
  'jest',
  'pytest',
  'unittest',
  'cargo-test',
  'go-test',
  'mocha',
  'node-test',
  'tsc',
  'eslint',
  'biome',
  'vite-build',
  'next-build',
  'webpack',
  'cargo-build',
  'go-build',
  'maven',
  'gradle',
  'git-status',
  'git-log',
  'git-diff',
  'file-tree',
  'pkg-manager',
  'pip-uv',
  'docker',
  'kubectl',
  'swift-test',
  'swift-build',
  'py-lint',
  'generic',
] as const;

export const DEFAULT_PASSTHROUGH_MAX_LINES = 50;
export const DEFAULT_PASSTHROUGH_MAX_CHARS = 3000;
export const DEFAULT_MIN_SAVED_PCT = 15;

export interface CompressOptions {
  compressor?: CompressorId | string;
  maxLines?: number;
  maxChars?: number;
  force?: boolean;
  raw?: boolean;
  minSavedPct?: number;
}

export interface CompressResult {
  compressor: CompressorId;
  compressed: boolean;
  passthroughReason?: 'raw-flag' | 'below-threshold' | 'low-savings';
  output: string;
  rawOutput: string;
  rawChars: number;
  keptChars: number;
  rawTokens: number;
  keptTokens: number;
  savedTokens: number;
  savedPct: number;
  rawLines: number;
  keptLines: number;
  errorLineNumbers: number[];
}

// CSI sequences, OSC sequences, and single-char ESC sequences
const ANSI_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  if (!text) return '';
  return text.replace(ANSI_REGEX, '');
}

/**
 * Simulates terminal `\r` carriage-return overwrites on each line so spinners / progress bars
 * collapse to their final visible state instead of polluting context with 100 intermediate frames.
 */
export function collapseCarriageReturns(text: string): string {
  if (!text) return '';
  const unified = text.replace(/\r\n/g, '\n');
  if (!unified.includes('\r')) return unified;

  return unified
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const segments = line.split('\r');
      // Walk backwards to pick the last non-empty rendered frame on this line
      for (let i = segments.length - 1; i >= 0; i--) {
        if (segments[i].trim().length > 0) return segments[i];
      }
      return '';
    })
    .join('\n');
}

export function normalizeOutputText(text: string): string {
  return collapseCarriageReturns(stripAnsi(text));
}

/**
 * Collapses consecutive repeated lines (or repeated after whitespace trimming) into a single line
 * annotated with `(×N repeated)`.
 */
export function collapseConsecutiveRepeats(lines: string[], minRepeat = 3): string[] {
  if (lines.length === 0) return [];
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const base = lines[i];
    const key = base.trim();
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === key) {
      j++;
    }
    const count = j - i;
    if (key === '') {
      // Collapse runs of blank lines to at most 1 blank line
      out.push('');
    } else if (count >= minRepeat) {
      out.push(`${base} (×${count} repeated)`);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }

  return out;
}

export function shouldPassthrough(
  rawText: string,
  opts?: { maxLines?: number; maxChars?: number; force?: boolean }
): boolean {
  if (opts?.force) return false;
  const maxLines = opts?.maxLines ?? DEFAULT_PASSTHROUGH_MAX_LINES;
  const maxChars = opts?.maxChars ?? DEFAULT_PASSTHROUGH_MAX_CHARS;
  const lineCount = rawText.length === 0 ? 0 : rawText.split('\n').length;
  return lineCount <= maxLines && rawText.length <= maxChars;
}

export const ERROR_LINE_REGEX =
  /(?:\b(?:error|fail|failed|failure|exception|traceback|panic|panicked|fatal|assert(?:ion)?error|typeerror|referenceerror|syntaxerror|oomkilled|crashloopbackoff|err_pnpm_\w+|eresolve|elifecycle)\b|\bTS\d{4}:|\bERR!|\berror\[E\d+\]|^\s*---\s*FAIL:|^\s*(?:FAIL|FAILED|ERROR|✖|✗|✕)\b|^\s*E\s+(?:assert|AssertionError|[A-Z]\w+Error))/i;

export const WARNING_LINE_REGEX = /(?:\b(?:warn|warning|deprecated)\b|^\s*⚠)/i;

export function isErrorLikeLine(line: string): boolean {
  return ERROR_LINE_REGEX.test(line);
}

export function isWarningLikeLine(line: string): boolean {
  return WARNING_LINE_REGEX.test(line);
}

export function findErrorLineNumbers(rawOutput: string): number[] {
  if (!rawOutput) return [];
  const lines = rawOutput.split('\n');
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (ERROR_LINE_REGEX.test(stripAnsi(lines[i]))) {
      out.push(i + 1);
    }
  }
  return out;
}

/**
 * Deduplicates verbose stack trace frames: keeps 100% of project/source frames and at most
 * 1 leading internal (`node_modules` / `node:internal` / `site-packages`) frame per stack block.
 */
export function compactStackFrames(lines: string[]): string[] {
  const out: string[] = [];
  let internalRun = 0;

  const isInternalFrame = (line: string): boolean =>
    /^\s*(?:at\s+.*(?:node_modules|node:internal|internal\/|vitest\/dist|jest-runner|jest-circus|mocha\/lib)|File\s+"[^"]*(?:site-packages|\/lib\/python\d|\/unittest\/|_pytest\/))/.test(
      line
    );

  const flushInternal = (): void => {
    if (internalRun > 1) {
      out.push(`    ... (${internalRun - 1} internal framework stack frames folded)`);
    }
    internalRun = 0;
  };

  for (const line of lines) {
    if (isInternalFrame(line)) {
      internalRun++;
      if (internalRun === 1) {
        out.push(line);
      }
    } else {
      flushInternal();
      out.push(line);
    }
  }
  flushInternal();
  return out;
}

export function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  return lines.slice(start, end);
}

export function computeSavingsStats(rawOutput: string, compressedOutput: string): {
  rawChars: number;
  keptChars: number;
  rawTokens: number;
  keptTokens: number;
  savedTokens: number;
  savedPct: number;
} {
  const rawChars = rawOutput.length;
  const keptChars = compressedOutput.length;
  const rawTokens = estimateTokens(rawOutput);
  const keptTokens = estimateTokens(compressedOutput);
  const savedTokens = Math.max(0, rawTokens - keptTokens);
  const savedPct = rawTokens > 0 ? Math.round((savedTokens / rawTokens) * 100) : 0;
  return { rawChars, keptChars, rawTokens, keptTokens, savedTokens, savedPct };
}

/**
 * Formats the ultra-compact 1-line recall handle appended to compressed outputs:
 * `[tokenfat: 14,820t → 390t (-97%) · vitest | recall: tokenfat recall <id> --grep <pat> --lines 1-80]`
 */
export function formatRecallHandle(params: {
  rawTokens: number;
  keptTokens: number;
  compressor: string;
  spillId: string;
}): string {
  const rawFmt = Math.max(0, Math.round(params.rawTokens)).toLocaleString('en-US');
  const keptFmt = Math.max(0, Math.round(params.keptTokens)).toLocaleString('en-US');
  const pct =
    params.rawTokens > 0
      ? Math.max(0, Math.round(((params.rawTokens - params.keptTokens) / params.rawTokens) * 100))
      : 0;
  return `[tokenfat: ${rawFmt}t → ${keptFmt}t (-${pct}%) · ${params.compressor} | recall: tokenfat recall ${params.spillId} --grep <pat> --lines 1-80]`;
}
