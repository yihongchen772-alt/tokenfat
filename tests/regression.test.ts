import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildAntigravityGuardHookScript,
  buildDemoDataset,
  evaluateGuardTranscript,
  executeCure,
  executeUncure,
  extractAnchorFromTranscriptContent,
  getInstallStatus,
  getModelPricing,
  handleMcpRequest,
  installClaudeGuardHook,
  installToolDietHooks,
  parseAntigravityTranscriptContent,
  parseClaudeSessionContent,
  parseCodexSessionContent,
  renderHtmlReport,
  renderNutritionCardSvg,
  runForensicAudit,
  scanFileForSecrets,
} from '../src/index.js';

const CLI_DIST = path.resolve(process.cwd(), 'dist', 'cli.js');

describe('v0.5.0 Regression & Safety Suite', () => {
  it('NEVER clobbers JSONC / commented settings.json or hooks.json during --cure --apply', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-jsonc-'));
    try {
      const ccSettings = path.join(tmpHome, '.claude', 'settings.json');
      const agyHooks = path.join(tmpHome, '.gemini', 'config', 'hooks.json');
      fs.mkdirSync(path.dirname(ccSettings), { recursive: true });
      fs.mkdirSync(path.dirname(agyHooks), { recursive: true });

      const originalSettings = '// User comment\n{\n  "model": "opus",\n  "permissions": { "allow": ["Bash(npm test:*)"] }\n}\n';
      const originalHooks = '/* keep me */\n{ "my-custom": { "enabled": true } }\n';
      fs.writeFileSync(ccSettings, originalSettings, 'utf8');
      fs.writeFileSync(agyHooks, originalHooks, 'utf8');

      const guardRes = installClaudeGuardHook(tmpHome);
      expect(guardRes.updated).toBe(false);
      expect(guardRes.skippedReason).toContain('preserve');
      expect(fs.readFileSync(ccSettings, 'utf8')).toBe(originalSettings);

      const toolRes = installToolDietHooks(tmpHome);
      expect(toolRes.claudeSettingsUpdated).toBe(false);
      expect(fs.readFileSync(ccSettings, 'utf8')).toBe(originalSettings);

      const demo = buildDemoDataset();
      const rep = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        { agents: ['claude', 'antigravity'], days: 30, cwd: tmpHome, homeDir: tmpHome, demo: true, lang: 'en', redactPrompts: false },
        ['claude', 'antigravity'],
        5
      );
      const summary = executeCure(rep, {
        homeDir: tmpHome,
        apply: true,
        strict: false,
        pruneZombies: false,
        lang: 'en',
      });
      expect(summary.warnings.length).toBeGreaterThanOrEqual(2);
      expect(fs.readFileSync(ccSettings, 'utf8')).toBe(originalSettings);
      expect(fs.readFileSync(agyHooks, 'utf8')).toBe(originalHooks);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('NEVER denies package.json / tsconfig.json / schema.sql, only touches detected clients, and --uncure reverts workspace cleanly', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-clean-'));
    const tmpHome = path.join(tmpRoot, 'home');
    const tmpCwd = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.mkdirSync(tmpCwd, { recursive: true });

    try {
      // Simulate Claude reading package.json (25KB) + package-lock.json (30KB) across 15 turns
      const bigPkg = '{"k":"' + 'a'.repeat(25_000) + '"}';
      const bigLock = '{"lock":"' + 'b'.repeat(30_000) + '"}';
      const now = Date.now();
      const lines = [
        JSON.stringify({ type: 'user', sessionId: 's1', cwd: tmpCwd, timestamp: new Date(now - 600_000).toISOString(), message: { role: 'user', content: 'inspect deps' } }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 's1',
          cwd: tmpCwd,
          timestamp: new Date(now - 590_000).toISOString(),
          message: {
            id: 'm0',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 },
            content: [
              { type: 'tool_use', id: 't0', name: 'Read', input: { file_path: path.join(tmpCwd, 'package.json') } },
              { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(tmpCwd, 'package-lock.json') } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 's1',
          cwd: tmpCwd,
          timestamp: new Date(now - 580_000).toISOString(),
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 't0', content: bigPkg },
              { type: 'tool_result', tool_use_id: 't1', content: bigLock },
            ],
          },
        }),
      ];
      for (let i = 1; i <= 15; i++) {
        lines.push(
          JSON.stringify({
            type: 'assistant',
            sessionId: 's1',
            cwd: tmpCwd,
            timestamp: new Date(now - (570 - i * 10) * 1000).toISOString(),
            message: {
              id: `m${i}`,
              model: 'claude-opus-4-6',
              usage: { input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 0 },
              content: [],
            },
          })
        );
      }

      const sess = parseClaudeSessionContent(lines.join('\n'), 's1', tmpCwd)!;
      const rep = runForensicAudit(
        [sess],
        { items: [], configuredMcpServers: [], configuredSkills: [], secretLeaks: [], totalStaticTokens: 0 },
        { agents: ['claude', 'gemini', 'cursor'], days: 30, cwd: tmpCwd, homeDir: tmpHome, demo: false, lang: 'en', redactPrompts: false },
        ['claude', 'gemini', 'cursor'],
        5
      );

      // Must NEVER add package.json to deny list!
      expect(rep.prescription.recommendedDenyPatterns).not.toContain('Read(**/package.json)');
      expect(rep.prescription.recommendedDenyPatterns).toContain('Read(**/package-lock.json)');

      // Cure applies ONLY for detected Claude Code (no ~/.gemini, no .geminiignore, no .cursorignore!)
      executeCure(rep, { homeDir: tmpHome, apply: true, strict: false, pruneZombies: false, lang: 'en' });
      expect(fs.existsSync(path.join(tmpHome, '.gemini'))).toBe(false);
      expect(fs.existsSync(path.join(tmpCwd, '.geminiignore'))).toBe(false);
      expect(fs.existsSync(path.join(tmpCwd, '.cursorignore'))).toBe(false);
      expect(fs.existsSync(path.join(tmpCwd, '.claude', 'settings.json'))).toBe(true);

      // Uncure cleanly reverts workspace .claude/settings.json AND deletes empty CLAUDE.md it created!
      const uncured = executeUncure(tmpHome);
      expect(uncured.workspaceReverted.length).toBe(1);
      expect(fs.existsSync(path.join(tmpCwd, '.claude', 'settings.json'))).toBe(false);
      expect(fs.existsSync(path.join(tmpHome, '.claude', 'CLAUDE.md'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('PreToolUse preserves `cd &&` outside subshell with --shell-diet, leaves real large files & binaries untouched, and matches npm ERR! / TS2322:', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-pretool-edge-'));
    try {
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      const { trimExecPath, claudeToolHookPath, agyToolHookPath } = installToolDietHooks(tmpHome, {
        enableShellRewrite: true,
      });

      // 1. `cd /tmp/app && npm test` keeps `cd /tmp/app &&` OUTSIDE trim-exec so persistent cwd works!
      const cdOut = JSON.parse(
        execFileSync(process.execPath, [claudeToolHookPath], {
          input: JSON.stringify({ tool_name: 'Bash', permission_mode: 'bypassPermissions', tool_input: { command: 'cd /tmp/app && npm test' } }),
          encoding: 'utf8',
        })
      );
      expect(cdOut.hookSpecificOutput.updatedInput.command).toMatch(/^cd \/tmp\/app && /);

      // 2. Real large user files (>250KB), binaries, and explicit ranges ALL pass through untouched!
      const bigTxt = path.join(tmpHome, 'big.txt');
      const bigPng = path.join(tmpHome, 'hero.png');
      const bigSvg = path.join(tmpHome, 'diagram.svg');
      fs.writeFileSync(bigTxt, 'x'.repeat(300_000));
      fs.writeFileSync(bigPng, Buffer.alloc(300_000, 0x89));
      fs.writeFileSync(bigSvg, '<svg>' + 'a'.repeat(300_000) + '</svg>');

      const explicitLimit = execFileSync(process.execPath, [claudeToolHookPath], {
        input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: bigTxt, offset: 201, limit: 500 } }),
        encoding: 'utf8',
      });
      expect(explicitLimit.trim()).toBe('');

      const pngOut = execFileSync(process.execPath, [claudeToolHookPath], {
        input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: bigPng } }),
        encoding: 'utf8',
      });
      expect(pngOut.trim()).toBe('');

      const svgAgy = JSON.parse(
        execFileSync(process.execPath, [agyToolHookPath], {
          input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: bigSvg } } }),
          encoding: 'utf8',
        })
      );
      expect(svgAgy.overwrite).toBeUndefined();

      // 3. Relative path to a real large file via event.cwd passes untouched too!
      const relOut = execFileSync(process.execPath, [claudeToolHookPath], {
        input: JSON.stringify({ cwd: tmpHome, tool_name: 'Read', tool_input: { file_path: 'big.txt' } }),
        encoding: 'utf8',
      });
      expect(relOut.trim()).toBe('');

      // 4. trim-exec preserves `npm ERR!` and `TS2322:` lines + Error Line Indexing!
      const errCmd = `node -e 'for(let i=1;i<=200;i++){ if(i===80) console.log("npm ERR! code ELIFECYCLE"); else if(i===120) console.log("src/a.ts(5,1): TS2322: Type number is not assignable"); else console.log("line " + i + " " + "z".repeat(35)); } process.exit(2);'`;
      const b64 = Buffer.from(errCmd, 'utf8').toString('base64');
      const res = spawnSync(process.execPath, [trimExecPath, '--b64', b64], { encoding: 'utf8' });
      expect(res.status).toBe(2);
      expect(res.stdout).toContain('npm ERR! code ELIFECYCLE');
      expect(res.stdout).toContain('TS2322: Type number is not assignable');
      const logMatch = /Full log:\s*(\S+\.log)/.exec(res.stdout);
      if (logMatch && fs.existsSync(logMatch[1])) fs.unlinkSync(logMatch[1]);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('fixes pricing dot-notation, Codex duplicate token_count, Antigravity call_mcp_tool, Claude Skill/underscore MCP, paginated reads & secrets', () => {
    // Pricing
    expect(getModelPricing('claude-opus-4-6').inputPerM).toBe(5);
    expect(getModelPricing('claude-opus-4.6').inputPerM).toBe(5);
    expect(getModelPricing('claude-opus-4-7').inputPerM).toBe(5);
    expect(getModelPricing('claude-opus-4-1').inputPerM).toBe(15);

    // Codex duplicate token_count
    const cxLog = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'c1', cwd: '/app', model: 'gpt-5-codex' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-01T10:00:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500 }, total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500 } } } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-01T10:00:01Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500 }, total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500 } } } }),
    ].join('\n');
    const cx = parseCodexSessionContent(cxLog, 'c1')!;
    expect(cx.turns).toHaveLength(1);
    expect(cx.totalUsage.outputTokens).toBe(500);

    // Antigravity call_mcp_tool
    const agyLog = [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'audit' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:01Z', input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 200, tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'github', ToolName: 'list_prs' } }] }),
    ].join('\n');
    const agy = parseAntigravityTranscriptContent(agyLog, 'conv-1')!;
    expect(agy.turns[0].toolCalls[0].mcpServer).toBe('github');

    // Claude Skill tool, /command-name, underscore MCP, and paginated reads
    const ccLog = [
      JSON.stringify({ type: 'user', sessionId: 's1', cwd: '/app', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: '<command-name>/deploy-prod</command-name> deploy' } }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 's1',
        cwd: '/app',
        timestamp: '2026-12-01T10:00:01Z',
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 10000, cache_creation_input_tokens: 0 },
          content: [
            { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'k8s-deploy' } },
            { type: 'tool_use', id: 't2', name: 'mcp__google_drive__search', input: { q: 'spec' } },
            { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/app/big.ts', offset: 1, limit: 200 } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 's1',
        cwd: '/app',
        timestamp: '2026-12-01T10:00:05Z',
        message: {
          id: 'm2',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 12000, cache_creation_input_tokens: 0 },
          content: [
            { type: 'tool_use', id: 't4', name: 'Read', input: { file_path: '/app/big.ts', offset: 201, limit: 200 } },
          ],
        },
      }),
    ].join('\n');
    const cc = parseClaudeSessionContent(ccLog, 's1', '/app')!;
    const rep = runForensicAudit(
      [cc, agy],
      {
        items: [],
        configuredMcpServers: [
          { agent: 'claude', name: 'google_drive', sourcePath: '~/.claude.json', estimatedSchemaTokens: 3000 },
          { agent: 'antigravity', name: 'github', sourcePath: '~/.gemini/config/mcp_config.json', estimatedSchemaTokens: 3000 },
          { agent: 'cursor', name: 'playwright', sourcePath: '~/.cursor/mcp.json', estimatedSchemaTokens: 3600 },
        ],
        configuredSkills: [
          { agent: 'claude', name: 'deploy-prod', sourcePath: '~/.claude/skills/deploy-prod/SKILL.md', estimatedTokens: 500 },
          { agent: 'claude', name: 'k8s-deploy', sourcePath: '~/.claude/skills/k8s-deploy/SKILL.md', estimatedTokens: 500 },
          { agent: 'claude', name: 'tokenfat', sourcePath: '~/.claude/skills/tokenfat/SKILL.md', estimatedTokens: 500 },
        ],
        secretLeaks: [],
        totalStaticTokens: 4000,
      },
      { agents: ['claude', 'antigravity', 'cursor'], days: 30, cwd: '/app', homeDir: '/tmp', demo: false, lang: 'en', redactPrompts: false },
      ['claude', 'antigravity', 'cursor'],
      1
    );
    // Called MCPs/skills & Cursor Lite are not flagged; 0-call `tokenfat` skill IS honestly audited (no self-exemption!)
    expect(rep.zombieAssets.map((z) => z.name)).toEqual(['tokenfat']);
    expect(rep.topRepeatedReads).toHaveLength(0);

    // Guard evaluator `!` bypass parity
    const evalBypass = evaluateGuardTranscript(
      JSON.stringify({ type: 'assistant', timestamp: new Date(Date.now() - 15 * 60_000).toISOString(), message: { usage: { input_tokens: 100, cache_read_input_tokens: 190_000, cache_creation_input_tokens: 0 } } }),
      '!continue',
      Date.now(),
      { warnTokens: 150_000, critTokens: 220_000, strictCacheBlock: true, ttlMinutes: 5 }
    );
    expect(evalBypass.action).toBe('allow');

    // Antigravity guard defaults to English unless lang: 'zh' and NEVER emits terminationBehavior
    const agyEn = buildAntigravityGuardHookScript(undefined, 'en');
    const agyZh = buildAntigravityGuardHookScript(undefined, 'zh');
    expect(agyEn).toContain('lossless anchor');
    expect(agyEn).not.toContain('terminationBehavior');
    expect(agyZh).toContain('无损锚点');
    expect(agyZh).not.toContain('terminationBehavior');

    // Secret scanner: catches JSON colon secrets, ignores ${VAR} placeholders
    const leaks = scanFileForSecrets(
      '.claude/settings.local.json',
      '{\n  "env": {\n    "ANTHROPIC_API_KEY": "${ANTHROPIC_API_KEY}",\n    "DATABASE_URL": "postgres://admin:SuperSecretPass99@db.prod.internal:5432/app"\n  }\n}'
    );
    expect(leaks).toHaveLength(1);
    expect(leaks[0].lineNumber).toBe(4);
  });

  it('ignores Codex TOML sub-tables ([mcp_servers.github.env]) and widens Claude guard tail past 256KB', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-tail-toml-'));
    try {
      // 1. Codex config.toml with [mcp_servers.github.env] sub-table
      fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.codex', 'config.toml'),
        '[mcp_servers.github]\ncommand = "npx"\n[mcp_servers.github.env]\nGITHUB_TOKEN = "x"\n'
      );
      const { scanCodexStatic } = await import('../src/parsers/codex.js');
      const cxStatic = scanCodexStatic(tmpHome, tmpHome);
      expect(cxStatic.mcpServers.map((m) => m.name)).toEqual(['github']);

      // 2. Claude guard hook widens past 256KB when a 300KB tool_result trails the last assistant usage line
      const { hookPath } = installClaudeGuardHook(tmpHome, {
        warnTokens: 150_000,
        critTokens: 220_000,
        strictCacheBlock: false,
        ttlMinutes: 5,
      });
      const transcript = path.join(tmpHome, 'giant-tail.jsonl');
      const assistantLine = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.now() - 30_000).toISOString(),
        message: { usage: { input_tokens: 100, cache_read_input_tokens: 230_000, cache_creation_input_tokens: 0 } },
      });
      const giantToolLine = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', content: 'A'.repeat(320_000) }] },
      });
      fs.writeFileSync(transcript, `${assistantLine}\n${giantToolLine}\n`, 'utf8');
      const out = JSON.parse(
        execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ transcript_path: transcript, prompt: 'next step' }),
          encoding: 'utf8',
        })
      );
      expect(out.hookSpecificOutput.additionalContext).toContain('230K');
      expect(out.hookSpecificOutput.additionalContext).toContain('/compact');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('MCP Stdio complies with JSON-RPC 2.0 (silent notifications, case-insensitive Content-Length, default en, zero stderr)', async () => {
    // Pure handler: notification without id -> null; default language en
    expect(await handleMcpRequest({ method: 'notifications/roots/list_changed' })).toBeNull();
    const init = await handleMcpRequest({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    expect((init?.result as Record<string, unknown>)?.protocolVersion).toBe('2025-03-26');

    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mcp-'));
    try {
      // Live subprocess test: NDJSON + unknown notification + default en audit
      const ndInput = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tokenfat_audit', arguments: {} } }),
      ].join('\n') + '\n';
      const res1 = spawnSync(process.execPath, [CLI_DIST, '--mcp'], {
        input: ndInput,
        encoding: 'utf8',
        env: { ...process.env, HOME: emptyHome },
        timeout: 5000,
      });
      expect(res1.stderr).toBe('');
      const msgs = res1.stdout.trim().split('\n').map((l) => JSON.parse(l));
      expect(msgs).toHaveLength(2); // notification produced ZERO response!
      expect(msgs[1].result.content[0].text).toContain('Forensic Autopsy');

      // Live subprocess test: lowercase content-length framing
      const body = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' });
      const res2 = spawnSync(process.execPath, [CLI_DIST, '--mcp'], {
        input: `content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        encoding: 'utf8',
        env: { ...process.env, HOME: emptyHome },
        timeout: 5000,
      });
      expect(res2.stderr).toBe('');
      expect(res2.stdout).toContain('Content-Length:');
      expect(res2.stdout).toContain('"id":9');
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('CLI validates invalid flags, supports --status, and renders clean empty-state cards & Fattest Sessions HTML', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-cli-'));
    try {
      const badFlag = spawnSync(process.execPath, [CLI_DIST, '--unknown-flag'], {
        encoding: 'utf8',
        env: { ...process.env, HOME: emptyHome },
      });
      expect(badFlag.status).toBe(1);
      expect(badFlag.stderr).toContain('Unknown option');

      const statusRes = spawnSync(process.execPath, [CLI_DIST, '--status', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, HOME: emptyHome },
      });
      expect(statusRes.status).toBe(0);
      const statusObj = JSON.parse(statusRes.stdout);
      expect(statusObj.nodeVersion).toMatch(/^v\d+/);
      expect(statusObj.activeComponents.claudeGuardHook).toBe(false);

      const statusApi = await getInstallStatus(emptyHome);
      expect(statusApi.detectedClients.claudeCode).toBe(false);

      // Empty card must NOT claim GRADE A · LEAN ATHLETE
      const emptyReport = runForensicAudit(
        [],
        { items: [], configuredMcpServers: [], configuredSkills: [], secretLeaks: [], totalStaticTokens: 0 },
        { agents: ['claude'], days: 30, cwd: emptyHome, homeDir: emptyHome, demo: false, lang: 'en', redactPrompts: false },
        ['claude'],
        1
      );
      const emptySvg = renderNutritionCardSvg(emptyReport, 'en');
      expect(emptySvg).toContain('NO DATA');
      expect(emptySvg).not.toContain('LEAN ATHLETE');

      // HTML report includes Fattest Sessions drill-down
      const demo = buildDemoDataset();
      const demoRep = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        { agents: ['claude', 'antigravity', 'gemini', 'codex', 'opencode', 'cursor'], days: 30, cwd: emptyHome, homeDir: emptyHome, demo: true, lang: 'en', redactPrompts: false },
        ['claude', 'antigravity', 'gemini', 'codex', 'opencode', 'cursor'],
        2
      );
      const html = renderHtmlReport(demoRep, 'en');
      expect(html).toContain('Fattest Sessions');
      expect(html).toContain('topFattestSessions');
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('unwraps double-JSON Antigravity args, avoids exit-0 false [FAIL], supports `read --symbol` and `gain --compare`', () => {
    const agyJsonl = [
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Inspect the auth service and run tests',
        created_at: '2026-12-04T10:00:00Z',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        input_tokens: 1000,
        cache_read_tokens: 5000,
        output_tokens: 200,
        created_at: '2026-12-04T10:00:05Z',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/Users/alice/my-awesome-app/src/auth.ts"' } },
          {
            name: 'run_command',
            args: {
              CommandLine: '"export PATH=\\"/opt/homebrew/bin:$PATH\\"\\ncd /Users/alice/my-awesome-app\\nnode dist/cli.js --help"',
            },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'export function login() {}' }),
      JSON.stringify({
        type: 'GENERIC',
        status: 'DONE',
        content:
          'The tool\'s output was truncated...\nCommand exited with code 0.\n\nExamples:\n  npx tokenfat recall latest --grep FAIL -C 2\n',
      }),
    ].join('\n');

    const parsed = parseAntigravityTranscriptContent(agyJsonl, 'conv-12345678');
    expect(parsed).not.toBeNull();
    expect(parsed!.projectName).toBe('my-awesome-app');
    expect(parsed!.turns[0].toolCalls[0].filePath).toBe('/Users/alice/my-awesome-app/src/auth.ts');

    const anchor = extractAnchorFromTranscriptContent(agyJsonl, { includeGitStatus: false });
    expect(anchor.commandSignals.some((s) => s.startsWith('[FAIL]'))).toBe(false);
    expect(anchor.commandSignals.some((s) => s.includes('node dist/cli.js --help'))).toBe(true);

    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-ux-reg-'));
    try {
      const readSym = spawnSync(
        process.execPath,
        [CLI_DIST, 'read', 'src/cure/handoff.ts', '--symbol', 'generateDeterministicHandoff'],
        { encoding: 'utf8', env: { ...process.env, HOME: emptyHome } }
      );
      expect(readSym.status).toBe(0);
      expect(readSym.stdout).toContain('export function generateDeterministicHandoff');

      const gainCmp = spawnSync(
        process.execPath,
        [CLI_DIST, 'gain', '--compare', '--since', '2026-12-01', '--json'],
        { encoding: 'utf8', env: { ...process.env, HOME: emptyHome } }
      );
      expect(gainCmp.status).toBe(0);
      const gainObj = JSON.parse(gainCmp.stdout);
      expect(gainObj.compare).toBeDefined();
      expect(gainObj.compare.cutoffSource).toBe('since-flag');
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
