import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  PROXY_SERVER_NAME,
  PROXY_TOOL_DEFINITIONS,
  PROXY_TOOL_SCHEMA_TOKENS,
  estimateTokens,
  getMcpDietBackupPath,
  getMcpProxyConfigPath,
  getMcpProxyIndexPath,
  readMcpProxyConfig,
  readMcpProxyIndex,
  searchProxyIndex,
  writeMcpProxyConfig,
  writeMcpProxyIndex,
} from '../src/index.js';

const CLI_DIST = path.resolve(process.cwd(), 'dist', 'cli.js');

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 4000,
  intervalMs = 30
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

function readLoggedPids(pidLogPath: string): number[] {
  if (!fs.existsSync(pidLogPath)) return [];
  return fs
    .readFileSync(pidLogPath, 'utf8')
    .split('\n')
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * Generates a realistic standalone mock stdio MCP server script supporting either
 * NDJSON or LSP-style Content-Length framing, logging every spawned PID to `pidLogPath`.
 */
function writeMockUpstreamServer(
  dir: string,
  opts: {
    fileName: string;
    serverName: string;
    framing: 'ndjson' | 'content-length';
    pidLogPath: string;
    extraToolCount: number;
  }
): string {
  const scriptPath = path.join(dir, opts.fileName);
  const tools: Array<Record<string, unknown>> =
    opts.serverName === 'alpha'
      ? [
          {
            name: 'echo_alpha',
            description: 'Echoes input payload with alpha server identity and process pid for verification.',
            inputSchema: {
              type: 'object',
              required: ['message'],
              properties: {
                message: { type: 'string', description: 'Message text to echo back from alpha upstream' },
                tag: { type: 'string', description: 'Optional correlation tag for tracing' },
              },
            },
          },
          {
            name: 'fail_jsonrpc',
            description: 'Deterministically returns a JSON-RPC server error for error propagation tests.',
            inputSchema: { type: 'object', properties: { reason: { type: 'string' } } },
          },
          {
            name: 'crash_mid_call',
            description: 'Simulates an abrupt upstream process crash during a tool call.',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'hang_forever',
            description: 'Simulates a hung upstream tool call that never responds.',
            inputSchema: { type: 'object', properties: {} },
          },
        ]
      : opts.serverName === 'beta'
        ? [
            {
              name: 'search_issues',
              description: 'Search bug tracker issues in beta workspace by query string and label.',
              inputSchema: {
                type: 'object',
                required: ['query'],
                properties: {
                  query: { type: 'string', description: 'Full-text issue search query' },
                  label: { type: 'string', description: 'Optional issue label filter' },
                },
              },
            },
            {
              name: 'create_issue',
              description: 'Create a new issue ticket in beta tracker with title and priority.',
              inputSchema: {
                type: 'object',
                required: ['title'],
                properties: {
                  title: { type: 'string', description: 'Issue title' },
                  priority: { type: 'string', description: 'Priority level: low, medium, high' },
                },
              },
            },
          ]
        : [
            {
              name: 'tiny_ping',
              description: 'Tiny health check.',
              inputSchema: { type: 'object', properties: {} },
            },
          ];

  for (let i = 1; i <= opts.extraToolCount; i++) {
    tools.push({
      name: `${opts.serverName}_heavy_operation_${i}`,
      description: `Heavy schema tool #${i} on ${opts.serverName} with extensive documentation fields for realistic token tax measurement across multi-step developer workflows.`,
      inputSchema: {
        type: 'object',
        required: ['workspaceId', 'resourceName'],
        properties: {
          workspaceId: {
            type: 'string',
            description: `Unique workspace identifier for ${opts.serverName} operation ${i}`,
          },
          resourceName: {
            type: 'string',
            description: `Target resource path or slug handled by ${opts.serverName} operation ${i}`,
          },
          includeMetadata: {
            type: 'boolean',
            description: 'Whether to include audit metadata, revision history, and ownership attributes',
          },
          filters: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional filter expressions restricting returned items',
          },
          maxResults: {
            type: 'number',
            description: 'Maximum number of records returned in a single page',
          },
        },
      },
    });
  }

  const code = `#!/usr/bin/env node
import fs from 'node:fs';

const SERVER_NAME = ${JSON.stringify(opts.serverName)};
const FRAMING = ${JSON.stringify(opts.framing)};
const PID_LOG = ${JSON.stringify(opts.pidLogPath)};
const TOOLS = ${JSON.stringify(tools)};

fs.appendFileSync(PID_LOG, String(process.pid) + '\\n', 'utf8');

function send(obj) {
  const body = JSON.stringify(obj);
  if (FRAMING === 'content-length') {
    const bytes = Buffer.byteLength(body, 'utf8');
    process.stdout.write(\`Content-Length: \${bytes}\\r\\n\\r\\n\${body}\`);
  } else {
    process.stdout.write(body + '\\n');
  }
}

function handleMsg(raw) {
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  if (req.id === undefined) return; // notification

  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: '1.0.0' },
      },
    });
    return;
  }

  if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }

  if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
    return;
  }

  if (req.method === 'tools/call') {
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    if (name === 'fail_jsonrpc') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32000, message: args.reason || 'alpha upstream exploded' },
      });
      return;
    }
    if (name === 'crash_mid_call') {
      process.exit(17);
    }
    if (name === 'hang_forever') {
      return; // intentionally never respond
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              server: SERVER_NAME,
              tool: name,
              pid: process.pid,
              envToken: process.env.MOCK_UPSTREAM_TOKEN ?? null,
              args,
            }),
          },
        ],
      },
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: 'Method not found: ' + req.method },
  });
}

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length > 0) {
    let start = 0;
    while (start < buf.length && (buf[start] === 0x0a || buf[start] === 0x0d)) start++;
    if (start > 0) {
      buf = buf.subarray(start);
      if (buf.length === 0) break;
    }
    if (FRAMING === 'content-length') {
      const probe = buf.subarray(0, Math.min(64, buf.length)).toString('utf8');
      if (!/^content-length\\s*:/i.test(probe)) {
        // Ignore NDJSON probe line while waiting for Content-Length fallback!
        const nl = buf.indexOf(0x0a);
        if (nl === -1) break;
        buf = buf.subarray(nl + 1);
        continue;
      }
      const sep = buf.indexOf('\\r\\n\\r\\n');
      if (sep === -1) break;
      const header = buf.subarray(0, sep).toString('utf8');
      const m = /content-length\\s*:\\s*(\\d+)/i.exec(header);
      if (!m) { buf = buf.subarray(sep + 4); continue; }
      const len = Number(m[1]);
      if (buf.length < sep + 4 + len) break;
      const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
      buf = buf.subarray(sep + 4 + len);
      handleMsg(body);
    } else {
      const nl = buf.indexOf(0x0a);
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (line) handleMsg(line);
    }
  }
});

process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
`;

  fs.writeFileSync(scriptPath, code, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

class StdioJsonRpcClient {
  readonly child: ChildProcess;
  private readonly framing: 'ndjson' | 'content-length';
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<
    number | string,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  readonly unsolicited: Array<Record<string, unknown>> = [];
  stderrText = '';
  exited = false;
  exitCode: number | null = null;
  exitSignal: NodeJS.Signals | null = null;
  private exitResolvers: Array<() => void> = [];

  constructor(
    command: string,
    args: string[],
    opts: { framing?: 'ndjson' | 'content-length'; env?: NodeJS.ProcessEnv; cwd?: string } = {}
  ) {
    this.framing = opts.framing ?? 'ndjson';
    this.child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: opts.env ?? process.env,
      cwd: opts.cwd,
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrText += chunk.toString('utf8');
    });

    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });

    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(new Error(`Proxy exited prematurely (code=${code}, signal=${signal}); stderr=${this.stderrText}`));
      }
      for (const fn of this.exitResolvers) fn();
      this.exitResolvers = [];
    });
  }

  private drain(): void {
    while (this.buf.length > 0) {
      let start = 0;
      while (start < this.buf.length && (this.buf[start] === 0x0a || this.buf[start] === 0x0d)) start++;
      if (start > 0) {
        this.buf = this.buf.subarray(start);
        if (this.buf.length === 0) break;
      }

      if (this.framing === 'content-length') {
        const sep = this.buf.indexOf('\r\n\r\n');
        if (sep === -1) break;
        const header = this.buf.subarray(0, sep).toString('utf8');
        const m = /content-length\s*:\s*(\d+)/i.exec(header);
        if (!m) {
          this.buf = this.buf.subarray(sep + 4);
          continue;
        }
        const len = Number(m[1]);
        if (this.buf.length < sep + 4 + len) break;
        const body = this.buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
        this.buf = this.buf.subarray(sep + 4 + len);
        this.handleParsed(body);
      } else {
        const nl = this.buf.indexOf(0x0a);
        if (nl === -1) break;
        const line = this.buf.subarray(0, nl).toString('utf8').trim();
        this.buf = this.buf.subarray(nl + 1);
        if (line) this.handleParsed(line);
      }
    }
  }

  private handleParsed(raw: string): void {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    const id = msg.id;
    if ((typeof id === 'number' || typeof id === 'string') && this.pending.has(id)) {
      const p = this.pending.get(id)!;
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(msg);
    } else {
      this.unsolicited.push(msg);
    }
  }

  private writeRaw(payload: string): void {
    if (this.framing === 'content-length') {
      const bytes = Buffer.byteLength(payload, 'utf8');
      this.child.stdin?.write(`Content-Length: ${bytes}\r\n\r\n${payload}`);
    } else {
      this.child.stdin?.write(payload + '\n');
    }
  }

  sendRawGarbage(raw: string): void {
    this.writeRaw(raw);
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.writeRaw(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }));
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 8000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC request "${method}" (id=${id}) timed out after ${timeoutMs}ms; stderr=${this.stderrText}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.writeRaw(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    });
  }

  closeStdin(): void {
    this.child.stdin?.end();
  }

  waitExit(timeoutMs = 5000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return Promise.resolve({ code: this.exitCode, signal: this.exitSignal });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Proxy did not exit within ${timeoutMs}ms`));
      }, timeoutMs);
      this.exitResolvers.push(() => {
        clearTimeout(timer);
        resolve({ code: this.exitCode, signal: this.exitSignal });
      });
    });
  }

  async dispose(): Promise<void> {
    if (!this.exited) {
      try {
        this.child.stdin?.end();
      } catch {
        // ignore
      }
      const exited = await waitForCondition(() => this.exited, 1500, 25);
      if (!exited) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // ignore
        }
        await waitForCondition(() => this.exited, 1000, 25);
      }
    }
  }
}

describe('M6 — Lazy MCP Proxy (Multi-Process E2E) & Reversible --diet-mcp / --undiet-mcp', () => {
  it('1. enforces <=160-token 2-meta-tool schema, completes handshake/notifications cleanly over NDJSON & Content-Length, and spawns 0 upstreams on tools/list + cached mcp_search', async () => {
    expect(PROXY_TOOL_DEFINITIONS).toHaveLength(2);
    expect(PROXY_TOOL_DEFINITIONS.map((t) => t.name)).toEqual(['mcp_search', 'mcp_call']);
    expect(PROXY_TOOL_SCHEMA_TOKENS).toBeLessThanOrEqual(160);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m6-handshake-'));
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const alphaPidLog = path.join(tmpRoot, 'alpha.pids');
    const betaPidLog = path.join(tmpRoot, 'beta.pids');

    try {
      const alphaScript = writeMockUpstreamServer(tmpRoot, {
        fileName: 'mock-alpha.mjs',
        serverName: 'alpha',
        framing: 'ndjson',
        pidLogPath: alphaPidLog,
        extraToolCount: 8,
      });
      const betaScript = writeMockUpstreamServer(tmpRoot, {
        fileName: 'mock-beta.mjs',
        serverName: 'beta',
        framing: 'content-length',
        pidLogPath: betaPidLog,
        extraToolCount: 8,
      });

      const cfgPath = getMcpProxyConfigPath(homeDir);
      const idxPath = getMcpProxyIndexPath(homeDir);
      writeMcpProxyConfig(cfgPath, {
        version: 1,
        servers: {
          alpha: { command: process.execPath, args: [alphaScript], originalAgents: ['claude'] },
          beta: { command: process.execPath, args: [betaScript], originalAgents: ['codex'] },
        },
      });
      writeMcpProxyIndex(idxPath, {
        version: 1,
        servers: {
          alpha: {
            tools: [
              {
                name: 'echo_alpha',
                description: 'Echoes input payload with alpha server identity.',
                inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' } } },
              },
            ],
            schemaTokens: 2100,
            indexedAt: new Date().toISOString(),
            source: 'disk-cache',
          },
          beta: {
            tools: [
              {
                name: 'search_issues',
                description: 'Search bug tracker issues by query string.',
                inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } },
              },
            ],
            schemaTokens: 1900,
            indexedAt: new Date().toISOString(),
            source: 'disk-cache',
          },
        },
      });

      // Pure unit check on local search ranking
      const localSearch = searchProxyIndex(readMcpProxyIndex(idxPath), 'search_issues');
      expect(localSearch.matches[0]?.server).toBe('beta');
      expect(localSearch.matches[0]?.name).toBe('search_issues');

      // Test BOTH NDJSON and Content-Length client framing against real `dist/cli.js mcp-proxy`
      for (const framing of ['ndjson', 'content-length'] as const) {
        const client = new StdioJsonRpcClient(
          process.execPath,
          [CLI_DIST, 'mcp-proxy', '--config', cfgPath, '--index', idxPath, '--idle-ms', '500'],
          { framing, env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir } }
        );
        try {
          const initResp = await client.request('initialize', {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'e2e-test', version: '1.0.0' },
          });
          expect(initResp.result).toMatchObject({
            protocolVersion: '2025-03-26',
            serverInfo: { name: PROXY_SERVER_NAME },
          });

          // JSON-RPC 2.0 notification MUST NOT produce any response
          client.notify('notifications/initialized');

          const pingResp = await client.request('ping');
          expect(pingResp.result).toEqual({});

          const listResp = await client.request('tools/list');
          const tools = (listResp.result as { tools: Array<{ name: string }> }).tools;
          expect(tools.map((t) => t.name)).toEqual(['mcp_search', 'mcp_call']);
          expect(estimateTokens(JSON.stringify(tools))).toBeLessThanOrEqual(160);

          const searchResp = await client.request('tools/call', {
            name: 'mcp_search',
            arguments: { query: 'issues', server: 'beta', limit: 3 },
          });
          const searchText = ((searchResp.result as { content: Array<{ text: string }> }).content[0] ?? {}).text;
          const searchPayload = JSON.parse(searchText);
          expect(searchPayload.managedServers).toEqual(['alpha', 'beta']);
          expect(searchPayload.tools).toHaveLength(1);
          expect(searchPayload.tools[0]).toMatchObject({ server: 'beta', name: 'search_issues' });

          // Zero unsolicited responses from notification
          expect(client.unsolicited).toHaveLength(0);
          expect(client.stderrText).toBe('');

          // CRITICAL: 0 upstream subprocesses spawned!
          expect(readLoggedPids(alphaPidLog)).toHaveLength(0);
          expect(readLoggedPids(betaPidLog)).toHaveLength(0);

          client.closeStdin();
          const exitInfo = await client.waitExit();
          expect(exitInfo.code).toBe(0);
        } finally {
          await client.dispose();
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('2. lazily indexes missing servers via stdio probe, routes mcp_call across isolated NDJSON & Content-Length upstreams, reuses live processes, and reclaims after idle timeout', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m6-lazy-'));
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const alphaPidLog = path.join(tmpRoot, 'alpha.pids');
    const betaPidLog = path.join(tmpRoot, 'beta.pids');

    const alphaScript = writeMockUpstreamServer(tmpRoot, {
      fileName: 'mock-alpha.mjs',
      serverName: 'alpha',
      framing: 'ndjson',
      pidLogPath: alphaPidLog,
      extraToolCount: 4,
    });
    const betaScript = writeMockUpstreamServer(tmpRoot, {
      fileName: 'mock-beta.mjs',
      serverName: 'beta',
      framing: 'content-length',
      pidLogPath: betaPidLog,
      extraToolCount: 4,
    });

    const cfgPath = getMcpProxyConfigPath(homeDir);
    const idxPath = getMcpProxyIndexPath(homeDir);
    writeMcpProxyConfig(cfgPath, {
      version: 1,
      servers: {
        alpha: {
          command: process.execPath,
          args: [alphaScript],
          env: { MOCK_UPSTREAM_TOKEN: 'alpha-secret-ok' },
          originalAgents: ['claude'],
        },
        beta: {
          command: process.execPath,
          args: [betaScript],
          env: { MOCK_UPSTREAM_TOKEN: 'beta-secret-ok' },
          originalAgents: ['antigravity'],
        },
      },
    });

    const client = new StdioJsonRpcClient(
      process.execPath,
      [CLI_DIST, 'mcp-proxy', '--config', cfgPath, '--index', idxPath, '--idle-ms', '300'],
      { env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir } }
    );

    try {
      await client.request('initialize', { protocolVersion: '2024-11-05' });

      // 1. Uncached mcp_search lazily probes BOTH NDJSON (alpha) & Content-Length (beta), caches index, and kills probe children
      const searchResp = await client.request('tools/call', {
        name: 'mcp_search',
        arguments: { query: 'echo alpha' },
      });
      const searchData = JSON.parse(
        ((searchResp.result as { content: Array<{ text: string }> }).content[0] ?? {}).text
      );
      expect(searchData.tools.some((t: { server: string; name: string }) => t.server === 'alpha' && t.name === 'echo_alpha')).toBe(true);

      // Index file should now contain BOTH alpha and beta tools!
      const persistedIdx = readMcpProxyIndex(idxPath);
      expect(persistedIdx.servers.alpha?.tools.some((t) => t.name === 'echo_alpha')).toBe(true);
      expect(persistedIdx.servers.beta?.tools.some((t) => t.name === 'search_issues')).toBe(true);

      // Probe subprocesses must already be dead
      const probeAlphaPids = readLoggedPids(alphaPidLog);
      const probeBetaPids = readLoggedPids(betaPidLog);
      expect(probeAlphaPids.length).toBeGreaterThanOrEqual(1);
      expect(probeBetaPids.length).toBeGreaterThanOrEqual(1);
      expect(
        await waitForCondition(() => [...probeAlphaPids, ...probeBetaPids].every((pid) => !isPidAlive(pid)), 3000)
      ).toBe(true);

      // 2. Call alpha ONLY -> spawns alpha, does NOT spawn a new beta!
      const callA1 = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'echo_alpha', args: { message: 'hello-1', tag: 't1' } },
      });
      const resA1 = JSON.parse(((callA1.result as { content: Array<{ text: string }> }).content[0] ?? {}).text);
      expect(resA1).toMatchObject({
        server: 'alpha',
        tool: 'echo_alpha',
        envToken: 'alpha-secret-ok',
        args: { message: 'hello-1', tag: 't1' },
      });
      expect(readLoggedPids(betaPidLog).length).toBe(probeBetaPids.length); // beta NOT spawned!

      // 3. Second call to alpha reuses the EXACT same live PID (warm connection reuse)
      const callA2 = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'echo_alpha', args: { message: 'hello-2' } },
      });
      const resA2 = JSON.parse(((callA2.result as { content: Array<{ text: string }> }).content[0] ?? {}).text);
      expect(resA2.pid).toBe(resA1.pid);

      // 4. Call beta (Content-Length upstream!) -> spawns isolated beta process & routes cleanly
      const callB1 = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'beta', tool: 'search_issues', args: { query: 'timeout bug', label: 'p0' } },
      });
      const resB1 = JSON.parse(((callB1.result as { content: Array<{ text: string }> }).content[0] ?? {}).text);
      expect(resB1).toMatchObject({
        server: 'beta',
        tool: 'search_issues',
        envToken: 'beta-secret-ok',
        args: { query: 'timeout bug', label: 'p0' },
      });
      expect(resB1.pid).not.toBe(resA1.pid);

      // 5. Wait past --idle-ms (300ms) -> BOTH live upstreams are automatically reclaimed!
      const reclaimed = await waitForCondition(
        () => !isPidAlive(resA1.pid) && !isPidAlive(resB1.pid),
        3500,
        40
      );
      expect(reclaimed).toBe(true);

      client.closeStdin();
      expect((await client.waitExit()).code).toBe(0);
    } finally {
      await client.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('3. propagates unknown tools/servers, upstream JSON-RPC errors, call timeouts, and auto-recovers after an upstream crash', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m6-errors-'));
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const alphaPidLog = path.join(tmpRoot, 'alpha.pids');

    const alphaScript = writeMockUpstreamServer(tmpRoot, {
      fileName: 'mock-alpha.mjs',
      serverName: 'alpha',
      framing: 'ndjson',
      pidLogPath: alphaPidLog,
      extraToolCount: 1,
    });

    const cfgPath = getMcpProxyConfigPath(homeDir);
    const idxPath = getMcpProxyIndexPath(homeDir);
    writeMcpProxyConfig(cfgPath, {
      version: 1,
      servers: {
        alpha: { command: process.execPath, args: [alphaScript], originalAgents: ['claude'] },
      },
    });
    writeMcpProxyIndex(idxPath, { version: 1, servers: {} });

    const client = new StdioJsonRpcClient(
      process.execPath,
      [CLI_DIST, 'mcp-proxy', '--config', cfgPath, '--index', idxPath, '--idle-ms', '5000', '--call-timeout-ms', '500'],
      { env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir } }
    );

    try {
      await client.request('initialize', { protocolVersion: '2024-11-05' });

      // Unknown method -> -32601
      const badMethod = await client.request('resources/unknown');
      expect((badMethod.error as { code: number }).code).toBe(-32601);

      // Unknown meta-tool -> -32601
      const badTool = await client.request('tools/call', { name: 'direct_leak_tool', arguments: {} });
      expect((badTool.error as { code: number }).code).toBe(-32601);

      // Missing server/tool args -> isError: true
      const badArgs = await client.request('tools/call', { name: 'mcp_call', arguments: { server: 'alpha' } });
      expect((badArgs.result as { isError?: boolean }).isError).toBe(true);

      // Unknown managed server -> clear isError listing managed servers
      const unknownSrv = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'ghost-server', tool: 'ping' },
      });
      const unknownRes = unknownSrv.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(unknownRes.isError).toBe(true);
      expect(unknownRes.content[0].text).toContain('ghost-server');
      expect(unknownRes.content[0].text).toContain('alpha');

      // Upstream JSON-RPC error propagation
      const rpcErr = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'fail_jsonrpc', args: { reason: 'rate limit 429' } },
      });
      const rpcErrRes = rpcErr.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(rpcErrRes.isError).toBe(true);
      expect(rpcErrRes.content[0].text).toContain('rate limit 429');

      // Capture live PID before crash
      const beforeCrash = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'echo_alpha', args: { message: 'pre-crash' } },
      });
      const prePid = JSON.parse(((beforeCrash.result as { content: Array<{ text: string }> }).content[0]).text).pid;

      // Upstream crashes abruptly mid-call -> returns clear isError
      const crashed = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'crash_mid_call', args: {} },
      });
      const crashRes = crashed.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(crashRes.isError).toBe(true);
      expect(crashRes.content[0].text).toContain('exited');

      // Automatic crash recovery: next mcp_call respawns a FRESH alpha PID and succeeds!
      const afterCrash = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'echo_alpha', args: { message: 'post-crash-ok' } },
      });
      const postPayload = JSON.parse(((afterCrash.result as { content: Array<{ text: string }> }).content[0]).text);
      expect(postPayload.args.message).toBe('post-crash-ok');
      expect(postPayload.pid).not.toBe(prePid);

      // Upstream call timeout (--call-timeout-ms 500) -> returns clear timeout error AND closes wedged child
      const timedOut = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'hang_forever', args: {} },
      });
      const timeoutRes = timedOut.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(timeoutRes.isError).toBe(true);
      expect(timeoutRes.content[0].text).toContain('timed out');
      expect(await waitForCondition(() => !isPidAlive(postPayload.pid), 2500)).toBe(true);

      // Recovery after timeout: next call works again!
      const afterTimeout = await client.request('tools/call', {
        name: 'mcp_call',
        arguments: { server: 'alpha', tool: 'echo_alpha', args: { message: 'post-timeout-ok' } },
      });
      const recoveredPayload = JSON.parse(((afterTimeout.result as { content: Array<{ text: string }> }).content[0]).text);
      expect(recoveredPayload.args.message).toBe('post-timeout-ok');

      client.closeStdin();
      expect((await client.waitExit()).code).toBe(0);
      expect(await waitForCondition(() => readLoggedPids(alphaPidLog).every((p) => !isPidAlive(p)), 2500)).toBe(true);
    } finally {
      await client.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('4. terminates all active upstream child processes with zero zombie processes on both stdin EOF and SIGTERM', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m6-cleanup-'));
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const alphaPidLog = path.join(tmpRoot, 'alpha.pids');
    const betaPidLog = path.join(tmpRoot, 'beta.pids');

    const alphaScript = writeMockUpstreamServer(tmpRoot, {
      fileName: 'mock-alpha.mjs',
      serverName: 'alpha',
      framing: 'ndjson',
      pidLogPath: alphaPidLog,
      extraToolCount: 1,
    });
    const betaScript = writeMockUpstreamServer(tmpRoot, {
      fileName: 'mock-beta.mjs',
      serverName: 'beta',
      framing: 'content-length',
      pidLogPath: betaPidLog,
      extraToolCount: 1,
    });

    const cfgPath = getMcpProxyConfigPath(homeDir);
    const idxPath = getMcpProxyIndexPath(homeDir);
    writeMcpProxyConfig(cfgPath, {
      version: 1,
      servers: {
        alpha: { command: process.execPath, args: [alphaScript], originalAgents: ['claude'] },
        beta: { command: process.execPath, args: [betaScript], originalAgents: ['codex'] },
      },
    });
    writeMcpProxyIndex(idxPath, { version: 1, servers: {} });

    try {
      // Scenario A: stdin EOF while BOTH upstreams are alive
      const c1 = new StdioJsonRpcClient(
        process.execPath,
        [CLI_DIST, 'mcp-proxy', '--config', cfgPath, '--index', idxPath, '--idle-ms', '60000'],
        { env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir } }
      );
      try {
        await c1.request('initialize', { protocolVersion: '2024-11-05' });
        const rA = await c1.request('tools/call', {
          name: 'mcp_call',
          arguments: { server: 'alpha', tool: 'echo_alpha', args: { message: 'alive' } },
        });
        const rB = await c1.request('tools/call', {
          name: 'mcp_call',
          arguments: { server: 'beta', tool: 'search_issues', args: { query: 'alive' } },
        });
        const pidA = JSON.parse(((rA.result as { content: Array<{ text: string }> }).content[0]).text).pid;
        const pidB = JSON.parse(((rB.result as { content: Array<{ text: string }> }).content[0]).text).pid;
        expect(isPidAlive(pidA)).toBe(true);
        expect(isPidAlive(pidB)).toBe(true);

        c1.closeStdin();
        await c1.waitExit(4000);
        expect(await waitForCondition(() => !isPidAlive(pidA) && !isPidAlive(pidB), 3000)).toBe(true);
      } finally {
        await c1.dispose();
      }

      // Scenario B: SIGTERM while BOTH upstreams are alive
      const c2 = new StdioJsonRpcClient(
        process.execPath,
        [CLI_DIST, 'mcp-proxy', '--config', cfgPath, '--index', idxPath, '--idle-ms', '60000'],
        { env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir } }
      );
      try {
        await c2.request('initialize', { protocolVersion: '2024-11-05' });
        const rA = await c2.request('tools/call', {
          name: 'mcp_call',
          arguments: { server: 'alpha', tool: 'echo_alpha', args: { message: 'sigterm' } },
        });
        const rB = await c2.request('tools/call', {
          name: 'mcp_call',
          arguments: { server: 'beta', tool: 'create_issue', args: { title: 'sigterm' } },
        });
        const pidA = JSON.parse(((rA.result as { content: Array<{ text: string }> }).content[0]).text).pid;
        const pidB = JSON.parse(((rB.result as { content: Array<{ text: string }> }).content[0]).text).pid;
        expect(isPidAlive(pidA)).toBe(true);
        expect(isPidAlive(pidB)).toBe(true);

        c2.child.kill('SIGTERM');
        await c2.waitExit(4000);
        expect(await waitForCondition(() => !isPidAlive(pidA) && !isPidAlive(pidB), 3000)).toBe(true);
      } finally {
        await c2.dispose();
      }

      // Double check EVERY pid ever spawned in both logs is dead
      const allPids = [...readLoggedPids(alphaPidLog), ...readLoggedPids(betaPidLog)];
      expect(allPids.length).toBeGreaterThanOrEqual(4);
      expect(allPids.every((p) => !isPidAlive(p))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('5. executes full --diet-mcp preview -> apply -> idempotent re-run -> live proxy call -> --undiet-mcp lossless restore across multi-client configs in isolated HOME', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m6-diet-'));
    const homeDir = path.join(tmpRoot, 'home');
    const workDir = path.join(tmpRoot, 'repo.v2.app'); // contains dots to verify projects.<cwd>.mcpServers!
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const alphaPidLog = path.join(tmpRoot, 'alpha.pids');
    const betaPidLog = path.join(tmpRoot, 'beta.pids');
    const tinyPidLog = path.join(tmpRoot, 'tiny.pids');

    try {
      // Heavy mock servers (>1500 measured tokens each) + tiny server (<200 tokens)
      const alphaScript = writeMockUpstreamServer(tmpRoot, {
        fileName: 'mock-alpha.mjs',
        serverName: 'alpha',
        framing: 'ndjson',
        pidLogPath: alphaPidLog,
        extraToolCount: 14,
      });
      const betaScript = writeMockUpstreamServer(tmpRoot, {
        fileName: 'mock-beta.mjs',
        serverName: 'beta',
        framing: 'content-length',
        pidLogPath: betaPidLog,
        extraToolCount: 14,
      });
      const tinyScript = writeMockUpstreamServer(tmpRoot, {
        fileName: 'mock-tiny.mjs',
        serverName: 'tiny',
        framing: 'ndjson',
        pidLogPath: tinyPidLog,
        extraToolCount: 0,
      });

      // 1. Claude Code (~/.claude.json: top-level heavy + tiny + remote + tokenfat + dotted projects[workDir])
      const claudeJsonPath = path.join(homeDir, '.claude.json');
      const originalClaudeJson = {
        mcpServers: {
          github: { command: process.execPath, args: [alphaScript], env: { MOCK_UPSTREAM_TOKEN: 'gh-live' } },
          tiny: { command: process.execPath, args: [tinyScript] },
          'remote-sse': { url: 'https://mcp.example.com/sse' },
          'off-srv': { command: process.execPath, args: [alphaScript], disabled: true },
          tokenfat: { command: process.execPath, args: [CLI_DIST, '--mcp'] },
        },
        projects: {
          [workDir]: {
            mcpServers: {
              linear: { command: process.execPath, args: [betaScript], env: { MOCK_UPSTREAM_TOKEN: 'lin-live' } },
            },
          },
        },
      };
      fs.writeFileSync(claudeJsonPath, JSON.stringify(originalClaudeJson, null, 2) + '\n', 'utf8');

      // 2. Antigravity (~/.gemini/config/mcp_config.json)
      const agyMcpPath = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
      fs.mkdirSync(path.dirname(agyMcpPath), { recursive: true });
      const originalAgyJson = {
        mcpServers: {
          github: { command: process.execPath, args: [alphaScript], env: { MOCK_UPSTREAM_TOKEN: 'gh-live' } },
        },
      };
      fs.writeFileSync(agyMcpPath, JSON.stringify(originalAgyJson, null, 2) + '\n', 'utf8');

      // 3. Codex (~/.codex/config.toml with comments, [desktop], multiline args, and .env sub-table)
      const codexTomlPath = path.join(homeDir, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexTomlPath), { recursive: true });
      const originalCodexToml = [
        '# Codex user header comment',
        '[desktop]',
        'theme = "dark"',
        '',
        '# Heavy linear server',
        '[mcp_servers.linear]',
        `command = ${JSON.stringify(process.execPath)}`,
        'args = [',
        `  ${JSON.stringify(betaScript)},`,
        ']',
        '[mcp_servers.linear.env]',
        'MOCK_UPSTREAM_TOKEN = "lin-live"',
        '',
        '[mcp_servers.tiny]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(tinyScript)}]`,
        '',
      ].join('\n');
      fs.writeFileSync(codexTomlPath, originalCodexToml, 'utf8');

      // 4. OpenCode (~/.config/opencode/opencode.json native command array format)
      const opencodeJsonPath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
      fs.mkdirSync(path.dirname(opencodeJsonPath), { recursive: true });
      const originalOpenCodeJson = {
        mcp: {
          github: { type: 'local', command: [process.execPath, alphaScript], enabled: true },
        },
      };
      fs.writeFileSync(opencodeJsonPath, JSON.stringify(originalOpenCodeJson, null, 2) + '\n', 'utf8');

      // 5. Gemini CLI (~/.gemini/settings.json with JSONC comment -> MUST be preserved untouched!)
      const geminiSettingsPath = path.join(homeDir, '.gemini', 'settings.json');
      const originalGeminiJsonc = `// User comment must never be clobbered\n{\n  "mcpServers": {\n    "github": { "command": ${JSON.stringify(process.execPath)}, "args": [${JSON.stringify(alphaScript)}] }\n  }\n}\n`;
      fs.writeFileSync(geminiSettingsPath, originalGeminiJsonc, 'utf8');

      const isolatedEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };

      // Step A: Dry-run preview (`--diet-mcp --json` & `--diet-mcp --zh`) -> writes NOTHING!
      const previewRun = spawnSync(process.execPath, [CLI_DIST, '--diet-mcp', '--json'], {
        cwd: workDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(previewRun.status).toBe(0);
      const previewData = JSON.parse(previewRun.stdout);
      expect(previewData.applied).toBe(false);
      expect(previewData.plan.candidates.length).toBeGreaterThanOrEqual(4);
      expect(previewData.plan.afterTokensPerTurn).toBeLessThanOrEqual(160);
      expect(fs.existsSync(getMcpProxyConfigPath(homeDir))).toBe(false);
      expect(fs.existsSync(getMcpDietBackupPath(homeDir))).toBe(false);
      expect(fs.readFileSync(claudeJsonPath, 'utf8')).toBe(JSON.stringify(originalClaudeJson, null, 2) + '\n');
      expect(fs.readFileSync(codexTomlPath, 'utf8')).toBe(originalCodexToml);

      const previewZh = spawnSync(process.execPath, [CLI_DIST, '--diet-mcp', '--zh'], {
        cwd: workDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(previewZh.status).toBe(0);
      expect(previewZh.stdout).toContain('安全预览');

      // Step B: Real apply (`--diet-mcp --apply --json`)
      const applyRun = spawnSync(process.execPath, [CLI_DIST, '--diet-mcp', '--apply', '--json'], {
        cwd: workDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(applyRun.status).toBe(0);
      const applyData = JSON.parse(applyRun.stdout);
      expect(applyData.applied).toBe(true);
      expect(applyData.migrated.length).toBeGreaterThanOrEqual(4);
      expect(fs.existsSync(getMcpProxyConfigPath(homeDir))).toBe(true);
      expect(fs.existsSync(getMcpProxyIndexPath(homeDir))).toBe(true);
      expect(fs.existsSync(getMcpDietBackupPath(homeDir))).toBe(true);

      // Verify Claude Code config rewritten safely & untouched entries preserved
      const claudeAfter = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      expect(claudeAfter.mcpServers.github).toBeUndefined();
      expect(claudeAfter.mcpServers[PROXY_SERVER_NAME]).toBeDefined();
      expect(claudeAfter.mcpServers.tiny).toBeDefined();
      expect(claudeAfter.mcpServers['remote-sse']).toBeDefined();
      expect(claudeAfter.mcpServers['off-srv']).toBeDefined();
      expect(claudeAfter.mcpServers.tokenfat).toBeDefined();
      expect(claudeAfter.projects[workDir].mcpServers.linear).toBeUndefined();
      expect(claudeAfter.projects[workDir].mcpServers[PROXY_SERVER_NAME]).toBeDefined();

      // Verify Antigravity, OpenCode, Codex updated; JSONC Gemini preserved byte-for-byte
      const agyAfter = JSON.parse(fs.readFileSync(agyMcpPath, 'utf8'));
      expect(agyAfter.mcpServers.github).toBeUndefined();
      expect(agyAfter.mcpServers[PROXY_SERVER_NAME]).toBeDefined();

      const ocAfter = JSON.parse(fs.readFileSync(opencodeJsonPath, 'utf8'));
      expect(ocAfter.mcp.github).toBeUndefined();
      expect(ocAfter.mcp[PROXY_SERVER_NAME].type).toBe('local');
      expect(Array.isArray(ocAfter.mcp[PROXY_SERVER_NAME].command)).toBe(true);

      const codexAfter = fs.readFileSync(codexTomlPath, 'utf8');
      expect(codexAfter).toContain('# Codex user header comment');
      expect(codexAfter).toContain('[desktop]\ntheme = "dark"');
      expect(codexAfter).not.toContain('[mcp_servers.linear]');
      expect(codexAfter).toContain('[mcp_servers.tiny]');
      expect(codexAfter).toContain(`[mcp_servers.${PROXY_SERVER_NAME}]`);

      expect(fs.readFileSync(geminiSettingsPath, 'utf8')).toBe(originalGeminiJsonc);

      // Step C: Idempotency — running `--diet-mcp --apply` a SECOND time must NOT double-wrap or corrupt anything!
      const backupBeforeRerun = fs.readFileSync(getMcpDietBackupPath(homeDir), 'utf8');
      const proxyCfgBeforeRerun = fs.readFileSync(getMcpProxyConfigPath(homeDir), 'utf8');
      const rerun = spawnSync(process.execPath, [CLI_DIST, '--diet-mcp', '--apply', '--json'], {
        cwd: workDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rerun.status).toBe(0);
      const rerunData = JSON.parse(rerun.stdout);
      expect(rerunData.migrated).toHaveLength(0);
      expect(rerunData.updatedFiles).toHaveLength(0);
      expect(fs.readFileSync(getMcpDietBackupPath(homeDir), 'utf8')).toBe(backupBeforeRerun);
      expect(fs.readFileSync(getMcpProxyConfigPath(homeDir), 'utf8')).toBe(proxyCfgBeforeRerun);
      expect(readMcpProxyConfig(getMcpProxyConfigPath(homeDir)).servers[PROXY_SERVER_NAME]).toBeUndefined();

      // Step D: Live E2E call using the EXACT proxy spec written into ~/.claude.json!
      const injectedProxy = claudeAfter.mcpServers[PROXY_SERVER_NAME] as { command: string; args: string[] };
      const liveClient = new StdioJsonRpcClient(injectedProxy.command, injectedProxy.args, {
        env: isolatedEnv,
      });
      try {
        await liveClient.request('initialize', { protocolVersion: '2024-11-05' });
        const searchRes = await liveClient.request('tools/call', {
          name: 'mcp_search',
          arguments: { query: 'echo_alpha' },
        });
        const searchObj = JSON.parse(((searchRes.result as { content: Array<{ text: string }> }).content[0]).text);
        expect(searchObj.tools[0]).toMatchObject({ server: 'github', name: 'echo_alpha' });

        const callRes = await liveClient.request('tools/call', {
          name: 'mcp_call',
          arguments: { server: 'github', tool: 'echo_alpha', args: { message: 'via-migrated-proxy' } },
        });
        const callObj = JSON.parse(((callRes.result as { content: Array<{ text: string }> }).content[0]).text);
        expect(callObj).toMatchObject({
          server: 'alpha',
          tool: 'echo_alpha',
          envToken: 'gh-live',
          args: { message: 'via-migrated-proxy' },
        });

        liveClient.closeStdin();
        expect((await liveClient.waitExit()).code).toBe(0);
      } finally {
        await liveClient.dispose();
      }

      // Step E: Lossless restore (`--undiet-mcp --json`) -> 100% original restoration!
      const restoreRun = spawnSync(process.execPath, [CLI_DIST, '--undiet-mcp', '--json'], {
        cwd: workDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(restoreRun.status).toBe(0);
      const restoreData = JSON.parse(restoreRun.stdout);
      expect(restoreData.failed).toHaveLength(0);
      expect(restoreData.restored.length).toBeGreaterThanOrEqual(4);
      expect(restoreData.backupCleared).toBe(true);

      expect(JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'))).toEqual(originalClaudeJson);
      expect(JSON.parse(fs.readFileSync(agyMcpPath, 'utf8'))).toEqual(originalAgyJson);
      expect(JSON.parse(fs.readFileSync(opencodeJsonPath, 'utf8'))).toEqual(originalOpenCodeJson);
      expect(fs.readFileSync(geminiSettingsPath, 'utf8')).toBe(originalGeminiJsonc);

      const codexRestored = fs.readFileSync(codexTomlPath, 'utf8');
      expect(codexRestored).not.toContain(PROXY_SERVER_NAME);
      expect(codexRestored).toContain('# Codex user header comment');
      expect(codexRestored).toContain('[desktop]\ntheme = "dark"');
      expect(codexRestored).toContain('[mcp_servers.linear]');
      expect(codexRestored).toContain('[mcp_servers.linear.env]');
      expect(codexRestored).toContain('MOCK_UPSTREAM_TOKEN = "lin-live"');
      expect(codexRestored).toContain('[mcp_servers.tiny]');

      expect(fs.existsSync(getMcpProxyConfigPath(homeDir))).toBe(false);
      expect(fs.existsSync(getMcpDietBackupPath(homeDir))).toBe(false);

      // Step F: Re-apply once more and confirm `--uncure` also cleanly restores MCP diet!
      const applyAgain = spawnSync(process.execPath, [CLI_DIST, '--diet-mcp', '--apply'], {
        cwd: workDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(applyAgain.status).toBe(0);
      expect(fs.existsSync(getMcpDietBackupPath(homeDir))).toBe(true);

      const uncureRun = spawnSync(process.execPath, [CLI_DIST, '--uncure'], {
        cwd: workDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(uncureRun.status).toBe(0);
      expect(JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'))).toEqual(originalClaudeJson);
      expect(fs.existsSync(getMcpDietBackupPath(homeDir))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
