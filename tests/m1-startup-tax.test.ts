import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_HYGIENE_RULE_MD,
  HYGIENE_BLOCK,
  LEGACY_TOOL_DEFINITIONS,
  ROUTER_TOOL_DEFINITIONS,
  auditStaticCrossReference,
  buildDemoDataset,
  estimateTokens,
  executeCure,
  executeUncure,
  handleMcpRequest,
  injectHygieneIntoFile,
  installCrossClientIntegrations,
  parseClaudeSessionContent,
  readInstallManifest,
  removeHygieneFromFile,
  renderCureReport,
  runForensicAudit,
} from '../src/index.js';

const CLI_DIST = path.resolve(process.cwd(), 'dist', 'cli.js');

function getClaudeDesktopDir(homeDir: string): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Claude');
  }
  if (process.platform === 'win32') {
    return path.join(homeDir, 'AppData', 'Roaming', 'Claude');
  }
  return path.join(homeDir, '.config', 'Claude');
}

describe('M1 — Zero Startup Tax, 0 Default MCP & Single-Tool Router', () => {
  it('enforces <=60 tokens for HYGIENE_BLOCK & ANTIGRAVITY_HYGIENE_RULE_MD and slims old bloated blocks in-place', () => {
    const hygieneTokens = estimateTokens(HYGIENE_BLOCK);
    const agyRuleTokens = estimateTokens(ANTIGRAVITY_HYGIENE_RULE_MD);

    expect(hygieneTokens).toBeLessThanOrEqual(60);
    expect(agyRuleTokens).toBeLessThanOrEqual(60);
    expect(HYGIENE_BLOCK).toContain('<!-- tokenfat:hygiene:start -->');
    expect(HYGIENE_BLOCK).toContain('<!-- tokenfat:hygiene:end -->');
    expect(HYGIENE_BLOCK).toContain('npx tokenfat --digest');
    expect(HYGIENE_BLOCK).toContain('| tail -n 60');
    // v0.7.2: the whole rule file is sent every turn, so it no longer carries the marker comment
    expect(ANTIGRAVITY_HYGIENE_RULE_MD).not.toContain('installed by tokenfat');
    expect(ANTIGRAVITY_HYGIENE_RULE_MD).toContain('npx tokenfat --digest');

    // In-place upgrade of bloated v0.6.x hygiene block preserves user rules and cleanly uninstalls
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m1-hygiene-'));
    try {
      const claudeMd = path.join(tmpDir, 'CLAUDE.md');
      const oldBloatedBlock = [
        '<!-- tokenfat:hygiene:start -->',
        '## Context Hygiene (managed by tokenfat)',
        '- **Large files & whole folders (NEVER refuse or skip)**: ' + 'verbose old wording '.repeat(25),
        '<!-- tokenfat:hygiene:end -->',
      ].join('\n');
      fs.writeFileSync(claudeMd, `# My Custom Rules\nKeep diffs minimal.\n\n${oldBloatedBlock}\n`, 'utf8');

      expect(injectHygieneIntoFile(claudeMd)).toBe('updated');
      expect(injectHygieneIntoFile(claudeMd)).toBe('unchanged');

      const upgraded = fs.readFileSync(claudeMd, 'utf8');
      expect(upgraded).toContain('# My Custom Rules\nKeep diffs minimal.');
      expect(upgraded).toContain(HYGIENE_BLOCK);
      expect(upgraded).not.toContain('verbose old wording');

      expect(removeHygieneFromFile(claudeMd, false)).toBe(true);
      expect(fs.readFileSync(claudeMd, 'utf8').trim()).toBe('# My Custom Rules\nKeep diffs minimal.');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaults --cure --apply to 0 MCP, safely cleans legacy tokenfat MCP entries (JSON & TOML), preserves user MCPs & JSONC, and reports savings', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m1-clean-'));
    try {
      // Seed Antigravity with legacy tokenfat MCP + user MCP
      const agyCfg = path.join(tmpHome, '.gemini', 'config');
      fs.mkdirSync(agyCfg, { recursive: true });
      const agyMcpPath = path.join(agyCfg, 'mcp_config.json');
      fs.writeFileSync(
        agyMcpPath,
        JSON.stringify(
          {
            mcpServers: {
              github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
              tokenfat: { command: 'node', args: ['/old/dist/cli.js', '--mcp'] },
            },
          },
          null,
          2
        ) + '\n',
        'utf8'
      );

      // Seed Codex with unmarked legacy [mcp_servers.tokenfat] + sub-table + user tables & comments
      const codexDir = path.join(tmpHome, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const codexTomlPath = path.join(codexDir, 'config.toml');
      fs.writeFileSync(
        codexTomlPath,
        [
          '# User top comment',
          '[desktop]',
          'theme = "dark"',
          '',
          '[mcp_servers.tokenfat]',
          'command = "npx"',
          'args = ["-y", "tokenfat", "--mcp"]',
          '[mcp_servers.tokenfat.env]',
          'DEBUG = "1"',
          '',
          '# Keep GitHub MCP',
          '[mcp_servers.github]',
          'command = "npx"',
          'args = ["-y", "github-mcp"]',
          '[mcp_servers.github.env]',
          'GITHUB_TOKEN = "keep"',
          '',
        ].join('\n'),
        'utf8'
      );

      // Seed Claude Desktop with legacy tokenfat MCP + user MCP
      const claudeDeskDir = getClaudeDesktopDir(tmpHome);
      fs.mkdirSync(claudeDeskDir, { recursive: true });
      const claudeDeskPath = path.join(claudeDeskDir, 'claude_desktop_config.json');
      fs.writeFileSync(
        claudeDeskPath,
        JSON.stringify(
          {
            mcpServers: {
              filesystem: { command: 'npx', args: ['fs'] },
              tokenfat: { command: 'npx', args: ['-y', 'tokenfat', '--mcp'] },
            },
          },
          null,
          2
        ) + '\n',
        'utf8'
      );

      const demo = buildDemoDataset();
      const report = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        { agents: ['claude', 'antigravity', 'codex'], days: 30, cwd: tmpHome, homeDir: tmpHome, demo: true, lang: 'en', redactPrompts: false },
        ['claude', 'antigravity', 'codex'],
        2
      );

      const summary = executeCure(report, {
        homeDir: tmpHome,
        apply: true,
        pruneZombies: false,
        lang: 'en',
      });

      expect(summary.applied).toBe(true);
      expect(summary.enableMcp).toBe(false);
      expect(summary.removedLegacyMcps).toHaveLength(3);
      expect(summary.removedLegacyMcpTokensSaved).toBeGreaterThan(2000);

      // Manifest records enableMcp: false
      const manifest = readInstallManifest(tmpHome);
      expect(manifest.enableMcp).toBe(false);

      // Verify Antigravity MCP cleaned & user server preserved
      const agyAfter = JSON.parse(fs.readFileSync(agyMcpPath, 'utf8'));
      expect(agyAfter.mcpServers.tokenfat).toBeUndefined();
      expect(agyAfter.mcpServers.github).toBeDefined();

      // Verify Codex TOML cleaned & other tables/comments preserved intact
      const codexAfter = fs.readFileSync(codexTomlPath, 'utf8');
      expect(codexAfter).not.toContain('mcp_servers.tokenfat');
      expect(codexAfter).toContain('# User top comment');
      expect(codexAfter).toContain('[desktop]\ntheme = "dark"');
      expect(codexAfter).toContain('# Keep GitHub MCP');
      expect(codexAfter).toContain('[mcp_servers.github]');
      expect(codexAfter).toContain('[mcp_servers.github.env]');
      expect(codexAfter).toContain('GITHUB_TOKEN = "keep"');

      // Verify Claude Desktop cleaned & user server preserved
      const deskAfter = JSON.parse(fs.readFileSync(claudeDeskPath, 'utf8'));
      expect(deskAfter.mcpServers.tokenfat).toBeUndefined();
      expect(deskAfter.mcpServers.filesystem).toBeDefined();

      // Verify rendered report explicitly announces legacy MCP cleanup & saved tokens
      const renderedEn = renderCureReport(
        report,
        { homeDir: tmpHome, apply: true, pruneZombies: false, lang: 'en' },
        summary
      );
      expect(renderedEn).toContain('Legacy MCP Cleaned');
      expect(renderedEn).toContain('0 persistent MCP');

      const renderedZh = renderCureReport(
        report,
        { homeDir: tmpHome, apply: true, pruneZombies: false, lang: 'zh' },
        summary
      );
      expect(renderedZh).toContain('已清理旧版常驻 MCP');
      expect(renderedZh).toContain('0 常驻 MCP');

      // Verify commented JSONC mcp_config.json is NEVER clobbered
      const jsoncOriginal = '// User JSONC comment\n{\n  "mcpServers": {\n    "tokenfat": { "command": "npx" }\n  }\n}\n';
      fs.writeFileSync(agyMcpPath, jsoncOriginal, 'utf8');
      const jsoncRes = executeCure(report, {
        homeDir: tmpHome,
        apply: true,
        pruneZombies: false,
        lang: 'en',
      });
      expect(fs.readFileSync(agyMcpPath, 'utf8')).toBe(jsoncOriginal);
      expect(jsoncRes.warnings.some((w) => w.includes('mcp_config.json'))).toBe(true);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('registers MCP when --with-mcp (enableMcp: true) is passed, records manifest, and --uncure removes it cleanly', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m1-with-mcp-'));
    try {
      const agyCfg = path.join(tmpHome, '.gemini', 'config');
      const codexDir = path.join(tmpHome, '.codex');
      const claudeDeskDir = getClaudeDesktopDir(tmpHome);
      fs.mkdirSync(agyCfg, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });
      fs.mkdirSync(claudeDeskDir, { recursive: true });

      const agyMcpPath = path.join(agyCfg, 'mcp_config.json');
      const codexTomlPath = path.join(codexDir, 'config.toml');
      const claudeDeskPath = path.join(claudeDeskDir, 'claude_desktop_config.json');

      fs.writeFileSync(agyMcpPath, JSON.stringify({ mcpServers: { keepMe: { command: 'echo' } } }, null, 2));
      fs.writeFileSync(codexTomlPath, '[desktop]\ntheme = "light"\n');
      fs.writeFileSync(claudeDeskPath, JSON.stringify({ mcpServers: { keepApp: { command: 'echo' } } }, null, 2));

      const demo = buildDemoDataset();
      const report = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        { agents: ['antigravity', 'codex'], days: 30, cwd: tmpHome, homeDir: tmpHome, demo: true, lang: 'en', redactPrompts: false },
        ['antigravity', 'codex'],
        1
      );

      const res = executeCure(report, {
        homeDir: tmpHome,
        apply: true,
        enableMcp: true,
        pruneZombies: false,
        lang: 'en',
      });
      expect(res.enableMcp).toBe(true);
      expect(readInstallManifest(tmpHome).enableMcp).toBe(true);

      expect(JSON.parse(fs.readFileSync(agyMcpPath, 'utf8')).mcpServers.tokenfat).toBeDefined();
      expect(fs.readFileSync(codexTomlPath, 'utf8')).toContain('[mcp_servers.tokenfat]');
      expect(JSON.parse(fs.readFileSync(claudeDeskPath, 'utf8')).mcpServers.tokenfat).toBeDefined();

      // --uncure cleanly removes all 3 tokenfat MCP entries while preserving user entries
      const uncured = executeUncure(tmpHome);
      expect(uncured.clientIntegrationsRemoved.filter((x) => x.includes('tokenfat MCP'))).toHaveLength(3);

      const agyAfter = JSON.parse(fs.readFileSync(agyMcpPath, 'utf8'));
      expect(agyAfter.mcpServers.tokenfat).toBeUndefined();
      expect(agyAfter.mcpServers.keepMe).toBeDefined();

      expect(fs.readFileSync(codexTomlPath, 'utf8').trim()).toBe('[desktop]\ntheme = "light"');

      const deskAfter = JSON.parse(fs.readFileSync(claudeDeskPath, 'utf8'));
      expect(deskAfter.mcpServers.tokenfat).toBeUndefined();
      expect(deskAfter.mcpServers.keepApp).toBeDefined();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('exposes a <=120-token single-tool MCP router by default, routes actions + legacy names, and supports --mcp-legacy-tools', async () => {
    // 1. Direct handler checks
    const listResp = await handleMcpRequest({ id: 1, method: 'tools/list' });
    const tools = ((listResp?.result as Record<string, unknown>)?.tools as unknown[]) ?? [];
    expect(tools).toHaveLength(1);
    expect((tools[0] as { name: string }).name).toBe('tokenfat');

    const routerJson = JSON.stringify(tools);
    const routerTokens = estimateTokens(routerJson);
    expect(routerTokens).toBeLessThanOrEqual(120);
    expect(ROUTER_TOOL_DEFINITIONS).toHaveLength(1);
    expect(LEGACY_TOOL_DEFINITIONS).toHaveLength(6);

    // 2. Route handoff, digest, audit + legacy tool name compatibility
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m1-mcp-'));
    try {
      const sampleFile = path.join(tmpDir, 'demo.ts');
      fs.writeFileSync(sampleFile, 'export function computeScore(n: number): number {\n  return n * 2;\n}\n', 'utf8');

      const handoffRes = await handleMcpRequest({
        id: 2,
        method: 'tools/call',
        params: { name: 'tokenfat', arguments: { action: 'handoff', args: { lang: 'en' } } },
      });
      const handoffText = (((handoffRes?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect(handoffText).toContain('.tokenfat-handoff.md');

      const digestRes = await handleMcpRequest({
        id: 3,
        method: 'tools/call',
        params: { name: 'tokenfat', arguments: { action: 'digest', args: { path: sampleFile, maxTokens: 1500 } } },
      });
      const digestText = (((digestRes?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect(digestText).toContain('computeScore');

      // Invalid router action returns clear MCP tool error
      const invalidRes = await handleMcpRequest({
        id: 4,
        method: 'tools/call',
        params: { name: 'tokenfat', arguments: { action: 'nonexistent' } },
      });
      expect((invalidRes?.result as Record<string, unknown>)?.isError).toBe(true);

      // Live subprocess tests with isolated empty HOME:
      // (a) default `--mcp`: 1 tool <= 120 tokens + router `audit` + legacy `tokenfat_audit`
      const reqs = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tokenfat', arguments: { action: 'audit', args: { lang: 'en' } } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tokenfat_audit', arguments: { lang: 'en' } } }),
      ].join('\n') + '\n';

      const subDefault = spawnSync(process.execPath, [CLI_DIST, '--mcp'], {
        input: reqs,
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpDir, TOKENFAT_MCP_LEGACY: '' },
        timeout: 8000,
      });
      expect(subDefault.stderr).toBe('');
      const msgs = subDefault.stdout.trim().split('\n').map((l) => JSON.parse(l));
      expect(msgs).toHaveLength(3);
      expect(msgs[0].result.tools).toHaveLength(1);
      expect(msgs[0].result.tools[0].name).toBe('tokenfat');
      expect(estimateTokens(JSON.stringify(msgs[0].result.tools))).toBeLessThanOrEqual(120);
      expect(msgs[1].result.content[0].text).toContain('Forensic Autopsy');
      expect(msgs[2].result.content[0].text).toContain('Forensic Autopsy');

      // (b) `--mcp-legacy-tools`: 6 tools
      const subLegacyFlag = spawnSync(process.execPath, [CLI_DIST, '--mcp', '--mcp-legacy-tools'], {
        input: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }) + '\n',
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpDir, TOKENFAT_MCP_LEGACY: '' },
        timeout: 8000,
      });
      expect(subLegacyFlag.stderr).toBe('');
      const legacyFlagMsg = JSON.parse(subLegacyFlag.stdout.trim());
      expect(legacyFlagMsg.result.tools).toHaveLength(6);

      // (c) `TOKENFAT_MCP_LEGACY=1`: 6 tools
      const subLegacyEnv = spawnSync(process.execPath, [CLI_DIST, '--mcp'], {
        input: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }) + '\n',
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpDir, TOKENFAT_MCP_LEGACY: '1' },
        timeout: 8000,
      });
      expect(subLegacyEnv.stderr).toBe('');
      const legacyEnvMsg = JSON.parse(subLegacyEnv.stdout.trim());
      expect(legacyEnvMsg.result.tools).toHaveLength(6);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('removes TOKENFAT_SELF_ASSETS exemption so 0-call tokenfat MCP & Skills are audited transparently', () => {
    const ccLog = [
      JSON.stringify({
        type: 'user',
        sessionId: 's-honest',
        cwd: '/app',
        timestamp: '2026-12-01T10:00:00Z',
        message: { role: 'user', content: 'fix login bug' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 's-honest',
        cwd: '/app',
        timestamp: '2026-12-01T10:00:02Z',
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 1000, output_tokens: 300, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 },
          content: [],
        },
      }),
    ].join('\n');

    const sess = parseClaudeSessionContent(ccLog, 's-honest', '/app')!;
    const cross = auditStaticCrossReference([sess], {
      items: [],
      configuredMcpServers: [
        { agent: 'claude', name: 'tokenfat', sourcePath: '~/.claude.json', estimatedSchemaTokens: 900 },
      ],
      configuredSkills: [
        { agent: 'claude', name: 'tokenfat', sourcePath: '~/.claude/skills/tokenfat/SKILL.md', estimatedTokens: 400 },
        { agent: 'claude', name: 'handoff', sourcePath: '~/.claude/skills/handoff/SKILL.md', estimatedTokens: 300 },
      ],
      secretLeaks: [],
      totalStaticTokens: 1600,
    });

    const foundKeys = cross.zombieAssets.map((z) => `${z.kind}:${z.name}`).sort();
    expect(foundKeys).toEqual(['mcp:tokenfat', 'skill:handoff', 'skill:tokenfat']);
  });

  it('installCrossClientIntegrations defaults Antigravity PreToolUse matcher to read_file only (never run_command unless enableShellRewrite: true)', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m1-matcher-'));
    try {
      const agyCfg = path.join(tmpHome, '.gemini', 'config');
      fs.mkdirSync(agyCfg, { recursive: true });
      const hooksJsonPath = path.join(agyCfg, 'hooks.json');

      // Omitting enableShellRewrite -> MUST be 'read_file' ONLY
      installCrossClientIntegrations(tmpHome);
      const hooksDefault = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
      expect(hooksDefault['tokenfat-guard'].PreToolUse[0].matcher).toBe('read_file');

      // Explicit enableShellRewrite: true -> 'run_command|read_file'
      installCrossClientIntegrations(tmpHome, undefined, { enableShellRewrite: true });
      const hooksOptIn = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
      expect(hooksOptIn['tokenfat-guard'].PreToolUse[0].matcher).toBe('run_command|read_file');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
