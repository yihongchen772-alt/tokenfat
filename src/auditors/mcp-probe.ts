import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type {
  ConfiguredMcpServer,
  McpMeasurementSource,
  StaticAuditSnapshot,
} from '../types.js';
import { VERSION } from '../version.js';
import { estimateTokens } from '../utils/tokens.js';
import { getAntigravityMcpCacheDirs } from '../utils/paths.js';

export const DEFAULT_MCP_PROBE_TIMEOUT_MS = 3_000;
export const DEFAULT_MCP_PROBE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface McpToolSchema {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpDiskCacheHit {
  toolCount: number;
  estimatedSchemaTokens: number;
  measurementSource: 'disk-cache';
  cacheDir: string;
  tools: McpToolSchema[];
}

export interface McpProbeCacheEntry {
  toolCount: number;
  estimatedSchemaTokens: number;
  probedAt: number;
  command: string;
  args: string[];
  serverName?: string;
}

interface McpProbeCacheFile {
  version: 1;
  entries: Record<string, McpProbeCacheEntry>;
}

export interface StdioProbeOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  framing?: 'auto' | 'ndjson' | 'content-length';
}

export type StdioProbeResult =
  | {
      ok: true;
      toolCount: number;
      estimatedSchemaTokens: number;
      framing: 'ndjson' | 'content-length';
      durationMs: number;
      tools: McpToolSchema[];
    }
  | {
      ok: false;
      reason: string;
      timedOut?: boolean;
      durationMs: number;
    };

export interface MeasureMcpOptions {
  homeDir?: string;
  /** Enable L2 stdio protocol probing for uncached stdio servers (default: false). */
  enableStdioProbe?: boolean;
  /** Override probe timeout in ms (default: 3000ms). */
  timeoutMs?: number;
  /** Override probe cache TTL in ms (default: 24h). */
  cacheTtlMs?: number;
  /** Override probe cache file path (default: <homeDir>/.tokenfat/mcp-probe-cache.json). */
  probeCachePath?: string;
  /** Extra disk schema cache directories (in addition to Antigravity cache dirs & TOKENFAT_MCP_CACHE_DIRS). */
  cacheDirs?: string[];
  /** Inject clock for testing TTL expiration. */
  nowMs?: number;
}

export interface MeasureMcpStats {
  diskCacheHits: number;
  probeCacheHits: number;
  stdioProbed: number;
  heuristicFallback: number;
}

export interface MeasureMcpResult {
  servers: ConfiguredMcpServer[];
  stats: MeasureMcpStats;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Distinguishes actual MCP tool schema JSON files from unrelated metadata/config JSON files.
 */
export function isToolSchemaObject(obj: unknown): obj is Record<string, unknown> {
  if (!isPlainObject(obj)) return false;
  if (typeof obj.name !== 'string' || !obj.name.trim()) return false;
  return (
    isPlainObject(obj.inputSchema) ||
    isPlainObject(obj.parameters) ||
    isPlainObject(obj.input_schema)
  );
}

export function normalizeMcpToolSchema(obj: unknown, allowSchemaLess = false): McpToolSchema | null {
  if (!isPlainObject(obj)) return null;
  if (typeof obj.name !== 'string' || !obj.name.trim()) return null;
  const rawSchema = isPlainObject(obj.inputSchema)
    ? obj.inputSchema
    : isPlainObject(obj.parameters)
      ? obj.parameters
      : isPlainObject(obj.input_schema)
        ? obj.input_schema
        : undefined;
  if (!rawSchema && !allowSchemaLess) return null;
  const description = typeof obj.description === 'string' ? obj.description : undefined;
  return {
    name: obj.name.trim(),
    ...(description !== undefined ? { description } : {}),
    inputSchema: rawSchema ?? { type: 'object', properties: {} },
  };
}

export function computeProbeCacheKey(command: string, args: string[] = []): string {
  return crypto
    .createHash('sha256')
    .update(command + JSON.stringify(args))
    .digest('hex');
}

export function getMcpProbeCachePath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'mcp-probe-cache.json');
}

function resolveEnvCacheDirs(): string[] {
  const raw = process.env.TOKENFAT_MCP_CACHE_DIRS;
  if (!raw || !raw.trim()) return [];
  return raw
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
}

function findServerCacheSubdir(cacheRoot: string, serverName: string): string | null {
  if (!fs.existsSync(cacheRoot)) return null;
  const direct = path.join(cacheRoot, serverName);
  try {
    if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
      return direct;
    }
  } catch {
    // ignore
  }
  // Case-insensitive fallback
  const targetLower = serverName.toLowerCase();
  try {
    const entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && e.name.toLowerCase() === targetLower) {
        return path.join(cacheRoot, e.name);
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * L1 Disk Schema Cache Reader (0ms, 0 subprocesses).
 * Reads cached per-tool JSON schema files (e.g. ~/.gemini/antigravity/mcp/<serverName>/*.json),
 * excludes non-tool JSON files, and sums `estimateTokens(JSON.stringify(schema))`.
 */
export function readMcpDiskCache(
  homeDir: string,
  serverName: string,
  opts?: { agent?: ConfiguredMcpServer['agent']; extraCacheDirs?: string[] }
): McpDiskCacheHit | null {
  const roots: string[] = [];

  // Explicit override dirs (opts + env) apply to any agent for easy test isolation / custom caches
  if (opts?.extraCacheDirs) roots.push(...opts.extraCacheDirs);
  roots.push(...resolveEnvCacheDirs());

  // Built-in client cache roots (Antigravity stores ~/.gemini/antigravity/mcp/<serverName>/*.json)
  if (!opts?.agent || opts.agent === 'antigravity') {
    roots.push(...getAntigravityMcpCacheDirs(homeDir));
  }

  const seenRoots = new Set<string>();
  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    if (seenRoots.has(resolvedRoot)) continue;
    seenRoots.add(resolvedRoot);

    const serverDir = findServerCacheSubdir(resolvedRoot, serverName);
    if (!serverDir) continue;

    let files: string[];
    try {
      files = fs
        .readdirSync(serverDir)
        .filter((f) => f.endsWith('.json'))
        .sort();
    } catch {
      continue;
    }

    let toolCount = 0;
    let totalTokens = 0;
    const tools: McpToolSchema[] = [];

    for (const file of files) {
      const fullPath = path.join(serverDir, file);
      let raw: string;
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size > 2_000_000) continue;
        raw = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }

      if (isToolSchemaObject(parsed)) {
        toolCount += 1;
        totalTokens += estimateTokens(JSON.stringify(parsed));
        const normalized = normalizeMcpToolSchema(parsed);
        if (normalized) tools.push(normalized);
      } else if (isPlainObject(parsed) && Array.isArray(parsed.tools)) {
        const validTools = parsed.tools.filter(isToolSchemaObject);
        if (validTools.length > 0) {
          toolCount += validTools.length;
          for (const tool of validTools) {
            totalTokens += estimateTokens(JSON.stringify(tool));
            const normalized = normalizeMcpToolSchema(tool);
            if (normalized) tools.push(normalized);
          }
        }
      }
    }

    if (toolCount > 0) {
      return {
        toolCount,
        estimatedSchemaTokens: totalTokens,
        measurementSource: 'disk-cache',
        cacheDir: serverDir,
        tools,
      };
    }
  }

  return null;
}

export function readProbeCacheFile(cachePath: string): McpProbeCacheFile {
  if (!fs.existsSync(cachePath)) {
    return { version: 1, entries: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (isPlainObject(parsed) && isPlainObject(parsed.entries)) {
      return {
        version: 1,
        entries: parsed.entries as Record<string, McpProbeCacheEntry>,
      };
    }
  } catch {
    // ignore corrupt cache
  }
  return { version: 1, entries: {} };
}

function writeProbeCacheFile(cachePath: string, cache: McpProbeCacheFile): void {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2) + '\n', 'utf8');
  } catch {
    // non-fatal on read-only environments
  }
}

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
    await waitExit(100);
  }
}

/**
 * L2 Optional Lightweight Stdio JSON-RPC 2.0 MCP Probe.
 * Performs strictly read-only `initialize` -> `notifications/initialized` -> `tools/list`,
 * supporting BOTH newline-delimited JSON and Content-Length framed transports,
 * with strict timeout (default 3,000ms) and guaranteed child-tree teardown (SIGTERM + SIGKILL fallback).
 */
export async function probeStdioMcpServer(opts: StdioProbeOptions): Promise<StdioProbeResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(150, opts.timeoutMs ?? DEFAULT_MCP_PROBE_TIMEOUT_MS);
  const framingMode = opts.framing ?? 'auto';

  let child: ChildProcess;
  try {
    child = spawn(opts.command, opts.args ?? [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(opts.env ?? {}) },
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  // Prevent unhandled EPIPE errors if child exits while we write
  child.stdin?.on('error', () => {});
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});
  child.stderr?.resume();

  let exited = false;
  let settled = false;
  let initialized = false;
  let activeFraming: 'ndjson' | 'content-length' =
    framingMode === 'content-length' ? 'content-length' : 'ndjson';
  let buffer: Buffer = Buffer.alloc(0);
  let nextReqId = 2;
  let activeListId = -1;
  let pagesFetched = 0;
  const collectedTools: unknown[] = [];

  return new Promise<StdioProbeResult>((resolve) => {
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: StdioProbeResult) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      void terminateChildCleanly(child, () => exited).then(() => {
        resolve(result);
      });
    };

    const send = (msg: Record<string, unknown>, framing: 'ndjson' | 'content-length') => {
      if (settled || exited || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(encodeRpcMessage(msg, framing));
      } catch {
        // ignore write race on exiting child
      }
    };

    const requestToolsList = (cursor?: string) => {
      activeListId = nextReqId++;
      send(
        {
          jsonrpc: '2.0',
          id: activeListId,
          method: 'tools/list',
          params: cursor ? { cursor } : {},
        },
        activeFraming
      );
    };

    const handleMessage = (rawJson: string, receivedFraming: 'ndjson' | 'content-length') => {
      if (settled) return;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawJson);
        if (!isPlainObject(parsed)) return;
        msg = parsed;
      } catch {
        return;
      }

      const id = msg.id;

      // Response to `initialize` (id 1 for NDJSON, id 101 for Content-Length fallback)
      if (!initialized && (id === 1 || id === 101)) {
        if (msg.error) {
          finish({
            ok: false,
            reason: `initialize error: ${JSON.stringify(msg.error)}`,
            durationMs: Math.max(1, Date.now() - startedAt),
          });
          return;
        }
        initialized = true;
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
        }
        activeFraming = id === 101 ? 'content-length' : receivedFraming;
        send({ jsonrpc: '2.0', method: 'notifications/initialized' }, activeFraming);
        requestToolsList();
        return;
      }

      // Response to `tools/list`
      if (initialized && id === activeListId) {
        if (msg.error) {
          finish({
            ok: false,
            reason: `tools/list error: ${JSON.stringify(msg.error)}`,
            durationMs: Math.max(1, Date.now() - startedAt),
          });
          return;
        }
        const res = msg.result;
        if (!isPlainObject(res) || !Array.isArray(res.tools)) {
          finish({
            ok: false,
            reason: 'tools/list response missing tools array',
            durationMs: Math.max(1, Date.now() - startedAt),
          });
          return;
        }

        collectedTools.push(...res.tools);
        pagesFetched += 1;

        const nextCursor = typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
        if (nextCursor && pagesFetched < 20) {
          requestToolsList(nextCursor);
          return;
        }

        const estimatedSchemaTokens =
          collectedTools.length === 0 ? 0 : estimateTokens(JSON.stringify(collectedTools));
        const normalizedTools = collectedTools
          .map((item) => normalizeMcpToolSchema(item, true))
          .filter((item): item is McpToolSchema => item !== null);
        finish({
          ok: true,
          toolCount: collectedTools.length,
          estimatedSchemaTokens,
          framing: activeFraming,
          durationMs: Math.max(1, Date.now() - startedAt),
          tools: normalizedTools,
        });
      }
    };

    const drainBuffer = () => {
      while (buffer.length > 0 && !settled) {
        // Trim leading blank newlines between frames
        let start = 0;
        while (start < buffer.length && (buffer[start] === 0x0a || buffer[start] === 0x0d)) {
          start++;
        }
        if (start > 0) {
          buffer = buffer.subarray(start);
          if (buffer.length === 0) break;
        }

        const probeStr = buffer.subarray(0, Math.min(64, buffer.length)).toString('utf8');
        if (/^content-length\s*:/i.test(probeStr)) {
          const crlfEnd = buffer.indexOf('\r\n\r\n');
          const lfEnd = crlfEnd === -1 ? buffer.indexOf('\n\n') : -1;
          const sepIdx = crlfEnd !== -1 ? crlfEnd : lfEnd;
          const sepLen = crlfEnd !== -1 ? 4 : 2;
          if (sepIdx === -1) break;

          const header = buffer.subarray(0, sepIdx).toString('utf8');
          const match = /content-length\s*:\s*(\d+)/i.exec(header);
          if (!match) {
            buffer = buffer.subarray(sepIdx + sepLen);
            continue;
          }
          const bodyLen = Number(match[1]);
          const totalNeeded = sepIdx + sepLen + bodyLen;
          if (buffer.length < totalNeeded) break;

          const body = buffer.subarray(sepIdx + sepLen, totalNeeded).toString('utf8');
          buffer = buffer.subarray(totalNeeded);
          handleMessage(body, 'content-length');
        } else {
          const nlIdx = buffer.indexOf(0x0a);
          if (nlIdx === -1) break;
          const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
          buffer = buffer.subarray(nlIdx + 1);
          if (line.startsWith('{')) {
            handleMessage(line, 'ndjson');
          }
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      drainBuffer();
    });

    child.on('error', (err) => {
      exited = true;
      finish({
        ok: false,
        reason: err.message,
        durationMs: Math.max(1, Date.now() - startedAt),
      });
    });

    child.on('exit', (code, signal) => {
      exited = true;
      if (!settled) {
        finish({
          ok: false,
          reason: `process exited before tools/list (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
          durationMs: Math.max(1, Date.now() - startedAt),
        });
      }
    });

    totalTimer = setTimeout(() => {
      finish({
        ok: false,
        reason: `MCP probe timed out after ${timeoutMs}ms`,
        timedOut: true,
        durationMs: Math.max(1, Date.now() - startedAt),
      });
    }, timeoutMs);
    totalTimer.unref();

    const initParams = {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'tokenfat', version: VERSION },
    };

    if (framingMode === 'content-length') {
      send({ jsonrpc: '2.0', id: 101, method: 'initialize', params: initParams }, 'content-length');
    } else {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }, 'ndjson');
      if (framingMode === 'auto') {
        const retryDelay = Math.min(700, Math.floor(timeoutMs / 3));
        fallbackTimer = setTimeout(() => {
          if (!initialized && !settled && !exited) {
            send({ jsonrpc: '2.0', id: 101, method: 'initialize', params: initParams }, 'content-length');
          }
        }, retryDelay);
        fallbackTimer.unref();
      }
    }
  });
}

export const probeMcpServer = probeStdioMcpServer;

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Two-tier zero-side-effect MCP schema measurement engine:
 * - L1 (always on, 0ms, 0 subprocesses): Client disk schema cache + 24h local probe cache.
 * - L2 (opt-in via `enableStdioProbe: true` / `--probe-mcp`): Read-only stdio JSON-RPC probe
 *   with strict 3,000ms timeout, clean teardown, and 24h cache persistence.
 */
export async function measureMcpServers(
  servers: ConfiguredMcpServer[],
  opts?: MeasureMcpOptions
): Promise<MeasureMcpResult> {
  const homeDir = opts?.homeDir ?? os.homedir();
  const enableStdioProbe = opts?.enableStdioProbe === true;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_MCP_PROBE_TIMEOUT_MS;
  const cacheTtlMs = opts?.cacheTtlMs ?? DEFAULT_MCP_PROBE_CACHE_TTL_MS;
  const cachePath = opts?.probeCachePath ?? getMcpProbeCachePath(homeDir);
  const nowMs = opts?.nowMs ?? Date.now();

  const stats: MeasureMcpStats = {
    diskCacheHits: 0,
    probeCacheHits: 0,
    stdioProbed: 0,
    heuristicFallback: 0,
  };

  if (servers.length === 0) {
    return { servers: [], stats };
  }

  const probeCache = readProbeCacheFile(cachePath);
  let probeCacheDirty = false;
  const out: ConfiguredMcpServer[] = servers.map((s) => ({ ...s }));
  const pendingL2Indices: number[] = [];

  // Pass 1: L1 disk cache + 24h probe cache (strictly synchronous, 0ms, 0 subprocesses)
  for (let i = 0; i < out.length; i++) {
    const srv = out[i];

    // L1a: Client local disk schema cache (e.g. ~/.gemini/antigravity/mcp/<name>/*.json)
    const diskHit = readMcpDiskCache(homeDir, srv.name, {
      agent: srv.agent,
      extraCacheDirs: opts?.cacheDirs,
    });
    if (diskHit) {
      srv.toolCount = diskHit.toolCount;
      srv.estimatedSchemaTokens = diskHit.estimatedSchemaTokens;
      srv.measurementSource = 'disk-cache';
      stats.diskCacheHits += 1;
      continue;
    }

    // L1b: 24h local stdio probe cache (~/.tokenfat/mcp-probe-cache.json)
    if (srv.command) {
      const key = computeProbeCacheKey(srv.command, srv.args ?? []);
      const cached = probeCache.entries[key];
      if (
        cached &&
        typeof cached.probedAt === 'number' &&
        nowMs - cached.probedAt >= 0 &&
        nowMs - cached.probedAt < cacheTtlMs &&
        typeof cached.toolCount === 'number' &&
        typeof cached.estimatedSchemaTokens === 'number'
      ) {
        srv.toolCount = cached.toolCount;
        srv.estimatedSchemaTokens = cached.estimatedSchemaTokens;
        srv.measurementSource = 'stdio-probe';
        stats.probeCacheHits += 1;
        continue;
      }
    }

    // Eligible for L2?
    if (enableStdioProbe && srv.command && !srv.disabled) {
      pendingL2Indices.push(i);
    } else {
      srv.measurementSource = (srv.measurementSource ?? 'heuristic') as McpMeasurementSource;
      stats.heuristicFallback += 1;
    }
  }

  // Pass 2: L2 opt-in stdio probes (deduplicated by command+args hash, bounded concurrency)
  if (pendingL2Indices.length > 0) {
    const inFlightByKey = new Map<string, Promise<StdioProbeResult>>();

    await mapWithConcurrency(pendingL2Indices, 4, async (idx) => {
      const srv = out[idx];
      const command = srv.command!;
      const args = srv.args ?? [];
      const key = computeProbeCacheKey(command, args);

      let probePromise = inFlightByKey.get(key);
      if (!probePromise) {
        probePromise = probeStdioMcpServer({
          command,
          args,
          env: srv.env,
          timeoutMs,
        });
        inFlightByKey.set(key, probePromise);
      }

      const res = await probePromise;
      if (res.ok) {
        srv.toolCount = res.toolCount;
        srv.estimatedSchemaTokens = res.estimatedSchemaTokens;
        srv.measurementSource = 'stdio-probe';
        stats.stdioProbed += 1;
        probeCache.entries[key] = {
          toolCount: res.toolCount,
          estimatedSchemaTokens: res.estimatedSchemaTokens,
          probedAt: nowMs,
          command,
          args,
          serverName: srv.name,
        };
        probeCacheDirty = true;
      } else {
        srv.measurementSource = 'heuristic';
        stats.heuristicFallback += 1;
      }
    });

    if (probeCacheDirty) {
      writeProbeCacheFile(cachePath, probeCache);
    }
  }

  return { servers: out, stats };
}

/**
 * Measures all `configuredMcpServers` in a `StaticAuditSnapshot` (L1 always, L2 opt-in)
 * and keeps `staticAudit.items` and `staticAudit.totalStaticTokens` consistent.
 */
export async function enrichStaticAuditWithMcpMeasurements(
  staticAudit: StaticAuditSnapshot,
  opts?: MeasureMcpOptions
): Promise<MeasureMcpStats> {
  const res = await measureMcpServers(staticAudit.configuredMcpServers, opts);
  staticAudit.configuredMcpServers = res.servers;

  // Sync StaticConfigItem(kind === 'mcp') estimatedTokens with newly measured values
  const tokensByAgentAndPath = new Map<string, number>();
  for (const srv of staticAudit.configuredMcpServers) {
    const k = `${srv.agent}\0${path.resolve(srv.sourcePath)}`;
    tokensByAgentAndPath.set(k, (tokensByAgentAndPath.get(k) ?? 0) + srv.estimatedSchemaTokens);
  }
  for (const item of staticAudit.items) {
    if (item.kind !== 'mcp') continue;
    const k = `${item.agent}\0${path.resolve(item.path)}`;
    const updated = tokensByAgentAndPath.get(k);
    if (updated !== undefined) {
      item.estimatedTokens = updated;
    }
  }
  staticAudit.totalStaticTokens = staticAudit.items.reduce((sum, item) => sum + item.estimatedTokens, 0);

  return res.stats;
}
