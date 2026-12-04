#!/usr/bin/env node
/**
 * Standalone zero-dependency trim-exec entrypoint bundled by tsup to `dist/trim-exec.mjs`
 * and copied to `~/.tokenfat/hooks/trim-exec.mjs` by `installToolDietHooks()`.
 * Shares 100% of the M4 semantic compressor, Shadow Spill, and M3 ledger engine (`src/diet/exec.ts`).
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWithDiet } from './exec.js';

function resolveHookHomeDir(explicitHome?: string): string {
  if (explicitHome && explicitHome.trim()) {
    return path.resolve(explicitHome.trim());
  }
  if (process.env.TOKENFAT_HOME && process.env.TOKENFAT_HOME.trim()) {
    return path.resolve(process.env.TOKENFAT_HOME.trim());
  }
  try {
    const scriptPath = fileURLToPath(import.meta.url);
    const dir1 = path.dirname(scriptPath);
    const dir2 = path.dirname(dir1);
    // Installed at <home>/.tokenfat/hooks/trim-exec.mjs
    if (path.basename(dir1) === 'hooks' && path.basename(dir2) === '.tokenfat') {
      return path.dirname(dir2);
    }
    // Legacy installed path <home>/.tokenfat/trim-exec.mjs
    if (path.basename(dir1) === '.tokenfat') {
      return dir2;
    }
  } catch {
    // fallback to os.homedir()
  }
  return os.homedir();
}

function main(): void {
  const argv = process.argv.slice(2);
  let cmd = '';
  let compressor: string | undefined;
  let client: string | undefined;
  let explicitHome: string | undefined;
  let raw = false;
  let thresholdChars: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--b64' && argv[i + 1]) {
      cmd = Buffer.from(argv[++i], 'base64').toString('utf8');
    } else if (arg === '--cmd' && argv[i + 1]) {
      cmd = argv[++i];
    } else if (arg === '--compressor' && argv[i + 1]) {
      compressor = argv[++i];
    } else if (arg === '--client' && argv[i + 1]) {
      client = argv[++i];
    } else if (arg === '--home' && argv[i + 1]) {
      explicitHome = argv[++i];
    } else if (arg === '--raw') {
      raw = true;
    } else if (arg === '--threshold' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) thresholdChars = Math.round(n);
    }
  }

  if (!cmd.trim()) {
    process.stderr.write('[tokenfat trim-exec] missing --b64 or --cmd command\n');
    process.exit(1);
  }

  const homeDir = resolveHookHomeDir(explicitHome);
  const res = runWithDiet(cmd, {
    homeDir,
    compressor,
    client: client || process.env.TOKENFAT_CLIENT || 'hook',
    raw,
    thresholdChars,
  });

  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

main();
