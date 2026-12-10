import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildDemoDataset,
  computeBeforeAfterComparison,
  digestTarget,
  executeCure,
  executeUncure,
  extractAnchorFromTranscriptContent,
  handleMcpRequest,
  installCompactAnchorHooks,
  readInstallManifest,
  runForensicAudit,
  uninstallCompactAnchorHooks,
} from '../src/index.js';

describe('tokenfat v0.6.0 — Zero-Friction Compression, Lossless Anchors, Smart Digest & Before/After Proof', () => {
  it('PreCompact + SessionStart(compact) hook extracts <=35-line factual anchor and re-injects it post-compact without dirtying workspace', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-anchor-home-'));
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-anchor-work-'));
    try {
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      const res = installCompactAnchorHooks(tmpHome, { onlyIfClaudeExists: true });
      expect(res.claudeSettingsUpdated).toBe(true);
      expect(fs.existsSync(res.scriptPath)).toBe(true);

      const settings = JSON.parse(fs.readFileSync(res.settingsPath, 'utf8'));
      expect(settings.hooks.PreCompact.length).toBe(1);
      expect(settings.hooks.SessionStart.length).toBe(1);
      expect(settings.hooks.SessionStart[0].matcher).toBe('compact');

      const transcriptPath = path.join(tmpHome, 'sess-42.jsonl');
      const now = Date.now();
      const lines = [
        JSON.stringify({
          type: 'user',
          cwd: tmpWork,
          timestamp: new Date(now - 600_000).toISOString(),
          message: { role: 'user', content: 'Refactor auth middleware and do not change public API signatures' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 300_000).toISOString(),
          message: {
            usage: { input_tokens: 500, cache_read_input_tokens: 185_000, cache_creation_input_tokens: 0 },
            content: [
              { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: path.join(tmpWork, 'src/auth.ts') } },
              { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: new Date(now - 240_000).toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'FAIL src/auth.test.ts: TokenExpiredError on line 42' }],
          },
        }),
        JSON.stringify({
          type: 'user',
          cwd: tmpWork,
          timestamp: new Date(now - 60_000).toISOString(),
          message: { role: 'user', content: '不要删除旧的 refresh 路由，先修这个单测' },
        }),
      ].join('\n');
      fs.writeFileSync(transcriptPath, lines + '\n', 'utf8');

      // Pure extractor checks
      const extracted = extractAnchorFromTranscriptContent(lines, { sessionId: 'sess-42', cwd: tmpWork });
      expect(extracted.lines).toBeLessThanOrEqual(35);
      expect(extracted.modifiedFiles.some((f) => f.includes('src/auth.ts'))).toBe(true);
      expect(extracted.constraints.some((c) => c.includes('不要删除旧的'))).toBe(true);
      expect(extracted.commandSignals.some((s) => s.includes('TokenExpiredError'))).toBe(true);

      // Subprocess Phase 1: PreCompact -> saves under ~/.tokenfat/anchors/, workspace stays 100% clean!
      execFileSync(process.execPath, [res.scriptPath, '--phase', 'pre'], {
        input: JSON.stringify({ session_id: 'sess-42', transcript_path: transcriptPath, cwd: tmpWork }),
        encoding: 'utf8',
      });
      expect(fs.readdirSync(tmpWork)).toHaveLength(0);
      expect(fs.existsSync(path.join(tmpHome, '.tokenfat', 'anchors', 'sess-42.md'))).toBe(true);

      // Subprocess Phase 2: SessionStart(compact) -> re-injects anchor via hookSpecificOutput.additionalContext
      const postOut = JSON.parse(
        execFileSync(process.execPath, [res.scriptPath, '--phase', 'post'], {
          input: JSON.stringify({ session_id: 'sess-42', cwd: tmpWork }),
          encoding: 'utf8',
        })
      );
      expect(postOut.hookSpecificOutput.hookEventName).toBe('SessionStart');
      expect(postOut.hookSpecificOutput.additionalContext).toContain('src/auth.ts');
      expect(postOut.hookSpecificOutput.additionalContext).toContain('不要删除旧的');

      // Clean uninstall removes both PreCompact and SessionStart entries
      const removed = uninstallCompactAnchorHooks(tmpHome);
      expect(removed.length).toBeGreaterThanOrEqual(3);
      const afterSettings = JSON.parse(fs.readFileSync(res.settingsPath, 'utf8'));
      expect(afterSettings.hooks).toBeUndefined();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  });

  it('digestTarget builds a 5x-15x smaller line-indexed skeleton for a whole folder and a large single file, and works via MCP', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-digest-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg', 'index.js'), 'export const ignored = 1;\n'.repeat(200));
      fs.writeFileSync(path.join(tmpDir, 'package-lock.json'), '{"lock":true}\n'.repeat(300));

      const bigTs = [
        'export interface UserSession {',
        '  id: string;',
        '  tokens: number;',
        '}',
        ...Array.from({ length: 80 }, (_, i) => `// padding detail line ${i + 1} with realistic filler text`),
        'export async function verifySession(id: string): Promise<UserSession> {',
        '  return { id, tokens: 0 };',
        '}',
      ].join('\n');
      fs.writeFileSync(path.join(tmpDir, 'src', 'session.ts'), bigTs, 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'train.py'),
        'class PolicyNet:\n    pass\n\ndef train_ppo(steps: int):\n    return steps\n',
        'utf8'
      );

      // Folder digest skips node_modules & lockfile, extracts symbols with exact line numbers
      const dirDigest = digestTarget(tmpDir, { maxTokens: 4000, lang: 'en' });
      expect(dirDigest.kind).toBe('directory');
      expect(dirDigest.totalFiles).toBe(2);
      expect(dirDigest.skippedIgnored).toBeGreaterThanOrEqual(2);
      expect(dirDigest.markdown).toContain('verifySession');
      expect(dirDigest.markdown).toContain('train_ppo');
      expect(dirDigest.markdown).toContain('L85');
      expect(dirDigest.digestTokens).toBeLessThan(dirDigest.rawTokens);

      // Single large file digest
      const fileDigest = digestTarget(path.join(tmpDir, 'src', 'session.ts'), { maxTokens: 2000, lang: 'zh' });
      expect(fileDigest.kind).toBe('file');
      expect(fileDigest.markdown).toContain('UserSession');
      expect(fileDigest.markdown).toContain('verifySession');

      // MCP tools/list (default single-tool router + opt-in legacy list) & digest calls
      const listResp = await handleMcpRequest({ id: 10, method: 'tools/list' });
      const names = (((listResp?.result as Record<string, unknown>)?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(names).toEqual(['tokenfat']);

      const legacyListResp = await handleMcpRequest({ id: 101, method: 'tools/list' }, { legacyTools: true });
      const legacyNames = (((legacyListResp?.result as Record<string, unknown>)?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(legacyNames).toContain('tokenfat_digest');
      expect(legacyNames).toContain('tokenfat_anchor');

      const mcpRouterDigest = await handleMcpRequest({
        id: 11,
        method: 'tools/call',
        params: { name: 'tokenfat', arguments: { action: 'digest', args: { path: tmpDir, maxTokens: 3000 } } },
      });
      const routerText = (((mcpRouterDigest?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect(routerText).toContain('verifySession');
      expect(routerText).toContain('train_ppo');

      // Legacy direct tool name call remains compatible
      const mcpDigest = await handleMcpRequest({
        id: 12,
        method: 'tools/call',
        params: { name: 'tokenfat_digest', arguments: { path: tmpDir, maxTokens: 3000 } },
      });
      const text = (((mcpDigest?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect(text).toContain('verifySession');
      expect(text).toContain('train_ppo');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('computeBeforeAfterComparison computes honest before/after deltas and flags insufficient post-install data cleanly', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-compare-'));
    try {
      const now = Date.now();
      const cutoffIso = new Date(now - 3 * 86_400_000).toISOString();
      const demo = buildDemoDataset();
      // Place 2 heavy sessions before cutoff, 2 lean sessions after cutoff
      const sBefore = demo.sessions.slice(0, 2).map((s, idx) => ({
        ...s,
        mode: 'forensic' as const,
        startedAt: now - (6 - idx) * 86_400_000,
      }));
      const sAfter = [0, 1].map((idx) => ({
        ...demo.sessions[0],
        id: `lean-after-${idx}`,
        mode: 'forensic' as const,
        startedAt: now - (2 - idx) * 86_400_000,
        totalCostUsd: 0.4,
        turns: demo.sessions[0].turns.slice(0, 2).map((t) => ({ ...t, contextWindowUsed: 35_000 })),
      }));

      // With enough data
      const cmp = computeBeforeAfterComparison([...sBefore, ...sAfter], tmpHome, cutoffIso, 'install-manifest');
      expect(cmp.hasEnoughData).toBe(true);
      expect(cmp.deltas.avgContextPerTurnPct).toBeLessThan(0);

      // With insufficient after data (only 1 session after cutoff) -> honest hasEnoughData: false
      const cmpShort = computeBeforeAfterComparison([...sBefore, sAfter[0]], tmpHome, cutoffIso, 'install-manifest');
      expect(cmpShort.hasEnoughData).toBe(false);
      expect(cmpShort.reasonIfInsufficient).toBe('insufficient-after-sessions');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('full --cure --apply preserves installedAt in manifest, installs PreCompact/SessionStart, enables allowlist-gated shell diet by default, and --uncure cleans 100%', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-v06-e2e-'));
    try {
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      const demo = buildDemoDataset();
      const report = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        { agents: ['claude'], days: 30, cwd: tmpHome, homeDir: tmpHome, demo: true, lang: 'en', redactPrompts: false },
        ['claude'],
        1
      );

      const res = executeCure(report, {
        homeDir: tmpHome,
        apply: true,
        pruneZombies: false,
        lang: 'en',
      });
      expect(res.applied).toBe(true);
      expect(res.compactAnchorInstalled?.claudeSettingsUpdated).toBe(true);
      expect(res.toolDietInstalled?.shellDietEnabled).toBe(true); // v0.7: on by default, allowlist-gated

      const manifest = readInstallManifest(tmpHome);
      expect(manifest.installedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(manifest.shellDietEnabled).toBe(true);

      const settings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
      expect(settings.hooks.PreCompact).toHaveLength(1);
      expect(settings.hooks.SessionStart).toHaveLength(1);
      expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
      expect(settings.hooks.PreToolUse).toHaveLength(1);

      const uncured = executeUncure(tmpHome);
      expect(uncured.compactAnchorsRemoved.length).toBeGreaterThanOrEqual(3);
      const afterSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
      expect(afterSettings.hooks).toBeUndefined();
      expect(fs.existsSync(path.join(tmpHome, '.tokenfat', 'install-manifest.json'))).toBe(false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
