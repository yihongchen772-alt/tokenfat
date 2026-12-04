import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { VERSION } from '../version.js';
import { getHomeDir } from '../utils/paths.js';
import { estimateTokens } from '../utils/tokens.js';
import { atomicWriteJson } from '../storage/ledger.js';
import {
  DEFAULT_MCP_PROBE_TIMEOUT_MS,
  probeMcpServer,
  type McpToolSchema,
} from '../auditors/mcp-probe.js';

export const PROXY_SERVER_NAME = 'tokenfat-proxy';
export const DEFAULT_PROXY_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_PROXY_INIT_TIMEOUT_MS = 10_000;
export const DEFAULT_PROXY_CALL_TIMEOUT_MS = 60_000;

const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface ProxyUpstreamServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  originalAgents: string[];
}

export interface McpProxyConfigFile {
  version: 1;
  updatedAt?: string;
  servers: Record<string, ProxyUpstreamServerConfig>;
}

export interface IndexedMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface IndexedMcpServerEntry {
  tools: IndexedMcpTool[];
  schemaTokens: number;
  indexedAt: string;
  source?: 'disk-cache' | 'stdio-probe';
}

export interface McpProxyIndexFile {
  version: 1;
  servers: Record<string, IndexedMcpServerEntry>;
}

export interface ProxySearchMatch {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  score: number;
}

export interface McpProxyOptions {
  homeDir?: string;
  configPath?: string;
  indexPath?: string;
  idleTimeoutMs?: number;
  initTimeoutMs?: number;
  callTimeoutMs?: number;
  probeTimeoutMs?: number;
}

/**
 * Strictly 2 tiny meta-tools exposed by `tokenfat mcp-proxy`.
 * Guaranteed <= 160 tokens via `estimateTokens(JSON.stringify(PROXY_TOOL_DEFINITIONS))`.
 */
export const PROXY_TOOL_DEFINITIONS = [
  {
    name: 'mcp_search',
    description: 'Search lazy MCP tools by keyword; returns schemas without starting servers.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        server: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'mcp_call',
    description: 'Invoke a lazy MCP tool by server, tool name, and optional args.',
    inputSchema: {
      type: 'object',
      required: ['server', 'tool'],
      properties: {
        server: { type: 'string' },
        tool: { type: 'string' },
        args: { type: 'object' },
      },
    },
  },
];

export const PROXY_TOOL_SCHEMA_TOKENS = estimateTokens(JSON.stringify(PROXY_TOOL_DEFINITIONS));

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function getMcpProxyConfigPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'mcp-proxy.json');
}

export function getMcpProxyIndexPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'mcp-proxy-index.json');
}

export function readMcpProxyConfig(configPath: string): McpProxyConfigFile {
  if (!fs.existsSync(configPath)) {
    return { version: 1, servers: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (isPlainObject(parsed) && isPlainObject(parsed.servers)) {
      const servers: Record<string, ProxyUpstreamServerConfig> = {};
      for (const [name, raw] of Object.entries(parsed.servers)) {
        if (!isPlainObject(raw) || typeof raw.command !== 'string' || !raw.command.trim()) continue;
        const args = Array.isArray(raw.args)
          ? raw.args.filter((x): x is string => typeof x === 'string')
          : undefined;
        let env: Record<string, string> | undefined;
        if (isPlainObject(raw.env)) {
          const envOut: Record<string, string> = {};
          let count = 0;
          for (const [k, v] of Object.entries(raw.env)) {
            if (typeof v === 'string') {
              envOut[k] = v;
              count++;
            }
          }
          if (count > 0) env = envOut;
        }
        const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : undefined;
        const originalAgents = Array.isArray(raw.originalAgents)
          ? raw.originalAgents.filter((x): x is string => typeof x === 'string')
          : [];
        servers[name] = {
          command: raw.command.trim(),
          ...(args && args.length > 0 ? { args } : {}),
          ...(env ? { env } : {}),
          ...(cwd ? { cwd } : {}),
          originalAgents,
        };
      }
      return {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
        servers,
      };
    }
  } catch {
    // ignore corrupt config
  }
  return { version: 1, servers: {} };
}

export function writeMcpProxyConfig(configPath: string, config: McpProxyConfigFile): void {
  atomicWriteJson(configPath, {
    version: 1,
    updatedAt: config.updatedAt ?? new Date().toISOString(),
    servers: config.servers,
  });
}

export function readMcpProxyIndex(indexPath: string): McpProxyIndexFile {
  if (!fs.existsSync(indexPath)) {
    return { version: 1, servers: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (isPlainObject(parsed) && isPlainObject(parsed.servers)) {
      const servers: Record<string, IndexedMcpServerEntry> = {};
      for (const [name, raw] of Object.entries(parsed.servers)) {
        if (!isPlainObject(raw) || !Array.isArray(raw.tools)) continue;
        const tools: IndexedMcpTool[] = [];
        for (const t of raw.tools) {
          if (!isPlainObject(t) || typeof t.name !== 'string' || !t.name.trim()) continue;
          const schema = isPlainObject(t.inputSchema)
            ? t.inputSchema
            : isPlainObject(t.parameters)
              ? t.parameters
              : { type: 'object', properties: {} };
          tools.push({
            name: t.name.trim(),
            ...(typeof t.description === 'string' ? { description: t.description } : {}),
            inputSchema: schema,
          });
        }
        servers[name] = {
          tools,
          schemaTokens:
            typeof raw.schemaTokens === 'number' && Number.isFinite(raw.schemaTokens)
              ? raw.schemaTokens
              : tools.length === 0
                ? 0
                : estimateTokens(JSON.stringify(tools)),
          indexedAt: typeof raw.indexedAt === 'string' ? raw.indexedAt : new Date(0).toISOString(),
          ...(raw.source === 'disk-cache' || raw.source === 'stdio-probe' ? { source: raw.source } : {}),
        };
      }
      return { version: 1, servers };
    }
  } catch {
    // ignore corrupt index
  }
  return { version: 1, servers: {} };
}

export function writeMcpProxyIndex(indexPath: string, index: McpProxyIndexFile): void {
  atomicWriteJson(indexPath, {
    version: 1,
    servers: index.servers,
  });
}

// ---------------------------------------------------------------------------
// Zero-latency local index relevance search (0ms, 0 subprocesses)
// ---------------------------------------------------------------------------

function tokenizeText(input: string): string[] {
  if (!input) return [];
  // Split camelCase boundaries before lowercasing so `getUserProfile` -> `get user profile`
  const expanded = input.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const rawTokens = expanded
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/i)
    .filter((tok) => tok.length > 0);
  return [...new Set(rawTokens)];
}

function extractSchemaSearchText(schema: Record<string, unknown> | undefined): {
  propNames: string;
  propDescs: string;
} {
  if (!schema || !isPlainObject(schema.properties)) {
    return { propNames: '', propDescs: '' };
  }
  const names: string[] = [];
  const descs: string[] = [];
  for (const [k, v] of Object.entries(schema.properties)) {
    names.push(k);
    if (isPlainObject(v) && typeof v.description === 'string') {
      descs.push(v.description);
    }
  }
  return { propNames: names.join(' '), propDescs: descs.join(' ') };
}

export function searchProxyIndex(
  index: McpProxyIndexFile,
  query: string,
  opts?: { server?: string; limit?: number; allowedServers?: Set<string> }
): { matches: ProxySearchMatch[]; totalMatches: number } {
  const trimmedQuery = query.trim();
  const qLower = trimmedQuery.toLowerCase();
  const limit = Math.max(1, Math.min(20, Math.round(opts?.limit ?? 5)));
  const serverFilter = opts?.server?.trim().toLowerCase() || '';
  const isWildcard = qLower === '' || qLower === '*' || qLower === 'all';
  const queryTerms = isWildcard ? [] : tokenizeText(trimmedQuery);

  const scored: ProxySearchMatch[] = [];

  for (const [serverName, entry] of Object.entries(index.servers)) {
    if (opts?.allowedServers && !opts.allowedServers.has(serverName)) continue;
    const serverLower = serverName.toLowerCase();
    if (serverFilter && serverLower !== serverFilter && !serverLower.includes(serverFilter)) {
      continue;
    }
    const serverTokens = new Set(tokenizeText(serverName));

    for (const tool of entry.tools) {
      const nameLower = tool.name.toLowerCase();
      const desc = tool.description ?? '';
      const descLower = desc.toLowerCase();
      const inputSchema = tool.inputSchema ?? { type: 'object', properties: {} };

      if (isWildcard) {
        scored.push({
          server: serverName,
          name: tool.name,
          description: desc,
          inputSchema,
          score: 1,
        });
        continue;
      }

      const nameTokens = new Set(tokenizeText(tool.name));
      const descTokens = new Set(tokenizeText(desc));
      const { propNames, propDescs } = extractSchemaSearchText(inputSchema);
      const propNamesLower = propNames.toLowerCase();
      const propDescsLower = propDescs.toLowerCase();
      const combinedLower = `${serverLower} ${nameLower} ${descLower} ${propNamesLower} ${propDescsLower}`;

      let score = 0;

      // Exact & qualified name boosts
      if (
        nameLower === qLower ||
        `${serverLower}:${nameLower}` === qLower ||
        `${serverLower}.${nameLower}` === qLower ||
        `${serverLower}__${nameLower}` === qLower
      ) {
        score += 120;
      } else if (nameLower.startsWith(qLower)) {
        score += 55;
      } else if (nameLower.includes(qLower)) {
        score += 36;
      }

      if (descLower.includes(qLower)) {
        score += 16;
      }
      if (serverLower === qLower) {
        score += 24;
      } else if (serverLower.includes(qLower)) {
        score += 12;
      }

      // Per-term relevance scoring
      let matchedTerms = 0;
      for (const term of queryTerms) {
        let termMatched = false;
        if (nameTokens.has(term)) {
          score += 22;
          termMatched = true;
        } else if (nameLower.includes(term)) {
          score += 14;
          termMatched = true;
        }

        if (serverTokens.has(term) || serverLower.includes(term)) {
          score += 10;
          termMatched = true;
        }

        if (descTokens.has(term)) {
          score += 8;
          termMatched = true;
        } else if (descLower.includes(term)) {
          score += 5;
          termMatched = true;
        }

        if (propNamesLower.includes(term)) {
          score += 5;
          termMatched = true;
        } else if (propDescsLower.includes(term)) {
          score += 3;
          termMatched = true;
        }

        if (termMatched || combinedLower.includes(term)) {
          matchedTerms += 1;
        }
      }

      if (queryTerms.length > 1 && matchedTerms === queryTerms.length) {
        score += 28;
      }

      if (score > 0) {
        scored.push({
          server: serverName,
          name: tool.name,
          description: desc,
          inputSchema,
          score,
        });
      }
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.server.localeCompare(b.server) ||
      a.name.localeCompare(b.name)
  );

  return {
    matches: scored.slice(0, limit),
    totalMatches: scored.length,
  };
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 Framing & Process Tree Cleanup Helpers
// ---------------------------------------------------------------------------

function encodeRpcMessage(msg: Record<string, unknown>, framing: 'ndjson' | 'content-length'): string {
  const body = JSON.stringify(msg);
  if (framing === 'content-length') {
    const bytes = Buffer.byteLength(body, 'utf8');
    return `Content-Length: ${bytes}\r\n\r\n${body}`;
  }
  return body + '\n';
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
    } catch {
      // process group may already be gone
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

async function terminateChildCleanly(child: ChildProcess, alreadyExited: () => boolean): Promise<void> {
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }

  if (alreadyExited() || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const waitExit = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (alreadyExited() || child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off('exit', onExit);
        resolve(false);
      }, ms);
      timer.unref();
      child.once('exit', onExit);
    });

  killProcessTree(child, 'SIGTERM');
  const exitedGracefully = await waitExit(120);
  if (!exitedGracefully && !alreadyExited() && child.exitCode === null && child.signalCode === null) {
    killProcessTree(child, 'SIGKILL');
    await waitExit(120);
  }
}

interface PendingRpcCall {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// Lazily-spawned Upstream Stdio MCP Connection with Idle Auto-Reclamation
// ---------------------------------------------------------------------------

class UpstreamMcpConnection {
  readonly serverName: string;
  private readonly config: ProxyUpstreamServerConfig;
  private readonly idleTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly onClosed: () => void;

  private child: ChildProcess | null = null;
  private exited = false;
  private closed = false;
  private initialized = false;
  private framing: 'ndjson' | 'content-length' = 'ndjson';
  private nextReqId = 1_000; // never collides with handshake ids 1 / 101
  private buffer: Buffer = Buffer.alloc(0);
  private pending = new Map<number, PendingRpcCall>();
  private inFlightCount = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readyPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(
    serverName: string,
    config: ProxyUpstreamServerConfig,
    opts: {
      idleTimeoutMs: number;
      initTimeoutMs: number;
      callTimeoutMs: number;
      onClosed: () => void;
    }
  ) {
    this.serverName = serverName;
    this.config = config;
    this.idleTimeoutMs = opts.idleTimeoutMs;
    this.initTimeoutMs = opts.initTimeoutMs;
    this.callTimeoutMs = opts.callTimeoutMs;
    this.onClosed = opts.onClosed;
  }

  isAlive(): boolean {
    return !this.closed && !this.exited && this.child !== null;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || this.exited || this.inFlightCount > 0 || this.idleTimeoutMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private sendRaw(msg: Record<string, unknown>, framing: 'ndjson' | 'content-length'): void {
    if (this.closed || this.exited || !this.child?.stdin || this.child.stdin.destroyed) {
      throw new Error(`Upstream MCP server "${this.serverName}" stdin is not writable`);
    }
    this.child.stdin.write(encodeRpcMessage(msg, framing));
  }

  private failAllPending(reason: string): void {
    const err = new Error(reason);
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  private handleIncomingJson(rawJson: string, receivedFraming: 'ndjson' | 'content-length'): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawJson);
      if (!isPlainObject(parsed)) return;
      msg = parsed;
    } catch {
      return;
    }

    const id = typeof msg.id === 'number' ? msg.id : undefined;
    if (id === undefined) return;

    // Handshake response (1 = NDJSON init, 101 = Content-Length fallback init)
    if (!this.initialized && (id === 1 || id === 101)) {
      this.framing = id === 101 ? 'content-length' : receivedFraming;
      const pendingInit = this.pending.get(1) ?? this.pending.get(101);
      if (pendingInit) {
        this.pending.delete(1);
        this.pending.delete(101);
        clearTimeout(pendingInit.timer);
        pendingInit.resolve(msg);
      }
      return;
    }

    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    clearTimeout(req.timer);
    req.resolve(msg);
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0 && !this.closed) {
      let start = 0;
      while (start < this.buffer.length && (this.buffer[start] === 0x0a || this.buffer[start] === 0x0d)) {
        start++;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
        if (this.buffer.length === 0) break;
      }

      const probeStr = this.buffer.subarray(0, Math.min(64, this.buffer.length)).toString('utf8');
      if (/^\s*(?:content-length|content-type)\s*:/i.test(probeStr)) {
        const crlfEnd = this.buffer.indexOf('\r\n\r\n');
        const lfEnd = crlfEnd === -1 ? this.buffer.indexOf('\n\n') : -1;
        const sepIdx = crlfEnd !== -1 ? crlfEnd : lfEnd;
        const sepLen = crlfEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) break;

        const header = this.buffer.subarray(0, sepIdx).toString('utf8');
        const match = /content-length\s*:\s*(\d+)/i.exec(header);
        if (!match) {
          this.buffer = this.buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const bodyLen = Number(match[1]);
        const totalNeeded = sepIdx + sepLen + bodyLen;
        if (this.buffer.length < totalNeeded) break;

        const body = this.buffer.subarray(sepIdx + sepLen, totalNeeded).toString('utf8');
        this.buffer = this.buffer.subarray(totalNeeded);
        this.handleIncomingJson(body, 'content-length');
      } else {
        const nlIdx = this.buffer.indexOf(0x0a);
        if (nlIdx === -1) break;
        const line = this.buffer.subarray(0, nlIdx).toString('utf8').trim();
        this.buffer = this.buffer.subarray(nlIdx + 1);
        if (line.startsWith('{')) {
          this.handleIncomingJson(line, 'ndjson');
        }
      }
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.initialized && !this.closed && !this.exited) {
      return;
    }
    if (this.readyPromise) {
      return this.readyPromise;
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(this.config.command, this.config.args ?? [], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ...(this.config.env ?? {}) },
          ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (err) {
        this.closed = true;
        this.onClosed();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      this.child = child;
      child.stdin?.on('error', () => {});
      child.stdout?.on('error', () => {});
      child.stderr?.on('error', () => {});
      child.stderr?.resume();

      child.stdout?.on('data', (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.drainBuffer();
      });

      child.on('error', (err) => {
        this.exited = true;
        this.closed = true;
        this.clearIdleTimer();
        this.onClosed();
        this.failAllPending(`Upstream MCP "${this.serverName}" error: ${err.message}`);
      });

      child.on('exit', (code, signal) => {
        this.exited = true;
        this.closed = true;
        this.clearIdleTimer();
        this.onClosed();
        this.failAllPending(
          `Upstream MCP "${this.serverName}" exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
        );
      });

      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

      const initTimer = setTimeout(() => {
        if (fallbackTimer) clearTimeout(fallbackTimer);
        this.pending.delete(1);
        this.pending.delete(101);
        void this.close();
        reject(new Error(`Upstream MCP "${this.serverName}" initialize timed out after ${this.initTimeoutMs}ms`));
      }, this.initTimeoutMs);
      initTimer.unref();

      const onInitResolved = (resp: Record<string, unknown>) => {
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (resp.error) {
          void this.close();
          reject(new Error(`Upstream MCP "${this.serverName}" initialize error: ${JSON.stringify(resp.error)}`));
          return;
        }
        this.initialized = true;
        try {
          this.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' }, this.framing);
          resolve();
        } catch (err) {
          void this.close();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const onInitRejected = (err: Error) => {
        if (fallbackTimer) clearTimeout(fallbackTimer);
        reject(err);
      };

      this.pending.set(1, {
        resolve: onInitResolved,
        reject: onInitRejected,
        timer: initTimer,
      });

      const initParams = {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: PROXY_SERVER_NAME, version: VERSION },
      };

      try {
        this.sendRaw({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }, 'ndjson');
      } catch (err) {
        clearTimeout(initTimer);
        this.pending.delete(1);
        void this.close();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const retryDelay = Math.min(600, Math.max(120, Math.floor(this.initTimeoutMs / 4)));
      fallbackTimer = setTimeout(() => {
        if (!this.initialized && !this.closed && !this.exited) {
          try {
            this.sendRaw({ jsonrpc: '2.0', id: 101, method: 'initialize', params: initParams }, 'content-length');
          } catch {
            // ignore write race
          }
        }
      }, retryDelay);
      fallbackTimer.unref();
    });

    try {
      await this.readyPromise;
    } catch (err) {
      this.readyPromise = null;
      throw err;
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    this.clearIdleTimer();
    this.inFlightCount += 1;

    try {
      await this.ensureReady();
      const id = this.nextReqId++;

      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          if (this.inFlightCount <= 1) {
            void this.close();
          }
          reject(
            new Error(
              `Upstream MCP "${this.serverName}" tool "${toolName}" timed out after ${this.callTimeoutMs}ms`
            )
          );
        }, this.callTimeoutMs);
        timer.unref();

        this.pending.set(id, { resolve, reject, timer });

        try {
          this.sendRaw(
            {
              jsonrpc: '2.0',
              id,
              method: 'tools/call',
              params: {
                name: toolName,
                arguments: args,
              },
            },
            this.framing
          );
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
      if (!this.closed && !this.exited && this.inFlightCount === 0) {
        this.armIdleTimer();
      }
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.clearIdleTimer();
    this.onClosed();
    this.failAllPending(`Upstream MCP "${this.serverName}" closed`);

    const child = this.child;
    if (!child) {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }

    this.closePromise = terminateChildCleanly(child, () => this.exited);
    return this.closePromise;
  }

  forceKillSync(): void {
    this.clearIdleTimer();
    this.closed = true;
    const child = this.child;
    if (child && !this.exited && child.exitCode === null && child.signalCode === null) {
      killProcessTree(child, 'SIGKILL');
    }
  }
}

// ---------------------------------------------------------------------------
// Lazy MCP Aggregator Proxy Controller
// ---------------------------------------------------------------------------

export class LazyMcpProxy {
  readonly homeDir: string;
  readonly configPath: string;
  readonly indexPath: string;
  readonly idleTimeoutMs: number;
  readonly initTimeoutMs: number;
  readonly callTimeoutMs: number;
  readonly probeTimeoutMs: number;

  private readonly upstreams = new Map<string, UpstreamMcpConnection>();
  private readonly probingInFlight = new Map<string, Promise<IndexedMcpServerEntry | null>>();
  private shuttingDown = false;

  constructor(opts?: McpProxyOptions) {
    this.homeDir = getHomeDir(opts?.homeDir);
    this.configPath = opts?.configPath ?? getMcpProxyConfigPath(this.homeDir);
    this.indexPath = opts?.indexPath ?? getMcpProxyIndexPath(this.homeDir);
    this.idleTimeoutMs = Math.max(50, opts?.idleTimeoutMs ?? DEFAULT_PROXY_IDLE_TIMEOUT_MS);
    this.initTimeoutMs = Math.max(200, opts?.initTimeoutMs ?? DEFAULT_PROXY_INIT_TIMEOUT_MS);
    this.callTimeoutMs = Math.max(500, opts?.callTimeoutMs ?? DEFAULT_PROXY_CALL_TIMEOUT_MS);
    this.probeTimeoutMs = Math.max(300, opts?.probeTimeoutMs ?? DEFAULT_MCP_PROBE_TIMEOUT_MS);
  }

  getActiveUpstreamNames(): string[] {
    return [...this.upstreams.keys()];
  }

  private resolveManagedServerName(
    config: McpProxyConfigFile,
    requested: string
  ): string | undefined {
    if (Object.prototype.hasOwnProperty.call(config.servers, requested)) {
      return requested;
    }
    const lower = requested.toLowerCase();
    return Object.keys(config.servers).find((k) => k.toLowerCase() === lower);
  }

  private async ensureServerIndexed(
    serverName: string,
    serverCfg: ProxyUpstreamServerConfig,
    index: McpProxyIndexFile
  ): Promise<boolean> {
    if (Object.prototype.hasOwnProperty.call(index.servers, serverName)) {
      return false;
    }

    let inFlight = this.probingInFlight.get(serverName);
    if (!inFlight) {
      inFlight = (async (): Promise<IndexedMcpServerEntry | null> => {
        const res = await probeMcpServer({
          command: serverCfg.command,
          args: serverCfg.args,
          env: serverCfg.env,
          cwd: serverCfg.cwd,
          timeoutMs: this.probeTimeoutMs,
        });
        if (!res.ok) return null;
        const tools: IndexedMcpTool[] = res.tools.map((t: McpToolSchema) => ({
          name: t.name,
          ...(t.description !== undefined ? { description: t.description } : {}),
          inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
        }));
        return {
          tools,
          schemaTokens: res.estimatedSchemaTokens,
          indexedAt: new Date().toISOString(),
          source: 'stdio-probe',
        };
      })();
      this.probingInFlight.set(serverName, inFlight);
    }

    try {
      const entry = await inFlight;
      if (entry) {
        index.servers[serverName] = entry;
        return true;
      }
      return false;
    } finally {
      this.probingInFlight.delete(serverName);
    }
  }

  private getOrCreateUpstream(
    serverName: string,
    serverCfg: ProxyUpstreamServerConfig
  ): UpstreamMcpConnection {
    const existing = this.upstreams.get(serverName);
    if (existing && existing.isAlive()) {
      return existing;
    }
    const conn = new UpstreamMcpConnection(serverName, serverCfg, {
      idleTimeoutMs: this.idleTimeoutMs,
      initTimeoutMs: this.initTimeoutMs,
      callTimeoutMs: this.callTimeoutMs,
      onClosed: () => {
        if (this.upstreams.get(serverName) === conn) {
          this.upstreams.delete(serverName);
        }
      },
    });
    this.upstreams.set(serverName, conn);
    return conn;
  }

  private async handleSearch(rawArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
    const query = typeof rawArgs.query === 'string' ? rawArgs.query : '';
    const serverFilter =
      typeof rawArgs.server === 'string' && rawArgs.server.trim() ? rawArgs.server.trim() : undefined;
    const limit =
      typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
        ? Math.max(1, Math.min(20, Math.round(rawArgs.limit)))
        : 5;

    const config = readMcpProxyConfig(this.configPath);
    const index = readMcpProxyIndex(this.indexPath);
    const managedNames = Object.keys(config.servers);

    // On-demand lazy indexing ONLY for managed servers missing from the local cache
    const candidateNames = serverFilter
      ? managedNames.filter((n) => n.toLowerCase() === serverFilter.toLowerCase() || n.toLowerCase().includes(serverFilter.toLowerCase()))
      : managedNames;

    let indexDirty = false;
    for (const name of candidateNames) {
      if (!Object.prototype.hasOwnProperty.call(index.servers, name)) {
        const updated = await this.ensureServerIndexed(name, config.servers[name], index);
        if (updated) indexDirty = true;
      }
    }
    if (indexDirty) {
      try {
        writeMcpProxyIndex(this.indexPath, index);
      } catch {
        // non-fatal if index directory is read-only
      }
    }

    const allowedServers = managedNames.length > 0 ? new Set(managedNames) : undefined;
    const { matches, totalMatches } = searchProxyIndex(index, query, {
      server: serverFilter,
      limit,
      allowedServers,
    });

    const payload = {
      query,
      totalMatches,
      managedServers: managedNames,
      tools: matches.map(({ server, name, description, inputSchema }) => ({
        server,
        name,
        description,
        inputSchema,
      })),
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  }

  private async handleCall(rawArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.shuttingDown) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'tokenfat-proxy is shutting down.' }],
      };
    }

    const requestedServer = typeof rawArgs.server === 'string' ? rawArgs.server.trim() : '';
    const toolName = typeof rawArgs.tool === 'string' ? rawArgs.tool.trim() : '';
    const toolArgs = isPlainObject(rawArgs.args) ? rawArgs.args : {};

    if (!requestedServer || !toolName) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'mcp_call requires non-empty "server" and "tool" string arguments.',
          },
        ],
      };
    }

    const config = readMcpProxyConfig(this.configPath);
    const resolvedServer = this.resolveManagedServerName(config, requestedServer);
    if (!resolvedServer) {
      const available = Object.keys(config.servers);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Unknown managed MCP server "${requestedServer}". Managed servers: ${available.length > 0 ? available.join(', ') : '(none)'}`,
          },
        ],
      };
    }

    const conn = this.getOrCreateUpstream(resolvedServer, config.servers[resolvedServer]);
    try {
      const upstreamResp = await conn.callTool(toolName, toolArgs);
      if (upstreamResp.error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Upstream MCP "${resolvedServer}" error: ${JSON.stringify(upstreamResp.error)}`,
            },
          ],
        };
      }
      if (isPlainObject(upstreamResp.result)) {
        return upstreamResp.result;
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(upstreamResp.result ?? null) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `mcp_call failed (${resolvedServer}/${toolName}): ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  }

  async handleRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const { id, method, params } = req;

    // JSON-RPC 2.0 notifications (no `id`) MUST NEVER receive a response
    if (id === undefined) {
      return null;
    }

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: PROXY_SERVER_NAME, version: VERSION },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: PROXY_TOOL_DEFINITIONS },
      };
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name ?? '');
      const rawArgs = isPlainObject(params?.arguments) ? params.arguments : {};

      if (toolName === 'mcp_search') {
        const result = await this.handleSearch(rawArgs);
        return { jsonrpc: '2.0', id, result };
      }
      if (toolName === 'mcp_call') {
        const result = await this.handleCall(rawArgs);
        return { jsonrpc: '2.0', id, result };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const active = [...this.upstreams.values()];
    this.upstreams.clear();
    await Promise.allSettled(active.map((conn) => conn.close()));
  }

  forceKillAllSync(): void {
    this.shuttingDown = true;
    for (const conn of this.upstreams.values()) {
      conn.forceKillSync();
    }
    this.upstreams.clear();
  }
}

/**
 * Starts the zero-resident-subprocess Stdio JSON-RPC 2.0 Lazy MCP Proxy (`tokenfat mcp-proxy`).
 * - Supports BOTH NDJSON and Content-Length framed JSON-RPC 2.0 transports.
 * - Spawns 0 upstream servers on startup, `tools/list`, or cached `mcp_search`.
 * - Lazily spawns upstream servers only on `mcp_call` and reclaims them after idle timeout.
 * - Guarantees zero orphan child processes on stdin EOF, SIGINT, SIGTERM, or process exit.
 */
export function startMcpProxyServer(opts?: McpProxyOptions): {
  proxy: LazyMcpProxy;
  shutdown: (immediate?: boolean) => Promise<void>;
} {
  const proxy = new LazyMcpProxy(opts);
  let buffer: Buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;
  let shutdownPromise: Promise<void> | null = null;
  const inFlight = new Set<Promise<void>>();

  function sendResponse(obj: Record<string, unknown>): void {
    try {
      const body = JSON.stringify(obj);
      if (useContentLengthFraming) {
        const bytes = Buffer.byteLength(body, 'utf8');
        process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${body}`);
      } else {
        process.stdout.write(body + '\n');
      }
    } catch {
      // ignore EPIPE on closing stdout
    }
  }

  function dispatchMessage(rawJson: string): void {
    const task = (async () => {
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(rawJson) as JsonRpcRequest;
      } catch {
        sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const resp = await proxy.handleRequest(req);
      if (resp) sendResponse(resp);
    })().finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  }

  const shutdown = (immediate = false): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (!immediate && inFlight.size > 0) {
        const waitMs = Math.min(10_000, proxy.callTimeoutMs + 1_000);
        const waitCap = new Promise<void>((resolve) => {
          const t = setTimeout(resolve, waitMs);
          t.unref();
        });
        await Promise.race([Promise.allSettled([...inFlight]), waitCap]);
      }
      await proxy.shutdown();
    })();
    return shutdownPromise;
  };

  const shutdownAndExit = (immediate: boolean, exitCode = 0): void => {
    void shutdown(immediate).finally(() => {
      if (immediate || process.stdout.destroyed || process.stdout.writableEnded) {
        process.exit(exitCode);
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        process.exit(exitCode);
      };
      const flushCap = setTimeout(finish, 250);
      flushCap.unref();
      try {
        process.stdout.write('', finish);
      } catch {
        finish();
      }
    });
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length > 0) {
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0a || buffer[start] === 0x0d)) {
        start++;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
        if (buffer.length === 0) break;
      }

      const probe = buffer.subarray(0, Math.min(64, buffer.length)).toString('utf8');
      const isContentLengthFrame = /^\s*(?:content-length|content-type)\s*:/i.test(probe);

      if (isContentLengthFrame) {
        useContentLengthFraming = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) break;

        const header = buffer.subarray(0, sepIdx).toString('utf8');
        const match = /content-length\s*:\s*(\d+)/i.exec(header);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const len = Number(match[1]);
        const totalNeeded = sepIdx + sepLen + len;
        if (buffer.length < totalNeeded) break;
        const body = buffer.subarray(sepIdx + sepLen, totalNeeded).toString('utf8');
        buffer = buffer.subarray(totalNeeded);
        dispatchMessage(body);
      } else {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) break;
        const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (line) dispatchMessage(line);
      }
    }
  });

  process.stdin.on('end', () => shutdownAndExit(false, 0));
  process.stdin.on('close', () => shutdownAndExit(false, 0));
  process.stdout.on('error', () => shutdownAndExit(true, 0));

  process.once('SIGINT', () => shutdownAndExit(true, 0));
  process.once('SIGTERM', () => shutdownAndExit(true, 0));
  process.once('SIGHUP', () => shutdownAndExit(true, 0));
  process.once('exit', () => {
    proxy.forceKillAllSync();
  });

  process.stdin.resume();

  return { proxy, shutdown };
}
