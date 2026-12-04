import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildAntigravityGuardHookScript,
  handleMcpRequest,
  installCrossClientIntegrations,
  parseAntigravityTranscriptContent,
  uninstallCrossClientIntegrations,
} from '../src/index.js';

describe('Antigravity, Codex, Claude Desktop & MCP Server Integration', () => {
  it('parses Antigravity transcript.jsonl accurately (non-cached input + cache_read + tool results)', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-02T10:00:00Z',
        content: '<USER_REQUEST>\nFix the tests\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T10:00:04Z',
        input_tokens: 4500,
        cache_read_tokens: 18000,
        output_tokens: 900,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-02T10:00:08Z',
        content: 'PASS '.repeat(1200),
      }),
    ].join('\n');

    const sess = parseAntigravityTranscriptContent(jsonl, 'conv-12345678');
    expect(sess).not.toBeNull();
    expect(sess!.agent).toBe('antigravity');
    expect(sess!.turns).toHaveLength(1);
    expect(sess!.turns[0].contextWindowUsed).toBe(22500);
    expect(sess!.turns[0].userPrompt).toBe('Fix the tests');
    expect(sess!.turns[0].toolCalls[0].command).toBe('npm test');
    expect(sess!.turns[0].toolCalls[0].resultChars).toBe(6000);
  });

  it('Antigravity PreInvocation Guard Hook emits zero-token user_markdown warning and strict terminate', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-agy-hook-'));
    try {
      const hookFile = path.join(tmpDir, 'agy-guard.mjs');
      fs.writeFileSync(
        hookFile,
        buildAntigravityGuardHookScript({
          warnTokens: 150_000,
          critTokens: 220_000,
          strictCacheBlock: true,
          ttlMinutes: 5,
        }),
        'utf8'
      );

      const transcript = path.join(tmpDir, 'transcript.jsonl');
      const now = Date.now();

      // 250K recent -> zero-token user_markdown warning (systemMessage: "")
      fs.writeFileSync(
        transcript,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 30_000).toISOString(),
          input_tokens: 10_000,
          cache_read_tokens: 240_000,
          output_tokens: 500,
        }) + '\n'
      );
      const outWarn = JSON.parse(
        execFileSync(process.execPath, [hookFile], {
          input: JSON.stringify({ invocationNum: 1, transcriptPath: transcript, lastUserInput: 'refactor the parser module carefully' }),
          encoding: 'utf8',
        })
      );
      expect(outWarn.injectSteps[0].systemMessage.systemMessage).toBe('');
      expect(outWarn.injectSteps[0].systemMessage.metadata.user_markdown).toContain('250K');

      // Secondary tool-loop invocation (invocationNum: 2) MUST be silent (no banner spam!)
      const outLoop = JSON.parse(
        execFileSync(process.execPath, [hookFile], {
          input: JSON.stringify({ invocationNum: 2, transcriptPath: transcript, lastUserInput: 'refactor the parser module carefully' }),
          encoding: 'utf8',
        })
      );
      expect(outLoop).toEqual({});

      // 180K idle 10m + short prompt on invocationNum: 1 -> NEVER terminates/blocks!
      const freshTranscript = path.join(tmpDir, 'transcript2.jsonl');
      fs.writeFileSync(
        freshTranscript,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 10 * 60_000).toISOString(),
          input_tokens: 5_000,
          cache_read_tokens: 185_000,
          output_tokens: 300,
        }) + '\n'
      );
      const outNoBlock = JSON.parse(
        execFileSync(process.execPath, [hookFile], {
          input: JSON.stringify({ invocationNum: 1, transcriptPath: freshTranscript, lastUserInput: 'continue' }),
          encoding: 'utf8',
        })
      );
      expect(outNoBlock.terminationBehavior).toBeUndefined();
      expect(outNoBlock.injectSteps[0].systemMessage.metadata.user_markdown).toContain('190K');

      // Same milestone again on next turn -> deduplicated cleanly (silent)!
      const outDedup = JSON.parse(
        execFileSync(process.execPath, [hookFile], {
          input: JSON.stringify({ invocationNum: 1, transcriptPath: freshTranscript, lastUserInput: 'continue' }),
          encoding: 'utf8',
        })
      );
      expect(outDedup).toEqual({});

      // Secondary tool-loop invocation (invocationNum: 2) MUST be silent!
      const outNoMidAbort = JSON.parse(
        execFileSync(process.execPath, [hookFile], {
          input: JSON.stringify({ invocationNum: 2, transcriptPath: freshTranscript, lastUserInput: 'continue' }),
          encoding: 'utf8',
        })
      );
      expect(outNoMidAbort).toEqual({});
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('MCP Server handles initialize, single-tool router tools/list, legacy tools mode, and tools/call cleanly', async () => {
    const initResp = await handleMcpRequest({ id: 1, method: 'initialize', params: {} });
    expect((initResp?.result as Record<string, unknown>)?.serverInfo).toMatchObject({ name: 'tokenfat' });

    // Default mode: single-tool router (`tokenfat`)
    const listResp = await handleMcpRequest({ id: 2, method: 'tools/list' });
    const tools = ((listResp?.result as Record<string, unknown>)?.tools as Array<{ name: string }>) ?? [];
    expect(tools.map((t) => t.name)).toEqual(['tokenfat']);

    // Opt-in legacy mode: 6 separate tools
    const legacyListResp = await handleMcpRequest({ id: 21, method: 'tools/list' }, { legacyTools: true });
    const legacyTools = ((legacyListResp?.result as Record<string, unknown>)?.tools as Array<{ name: string }>) ?? [];
    expect(legacyTools).toHaveLength(6);
    expect(legacyTools.map((t) => t.name)).toContain('tokenfat_audit');
    expect(legacyTools.map((t) => t.name)).toContain('tokenfat_export_card');

    // Router call: tokenfat({ action: 'handoff', args: { lang: 'zh' } })
    const routerCallResp = await handleMcpRequest({
      id: 3,
      method: 'tools/call',
      params: { name: 'tokenfat', arguments: { action: 'handoff', args: { lang: 'zh' } } },
    });
    const routerContent = ((routerCallResp?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [];
    expect(routerContent[0].text).toContain('.tokenfat-handoff.md');

    // Backwards-compatible direct call with legacy tool name
    const legacyCallResp = await handleMcpRequest({
      id: 4,
      method: 'tools/call',
      params: { name: 'tokenfat_handoff_template', arguments: { lang: 'zh' } },
    });
    const legacyContent = ((legacyCallResp?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [];
    expect(legacyContent[0].text).toContain('.tokenfat-handoff.md');
  });

  it('defaults to 0 persistent MCP, supports --with-mcp opt-in, and cleanly rolls back across all clients without clobbering existing configs', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-clients-'));
    try {
      // Seed realistic existing configs for all clients
      fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'),
        JSON.stringify({ mcpServers: { existingServer: { command: 'echo' } } }, null, 2)
      );

      fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, '.codex', 'config.toml'), '[desktop]\ntheme = "dark"\n');

      const claudeDesktopDir =
        process.platform === 'darwin'
          ? path.join(tmpHome, 'Library', 'Application Support', 'Claude')
          : process.platform === 'win32'
            ? path.join(tmpHome, 'AppData', 'Roaming', 'Claude')
            : path.join(tmpHome, '.config', 'Claude');
      fs.mkdirSync(claudeDesktopDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDesktopDir, 'claude_desktop_config.json'),
        JSON.stringify({ mcpServers: { chrome: { command: 'npx' } } }, null, 2)
      );

      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });

      // 1. Default install: 0 persistent MCP registered
      const defaultInstalled = installCrossClientIntegrations(tmpHome);
      expect(defaultInstalled.antigravity.length).toBeGreaterThanOrEqual(4);
      expect(defaultInstalled.codex.length).toBeGreaterThanOrEqual(4);
      expect(defaultInstalled.claudeDesktop).toHaveLength(0);
      expect(defaultInstalled.claudeCode).toHaveLength(1);

      const agyMcpDefault = JSON.parse(
        fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')
      );
      expect(agyMcpDefault.mcpServers.existingServer).toBeDefined();
      expect(agyMcpDefault.mcpServers.tokenfat).toBeUndefined();

      const claudeDeskDefault = JSON.parse(
        fs.readFileSync(path.join(claudeDesktopDir, 'claude_desktop_config.json'), 'utf8')
      );
      expect(claudeDeskDefault.mcpServers.chrome).toBeDefined();
      expect(claudeDeskDefault.mcpServers.tokenfat).toBeUndefined();

      const codexTomlDefault = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
      expect(codexTomlDefault).toContain('[desktop]');
      expect(codexTomlDefault).not.toContain('[mcp_servers.tokenfat]');

      // 2. Opt-in install with enableMcp: true (--with-mcp)
      const installed = installCrossClientIntegrations(tmpHome, undefined, { enableMcp: true });
      expect(installed.antigravity.length).toBeGreaterThanOrEqual(5);
      expect(installed.codex.length).toBeGreaterThanOrEqual(4);
      expect(installed.claudeDesktop.length).toBe(1);
      expect(installed.claudeCode.length).toBe(1);

      // Verify existing configs preserved
      const agyMcp = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
      expect(agyMcp.mcpServers.existingServer).toBeDefined();
      expect(agyMcp.mcpServers.tokenfat).toBeDefined();

      const claudeDesk = JSON.parse(
        fs.readFileSync(path.join(claudeDesktopDir, 'claude_desktop_config.json'), 'utf8')
      );
      expect(claudeDesk.mcpServers.chrome).toBeDefined();
      expect(claudeDesk.mcpServers.tokenfat).toBeDefined();

      const codexToml = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
      expect(codexToml).toContain('[desktop]');
      expect(codexToml).toContain('[mcp_servers.tokenfat]');

      // 3. Clean rollback
      const removed = uninstallCrossClientIntegrations(tmpHome);
      expect(removed.removed.length).toBeGreaterThanOrEqual(8);

      const agyMcpAfter = JSON.parse(
        fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')
      );
      expect(agyMcpAfter.mcpServers.existingServer).toBeDefined();
      expect(agyMcpAfter.mcpServers.tokenfat).toBeUndefined();

      const claudeDeskAfter = JSON.parse(
        fs.readFileSync(path.join(claudeDesktopDir, 'claude_desktop_config.json'), 'utf8')
      );
      expect(claudeDeskAfter.mcpServers.chrome).toBeDefined();
      expect(claudeDeskAfter.mcpServers.tokenfat).toBeUndefined();

      const codexTomlAfter = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
      expect(codexTomlAfter.trim()).toBe('[desktop]\ntheme = "dark"');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
