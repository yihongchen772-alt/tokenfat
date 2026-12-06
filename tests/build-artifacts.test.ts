import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const DIST_DIR = path.resolve(REPO_ROOT, 'dist');
const CLI_DIST = path.join(DIST_DIR, 'cli.js');
const INDEX_DIST = path.join(DIST_DIR, 'index.js');
const INDEX_DTS = path.join(DIST_DIR, 'index.d.ts');
const COMPACT_ANCHOR_MJS = path.join(DIST_DIR, 'compact-anchor.mjs');
const TRIM_EXEC_MJS = path.join(DIST_DIR, 'trim-exec.mjs');

const RELATIVE_IMPORT_REGEX =
  /(?:from\s+['"]\.\.?\/|import\s*\(\s*['"]\.\.?\/|require\s*\(\s*['"]\.\.?\/|^\s*import\s+['"]\.\.?\/)/m;

describe('Build Artifacts — Split Main Entrypoints & Zero-Dep Standalone Hook Bundles', () => {
  it('1. shares common chunk between dist/cli.js and dist/index.js with zero regression in CLI, ESM import, or types', async () => {
    expect(fs.existsSync(CLI_DIST)).toBe(true);
    expect(fs.existsSync(INDEX_DIST)).toBe(true);
    expect(fs.existsSync(INDEX_DTS)).toBe(true);

    const distFiles = fs.readdirSync(DIST_DIR);
    const sharedChunks = distFiles.filter((f) => /^chunk-.*\.js$/.test(f));
    expect(sharedChunks.length).toBeGreaterThanOrEqual(1);

    // Splitting eliminates ~900KB duplication between cli.js and index.js
    const cliSize = fs.statSync(CLI_DIST).size;
    const indexSize = fs.statSync(INDEX_DIST).size;
    expect(cliSize).toBeLessThan(250 * 1024);
    expect(indexSize).toBeLessThan(100 * 1024);

    // dist/cli.js keeps executable shebang; dist/index.js does not
    const cliHead = fs.readFileSync(CLI_DIST, 'utf8').slice(0, 120);
    expect(cliHead.startsWith('#!/usr/bin/env node')).toBe(true);

    // dist/index.d.ts exports core symbols including summarizeShellCommand & analyzeShellCommand
    const dtsText = fs.readFileSync(INDEX_DTS, 'utf8');
    expect(dtsText).toContain('extractAnchorFromTranscriptContent');
    expect(dtsText).toContain('generateDeterministicHandoff');
    expect(dtsText).toContain('summarizeShellCommand');
    expect(dtsText).toContain('analyzeShellCommand');

    // ESM import of built dist/index.js works end-to-end
    const mod = (await import(pathToFileURL(INDEX_DIST).href)) as Record<string, unknown>;
    expect(typeof mod.VERSION).toBe('string');
    expect(typeof mod.extractAnchorFromTranscriptContent).toBe('function');
    expect(typeof mod.generateDeterministicHandoff).toBe('function');
    expect(typeof mod.summarizeShellCommand).toBe('function');

    // Built dist/cli.js executes cleanly (version + dedicated gain --help)
    const verRun = spawnSync(process.execPath, [CLI_DIST, '--version'], { encoding: 'utf8', timeout: 10_000 });
    expect(verRun.status).toBe(0);
    expect(verRun.stdout.trim()).toBe(mod.VERSION);

    const gainHelp = spawnSync(process.execPath, [CLI_DIST, 'gain', '--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(gainHelp.status).toBe(0);
    expect(gainHelp.stdout).toContain('Usage: tokenfat gain');

    const gainHelpZh = spawnSync(process.execPath, [CLI_DIST, 'gain', '--help', '--zh'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(gainHelpZh.status).toBe(0);
    expect(gainHelpZh.stdout).toContain('用法：tokenfat gain');
  });

  it('2. keeps dist/compact-anchor.mjs and dist/trim-exec.mjs 100% single-file with zero relative chunk imports and runnable from an empty isolated /tmp dir', async () => {
    expect(fs.existsSync(COMPACT_ANCHOR_MJS)).toBe(true);
    expect(fs.existsSync(TRIM_EXEC_MJS)).toBe(true);

    const anchorSrc = fs.readFileSync(COMPACT_ANCHOR_MJS, 'utf8');
    const trimSrc = fs.readFileSync(TRIM_EXEC_MJS, 'utf8');

    expect(anchorSrc.startsWith('#!/usr/bin/env node')).toBe(true);
    expect(trimSrc.startsWith('#!/usr/bin/env node')).toBe(true);

    // Strictly zero relative `./` or `../` chunk imports or requires
    expect(RELATIVE_IMPORT_REGEX.test(anchorSrc)).toBe(false);
    expect(RELATIVE_IMPORT_REGEX.test(trimSrc)).toBe(false);

    // Copy BOTH .mjs scripts into a completely empty isolated temp directory (no sibling chunks or node_modules)
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-isolated-mjs-'));
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-isolated-home-'));
    const isolatedWork = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-isolated-work-'));
    try {
      const copiedAnchor = path.join(isolatedDir, 'compact-anchor.mjs');
      const copiedTrim = path.join(isolatedDir, 'trim-exec.mjs');
      fs.copyFileSync(COMPACT_ANCHOR_MJS, copiedAnchor);
      fs.copyFileSync(TRIM_EXEC_MJS, copiedTrim);
      expect(fs.readdirSync(isolatedDir).sort()).toEqual(['compact-anchor.mjs', 'trim-exec.mjs']);

      // 2a. Dynamically import isolated compact-anchor.mjs with zero sibling files
      const isolatedAnchorMod = (await import(pathToFileURL(copiedAnchor).href)) as {
        extractAnchorFromTranscriptContent: (
          content: string,
          opts?: { cwd?: string; includeGitStatus?: boolean }
        ) => { schemaVersion: number; initialGoal: string; lines: number };
      };
      const syntheticTranscript =
        JSON.stringify({
          type: 'user',
          cwd: isolatedWork,
          message: { role: 'user', content: 'Verify standalone compact-anchor bundle works without chunks' },
        }) + '\n';
      const extracted = isolatedAnchorMod.extractAnchorFromTranscriptContent(syntheticTranscript, {
        cwd: isolatedWork,
        includeGitStatus: false,
      });
      expect(extracted.schemaVersion).toBe(2);
      expect(extracted.initialGoal).toContain('Verify standalone compact-anchor bundle');
      expect(extracted.lines).toBeLessThanOrEqual(35);

      // 2b. Execute isolated compact-anchor.mjs directly via Node CLI (PreCompact save + PostCompact restore)
      const transcriptFile = path.join(isolatedHome, 'session.jsonl');
      fs.writeFileSync(transcriptFile, syntheticTranscript, 'utf8');
      const anchorSave = spawnSync(
        process.execPath,
        [copiedAnchor, '--client', 'claude', '--phase', 'pre', '--home', isolatedHome],
        {
          input: JSON.stringify({
            session_id: 'iso-sess-1',
            transcript_path: transcriptFile,
            cwd: isolatedWork,
          }),
          encoding: 'utf8',
          env: { ...process.env, HOME: isolatedHome },
          timeout: 10_000,
        }
      );
      expect(anchorSave.status).toBe(0);
      const savedAnchorPath = path.join(isolatedHome, '.tokenfat', 'anchors', 'iso-sess-1.md');
      expect(fs.existsSync(savedAnchorPath)).toBe(true);
      expect(fs.readFileSync(savedAnchorPath, 'utf8')).toContain('Session Anchor v2');

      const anchorRestore = spawnSync(
        process.execPath,
        [copiedAnchor, '--client', 'claude', '--phase', 'post', '--home', isolatedHome],
        {
          input: JSON.stringify({
            session_id: 'iso-sess-1',
            transcript_path: transcriptFile,
            cwd: isolatedWork,
          }),
          encoding: 'utf8',
          env: { ...process.env, HOME: isolatedHome },
          timeout: 10_000,
        }
      );
      expect(anchorRestore.status).toBe(0);
      expect(anchorRestore.stdout).toContain('Session Anchor v2');

      // 2c. Execute isolated trim-exec.mjs directly via Node CLI
      const trimRun = spawnSync(
        process.execPath,
        [copiedTrim, '--home', isolatedHome, '--cmd', 'node -e "console.log(\'isolated-trim-ok\')"'],
        {
          encoding: 'utf8',
          env: { ...process.env, HOME: isolatedHome },
          timeout: 10_000,
        }
      );
      expect(trimRun.status).toBe(0);
      expect(trimRun.stdout).toContain('isolated-trim-ok');
    } finally {
      fs.rmSync(isolatedDir, { recursive: true, force: true });
      fs.rmSync(isolatedHome, { recursive: true, force: true });
      fs.rmSync(isolatedWork, { recursive: true, force: true });
    }
  });
});
