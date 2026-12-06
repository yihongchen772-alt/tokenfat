import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ANCHOR_MAX_LINES,
  ANCHOR_SCHEMA_VERSION,
  ANCHOR_SUPPORTED_CLIENTS,
  ANTIGRAVITY_HYGIENE_RULE_MD,
  DEFAULT_ANCHOR_MAX_TOKENS,
  HANDOFF_FILENAME,
  HANDOFF_MAX_LINES,
  HYGIENE_BLOCK,
  ROUTER_TOOL_DEFINITIONS,
  analyzeShellCommand,
  buildCompactAnchorScript,
  buildDemoDataset,
  buildWorkspaceFallbackAnchor,
  estimateSelfOverhead,
  estimateTokens,
  executeCure,
  executeUncure,
  extractAnchorFromTranscriptContent,
  extractAnchorFromTranscriptFile,
  findAndBuildWorkspaceAnchor,
  generateDeterministicHandoff,
  getInstallStatus,
  handleMcpRequest,
  installCompactAnchorHooks,
  parseAnchorMarkdown,
  resolveBundledCompactAnchorPath,
  runForensicAudit,
  summarizeShellCommand,
} from '../src/index.js';

const REPO_ROOT = process.cwd();
const CLI_DIST = path.resolve(REPO_ROOT, 'dist', 'cli.js');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Dev',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Test Dev',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
    },
  }).trim();
}

function initTempGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'feat/m7-anchor-v2']);
  git(dir, ['config', 'user.name', 'Test Dev']);
  git(dir, ['config', 'user.email', 'dev@example.com']);
}

describe('M7 — Single-Source Anchor v2 (5 Clients) & Zero-LLM Deterministic /handoff', () => {
  it('1. enforces single-source-of-truth for compact-anchor.mjs with zero inline script duplication and zero drift vs TS extractor', async () => {
    // 1a. Verify compact-anchor.ts no longer contains a duplicated embedded ESM hook script
    const srcText = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cure', 'compact-anchor.ts'), 'utf8');
    expect(srcText).not.toContain('#!/usr/bin/env node');
    expect(srcText).not.toContain('function sanitizeId(');
    expect(srcText).not.toContain('function runCli(');
    expect(srcText).not.toContain('function isExecutedDirectly(');

    // 1b. Compiled single-source bundle exists and buildCompactAnchorScript returns it verbatim
    const bundledPath = resolveBundledCompactAnchorPath();
    expect(bundledPath).not.toBeNull();
    expect(bundledPath!.endsWith('compact-anchor.mjs')).toBe(true);
    const bundledContent = fs.readFileSync(bundledPath!, 'utf8');
    expect(buildCompactAnchorScript()).toBe(bundledContent);

    // 1c. Installed hook script dynamically imported produces identical Anchor v2 extraction to TS module
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m7-ssot-home-'));
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m7-ssot-work-'));
    try {
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      const installed = installCompactAnchorHooks(tmpHome, { onlyIfDetected: true });
      expect(fs.readFileSync(installed.scriptPath, 'utf8')).toBe(bundledContent);

      const transcriptPath = path.join(tmpHome, 'drift-check.jsonl');
      const nowIso = '2026-12-04T12:00:00.000Z';
      const jsonl = [
        JSON.stringify({
          type: 'user',
          cwd: tmpWork,
          timestamp: nowIso,
          message: {
            role: 'user',
            content: 'Build Anchor v2 single source of truth. Decided to bundle dist/compact-anchor.mjs via tsup. Never duplicate parser logic.',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          message: {
            usage: { input_tokens: 1000, cache_read_input_tokens: 145_000, cache_creation_input_tokens: 0 },
            content: [
              { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: path.join(tmpWork, 'src/anchor.ts') } },
              { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npx vitest run' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: nowIso,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'FAIL src/anchor.test.ts: AssertionError line 18' }],
          },
        }),
      ].join('\n');
      fs.writeFileSync(transcriptPath, jsonl + '\n', 'utf8');

      const fixedNow = Date.parse('2026-12-04T12:05:00.000Z');
      const tsAnchor = extractAnchorFromTranscriptFile(transcriptPath, {
        sessionId: 'drift-1',
        cwd: tmpWork,
        nowMs: fixedNow,
        includeGitStatus: false,
      })!;

      const runtimeMod = (await import(pathToFileURL(installed.scriptPath).href)) as {
        extractAnchorFromTranscriptFile: typeof extractAnchorFromTranscriptFile;
      };
      const bundleAnchor = runtimeMod.extractAnchorFromTranscriptFile(transcriptPath, {
        sessionId: 'drift-1',
        cwd: tmpWork,
        nowMs: fixedNow,
        includeGitStatus: false,
      })!;

      expect(bundleAnchor.markdown).toBe(tsAnchor.markdown);
      expect(bundleAnchor.schemaVersion).toBe(ANCHOR_SCHEMA_VERSION);
      expect(bundleAnchor.decisions).toEqual(tsAnchor.decisions);
      expect(bundleAnchor.verificationStatus).toEqual(tsAnchor.verificationStatus);
      expect(bundleAnchor.openItems).toEqual(tsAnchor.openItems);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  });

  it('2. extracts & round-trip parses Anchor v2 across all 5 client formats (Claude, Antigravity, Codex, Gemini, Cursor), redacts secrets, and enforces <=35 lines & strict token budget', () => {
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m7-v2-parse-'));
    try {
      initTempGitRepo(tmpWork);
      fs.writeFileSync(path.join(tmpWork, 'README.md'), '# Demo\n', 'utf8');
      git(tmpWork, ['add', 'README.md']);
      git(tmpWork, ['commit', '-m', 'init']);

      // 2a. Claude Code transcript with decisions, constraints, verification failure & inline secrets
      const claudeTranscript = [
        JSON.stringify({
          type: 'user',
          cwd: tmpWork,
          message: {
            role: 'user',
            content:
              'Upgrade payment webhook retries. Decided to use exponential backoff with jitter. Never log sk-ant-secret1234567890abcd or DATABASE_URL=postgres://user:pass@host/db.',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            usage: { input_tokens: 800, cache_read_input_tokens: 192_000, cache_creation_input_tokens: 0 },
            content: [
              { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: path.join(tmpWork, 'src/webhook.ts') } },
              { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: path.join(tmpWork, 'src/webhook.ts') } },
              { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npx vitest run tests/webhook.test.ts' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 't3',
                content: 'FAIL tests/webhook.test.ts: AssertionError expected 500 to be 200',
              },
            ],
          },
        }),
      ].join('\n');

      const ccAnchor = extractAnchorFromTranscriptContent(claudeTranscript, {
        sessionId: 'cc-1',
        cwd: tmpWork,
        lang: 'en',
      });
      expect(ccAnchor.schemaVersion).toBe(2);
      expect(ccAnchor.agent).toBe('claude');
      expect(ccAnchor.branch).toBe('feat/m7-anchor-v2');
      expect(ccAnchor.lines).toBeLessThanOrEqual(ANCHOR_MAX_LINES);
      expect(ccAnchor.estimatedTokens).toBeLessThanOrEqual(DEFAULT_ANCHOR_MAX_TOKENS);
      expect(ccAnchor.decisions.some((d) => d.includes('exponential backoff'))).toBe(true);
      expect(ccAnchor.constraints.some((c) => /Never log/i.test(c))).toBe(true);
      expect(ccAnchor.modifiedFiles).toContain('src/webhook.ts');
      expect(ccAnchor.modifiedFileCounts['src/webhook.ts']).toBe(2);
      expect(ccAnchor.verificationStatus.status).toBe('fail');
      expect(ccAnchor.openItems.length).toBeGreaterThan(0);
      expect(ccAnchor.recoveryInstruction).toContain('src/webhook.ts');
      expect(ccAnchor.markdown).not.toContain('sk-ant-secret1234567890abcd');
      expect(ccAnchor.markdown).not.toContain('postgres://user:pass@host/db');
      expect(ccAnchor.markdown).toContain('***REDACTED***');

      // Round-trip parse EN
      const parsedEn = parseAnchorMarkdown(ccAnchor.markdown);
      expect(parsedEn.schemaVersion).toBe(2);
      expect(parsedEn.agent).toBe('claude');
      expect(parsedEn.branch).toBe('feat/m7-anchor-v2');
      expect(parsedEn.goal).toContain('payment webhook');
      expect(parsedEn.decisions.length).toBeGreaterThan(0);
      expect(parsedEn.constraints.length).toBeGreaterThan(0);
      expect(parsedEn.modifiedFiles).toContain('src/webhook.ts');
      expect(parsedEn.verificationStatus).toBe('fail');
      expect(parsedEn.openItems.length).toBeGreaterThan(0);
      expect(parsedEn.recoveryInstruction.length).toBeGreaterThan(10);

      // Round-trip parse ZH
      const ccAnchorZh = extractAnchorFromTranscriptContent(claudeTranscript, {
        sessionId: 'cc-1-zh',
        cwd: tmpWork,
        lang: 'zh',
      });
      expect(ccAnchorZh.markdown).toContain('会话无损锚点 v2');
      const parsedZh = parseAnchorMarkdown(ccAnchorZh.markdown);
      expect(parsedZh.schemaVersion).toBe(2);
      expect(parsedZh.verificationStatus).toBe('fail');
      expect(parsedZh.recoveryInstruction).toContain('src/webhook.ts');

      // 2b. Codex rollout transcript (with apply_patch & passing verification!)
      const codexRollout = [
        JSON.stringify({ type: 'session_meta', payload: { id: 'cx-77', cwd: tmpWork, model: 'gpt-5-codex' } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '重构缓存层，决定统一用 LRU 策略，不要改动对外 export 签名' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call_patch',
            name: 'apply_patch',
            arguments: '*** Begin Patch\n*** Update File: src/cache/lru.ts\n@@\n*** End Patch',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call_test',
            name: 'shell_command',
            arguments: JSON.stringify({ command: 'npm test' }),
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'call_test', output: 'All 42 tests passed.' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 4_000, cached_input_tokens: 156_000, output_tokens: 300 } },
          },
        }),
      ].join('\n');
      const cxAnchor = extractAnchorFromTranscriptContent(codexRollout, { cwd: tmpWork });
      expect(cxAnchor.agent).toBe('codex');
      expect(cxAnchor.peakContextTokens).toBe(160_000);
      expect(cxAnchor.modifiedFiles).toContain('src/cache/lru.ts');
      expect(cxAnchor.decisions.some((d) => d.includes('LRU'))).toBe(true);
      expect(cxAnchor.constraints.some((c) => c.includes('不要改动'))).toBe(true);
      expect(cxAnchor.verificationStatus.status).toBe('pass');

      // 2c. Gemini CLI single-JSON transcript
      const geminiJson = JSON.stringify({
        sessionId: 'gem-9',
        projectPath: tmpWork,
        projectHash: 'abc123',
        messages: [
          { type: 'user', content: 'Add streaming CSV export and must keep memory under 50MB' },
          {
            type: 'gemini',
            model: 'gemini-2.5-pro',
            tokens: { input: 95_000, cached: 60_000, output: 450 },
            toolCalls: [
              { name: 'write_file', args: { file_path: path.join(tmpWork, 'src/csv-stream.ts') }, status: 'ok' },
              {
                name: 'run_shell_command',
                args: { command: 'npx tsc --noEmit' },
                status: 'error',
                result: 'src/csv-stream.ts(14,5): error TS2322: Type string is not assignable to number',
              },
            ],
          },
        ],
      });
      const gemAnchor = extractAnchorFromTranscriptContent(geminiJson, { cwd: tmpWork });
      expect(gemAnchor.agent).toBe('gemini');
      expect(gemAnchor.modifiedFiles).toContain('src/csv-stream.ts');
      expect(gemAnchor.verificationStatus.status).toBe('fail');
      expect(gemAnchor.commandSignals.some((s) => s.includes('TS2322'))).toBe(true);

      // 2d. Antigravity JSONL transcript
      const agyJsonl = [
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Fix OAuth callback redirect</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 6_000,
          cache_read_tokens: 174_000,
          tool_calls: [{ name: 'edit_file', args: { Path: path.join(tmpWork, 'src/oauth.ts') } }],
        }),
      ].join('\n');
      const agyAnchor = extractAnchorFromTranscriptContent(agyJsonl, { cwd: tmpWork });
      expect(agyAnchor.agent).toBe('antigravity');
      expect(agyAnchor.modifiedFiles).toContain('src/oauth.ts');

      // 2e. Cursor fallback workspace anchor (when no transcript path exists)
      fs.writeFileSync(path.join(tmpWork, 'dirty-cursor.ts'), 'export const x = 1;\n', 'utf8');
      const cursorAnchor = buildWorkspaceFallbackAnchor({
        cwd: tmpWork,
        sessionId: 'cur-conv-1',
        agent: 'cursor',
        goal: 'Finish Cursor hook integration',
      });
      expect(cursorAnchor.agent).toBe('cursor');
      expect(cursorAnchor.gitStatus.some((g) => g.includes('dirty-cursor.ts'))).toBe(true);
      expect(cursorAnchor.lines).toBeLessThanOrEqual(ANCHOR_MAX_LINES);
      expect(cursorAnchor.estimatedTokens).toBeLessThanOrEqual(DEFAULT_ANCHOR_MAX_TOKENS);

      // 2f. Stress test: massive session with 25 edited files, 12 constraints, 10 failing cmds -> strictly <=35 lines & <= custom token budget!
      const stressLines: string[] = [];
      for (let i = 0; i < 12; i++) {
        stressLines.push(
          JSON.stringify({
            type: 'user',
            cwd: tmpWork,
            message: {
              role: 'user',
              content: `Task ${i}: refactor module_${i} carefully; decided to adopt pattern_${i}; never break backwards compatibility for endpoint_${i} or schema_${i}`,
            },
          })
        );
      }
      stressLines.push(
        JSON.stringify({
          type: 'assistant',
          message: {
            usage: { input_tokens: 2000, cache_read_input_tokens: 260_000, cache_creation_input_tokens: 0 },
            content: [
              ...Array.from({ length: 24 }, (_, i) => ({
                type: 'tool_use',
                id: `ed-${i}`,
                name: 'Edit',
                input: { file_path: path.join(tmpWork, `src/deep/module_${i}/handler_${i}.ts`) },
              })),
              ...Array.from({ length: 8 }, (_, i) => ({
                type: 'tool_use',
                id: `cmd-${i}`,
                name: 'Bash',
                input: { command: `npx vitest run tests/suite_${i}.test.ts` },
              })),
            ],
          },
        })
      );
      stressLines.push(
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: Array.from({ length: 8 }, (_, i) => ({
              type: 'tool_result',
              tool_use_id: `cmd-${i}`,
              content: `FAIL tests/suite_${i}.test.ts: AssertionError timeout exceeded on worker ${i}`,
            })),
          },
        })
      );

      const tightAnchor = extractAnchorFromTranscriptContent(stressLines.join('\n'), {
        cwd: tmpWork,
        maxTokens: 240,
      });
      expect(tightAnchor.lines).toBeLessThanOrEqual(ANCHOR_MAX_LINES);
      expect(tightAnchor.estimatedTokens).toBeLessThanOrEqual(240);
      expect(estimateTokens(tightAnchor.markdown)).toBeLessThanOrEqual(240);
      expect(tightAnchor.markdown).toContain('Session Anchor v2');
      expect(tightAnchor.markdown).toContain('**Resume**');
    } finally {
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  });

  it('3. installs Anchor v2 & zero-LLM /handoff across all 5 clients (Claude, Antigravity, Codex, Gemini, Cursor), obeys M1 startup-tax redline, stays idempotent, executes all 5 hook protocols, and rolls back 100% cleanly via --uncure', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m7-5clients-home-'));
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m7-5clients-work-'));
    try {
      initTempGitRepo(tmpWork);
      fs.writeFileSync(path.join(tmpWork, 'app.ts'), 'export const v = 1;\n', 'utf8');
      git(tmpWork, ['add', 'app.ts']);
      git(tmpWork, ['commit', '-m', 'feat: initial app']);

      // Seed all 5 clients with existing user settings/hooks that MUST be preserved!
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { allow: ['Bash(git status)'] }, hooks: { PreCompact: [{ matcher: 'custom', hooks: [{ type: 'command', command: 'echo user-cc' }] }] } }, null, 2) + '\n',
        'utf8'
      );

      fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.gemini', 'settings.json'),
        JSON.stringify({ theme: 'dark', mcpServers: { keepGem: { command: 'echo' } }, hooks: { PreCompress: [{ matcher: 'user', hooks: [{ type: 'command', command: 'echo user-gem' }] }] } }, null, 2) + '\n',
        'utf8'
      );

      fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.codex', 'hooks.json'),
        JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-codex' }] }] } }, null, 2) + '\n',
        'utf8'
      );

      fs.mkdirSync(path.join(tmpHome, '.cursor'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.cursor', 'hooks.json'),
        JSON.stringify({ version: 1, hooks: { preCompact: [{ command: 'echo user-cursor' }] } }, null, 2) + '\n',
        'utf8'
      );

      const demo = buildDemoDataset();
      const report = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        { agents: ['claude', 'antigravity', 'codex', 'gemini', 'cursor'], days: 30, cwd: tmpWork, homeDir: tmpHome, demo: true, lang: 'en', redactPrompts: false },
        ['claude', 'antigravity', 'codex', 'gemini', 'cursor'],
        2
      );

      // Install via executeCure
      const summary = executeCure(report, {
        homeDir: tmpHome,
        apply: true,
        pruneZombies: false,
        lang: 'en',
      });

      expect(summary.applied).toBe(true);
      expect(summary.compactAnchorInstalled?.installedClients).toEqual([...ANCHOR_SUPPORTED_CLIENTS]);
      expect(summary.handoffCommands).toHaveLength(3); // Claude + Gemini + Cursor (Antigravity + Codex in clientIntegrations)

      // Verify all 5 clients' zero-LLM /handoff templates prioritize `tokenfat handoff`
      const allHandoffFiles = [
        path.join(tmpHome, '.claude', 'commands', 'handoff.md'),
        path.join(tmpHome, '.gemini', 'commands', 'handoff.toml'),
        path.join(tmpHome, '.cursor', 'commands', 'handoff.md'),
        path.join(tmpHome, '.gemini', 'config', 'skills', 'handoff', 'SKILL.md'),
        path.join(tmpHome, '.codex', 'prompts', 'handoff.md'),
        path.join(tmpHome, '.codex', 'skills', 'handoff', 'SKILL.md'),
      ];
      for (const hf of allHandoffFiles) {
        expect(fs.existsSync(hf)).toBe(true);
        const content = fs.readFileSync(hf, 'utf8');
        expect(content).toContain('handoff');
        expect(content).toMatch(/0 LLM|ZERO-LLM/i);
        expect(content).toContain('Fallback');
      }

      // Verify M1 startup-tax redline is NEVER inflated by M7!
      expect(estimateTokens(HYGIENE_BLOCK)).toBeLessThanOrEqual(60);
      expect(estimateTokens(ANTIGRAVITY_HYGIENE_RULE_MD)).toBeLessThanOrEqual(60);
      expect(estimateTokens(JSON.stringify(ROUTER_TOOL_DEFINITIONS))).toBeLessThanOrEqual(120);
      const selfOverhead = estimateSelfOverhead(tmpHome);
      expect(selfOverhead.mcpMode).toBe('none');
      expect(selfOverhead.mcpTokensPerTurn).toBe(0);
      expect(selfOverhead.tokensPerTurn).toBeLessThanOrEqual(130);

      // Verify idempotency: running executeCure TWICE produces zero duplicate hook entries across all 5 clients
      executeCure(report, { homeDir: tmpHome, apply: true, pruneZombies: false, lang: 'en' });

      const ccSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
      expect(ccSettings.hooks.PreCompact).toHaveLength(2); // 1 user + 1 tokenfat
      expect(ccSettings.hooks.SessionStart).toHaveLength(1);
      expect(ccSettings.permissions.allow).toEqual(['Bash(git status)']);

      const gemSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'settings.json'), 'utf8'));
      expect(gemSettings.hooks.PreCompress).toHaveLength(2); // 1 user + 1 tokenfat
      expect(gemSettings.hooks.SessionStart).toHaveLength(1);
      expect(gemSettings.mcpServers.keepGem).toBeDefined();

      const codexHooks = JSON.parse(fs.readFileSync(path.join(tmpHome, '.codex', 'hooks.json'), 'utf8'));
      expect(codexHooks.hooks.Stop).toHaveLength(2); // 1 user + 1 tokenfat
      expect(codexHooks.hooks.SessionStart).toHaveLength(1);

      const cursorHooks = JSON.parse(fs.readFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), 'utf8'));
      expect(cursorHooks.version).toBe(1);
      expect(cursorHooks.hooks.preCompact).toHaveLength(2); // 1 user + 1 tokenfat
      expect(cursorHooks.hooks.sessionStart).toHaveLength(1);

      // Verify getInstallStatus reports all 5 anchorClients & 5 handoff integrations
      const status = await getInstallStatus(tmpHome);
      expect(status.activeComponents.anchorClients).toEqual([...ANCHOR_SUPPORTED_CLIENTS]);
      expect(status.activeComponents.handoffCount).toBe(5);

      // Execute real installed compact-anchor.mjs subprocess for Gemini, Codex, Cursor, Claude, and Antigravity!
      const scriptPath = summary.compactAnchorInstalled!.scriptPath;

      // (a) Gemini PreCompress -> SessionStart
      const gemChatPath = path.join(tmpHome, '.gemini', 'tmp', 'proj1', 'chats', 'gem-e2e.json');
      fs.mkdirSync(path.dirname(gemChatPath), { recursive: true });
      fs.writeFileSync(
        gemChatPath,
        JSON.stringify({
          sessionId: 'gem-e2e',
          projectPath: tmpWork,
          messages: [
            { type: 'user', content: 'Implement retry backoff and never throw unhandled rejections' },
            { type: 'gemini', tokens: { input: 50_000, cached: 30_000, output: 200 }, toolCalls: [{ name: 'write_file', args: { file_path: path.join(tmpWork, 'src/retry.ts') } }] },
          ],
        }),
        'utf8'
      );
      execFileSync(process.execPath, [scriptPath, '--client', 'gemini', '--phase', 'pre'], {
        input: JSON.stringify({ session_id: 'gem-e2e', transcript_path: gemChatPath, cwd: tmpWork }),
        encoding: 'utf8',
      });
      const gemPost = JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--client', 'gemini', '--phase', 'post'], {
          input: JSON.stringify({ session_id: 'gem-e2e', cwd: tmpWork }),
          encoding: 'utf8',
        })
      );
      expect(gemPost.hookSpecificOutput.hookEventName).toBe('SessionStart');
      expect(gemPost.hookSpecificOutput.additionalContext).toContain('src/retry.ts');

      // (b) Codex Stop -> SessionStart (auto-discovers rollout in ~/.codex/sessions when transcript_path omitted!)
      const codexRolloutPath = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '04', 'rollout-cx.jsonl');
      fs.mkdirSync(path.dirname(codexRolloutPath), { recursive: true });
      fs.writeFileSync(
        codexRolloutPath,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'cx-e2e', cwd: tmpWork } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Ship Anchor v2 for Codex hooks' }] } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'p1', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/codex-bridge.ts\n*** End Patch' } }),
        ].join('\n') + '\n',
        'utf8'
      );
      execFileSync(process.execPath, [scriptPath, '--client', 'codex', '--phase', 'pre'], {
        input: JSON.stringify({ session_id: 'cx-e2e', cwd: tmpWork }),
        encoding: 'utf8',
      });
      const codexPost = JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--client', 'codex', '--phase', 'post'], {
          input: JSON.stringify({ session_id: 'cx-e2e', cwd: tmpWork }),
          encoding: 'utf8',
        })
      );
      expect(codexPost.hookSpecificOutput.additionalContext).toContain('src/codex-bridge.ts');

      // (c) Cursor preCompact -> sessionStart (outputs Cursor's native `{ additional_context }`)
      execFileSync(process.execPath, [scriptPath, '--client', 'cursor', '--phase', 'pre'], {
        input: JSON.stringify({ conversation_id: 'cur-e2e', workspace_roots: [tmpWork] }),
        encoding: 'utf8',
      });
      const cursorPost = JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--client', 'cursor', '--phase', 'post'], {
          input: JSON.stringify({ conversation_id: 'cur-e2e', workspace_roots: [tmpWork] }),
          encoding: 'utf8',
        })
      );
      expect(typeof cursorPost.additional_context).toBe('string');
      expect(cursorPost.additional_context).toContain('Session Anchor v2');

      // (d) Antigravity post-compact output format (`injectSteps`)
      const agyPost = JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--client', 'antigravity', '--phase', 'post'], {
          input: JSON.stringify({ conversationId: 'cx-e2e', cwd: tmpWork }),
          encoding: 'utf8',
        })
      );
      expect(agyPost.injectSteps[0].systemMessage.systemMessage).toContain('Session Anchor v2');

      // (e) findAndBuildWorkspaceAnchor discovers Codex/Gemini transcripts natively
      const lookup = findAndBuildWorkspaceAnchor(tmpHome, tmpWork, undefined, { preferredAgent: 'codex', persist: false });
      expect(lookup.found).toBe(true);
      expect(lookup.anchor?.agent).toBe('codex');

      // Verify JSONC protection: commented Cursor hooks.json is NEVER clobbered
      const jsoncCursor = '// keep cursor comment\n{ "version": 1, "hooks": {} }\n';
      fs.writeFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), jsoncCursor, 'utf8');
      const jsoncRes = installCompactAnchorHooks(tmpHome, { onlyIfDetected: true });
      expect(fs.readFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), 'utf8')).toBe(jsoncCursor);
      expect(jsoncRes.skippedWarnings.some((w) => w.includes('hooks.json'))).toBe(true);

      // Restore valid Cursor hooks.json so we can verify full --uncure rollback across all 5 clients
      fs.writeFileSync(
        path.join(tmpHome, '.cursor', 'hooks.json'),
        JSON.stringify(cursorHooks, null, 2) + '\n',
        'utf8'
      );

      const uncured = executeUncure(tmpHome);
      expect(fs.existsSync(scriptPath)).toBe(false);
      expect(uncured.handoffRemoved).toHaveLength(3); // Claude + Gemini + Cursor

      // Every client's user hooks/settings are preserved 100%, with ZERO tokenfat entries left behind!
      const ccAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
      expect(ccAfter.hooks.PreCompact).toHaveLength(1);
      expect(ccAfter.hooks.PreCompact[0].matcher).toBe('custom');
      expect(ccAfter.hooks.SessionStart).toBeUndefined();
      expect(ccAfter.permissions.allow).toEqual(['Bash(git status)']);

      const gemAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'settings.json'), 'utf8'));
      expect(gemAfter.hooks.PreCompress).toHaveLength(1);
      expect(gemAfter.hooks.SessionStart).toBeUndefined();
      expect(gemAfter.mcpServers.keepGem).toBeDefined();

      const codexAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.codex', 'hooks.json'), 'utf8'));
      expect(codexAfter.hooks.Stop).toHaveLength(1);
      expect(codexAfter.hooks.SessionStart).toBeUndefined();

      const cursorAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), 'utf8'));
      expect(cursorAfter.hooks.preCompact).toHaveLength(1);
      expect(cursorAfter.hooks.sessionStart).toBeUndefined();

      for (const hf of allHandoffFiles) {
        expect(fs.existsSync(hf)).toBe(false);
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  });

  it('4. generates zero-LLM <=35-line .tokenfat-handoff.md in real temp git repos (EN/ZH, --redact, --out, --stdout, --json) and handles non-git & empty-repo boundaries cleanly', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m7-handoff-'));
    const homeDir = path.join(tmpRoot, 'home');
    const gitRepo = path.join(tmpRoot, 'demo-service');
    const nonGitDir = path.join(tmpRoot, 'plain-folder');
    const emptyGitDir = path.join(tmpRoot, 'empty-repo');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });
    const isolatedEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };

    try {
      // 4a. Real git repo with commits + staged/unstaged/untracked changes + seeded local Claude transcript
      initTempGitRepo(gitRepo);
      fs.mkdirSync(path.join(gitRepo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(gitRepo, 'src', 'auth.ts'), 'export function login() { return true; }\n', 'utf8');
      git(gitRepo, ['add', '.']);
      git(gitRepo, ['commit', '-m', 'feat: initial auth service']);

      // Make unstaged edit, staged edit, and untracked file
      fs.writeFileSync(
        path.join(gitRepo, 'src', 'auth.ts'),
        'export function login() { return true; }\nexport function refresh() { return "ok"; }\n',
        'utf8'
      );
      fs.writeFileSync(path.join(gitRepo, 'src', 'staged.ts'), 'export const staged = 1;\n', 'utf8');
      git(gitRepo, ['add', 'src/staged.ts']);
      fs.writeFileSync(path.join(gitRepo, 'src', 'draft.ts'), 'export const draft = true;\n', 'utf8');

      // Seed local Claude transcript with sensitive values to verify --redact
      const ccDir = path.join(homeDir, '.claude', 'projects', 'demo-service');
      fs.mkdirSync(ccDir, { recursive: true });
      fs.writeFileSync(
        path.join(ccDir, 'sess-h1.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            cwd: gitRepo,
            message: {
              role: 'user',
              content: `Finish OAuth refresh flow for alice@corp.io at 192.168.10.42 in ${homeDir}/secrets using sk-proj-supersecret99999999. Decided to keep cookie SameSite=Lax. Never remove legacy /v1/login.`,
            },
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              usage: { input_tokens: 500, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 0 },
              content: [
                { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: path.join(gitRepo, 'src/auth.ts') } },
                { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npx vitest run tests/auth.test.ts' } },
              ],
            },
          }),
          JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'FAIL tests/auth.test.ts: AssertionError expired token' }],
            },
          }),
        ].join('\n') + '\n',
        'utf8'
      );

      // CLI E2E 1: `dist/cli.js handoff --json` writes `.tokenfat-handoff.md`
      const runEn = spawnSync(process.execPath, [CLI_DIST, 'handoff', '--json'], {
        cwd: gitRepo,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(runEn.status).toBe(0);
      const resEn = JSON.parse(runEn.stdout);
      expect(resEn.ok).toBe(true);
      expect(resEn.written).toBe(true);
      expect(resEn.lines).toBeLessThanOrEqual(HANDOFF_MAX_LINES);
      expect(resEn.git.isGitRepo).toBe(true);
      expect(resEn.git.branch).toBe('feat/m7-anchor-v2');
      expect(resEn.git.recentCommits[0].subject).toContain('initial auth service');
      expect(resEn.activeFiles).toContain('src/auth.ts');
      expect(resEn.activeFiles).toContain('src/staged.ts');
      expect(resEn.anchorFound).toBe(true);
      expect(resEn.verificationStatus).toBe('fail');

      const handoffPath = path.join(gitRepo, HANDOFF_FILENAME);
      expect(fs.existsSync(handoffPath)).toBe(true);
      const writtenMd = fs.readFileSync(handoffPath, 'utf8');
      expect(writtenMd.trim().split('\n').length).toBeLessThanOrEqual(HANDOFF_MAX_LINES);
      expect(writtenMd).toContain('feat/m7-anchor-v2');
      expect(writtenMd).toContain('src/auth.ts');
      expect(writtenMd).toContain('SameSite=Lax');
      expect(writtenMd).toContain('Never remove legacy');
      expect(writtenMd).not.toContain('sk-proj-supersecret99999999');

      // CLI E2E 2: `--handoff --zh --redact --out custom-zh.md --next "补齐 OAuth 刷新单测"`
      const customOut = path.join(gitRepo, 'custom-zh.md');
      const runZh = spawnSync(
        process.execPath,
        [CLI_DIST, '--handoff', '--zh', '--redact', '--out', customOut, '--next', '补齐 OAuth 刷新单测'],
        {
          cwd: gitRepo,
          env: isolatedEnv,
          encoding: 'utf8',
          timeout: 10_000,
        }
      );
      expect(runZh.status).toBe(0);
      expect(runZh.stdout).toContain('零模型成本交接快照');
      expect(fs.existsSync(customOut)).toBe(true);
      const zhMd = fs.readFileSync(customOut, 'utf8');
      expect(zhMd.trim().split('\n').length).toBeLessThanOrEqual(HANDOFF_MAX_LINES);
      expect(zhMd).toContain('会话交接');
      expect(zhMd).toContain('补齐 OAuth 刷新单测');
      expect(zhMd).not.toContain('alice@corp.io');
      expect(zhMd).not.toContain('192.168.10.42');
      expect(zhMd).not.toContain(homeDir);
      expect(zhMd).toContain('***@***');
      expect(zhMd).toContain('***.***.***.***');

      // CLI E2E 3: `--stdout` writes NO file
      fs.unlinkSync(handoffPath);
      const runStdout = spawnSync(process.execPath, [CLI_DIST, 'handoff', '--stdout'], {
        cwd: gitRepo,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(runStdout.status).toBe(0);
      expect(runStdout.stdout).toContain('# Handoff');
      expect(fs.existsSync(handoffPath)).toBe(false);

      // 4b. Edge case: non-git directory
      const nonGitRes = generateDeterministicHandoff({
        homeDir,
        cwd: nonGitDir,
        write: true,
        lang: 'en',
      });
      expect(nonGitRes.ok).toBe(true);
      expect(nonGitRes.git.isGitRepo).toBe(false);
      expect(nonGitRes.lines).toBeLessThanOrEqual(HANDOFF_MAX_LINES);
      expect(nonGitRes.markdown).toContain('`no-git`');
      expect(fs.existsSync(path.join(nonGitDir, HANDOFF_FILENAME))).toBe(true);

      // 4c. Edge case: empty git repo (0 commits, unborn HEAD, clean working tree)
      initTempGitRepo(emptyGitDir);
      const emptyRes = generateDeterministicHandoff({
        homeDir,
        cwd: emptyGitDir,
        write: false,
        lang: 'zh',
      });
      expect(emptyRes.ok).toBe(true);
      expect(emptyRes.written).toBe(false);
      expect(emptyRes.git.isGitRepo).toBe(true);
      expect(emptyRes.git.recentCommits).toHaveLength(0);
      expect(emptyRes.lines).toBeLessThanOrEqual(HANDOFF_MAX_LINES);
      expect(emptyRes.markdown).toContain('会话交接');

      // 4d. Help output (EN & ZH) & MCP `handoff` action (dry-run & write: true)
      const helpEn = spawnSync(process.execPath, [CLI_DIST, 'handoff', '--help'], { encoding: 'utf8', env: isolatedEnv });
      expect(helpEn.status).toBe(0);
      expect(helpEn.stdout).toContain('tokenfat handoff');

      const helpZh = spawnSync(process.execPath, [CLI_DIST, 'handoff', '--help', '--zh'], { encoding: 'utf8', env: isolatedEnv });
      expect(helpZh.status).toBe(0);
      expect(helpZh.stdout).toContain('零 LLM 成本');

      const mcpDry = await handleMcpRequest({
        id: 71,
        method: 'tools/call',
        params: { name: 'tokenfat', arguments: { action: 'handoff', args: { cwd: gitRepo, lang: 'en' } } },
      });
      const mcpDryText = (((mcpDry?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect(mcpDryText).toContain('# Handoff');
      expect(mcpDryText).toContain('.tokenfat-handoff.md');
      expect(fs.existsSync(handoffPath)).toBe(false);

      const mcpWrite = await handleMcpRequest({
        id: 72,
        method: 'tools/call',
        params: { name: 'tokenfat', arguments: { action: 'handoff', args: { cwd: gitRepo, write: true, lang: 'zh' } } },
      });
      const mcpWriteText = (((mcpWrite?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect(mcpWriteText).toContain('已写入 `.tokenfat-handoff.md`');
      expect(fs.existsSync(handoffPath)).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('5. summarizes multiline inline scripts (node -e, python3 -c, bash -lc, comments, heredocs), redacts inline secrets, and prioritizes build/test/vcs commands over read-only probes', () => {
    // 5a. Multiline `node --input-type=module -e` skipping boilerplate setup & imports (never `node -e '`)
    const nodeMultilineNoComment = [
      'export PATH="/opt/homebrew/bin:$PATH" && cd /Users/alice/app && node --input-type=module -e \'',
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));',
      'console.log(`version=${pkg.version}`);',
      '\'',
    ].join('\n');
    const nodeRes = analyzeShellCommand(nodeMultilineNoComment);
    expect(nodeRes.isInlineScript).toBe(true);
    expect(nodeRes.isReadOnlyProbe).toBe(true);
    expect(nodeRes.priority).toBe(1);
    expect(nodeRes.summary).toMatch(/^node -e: /);
    expect(nodeRes.summary).not.toMatch(/node.*-e\s*['"]$/);
    expect(nodeRes.summary).toContain('JSON.parse');
    // Backticks inside JS template literals are sanitized so Markdown inline code never breaks
    expect(nodeRes.summary).not.toContain('`');

    // 5b. Multiline `node -e` with a meaningful leading comment (ignoring linter directives)
    const nodeWithComment = [
      'node -e "',
      '// eslint-disable-next-line',
      '// Verify bundled hooks have zero relative chunk imports',
      'import fs from \'node:fs\';',
      'const src = fs.readFileSync(\'dist/compact-anchor.mjs\', \'utf8\');',
      'if (src.includes(\'./chunk-\')) process.exit(1);',
      '"',
    ].join('\n');
    const nodeCommentRes = analyzeShellCommand(nodeWithComment);
    expect(nodeCommentRes.summary).toBe('node -e: Verify bundled hooks have zero relative chunk imports');
    // Contains process.exit(1) -> real verification/assertion script, NOT a throwaway read-only probe
    expect(nodeCommentRes.isReadOnlyProbe).toBe(false);
    expect(nodeCommentRes.priority).toBe(2);

    // 5c. Multiline `python3 -c` with & without leading comment
    const pyWithComment = [
      "python3 -u -c '",
      '# Parse coverage report and enforce 90% threshold',
      'import json',
      'data = json.load(open("coverage.json"))',
      'assert data["total"] >= 90',
      "'",
    ].join('\n');
    const pyCommentRes = analyzeShellCommand(pyWithComment);
    expect(pyCommentRes.summary).toBe('python3 -c: Parse coverage report and enforce 90% threshold');
    expect(pyCommentRes.isReadOnlyProbe).toBe(false);
    expect(pyCommentRes.priority).toBe(2);

    const pyNoComment = [
      'python3 -c "',
      'import json',
      'from pathlib import Path',
      'data = json.loads(Path(\'package.json\').read_text())',
      'print(data[\'version\'])',
      '"',
    ].join('\n');
    const pyNoCommentRes = analyzeShellCommand(pyNoComment);
    expect(pyNoCommentRes.summary).toMatch(/^python3 -c: data = json\.loads/);
    expect(pyNoCommentRes.isReadOnlyProbe).toBe(true);
    expect(pyNoCommentRes.priority).toBe(1);

    // 5d. Multiline `bash -lc` wrapping build & test commands strips inner boilerplate and counts as verification!
    const bashLcVerify = [
      "bash -lc '",
      'export PATH="/opt/homebrew/bin:$PATH"',
      'set -euo pipefail',
      'cd /Users/alice/repo',
      'npm run build',
      'npm test',
      "'",
    ].join('\n');
    const bashRes = analyzeShellCommand(bashLcVerify);
    expect(bashRes.summary).toBe('bash -lc: npm run build; npm test');
    expect(bashRes.isVerify).toBe(true);
    expect(bashRes.isReadOnlyProbe).toBe(false);
    expect(bashRes.priority).toBe(4);

    // 5e. Heredoc script `node <<'EOF'`
    const heredocNode = [
      "node --input-type=module <<'EOF'",
      '// Inspect exported API count from dist/index.js',
      'import * as api from "./dist/index.js";',
      'console.log(Object.keys(api).length);',
      'EOF',
    ].join('\n');
    const heredocRes = analyzeShellCommand(heredocNode);
    expect(heredocRes.summary).toBe('node: Inspect exported API count from dist/index.js');
    expect(heredocRes.isReadOnlyProbe).toBe(true);

    // 5f. Secret redaction inside multiline inline scripts (comments, env vars, API keys, Bearer, JWT)
    const secretScript = [
      'ANTHROPIC_API_KEY=sk-ant-supersecret1234567890 node -e \'',
      '// Probe API with sk-proj-9999888877776666 and DATABASE_URL=postgres://admin:pw@db.internal/app',
      'const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";',
      'const tok = "CUSTOM_API_KEY=supersecretvalue999";',
      'console.log("Bearer abcdefghijklmnopqrstuvwxyz123456");',
      '\'',
    ].join('\n');
    const redactedSummary = summarizeShellCommand(secretScript, 120);
    expect(redactedSummary).toContain('***REDACTED***');
    expect(redactedSummary).not.toContain('sk-ant-supersecret');
    expect(redactedSummary).not.toContain('sk-proj-99998888');
    expect(redactedSummary).not.toContain('postgres://admin:pw');
    expect(redactedSummary).not.toContain('eyJhbGciOiJIUzI1Ni');

    // 5g. Full Anchor v2 priority ranking: build/test/git survive even when followed by many read-only probes,
    //     read-only probes mentioning "vitest" do NOT fake Verification: PASS, and failing scripts stay on top!
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m7-cmd-rank-'));
    try {
      const makeBashUse = (id: string, command: string) => ({
        type: 'tool_use',
        id,
        name: 'Bash',
        input: { command },
      });
      const makeOkResult = (id: string, text = 'ok') => ({
        type: 'tool_result',
        tool_use_id: id,
        content: text,
      });

      const claudeNoisyTranscript = [
        JSON.stringify({
          type: 'user',
          cwd: tmpWork,
          message: {
            role: 'user',
            content: 'Polish build pipeline and Anchor v2 inline command summarization. Never leak secrets.',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            usage: { input_tokens: 1200, cache_read_input_tokens: 95_000, cache_creation_input_tokens: 0 },
            content: [
              makeBashUse('c1', 'export PATH="/opt/homebrew/bin:$PATH" && cd /repo && npx tsc --noEmit'),
              makeBashUse('c2', bashLcVerify),
              makeBashUse('c3', 'git status -sb'),
              makeBashUse('c4', 'pytest tests/unit/test_auth.py'),
              // Followed by 5 pure read-only ad-hoc probes (which previously evicted ALL real commands above!)
              makeBashUse('p1', nodeMultilineNoComment),
              makeBashUse('p2', pyNoComment),
              makeBashUse('p3', "node -e '\n// Check vitest string literal\nconsole.log(\"vitest\");\n'"),
              makeBashUse('p4', 'ls -la dist/'),
              makeBashUse('p5', 'cat package.json | head -n 20'),
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              makeOkResult('c1', ''),
              makeOkResult('c2', '48 passed'),
              makeOkResult('c3', '## main'),
              makeOkResult('c4', '12 passed'),
              makeOkResult('p1', 'version=0.6.1'),
              makeOkResult('p2', '0.6.1'),
              makeOkResult('p3', 'vitest'),
              makeOkResult('p4', 'cli.js'),
              makeOkResult('p5', '{ "name": "tokenfat" }'),
            ],
          },
        }),
      ].join('\n');

      const anchor = extractAnchorFromTranscriptContent(claudeNoisyTranscript, {
        sessionId: 'rank-test',
        cwd: tmpWork,
        includeGitStatus: false,
      });

      // All 3 verification/test commands + git status are preserved despite 5 newer read-only probes
      expect(anchor.commandSignals.some((s) => s.includes('npx tsc --noEmit'))).toBe(true);
      expect(anchor.commandSignals.some((s) => s.includes('bash -lc: npm run build; npm test'))).toBe(true);
      expect(anchor.commandSignals.some((s) => s.includes('pytest tests/unit/test_auth.py'))).toBe(true);
      expect(anchor.commandSignals.some((s) => s.includes('git status -sb'))).toBe(true);
      // No truncated meaningless `node -e '`
      expect(anchor.commandSignals.every((s) => !/node.*-e\s*['"]`/.test(s))).toBe(true);
      // Verification status reflects real test runners (pytest & bash -lc: npm run build; npm test), NOT probe p3
      expect(anchor.verificationStatus.status).toBe('pass');
      expect(anchor.verificationStatus.lastChecks.some((c) => c.includes('pytest'))).toBe(true);
      expect(anchor.verificationStatus.lastChecks.some((c) => c.includes('Check vitest string literal'))).toBe(false);
      // Hard Anchor v2 budgets respected
      expect(anchor.lines).toBeLessThanOrEqual(ANCHOR_MAX_LINES);
      expect(anchor.estimatedTokens).toBeLessThanOrEqual(DEFAULT_ANCHOR_MAX_TOKENS);

      // 5h. A failing inline script MUST remain at slot 0 with summarized intent + redacted secret!
      const failingInlineTranscript = [
        JSON.stringify({
          type: 'user',
          cwd: tmpWork,
          message: { role: 'user', content: 'Debug webhook signature script' },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            usage: { input_tokens: 900, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 0 },
            content: [
              makeBashUse('ok1', 'npm test'),
              makeBashUse('fail1', secretScript),
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              makeOkResult('ok1', 'all passed'),
              {
                type: 'tool_result',
                tool_use_id: 'fail1',
                is_error: true,
                content: 'TypeError: fetch failed with key sk-ant-secret1234567890abcd',
              },
            ],
          },
        }),
      ].join('\n');

      const failAnchor = extractAnchorFromTranscriptContent(failingInlineTranscript, {
        sessionId: 'fail-inline',
        cwd: tmpWork,
        includeGitStatus: false,
      });
      expect(failAnchor.commandSignals[0]).toMatch(/^\[FAIL\] `node -e: Probe API with \*\*\*REDACTED\*\*\*/);
      expect(failAnchor.markdown).not.toContain('sk-ant-');
      expect(failAnchor.markdown).not.toContain('sk-proj-');
      expect(failAnchor.markdown).not.toContain('postgres://admin:pw');
      expect(failAnchor.lines).toBeLessThanOrEqual(ANCHOR_MAX_LINES);
      expect(failAnchor.estimatedTokens).toBeLessThanOrEqual(DEFAULT_ANCHOR_MAX_TOKENS);
    } finally {
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  });
});
