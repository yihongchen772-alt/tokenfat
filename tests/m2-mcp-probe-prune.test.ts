import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  archiveZombieMcps,
  archiveZombies,
  computeProbeCacheKey,
  estimateTokens,
  getArchivedMcpsPath,
  getMcpProbeCachePath,
  measureMcpServers,
  probeStdioMcpServer,
  readArchivedMcps,
  readMcpDiskCache,
  renderHtmlReport,
  renderTerminalReport,
  restoreAllArchivedZombies,
  restoreArchivedMcps,
  runForensicAudit,
  scanAllAgents,
  type ConfiguredMcpServer,
} from '../src/index.js';

const CLI_DIST = path.resolve(process.cwd(), 'dist', 'cli.js');

function getClaudeDesktopConfig(homeDir: string): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'win32') {
    return path.join(homeDir, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json');
  }
  return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function seedForensicClaudeAndCodexAndAgyLogs(homeDir: string, cwd: string): void {
  const nowIso = new Date(Date.now() - 60_000).toISOString();

  // 1. Claude Code forensic session (calls `proj-keep` MCP, does NOT call `proj-zombie` or `desk-zombie`)
  const claudeSlug = cwd.replace(/[^a-zA-Z0-9_-]/g, '-');
  const claudeSessDir = path.join(homeDir, '.claude', 'projects', claudeSlug);
  fs.mkdirSync(claudeSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeSessDir, 'sess-m2.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-m2',
        cwd,
        timestamp: nowIso,
        message: { role: 'user', content: 'check active mcp' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-m2',
        cwd,
        timestamp: nowIso,
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 500,
            output_tokens: 200,
            cache_read_input_tokens: 15_000,
            cache_creation_input_tokens: 2_000,
          },
          content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__proj-keep__ping', input: {} }],
        },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 2. Antigravity forensic session (calls `keep-agy`, does NOT call `stale-agy`)
  const agyLogDir = path.join(
    homeDir,
    '.gemini',
    'antigravity',
    'brain',
    'conv-m2',
    '.system_generated',
    'logs'
  );
  fs.mkdirSync(agyLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(agyLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', created_at: nowIso, content: 'run agy check' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        input_tokens: 2000,
        cache_read_tokens: 12_000,
        output_tokens: 300,
        tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'keep-agy', ToolName: 'status' } }],
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 3. Codex forensic session (calls `keep_codex`, does NOT call `stale_codex`)
  const codexSessDir = path.join(homeDir, '.codex', 'sessions', '2026', '12', '04');
  fs.mkdirSync(codexSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexSessDir, 'rollout-m2.jsonl'),
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: nowIso,
        payload: { id: 'cx-m2', cwd, model: 'gpt-5-codex' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: { type: 'function_call', call_id: 'c1', name: 'mcp__keep_codex__query', arguments: '{}' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 12_000, cached_input_tokens: 8_000, output_tokens: 400 },
          },
        },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 4. Gemini CLI forensic session (calls no MCPs -> `commented-gem` is zombie!)
  const gemChatsDir = path.join(homeDir, '.gemini', 'tmp', 'projhash123', 'chats');
  fs.mkdirSync(gemChatsDir, { recursive: true });
  fs.writeFileSync(
    path.join(gemChatsDir, 'sess-gem.json'),
    JSON.stringify({
      sessionId: 'sess-gem',
      projectPath: cwd,
      messages: [
        { type: 'user', timestamp: nowIso, content: 'hello' },
        {
          type: 'gemini',
          timestamp: nowIso,
          model: 'gemini-2.5-pro',
          tokens: { input: 10_000, cached: 6_000, output: 200 },
        },
      ],
    }),
    'utf8'
  );
}

describe('M2 — Real MCP Token Tax Measurement + Reversible Zombie MCP Pruning', () => {
  it('1. scans all 7 client MCP config locations, records rich metadata, filters disabled servers, and deduplicates cleanly', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m2-scan-'));
    const homeDir = path.join(tmpRoot, 'home');
    const cwd = path.join(tmpRoot, 'my.app.v2'); // includes dots to verify projects.<cwd>.mcpServers!
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    try {
      // 1a. Claude Code ~/.claude.json (top-level + nested projects[cwd] + disabled)
      fs.writeFileSync(
        path.join(homeDir, '.claude.json'),
        JSON.stringify(
          {
            mcpServers: {
              'cc-global': { command: 'npx', args: ['-y', 'cc-global'], env: { KEY: 'val' } },
              'cc-disabled': { command: 'npx', args: ['off'], disabled: true },
            },
            projects: {
              [cwd]: {
                mcpServers: {
                  'cc-project': { command: 'node', args: ['proj-mcp.js'] },
                  'cc-project-off': { command: 'node', args: ['off.js'], enabled: false },
                },
              },
            },
          },
          null,
          2
        )
      );

      // 1b. Claude Desktop claude_desktop_config.json (OS path!)
      const desktopCfg = getClaudeDesktopConfig(homeDir);
      fs.mkdirSync(path.dirname(desktopCfg), { recursive: true });
      fs.writeFileSync(
        desktopCfg,
        JSON.stringify(
          {
            mcpServers: {
              'desktop-notion': { command: 'npx', args: ['-y', 'notion-mcp'] },
              'desktop-off': { command: 'npx', args: ['off'], disabled: true },
            },
          },
          null,
          2
        )
      );

      // 1c. Antigravity ~/.gemini/config/mcp_config.json
      const agyCfgDir = path.join(homeDir, '.gemini', 'config');
      fs.mkdirSync(agyCfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(agyCfgDir, 'mcp_config.json'),
        JSON.stringify(
          {
            mcpServers: {
              'agy-linear': { command: 'npx', args: ['-y', 'linear'], env: { TOKEN: 'x' } },
              'agy-http': { serverUrl: 'https://mcp.example.com/sse' },
              'agy-disabled': { command: 'echo', disabled: true },
            },
          },
          null,
          2
        )
      );

      // 1d. Codex ~/.codex/config.toml (active with .env sub-table + multiline args + URL + enabled=false)
      const codexDir = path.join(homeDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          '[desktop]',
          'theme = "dark"',
          '',
          '[mcp_servers.codex_gh]',
          'command = "npx"',
          'args = [',
          '  "-y",',
          '  "@modelcontextprotocol/server-github",',
          ']',
          '[mcp_servers.codex_gh.env]',
          'GITHUB_TOKEN = "ghp_dummy"',
          '',
          '[mcp_servers.codex_remote]',
          'url = "https://remote.example.com/mcp"',
          '',
          '[mcp_servers.codex_disabled]',
          'command = "node"',
          'args = ["disabled.js"]',
          'enabled = false',
          '[mcp_servers.codex_disabled.env]',
          'IGNORED = "1"',
          '',
        ].join('\n'),
        'utf8'
      );

      // 1e. Gemini CLI ~/.gemini/settings.json
      fs.writeFileSync(
        path.join(homeDir, '.gemini', 'settings.json'),
        JSON.stringify(
          {
            mcpServers: {
              'gem-supabase': { command: 'npx', args: ['-y', 'supabase-mcp'], httpUrl: 'https://sb.local' },
              'gem-off': { command: 'echo', enabled: false },
            },
          },
          null,
          2
        )
      );

      // 1f. Cursor ~/.cursor/mcp.json
      fs.mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });
      fs.writeFileSync(
        path.join(homeDir, '.cursor', 'mcp.json'),
        JSON.stringify(
          {
            mcpServers: {
              'cur-playwright': { command: 'npx', args: ['@playwright/mcp'] },
              'cur-off': { command: 'echo', disabled: true },
            },
          },
          null,
          2
        )
      );

      // 1g. OpenCode ~/.config/opencode/opencode.json + <cwd>/opencode.json
      fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });
      fs.writeFileSync(
        path.join(homeDir, '.config', 'opencode', 'opencode.json'),
        JSON.stringify(
          {
            mcp: {
              'oc-global': { type: 'local', command: ['npx', '-y', 'oc-mcp'], environment: { MODE: '1' } },
              'oc-disabled': { type: 'local', command: ['echo'], enabled: false },
            },
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(cwd, 'opencode.json'),
        JSON.stringify(
          {
            mcp: {
              'oc-workspace': { type: 'remote', url: 'https://oc.local/mcp' },
              'oc-ws-disabled': { type: 'remote', url: 'https://off.local/mcp', disabled: true },
            },
          },
          null,
          2
        )
      );

      const bundle = await scanAllAgents({
        agents: ['claude', 'antigravity', 'codex', 'gemini', 'cursor', 'opencode'],
        days: 30,
        cwd,
        homeDir,
        demo: false,
        lang: 'en',
        redactPrompts: false,
      });

      const mcps = bundle.staticAudit.configuredMcpServers;
      const byAgentName = new Map(mcps.map((m) => [`${m.agent}:${m.name}`, m]));

      // Disabled entries across JSON & TOML MUST be excluded
      expect(byAgentName.has('claude:cc-disabled')).toBe(false);
      expect(byAgentName.has('claude:cc-project-off')).toBe(false);
      expect(byAgentName.has('claude:desktop-off')).toBe(false);
      expect(byAgentName.has('antigravity:agy-disabled')).toBe(false);
      expect(byAgentName.has('codex:codex_disabled')).toBe(false);
      expect(byAgentName.has('gemini:gem-off')).toBe(false);
      expect(byAgentName.has('cursor:cur-off')).toBe(false);
      expect(byAgentName.has('opencode:oc-disabled')).toBe(false);
      expect(byAgentName.has('opencode:oc-ws-disabled')).toBe(false);

      // Active entries across ALL 7 clients MUST be discovered with rich metadata
      expect(byAgentName.get('claude:cc-global')).toMatchObject({
        configFormat: 'json',
        configKeyPath: 'mcpServers',
        command: 'npx',
        args: ['-y', 'cc-global'],
        env: { KEY: 'val' },
        measurementSource: 'heuristic',
      });
      expect(byAgentName.get('claude:cc-project')).toMatchObject({
        configFormat: 'json',
        configKeyPath: `projects.${cwd}.mcpServers`,
        command: 'node',
        args: ['proj-mcp.js'],
      });
      expect(byAgentName.get('claude:desktop-notion')).toMatchObject({
        sourcePath: desktopCfg,
        configFormat: 'json',
        configKeyPath: 'mcpServers',
        command: 'npx',
        args: ['-y', 'notion-mcp'],
      });
      expect(byAgentName.get('antigravity:agy-linear')).toMatchObject({
        command: 'npx',
        args: ['-y', 'linear'],
        env: { TOKEN: 'x' },
      });
      expect(byAgentName.get('antigravity:agy-http')).toMatchObject({
        url: 'https://mcp.example.com/sse',
      });

      const codexGh = byAgentName.get('codex:codex_gh');
      expect(codexGh).toMatchObject({
        configFormat: 'toml',
        configKeyPath: 'mcp_servers.codex_gh',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'ghp_dummy' },
      });
      expect(codexGh?.rawTomlBlock).toContain('[mcp_servers.codex_gh]');
      expect(codexGh?.rawTomlBlock).toContain('[mcp_servers.codex_gh.env]');
      expect(codexGh?.rawTomlBlock).toContain('GITHUB_TOKEN = "ghp_dummy"');
      expect(byAgentName.get('codex:codex_remote')?.url).toBe('https://remote.example.com/mcp');

      expect(byAgentName.get('gemini:gem-supabase')).toMatchObject({
        command: 'npx',
        args: ['-y', 'supabase-mcp'],
        url: 'https://sb.local',
      });
      expect(byAgentName.get('cursor:cur-playwright')).toMatchObject({
        command: 'npx',
        args: ['@playwright/mcp'],
      });
      expect(byAgentName.get('opencode:oc-global')).toMatchObject({
        configFormat: 'json',
        configKeyPath: 'mcp',
        command: 'npx',
        args: ['-y', 'oc-mcp'],
        env: { MODE: '1' },
      });
      expect(byAgentName.get('opencode:oc-workspace')).toMatchObject({
        sourcePath: path.join(cwd, 'opencode.json'),
        configFormat: 'json',
        configKeyPath: 'mcp',
        url: 'https://oc.local/mcp',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('2. L1 disk-cache reads Antigravity ~/.gemini/antigravity/mcp/<server>/*.json accurately, excludes non-tool JSON, and renders [measured]/[实测]', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m2-l1-'));
    try {
      const mcpCacheDir = path.join(tmpHome, '.gemini', 'antigravity', 'mcp', 'demo-mcp');
      fs.mkdirSync(mcpCacheDir, { recursive: true });

      const toolA = {
        name: 'demo_search',
        description: 'Search documents in the local index with full filter support.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query string' },
            limit: { type: 'number', description: 'Max results' },
          },
          required: ['query'],
        },
      };
      const toolB = {
        name: 'demo_fetch',
        description: 'Fetch a single document by ID.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Document ID' },
          },
          required: ['id'],
        },
      };
      const nonToolJson = { version: '1.0.0', serverName: 'demo-mcp', updatedAt: '2026-12-04' };

      fs.writeFileSync(path.join(mcpCacheDir, 'demo_search.json'), JSON.stringify(toolA), 'utf8');
      fs.writeFileSync(path.join(mcpCacheDir, 'demo_fetch.json'), JSON.stringify(toolB), 'utf8');
      fs.writeFileSync(path.join(mcpCacheDir, 'metadata.json'), JSON.stringify(nonToolJson), 'utf8');
      fs.writeFileSync(path.join(mcpCacheDir, 'instructions.md'), '# Ignore markdown\n', 'utf8');

      const expectedTokens =
        estimateTokens(JSON.stringify(toolA)) + estimateTokens(JSON.stringify(toolB));

      // Direct L1 reader
      const hit = readMcpDiskCache(tmpHome, 'demo-mcp', { agent: 'antigravity' });
      expect(hit).not.toBeNull();
      expect(hit!.toolCount).toBe(2);
      expect(hit!.estimatedSchemaTokens).toBe(expectedTokens);
      expect(hit!.measurementSource).toBe('disk-cache');

      // Integrated scanAllAgents -> runForensicAudit -> Terminal & HTML renderers
      const agyCfg = path.join(tmpHome, '.gemini', 'config');
      fs.mkdirSync(agyCfg, { recursive: true });
      fs.writeFileSync(
        path.join(agyCfg, 'mcp_config.json'),
        JSON.stringify({
          mcpServers: {
            'demo-mcp': { command: 'node', args: ['demo.js'] },
            'uncached-mcp': { url: 'https://example.com/mcp' },
          },
        })
      );

      // Seed 1 Antigravity session (0 calls to demo-mcp and uncached-mcp)
      const agyLogs = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'c1', '.system_generated', 'logs');
      fs.mkdirSync(agyLogs, { recursive: true });
      const nowIso = new Date(Date.now() - 30_000).toISOString();
      fs.writeFileSync(
        path.join(agyLogs, 'transcript.jsonl'),
        [
          JSON.stringify({ type: 'USER_INPUT', created_at: nowIso, content: 'hi' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: nowIso, input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 100 }),
        ].join('\n')
      );

      const scanOpts = {
        agents: ['antigravity'] as const,
        days: 7,
        cwd: tmpHome,
        homeDir: tmpHome,
        demo: false,
        lang: 'zh' as const,
        redactPrompts: false,
      };
      const bundle = await scanAllAgents({ ...scanOpts, agents: ['antigravity'] });
      const demoServer = bundle.staticAudit.configuredMcpServers.find((m) => m.name === 'demo-mcp')!;
      const uncachedServer = bundle.staticAudit.configuredMcpServers.find((m) => m.name === 'uncached-mcp')!;

      expect(demoServer.toolCount).toBe(2);
      expect(demoServer.estimatedSchemaTokens).toBe(expectedTokens);
      expect(demoServer.measurementSource).toBe('disk-cache');
      expect(uncachedServer.measurementSource).toBe('heuristic');

      const report = runForensicAudit(
        bundle.sessions,
        bundle.staticAudit,
        { ...scanOpts, agents: ['antigravity'] },
        ['antigravity'],
        5
      );
      const zDemo = report.zombieAssets.find((z) => z.kind === 'mcp' && z.name === 'demo-mcp')!;
      expect(zDemo.toolCount).toBe(2);
      expect(zDemo.estimatedTokensPerSession).toBe(expectedTokens);
      expect(zDemo.measurementSource).toBe('disk-cache');

      const termZh = renderTerminalReport(report, 'zh');
      const termEn = renderTerminalReport(report, 'en');
      expect(termZh).toContain('2 个工具');
      expect(termZh).toContain('[实测]');
      expect(termZh).toContain('[估算]');
      expect(termEn).toContain('2 tools');
      expect(termEn).toContain('[measured]');
      expect(termEn).toContain('[est]');

      const html = renderHtmlReport(report, 'en');
      expect(html).toContain('"measurementSource":"disk-cache"');
      expect(html).toContain('"toolCount":2');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('3. L2 --probe-mcp measures dist/cli.js --mcp (1 tool, ~106t) & --mcp-legacy-tools (6 tools, ~893t), supports Content-Length, hits 24h cache, and kills hanging subprocesses without leaking', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m2-l2-'));
    try {
      const routerServer: ConfiguredMcpServer = {
        agent: 'claude',
        name: 'tokenfat-router',
        sourcePath: path.join(tmpHome, '.claude.json'),
        estimatedSchemaTokens: 1800,
        command: process.execPath,
        args: [CLI_DIST, '--mcp'],
        env: { TOKENFAT_MCP_LEGACY: '' },
      };

      const legacyServer: ConfiguredMcpServer = {
        agent: 'claude',
        name: 'tokenfat-legacy',
        sourcePath: path.join(tmpHome, '.claude.json'),
        estimatedSchemaTokens: 1800,
        command: process.execPath,
        args: [CLI_DIST, '--mcp', '--mcp-legacy-tools'],
        env: { TOKENFAT_MCP_LEGACY: '' },
      };

      const httpOnlyServer: ConfiguredMcpServer = {
        agent: 'claude',
        name: 'remote-http',
        sourcePath: path.join(tmpHome, '.claude.json'),
        estimatedSchemaTokens: 1800,
        url: 'https://remote.example.com/mcp',
      };

      // First run with L2 enabled: probes both stdio servers live and writes ~/.tokenfat/mcp-probe-cache.json
      const first = await measureMcpServers([routerServer, legacyServer, httpOnlyServer], {
        homeDir: tmpHome,
        enableStdioProbe: true,
        timeoutMs: 3000,
      });

      const r1 = first.servers.find((s) => s.name === 'tokenfat-router')!;
      const l1 = first.servers.find((s) => s.name === 'tokenfat-legacy')!;
      const h1 = first.servers.find((s) => s.name === 'remote-http')!;

      expect(r1.toolCount).toBe(1);
      expect(r1.estimatedSchemaTokens).toBeGreaterThanOrEqual(95);
      expect(r1.estimatedSchemaTokens).toBeLessThanOrEqual(120);
      expect(r1.measurementSource).toBe('stdio-probe');

      expect(l1.toolCount).toBe(6);
      expect(l1.estimatedSchemaTokens).toBeGreaterThanOrEqual(850);
      expect(l1.estimatedSchemaTokens).toBeLessThanOrEqual(930);
      expect(l1.measurementSource).toBe('stdio-probe');

      expect(h1.measurementSource).toBe('heuristic');
      expect(first.stats.stdioProbed).toBe(2);
      expect(first.stats.probeCacheHits).toBe(0);

      // Verify 24h cache file exists with exact sha256(command + JSON.stringify(args)) keys
      const cachePath = getMcpProbeCachePath(tmpHome);
      expect(fs.existsSync(cachePath)).toBe(true);
      const cacheJson = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const routerKey = computeProbeCacheKey(routerServer.command!, routerServer.args!);
      const legacyKey = computeProbeCacheKey(legacyServer.command!, legacyServer.args!);
      expect(cacheJson.entries[routerKey].toolCount).toBe(1);
      expect(cacheJson.entries[legacyKey].toolCount).toBe(6);

      // Second run (even with L1-only AND with L2 enabled) MUST hit 24h cache (0 subprocesses!)
      const secondL2 = await measureMcpServers([routerServer, legacyServer], {
        homeDir: tmpHome,
        enableStdioProbe: true,
        timeoutMs: 3000,
      });
      expect(secondL2.stats.probeCacheHits).toBe(2);
      expect(secondL2.stats.stdioProbed).toBe(0);
      expect(secondL2.servers[0].toolCount).toBe(1);
      expect(secondL2.servers[1].toolCount).toBe(6);

      const secondL1Only = await measureMcpServers([routerServer], {
        homeDir: tmpHome,
        enableStdioProbe: false,
      });
      expect(secondL1Only.stats.probeCacheHits).toBe(1);
      expect(secondL1Only.servers[0].measurementSource).toBe('stdio-probe');
      expect(secondL1Only.servers[0].toolCount).toBe(1);

      // Verify Content-Length framing support directly
      const clProbe = await probeStdioMcpServer({
        command: process.execPath,
        args: [CLI_DIST, '--mcp'],
        env: { TOKENFAT_MCP_LEGACY: '' },
        framing: 'content-length',
        timeoutMs: 3000,
      });
      expect(clProbe.ok).toBe(true);
      if (clProbe.ok) {
        expect(clProbe.framing).toBe('content-length');
        expect(clProbe.toolCount).toBe(1);
      }

      // Verify hanging / unresponsive child (even trapping SIGTERM!) times out cleanly,
      // falls back to heuristic, and leaves ZERO leaked processes!
      const pidFile = path.join(tmpHome, 'hanging.pid');
      const hangingScript = path.join(tmpHome, 'hang-mcp.mjs');
      fs.writeFileSync(
        hangingScript,
        `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
process.on('SIGTERM', () => {}); // intentionally ignore SIGTERM to test SIGKILL fallback!
setInterval(() => {}, 60_000);
`,
        'utf8'
      );

      const hangServer: ConfiguredMcpServer = {
        agent: 'claude',
        name: 'hanging-mcp',
        sourcePath: path.join(tmpHome, '.claude.json'),
        estimatedSchemaTokens: 2800,
        command: process.execPath,
        args: [hangingScript],
      };

      const startHang = Date.now();
      const hangRes = await measureMcpServers([hangServer], {
        homeDir: tmpHome,
        enableStdioProbe: true,
        timeoutMs: 600,
      });
      const elapsed = Date.now() - startHang;

      expect(elapsed).toBeLessThan(2500);
      expect(hangRes.servers[0].measurementSource).toBe('heuristic');
      expect(hangRes.servers[0].estimatedSchemaTokens).toBe(2800);
      expect(hangRes.servers[0].toolCount).toBeUndefined();

      expect(fs.existsSync(pidFile)).toBe(true);
      const spawnedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(spawnedPid).toBeGreaterThan(0);
      expect(isPidAlive(spawnedPid)).toBe(false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('4. full reversible zombie MCP + Skill prune/restore loop across top-level JSON, nested .claude.json projects[cwd], Codex TOML sub-tables, and JSONC comment protection', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m2-prune-'));
    const homeDir = path.join(tmpRoot, 'home');
    const cwd = path.join(tmpRoot, 'proj.with.dots');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    try {
      seedForensicClaudeAndCodexAndAgyLogs(homeDir, cwd);

      // 1. Top-level JSON: Antigravity mcp_config.json (zombie `stale-agy` + active `keep-agy` + extra field)
      const agyCfgDir = path.join(homeDir, '.gemini', 'config');
      fs.mkdirSync(agyCfgDir, { recursive: true });
      const agyMcpPath = path.join(agyCfgDir, 'mcp_config.json');
      fs.writeFileSync(
        agyMcpPath,
        JSON.stringify(
          {
            customSetting: true,
            mcpServers: {
              'keep-agy': { command: 'npx', args: ['-y', 'keep-agy'] },
              'stale-agy': { command: 'npx', args: ['-y', 'stale-agy'], env: { SECRET: 's1' } },
            },
          },
          null,
          2
        ) + '\n',
        'utf8'
      );

      // 2. Nested .claude.json `projects[cwd].mcpServers` (zombie `proj-zombie` + active `proj-keep` + other project untouched)
      const claudeJsonPath = path.join(homeDir, '.claude.json');
      fs.writeFileSync(
        claudeJsonPath,
        JSON.stringify(
          {
            numStartups: 42,
            projects: {
              [cwd]: {
                allowedTools: ['Read'],
                mcpServers: {
                  'proj-keep': { command: 'node', args: ['keep.js'] },
                  'proj-zombie': { command: 'node', args: ['zombie.js'], env: { TOKEN: 't2' } },
                },
              },
              '/other/project': {
                mcpServers: {
                  untouched: { command: 'echo' },
                },
              },
            },
          },
          null,
          2
        ) + '\n',
        'utf8'
      );

      // 3. Codex TOML with sub-tables & comments
      const codexTomlPath = path.join(homeDir, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexTomlPath), { recursive: true });
      fs.writeFileSync(
        codexTomlPath,
        [
          '# Top Codex comment',
          '[desktop]',
          'theme = "dark"',
          '',
          '[mcp_servers.stale_codex]',
          'command = "npx"',
          'args = ["-y", "stale-codex"]',
          '# nested env comment',
          '[mcp_servers.stale_codex.env]',
          'API_KEY = "keep-safe-in-backup"',
          '',
          '# Keep active codex server',
          '[mcp_servers.keep_codex]',
          'command = "npx"',
          'args = ["-y", "keep-codex"]',
          '[mcp_servers.keep_codex.env]',
          'KEEP_KEY = "1"',
          '',
        ].join('\n'),
        'utf8'
      );

      // 4. JSONC commented Gemini settings.json (MUST NOT BE MODIFIED!)
      const geminiSettingsPath = path.join(homeDir, '.gemini', 'settings.json');
      const jsoncOriginal =
        '// Keep my important JSONC comment!\n{\n  "mcpServers": {\n    "commented-gem": { "command": "npx", "args": ["gem"], },\n  }\n}\n';
      fs.writeFileSync(geminiSettingsPath, jsoncOriginal, 'utf8');

      // 5. Zombie Skill for Claude Code
      const zombieSkillDir = path.join(homeDir, '.claude', 'skills', 'unused-helm');
      fs.mkdirSync(zombieSkillDir, { recursive: true });
      fs.writeFileSync(path.join(zombieSkillDir, 'SKILL.md'), '# Unused Helm Skill\n', 'utf8');

      // Initial audit
      const scanOpts = {
        agents: ['claude', 'antigravity', 'codex', 'gemini'] as ('claude' | 'antigravity' | 'codex' | 'gemini')[],
        days: 30,
        cwd,
        homeDir,
        demo: false,
        lang: 'en' as const,
        redactPrompts: false,
      };
      const bundleBefore = await scanAllAgents(scanOpts);
      const reportBefore = runForensicAudit(
        bundleBefore.sessions,
        bundleBefore.staticAudit,
        scanOpts,
        scanOpts.agents,
        5
      );

      const zombieMcpNamesBefore = reportBefore.zombieAssets
        .filter((z) => z.kind === 'mcp')
        .map((z) => `${z.agent}:${z.name}`)
        .sort();
      expect(zombieMcpNamesBefore).toEqual([
        'antigravity:stale-agy',
        'claude:proj-zombie',
        'codex:stale_codex',
        'gemini:commented-gem',
      ]);

      // Prescription for zombie MCPs MUST be autoApplicable: true
      const rxZombieMcp = reportBefore.prescription.actions.find((a) => a.id === 'prune-zombie-mcps');
      expect(rxZombieMcp?.autoApplicable).toBe(true);
      expect(rxZombieMcp?.commandHint).toContain('--prune-mcp');

      // Archive BOTH zombie Skills + zombie MCPs
      const pruneRes = archiveZombies(
        homeDir,
        reportBefore.zombieAssets,
        reportBefore.staticAudit.configuredMcpServers,
        { skills: true, mcps: true }
      );

      expect(pruneRes.skills.archived.map((s) => s.name)).toEqual(['unused-helm']);
      expect(pruneRes.mcps.archived.map((m) => `${m.agent}:${m.name}`).sort()).toEqual([
        'antigravity:stale-agy',
        'claude:proj-zombie',
        'codex:stale_codex',
      ]);

      // JSONC file MUST be skipped with clear reason and remain byte-for-byte intact!
      expect(pruneRes.mcps.skipped).toHaveLength(1);
      expect(pruneRes.mcps.skipped[0].name).toBe('commented-gem');
      expect(pruneRes.mcps.skipped[0].reason).toMatch(/JSONC|Invalid JSON/i);
      expect(fs.readFileSync(geminiSettingsPath, 'utf8')).toBe(jsoncOriginal);

      // Verify ~/.tokenfat/archived-mcps.json contains complete lossless snapshots
      expect(fs.existsSync(getArchivedMcpsPath(homeDir))).toBe(true);
      const backedUp = readArchivedMcps(homeDir);
      expect(backedUp).toHaveLength(3);
      for (const entry of backedUp) {
        expect(entry.id).toBeTruthy();
        expect(entry.archivedAt).toBeTruthy();
        expect(entry.sourcePath).toBeTruthy();
        expect(entry.configKeyPath).toBeTruthy();
      }

      // Verify modified JSON & TOML files kept all non-zombie servers, fields, tables, and comments!
      const agyAfter = JSON.parse(fs.readFileSync(agyMcpPath, 'utf8'));
      expect(agyAfter.customSetting).toBe(true);
      expect(agyAfter.mcpServers['keep-agy']).toBeDefined();
      expect(agyAfter.mcpServers['stale-agy']).toBeUndefined();

      const claudeAfter = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      expect(claudeAfter.numStartups).toBe(42);
      expect(claudeAfter.projects[cwd].allowedTools).toEqual(['Read']);
      expect(claudeAfter.projects[cwd].mcpServers['proj-keep']).toBeDefined();
      expect(claudeAfter.projects[cwd].mcpServers['proj-zombie']).toBeUndefined();
      expect(claudeAfter.projects['/other/project'].mcpServers.untouched).toBeDefined();

      const codexAfter = fs.readFileSync(codexTomlPath, 'utf8');
      expect(codexAfter).not.toContain('stale_codex');
      expect(codexAfter).toContain('# Top Codex comment');
      expect(codexAfter).toContain('[desktop]\ntheme = "dark"');
      expect(codexAfter).toContain('# Keep active codex server');
      expect(codexAfter).toContain('[mcp_servers.keep_codex]');
      expect(codexAfter).toContain('[mcp_servers.keep_codex.env]');
      expect(codexAfter).toContain('KEEP_KEY = "1"');

      // Re-audit MUST confirm the 3 archived zombie MCPs and 1 zombie Skill have disappeared!
      const bundleMid = await scanAllAgents(scanOpts);
      const reportMid = runForensicAudit(
        bundleMid.sessions,
        bundleMid.staticAudit,
        scanOpts,
        scanOpts.agents,
        5
      );
      expect(reportMid.zombieAssets.filter((z) => z.kind === 'skill')).toHaveLength(0);
      expect(reportMid.zombieAssets.filter((z) => z.kind === 'mcp').map((z) => z.name)).toEqual([
        'commented-gem',
      ]);

      // Restore via CLI `--restore-zombies`!
      const restoreCli = spawnSync(process.execPath, [CLI_DIST, '--restore-zombies'], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, HOME: homeDir, NO_COLOR: '1' },
        timeout: 8000,
      });
      expect(restoreCli.status).toBe(0);
      expect(restoreCli.stdout).toContain('Restored 1 archived skill(s) and 3 archived MCP server(s)');

      // Verify exact lossless restoration across ALL 3 configs + Skill!
      expect(fs.existsSync(path.join(zombieSkillDir, 'SKILL.md'))).toBe(true);

      const agyRestored = JSON.parse(fs.readFileSync(agyMcpPath, 'utf8'));
      expect(agyRestored.mcpServers['stale-agy']).toEqual({
        command: 'npx',
        args: ['-y', 'stale-agy'],
        env: { SECRET: 's1' },
      });

      const claudeRestored = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      expect(claudeRestored.projects[cwd].mcpServers['proj-zombie']).toEqual({
        command: 'node',
        args: ['zombie.js'],
        env: { TOKEN: 't2' },
      });

      const codexRestored = fs.readFileSync(codexTomlPath, 'utf8');
      expect(codexRestored).toContain('[mcp_servers.stale_codex]');
      expect(codexRestored).toContain('[mcp_servers.stale_codex.env]');
      expect(codexRestored).toContain('API_KEY = "keep-safe-in-backup"');

      // Re-audit confirms all restored assets are back!
      const bundleAfter = await scanAllAgents(scanOpts);
      const reportAfter = runForensicAudit(
        bundleAfter.sessions,
        bundleAfter.staticAudit,
        scanOpts,
        scanOpts.agents,
        5
      );
      expect(
        reportAfter.zombieAssets
          .filter((z) => z.kind === 'mcp')
          .map((z) => `${z.agent}:${z.name}`)
          .sort()
      ).toEqual(zombieMcpNamesBefore);

      // Idempotency check 1: second restoreAllArchivedZombies is clean no-op
      const noopRestore = restoreAllArchivedZombies(homeDir);
      expect(noopRestore.skills.restored).toHaveLength(0);
      expect(noopRestore.mcps.restored).toHaveLength(0);

      // Idempotency check 2: restoring NEVER overwrites a user's newly created server with the same name!
      const pruneAgain = archiveZombieMcps(
        homeDir,
        reportAfter.zombieAssets.filter((z) => z.name === 'stale-agy'),
        bundleAfter.staticAudit.configuredMcpServers
      );
      expect(pruneAgain.archived).toHaveLength(1);

      const recreated = JSON.parse(fs.readFileSync(agyMcpPath, 'utf8'));
      recreated.mcpServers['stale-agy'] = { command: 'custom-new-cmd', args: ['v2'] };
      fs.writeFileSync(agyMcpPath, JSON.stringify(recreated, null, 2) + '\n', 'utf8');

      const guardedRestore = restoreArchivedMcps(homeDir);
      expect(guardedRestore.restored).toHaveLength(0);
      expect(guardedRestore.skipped).toHaveLength(1);
      expect(guardedRestore.skipped[0].name).toBe('stale-agy');
      expect(JSON.parse(fs.readFileSync(agyMcpPath, 'utf8')).mcpServers['stale-agy']).toEqual({
        command: 'custom-new-cmd',
        args: ['v2'],
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('5. CLI --probe-mcp --json and --prune-mcp dry-run / --apply work end-to-end in isolated HOME', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m2-cli-'));
    const homeDir = path.join(tmpRoot, 'home');
    const cwd = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    try {
      // Configure Claude Code with real local tokenfat --mcp server + 1 forensic session (0 MCP calls)
      fs.writeFileSync(
        path.join(homeDir, '.claude.json'),
        JSON.stringify(
          {
            mcpServers: {
              'live-router': { command: process.execPath, args: [CLI_DIST, '--mcp'] },
            },
          },
          null,
          2
        )
      );

      const claudeSessDir = path.join(homeDir, '.claude', 'projects', 'ws');
      fs.mkdirSync(claudeSessDir, { recursive: true });
      const nowIso = new Date(Date.now() - 30_000).toISOString();
      fs.writeFileSync(
        path.join(claudeSessDir, 's1.jsonl'),
        [
          JSON.stringify({ type: 'user', sessionId: 's1', cwd, timestamp: nowIso, message: { role: 'user', content: 'hi' } }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 's1',
            cwd,
            timestamp: nowIso,
            message: {
              id: 'a1',
              model: 'claude-sonnet-4-6',
              usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 5000, cache_creation_input_tokens: 500 },
              content: [],
            },
          }),
        ].join('\n')
      );

      // 1. CLI --probe-mcp --json
      const probeOut = spawnSync(
        process.execPath,
        [CLI_DIST, '--agent', 'claude', '--probe-mcp', '--json'],
        {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, HOME: homeDir, TOKENFAT_MCP_LEGACY: '' },
          timeout: 10_000,
        }
      );
      expect(probeOut.status).toBe(0);
      const reportJson = JSON.parse(probeOut.stdout);
      const probedMcp = reportJson.staticAudit.configuredMcpServers.find(
        (m: ConfiguredMcpServer) => m.name === 'live-router'
      );
      expect(probedMcp.toolCount).toBe(1);
      expect(probedMcp.measurementSource).toBe('stdio-probe');
      expect(probedMcp.estimatedSchemaTokens).toBeLessThanOrEqual(120);

      // 2. CLI --prune-mcp dry-run (must NOT modify .claude.json)
      const dryRun = spawnSync(
        process.execPath,
        [CLI_DIST, '--agent', 'claude', '--prune-mcp'],
        {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, HOME: homeDir, NO_COLOR: '1' },
          timeout: 8000,
        }
      );
      expect(dryRun.status).toBe(0);
      expect(dryRun.stdout).toContain('live-router');
      expect(dryRun.stdout).toContain('[measured]');
      expect(JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8')).mcpServers['live-router']).toBeDefined();

      // 3. CLI --prune-mcp --apply
      const applied = spawnSync(
        process.execPath,
        [CLI_DIST, '--agent', 'claude', '--prune-mcp', '--apply'],
        {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, HOME: homeDir, NO_COLOR: '1' },
          timeout: 8000,
        }
      );
      expect(applied.status).toBe(0);
      expect(applied.stdout).toContain('Safely archived 1 zombie MCP(s)');
      expect(JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8')).mcpServers['live-router']).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
