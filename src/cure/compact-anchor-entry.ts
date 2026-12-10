#!/usr/bin/env node
/**
 * Standalone zero-dependency Anchor v2 runtime bundled by tsup to `dist/compact-anchor.mjs`
 * and installed to `~/.tokenfat/compact-anchor.mjs` by `installCompactAnchorHooks()`.
 *
 * Single source of truth: shares 100% of Anchor v2 extraction, parsing, rendering,
 * token budget enforcement, and 5-client hook protocol handling directly from `src/cure/compact-anchor.ts`.
 *
 * Usage:
 * - Executed directly by Claude Code / Gemini CLI / Cursor / Codex / Antigravity hooks.
 * - Dynamically imported by `guard-hook.mjs` & `agy-guard-hook.mjs` via `refreshAnchorFromTranscript()`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  extractAnchorFromTranscriptContent,
  extractAnchorFromTranscriptFile,
  isSafeHandoffProjectDir,
  loadSavedAnchor,
  parseAnchorMarkdown,
  refreshAnchorFromTranscript,
  runCompactAnchorHookCli,
  writeSilentHandoffFromAnchor,
} from './compact-anchor.js';

export {
  extractAnchorFromTranscriptContent,
  extractAnchorFromTranscriptFile,
  isSafeHandoffProjectDir,
  loadSavedAnchor,
  parseAnchorMarkdown,
  refreshAnchorFromTranscript,
  runCompactAnchorHookCli,
  writeSilentHandoffFromAnchor,
};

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
    if (path.basename(dir1) === '.tokenfat') {
      return dir2;
    }
    if (path.basename(dir1) === 'hooks' && path.basename(dir2) === '.tokenfat') {
      return path.dirname(dir2);
    }
  } catch {
    // fallback to os.homedir()
  }
  return os.homedir();
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    const resolved = fs.realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(resolved).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedDirectly()) {
  const argv = process.argv.slice(2);
  const homeIdx = argv.indexOf('--home');
  const explicitHome = homeIdx !== -1 && argv[homeIdx + 1] ? argv[homeIdx + 1] : undefined;
  const homeDir = resolveHookHomeDir(explicitHome);
  const res = runCompactAnchorHookCli(argv, { homeDir });
  if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  process.exit(res.exitCode);
}
