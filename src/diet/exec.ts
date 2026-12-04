import fs from 'node:fs';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { getHomeDir } from '../utils/paths.js';
import { recordGainEvent } from '../storage/ledger.js';
import {
  compressCommandOutput,
  formatRecallHandle,
  type CompressResult,
  type CompressorId,
} from './compressors/index.js';
import { writeSpill, type SpillRecord } from './spill.js';

export interface RunWithDietOptions {
  /** Direct argv execution (`[bin, ...args]`) to avoid extra shell quoting; falls back to shell when omitted. */
  argv?: string[];
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  compressor?: CompressorId | string;
  raw?: boolean;
  thresholdChars?: number;
  thresholdLines?: number;
  forceCompress?: boolean;
  client?: string;
  model?: string;
  recordLedger?: boolean;
  maxBuffer?: number;
  spillMaxBytes?: number;
  spillTtlMs?: number;
}

export interface RunWithDietResult {
  command: string;
  exitCode: number;
  compressor: CompressorId;
  compressed: boolean;
  passthroughReason?: CompressResult['passthroughReason'];
  /** Final text to write to stdout when compressed, or exact raw stdout when uncompressed. */
  stdout: string;
  /** Empty when merged & compressed (all stderr diagnostics preserved in `stdout`), or exact raw stderr when uncompressed. */
  stderr: string;
  rawOutput: string;
  rawTokens: number;
  keptTokens: number;
  savedTokens: number;
  savedPct: number;
  rawChars: number;
  keptChars: number;
  spill?: SpillRecord;
  recallHandle?: string;
  ledgerRecorded: boolean;
}

function resolvePosixShell(env: NodeJS.ProcessEnv): string {
  const sh = env.SHELL;
  if (sh && /(?:bash|zsh|sh)$/i.test(sh) && fs.existsSync(sh)) {
    return sh;
  }
  return '/bin/sh';
}

function executeChildProcess(
  command: string,
  argv: string[] | undefined,
  opts: { cwd?: string; env: NodeJS.ProcessEnv; maxBuffer: number }
): SpawnSyncReturns<string> {
  const isWin = process.platform === 'win32';

  if (argv && argv.length > 0) {
    const direct = spawnSync(argv[0], argv.slice(1), {
      shell: false,
      cwd: opts.cwd,
      env: opts.env,
      encoding: 'utf8',
      maxBuffer: opts.maxBuffer,
    });
    // On Windows, commands like `npm` / `npx` are .cmd shims that need shell fallback on ENOENT
    if (isWin && direct.error && (direct.error as NodeJS.ErrnoException).code === 'ENOENT') {
      return spawnSync(command, {
        shell: true,
        cwd: opts.cwd,
        env: opts.env,
        encoding: 'utf8',
        maxBuffer: opts.maxBuffer,
      });
    }
    return direct;
  }

  return spawnSync(command, {
    shell: isWin ? true : resolvePosixShell(opts.env),
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    maxBuffer: opts.maxBuffer,
  });
}

/**
 * Unified command execution engine shared by `tokenfat run` and `~/.tokenfat/hooks/trim-exec.mjs`:
 * - Strictly preserves exact child exit code (never swallows non-zero exit codes).
 * - Captures stdout and stderr separately (preserving stderr error diagnostics with top priority).
 * - Passes short / raw / low-savings outputs through 100% verbatim without disk writes.
 * - On significant compression: writes full lossless raw output to Shadow Spill (`~/.tokenfat/spill/<id>.log`),
 *   records real token savings into the M3 ledger (`~/.tokenfat/savings.jsonl`), and appends a 1-line recall handle.
 */
export function runWithDiet(command: string, opts: RunWithDietOptions = {}): RunWithDietResult {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? getHomeDir();
  const maxBuffer = opts.maxBuffer ?? 32 * 1024 * 1024;
  const isRaw =
    opts.raw === true || env.TOKENFAT_RAW === '1' || env.TOKENFAT_NO_TRIM === '1';

  const res = executeChildProcess(command, opts.argv, {
    cwd: opts.cwd,
    env,
    maxBuffer,
  });

  if (res.error) {
    const errCode = (res.error as NodeJS.ErrnoException).code;
    if (errCode === 'ENOBUFS') {
      const exitCode = typeof res.status === 'number' ? res.status : 1;
      const msg =
        '[tokenfat] Command output exceeded 32MB buffer; re-run with TOKENFAT_RAW=1 or redirect output to a file.\n';
      return {
        command,
        exitCode,
        compressor: 'generic',
        compressed: false,
        stdout: res.stdout || '',
        stderr: (res.stderr || '') + msg,
        rawOutput: (res.stdout || '') + (res.stderr || '') + msg,
        rawTokens: 0,
        keptTokens: 0,
        savedTokens: 0,
        savedPct: 0,
        rawChars: 0,
        keptChars: 0,
        ledgerRecorded: false,
      };
    }
    if (errCode === 'ENOENT') {
      const bin = opts.argv?.[0] || command.split(/\s+/)[0] || command;
      const msg = `${bin}: command not found\n`;
      return {
        command,
        exitCode: 127,
        compressor: 'generic',
        compressed: false,
        stdout: '',
        stderr: msg,
        rawOutput: msg,
        rawTokens: 0,
        keptTokens: 0,
        savedTokens: 0,
        savedPct: 0,
        rawChars: msg.length,
        keptChars: msg.length,
        ledgerRecorded: false,
      };
    }
  }

  const exitCode = typeof res.status === 'number' ? res.status : res.signal ? 128 : 1;
  const rawStdout = res.stdout || '';
  const rawStderr = res.stderr || '';

  const compressedRes = compressCommandOutput(command, rawStdout, rawStderr, exitCode, {
    compressor: opts.compressor,
    raw: isRaw,
    maxChars: opts.thresholdChars,
    maxLines: opts.thresholdLines,
    force: opts.forceCompress,
  });

  if (!compressedRes.compressed) {
    return {
      command,
      exitCode,
      compressor: compressedRes.compressor,
      compressed: false,
      passthroughReason: compressedRes.passthroughReason,
      stdout: rawStdout,
      stderr: rawStderr,
      rawOutput: compressedRes.rawOutput,
      rawTokens: compressedRes.rawTokens,
      keptTokens: compressedRes.keptTokens,
      savedTokens: 0,
      savedPct: 0,
      rawChars: compressedRes.rawChars,
      keptChars: compressedRes.rawChars,
      ledgerRecorded: false,
    };
  }

  // Write lossless Shadow Spill (24h TTL + 20MB hard ring cap)
  let spill: SpillRecord | undefined;
  try {
    spill = writeSpill(
      homeDir,
      {
        cmd: command,
        compressor: compressedRes.compressor,
        exitCode,
        rawTokens: compressedRes.rawTokens,
        keptTokens: compressedRes.keptTokens,
        content: compressedRes.rawOutput,
      },
      {
        maxTotalBytes: opts.spillMaxBytes,
        ttlMs: opts.spillTtlMs,
      }
    );
  } catch {
    // Non-fatal: still emit compressed output even if spill disk write fails
  }

  const spillId = spill?.id || 'unavailable';
  const recallHandle = formatRecallHandle({
    rawTokens: compressedRes.rawTokens,
    keptTokens: compressedRes.keptTokens,
    compressor: compressedRes.compressor,
    spillId,
  });

  // Record into M3 bounded savings ledger
  let ledgerRecorded = false;
  if (opts.recordLedger !== false && compressedRes.savedTokens > 0) {
    try {
      recordGainEvent(homeDir, {
        kind: 'command-compress',
        compressor: compressedRes.compressor,
        target: command.slice(0, 160),
        client: opts.client || env.TOKENFAT_CLIENT || 'cli',
        model: opts.model || env.TOKENFAT_MODEL || undefined,
        rawChars: compressedRes.rawChars,
        keptChars: compressedRes.keptChars,
        rawTokens: compressedRes.rawTokens,
        keptTokens: compressedRes.keptTokens,
        savedTokens: compressedRes.savedTokens,
        spillId: spill?.id,
      });
      ledgerRecorded = true;
    } catch {
      // Non-fatal
    }
  }

  const finalOut = `${compressedRes.output}\n${recallHandle}\n`;

  return {
    command,
    exitCode,
    compressor: compressedRes.compressor,
    compressed: true,
    stdout: finalOut,
    stderr: '',
    rawOutput: compressedRes.rawOutput,
    rawTokens: compressedRes.rawTokens,
    keptTokens: compressedRes.keptTokens,
    savedTokens: compressedRes.savedTokens,
    savedPct: compressedRes.savedPct,
    rawChars: compressedRes.rawChars,
    keptChars: compressedRes.keptChars,
    spill,
    recallHandle,
    ledgerRecorded,
  };
}
