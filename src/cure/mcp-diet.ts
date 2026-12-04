import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentId, ConfiguredMcpServer, McpMeasurementSource } from '../types.js';
import { resolveStableNodeBin, safeReadJsonObject } from '../utils/paths.js';
import {
  appendCodexTomlMcpBlock,
  hasCodexTomlMcpServer,
  removeCodexTomlManagedMcpServer,
  resolveJsonKeyContainer,
  stripCodexTomlMcpServer,
  upsertCodexTomlManagedMcpServer,
} from '../utils/mcp-config.js';
import { atomicWriteFile, atomicWriteJson } from '../storage/ledger.js';
import {
  DEFAULT_MCP_PROBE_TIMEOUT_MS,
  measureMcpServers,
  probeMcpServer,
  readMcpDiskCache,
  type McpToolSchema,
} from '../auditors/mcp-probe.js';
import { scanClaudeStatic } from '../parsers/claude-code.js';
import { scanAntigravityStatic } from '../parsers/antigravity.js';
import { scanGeminiStatic } from '../parsers/gemini-cli.js';
import { scanCodexStatic } from '../parsers/codex.js';
import { scanOpenCodeStatic } from '../parsers/opencode.js';
import { scanCursorLite } from '../parsers/cursor-lite.js';
import {
  PROXY_SERVER_NAME,
  PROXY_TOOL_DEFINITIONS,
  PROXY_TOOL_SCHEMA_TOKENS,
  getMcpProxyConfigPath,
  getMcpProxyIndexPath,
  readMcpProxyConfig,
  readMcpProxyIndex,
  writeMcpProxyConfig,
  writeMcpProxyIndex,
  type IndexedMcpTool,
  type ProxyUpstreamServerConfig,
} from '../mcp/proxy.js';

export const DEFAULT_MCP_DIET_MIN_TOKENS = 1_500;

const CODEX_PROXY_MARKERS = {
  start: '# tokenfat:mcp-proxy:start',
  end: '# tokenfat:mcp-proxy:end',
};

const BUILTIN_SELF_NAMES = new Set(['tokenfat', PROXY_SERVER_NAME]);

export type McpDietSkipReason =
  | 'builtin-self'
  | 'disabled'
  | 'http-only'
  | 'below-threshold'
  | 'not-selected'
  | 'jsonc-protected'
  | 'missing-file'
  | 'not-found'
  | 'write-error';

export interface McpDietBackupEntry {
  id: string;
  agent: AgentId;
  name: string;
  proxyKey: string;
  sourcePath: string;
  configFormat: 'json' | 'toml';
  configKeyPath: string;
  rawEntry?: unknown;
  rawTomlBlock?: string;
  migratedAt: string;
}

export interface McpDietInjectedProxyTarget {
  agent: AgentId;
  sourcePath: string;
  configFormat: 'json' | 'toml';
  configKeyPath: string;
  injectedAt: string;
}

export interface McpDietBackupFile {
  version: 1;
  entries: McpDietBackupEntry[];
  injectedProxies: McpDietInjectedProxyTarget[];
}

export interface McpDietCandidate {
  agent: AgentId;
  name: string;
  proxyKey: string;
  sourcePath: string;
  configFormat: 'json' | 'toml';
  configKeyPath: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  estimatedSchemaTokens: number;
  toolCount?: number;
  measurementSource: McpMeasurementSource;
  rawEntry?: unknown;
  rawTomlBlock?: string;
}

export interface McpDietSkippedItem {
  agent: AgentId;
  name: string;
  sourcePath: string;
  reasonCode: McpDietSkipReason;
  reason: string;
  estimatedSchemaTokens?: number;
}

export interface McpDietPlanOptions {
  homeDir?: string;
  minTokens?: number;
  servers?: string[];
  cliPath?: string;
  nodeBin?: string;
}

export interface McpDietPlan {
  minTokens: number;
  selectedServersFilter?: string[];
  candidates: McpDietCandidate[];
  skipped: McpDietSkippedItem[];
  beforeServerCount: number;
  uniqueUpstreamCount: number;
  beforeToolCount: number;
  beforeToolCountEstimated: boolean;
  beforeTokensPerTurn: number;
  afterProxyCount: number;
  afterToolCount: number;
  afterTokensPerTurn: number;
  savedTokensPerTurn: number;
  reductionPct: number;
  affectedClients: AgentId[];
  affectedFiles: string[];
  proxyLaunchSpec: { command: string; args: string[] };
}

export interface McpDietExecuteOptions extends McpDietPlanOptions {
  homeDir: string;
  apply: boolean;
  probeTimeoutMs?: number;
  skipProbe?: boolean;
  cacheDirs?: string[];
}

export interface McpDietExecutionResult {
  applied: boolean;
  plan: McpDietPlan;
  migrated: McpDietBackupEntry[];
  indexedServers: string[];
  skipped: McpDietSkippedItem[];
  updatedFiles: string[];
  proxyConfigPath: string;
  proxyIndexPath: string;
  backupPath: string;
  warnings: string[];
}

export interface McpDietRestoreResult {
  restored: McpDietBackupEntry[];
  proxiesRemoved: string[];
  skipped: Array<{ name: string; agent: AgentId; sourcePath: string; reason: string }>;
  failed: string[];
  backupCleared: boolean;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Static-only (0 session parsing) collection of every configured MCP server across clients,
 * followed by L1 disk-cache measurement (always) and optional L2 stdio probe (`probe: true`).
 * With `probe: false` this is 100% read-only (never writes any file).
 */
export async function collectConfiguredMcpServers(opts: {
  homeDir: string;
  cwd?: string;
  agents?: AgentId[];
  probe?: boolean;
  probeTimeoutMs?: number;
}): Promise<ConfiguredMcpServer[]> {
  const cwd = opts.cwd ?? process.cwd();
  const wanted = new Set<AgentId>(
    opts.agents ?? ['claude', 'antigravity', 'gemini', 'codex', 'opencode', 'cursor']
  );
  const servers: ConfiguredMcpServer[] = [];
  const safe = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  if (wanted.has('claude')) servers.push(...safe(() => scanClaudeStatic(opts.homeDir, cwd).mcpServers, []));
  if (wanted.has('antigravity'))
    servers.push(...safe(() => scanAntigravityStatic(opts.homeDir, cwd).mcpServers, []));
  if (wanted.has('gemini')) servers.push(...safe(() => scanGeminiStatic(opts.homeDir, cwd).mcpServers, []));
  if (wanted.has('codex')) servers.push(...safe(() => scanCodexStatic(opts.homeDir, cwd).mcpServers, []));
  if (wanted.has('opencode'))
    servers.push(...safe(() => scanOpenCodeStatic(opts.homeDir, cwd).mcpServers, []));
  if (wanted.has('cursor')) {
    try {
      servers.push(...(await scanCursorLite(opts.homeDir, cwd)).mcpServers);
    } catch {
      // ignore unreadable Cursor state
    }
  }
  const selfServers: ConfiguredMcpServer[] = [];
  const measurableServers: ConfiguredMcpServer[] = [];
  for (const s of servers) {
    if (BUILTIN_SELF_NAMES.has(s.name.toLowerCase())) {
      selfServers.push(s);
    } else {
      measurableServers.push(s);
    }
  }
  const measured = await measureMcpServers(measurableServers, {
    homeDir: opts.homeDir,
    enableStdioProbe: opts.probe === true,
    ...(opts.probeTimeoutMs ? { timeoutMs: opts.probeTimeoutMs } : {}),
  });
  return [...measured.servers, ...selfServers];
}

export function getMcpDietBackupPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'mcp-diet-backup.json');
}

export function hasMcpDietBackup(homeDir: string): boolean {
  const backupPath = getMcpDietBackupPath(homeDir);
  if (!fs.existsSync(backupPath)) return false;
  const backup = readMcpDietBackup(homeDir);
  return backup.entries.length > 0 || backup.injectedProxies.length > 0;
}

export function readMcpDietBackup(homeDir: string): McpDietBackupFile {
  const p = getMcpDietBackupPath(homeDir);
  if (!fs.existsSync(p)) {
    return { version: 1, entries: [], injectedProxies: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (isPlainObject(parsed)) {
      return {
        version: 1,
        entries: Array.isArray(parsed.entries) ? (parsed.entries as McpDietBackupEntry[]) : [],
        injectedProxies: Array.isArray(parsed.injectedProxies)
          ? (parsed.injectedProxies as McpDietInjectedProxyTarget[])
          : [],
      };
    }
  } catch {
    // ignore corrupt backup
  }
  return { version: 1, entries: [], injectedProxies: [] };
}

function writeMcpDietBackup(homeDir: string, backup: McpDietBackupFile): void {
  atomicWriteJson(getMcpDietBackupPath(homeDir), {
    version: 1,
    entries: backup.entries,
    injectedProxies: backup.injectedProxies,
  });
}

/**
 * Resolves the stable launch command for `tokenfat-proxy` (`resolveStableNodeBin() + dist/cli.js mcp-proxy`).
 */
export function resolveMcpProxyLaunchSpec(opts?: {
  cliPath?: string;
  nodeBin?: string;
}): { command: string; args: string[] } {
  const stableNode = opts?.nodeBin ?? resolveStableNodeBin();
  if (opts?.cliPath) {
    return { command: stableNode, args: [opts.cliPath, 'mcp-proxy'] };
  }

  const thisFile = fileURLToPath(import.meta.url);
  const thisDir = path.dirname(thisFile);
  const candidates = [
    path.join(thisDir, 'cli.js'),
    path.resolve(thisDir, '..', '..', 'dist', 'cli.js'),
    path.resolve(process.cwd(), 'dist', 'cli.js'),
  ];

  for (const cliJs of candidates) {
    const isEphemeralCache =
      /[/\\](?:_npx|bunx[^/\\]*|dlx)[/\\]|^\/tmp\/|[/\\]AppData[/\\]Local[/\\]Temp[/\\]/i.test(cliJs);
    if (!isEphemeralCache && fs.existsSync(cliJs)) {
      return { command: stableNode, args: [cliJs, 'mcp-proxy'] };
    }
  }

  const npxName = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const siblingNpx = path.join(path.dirname(stableNode), npxName);
  const npxCmd = fs.existsSync(siblingNpx) ? siblingNpx : 'npx';
  return { command: npxCmd, args: ['-y', 'tokenfat', 'mcp-proxy'] };
}

function extractCwdFromRawEntry(rawEntry: unknown): string | undefined {
  if (!isPlainObject(rawEntry)) return undefined;
  return typeof rawEntry.cwd === 'string' && rawEntry.cwd.trim() ? rawEntry.cwd.trim() : undefined;
}

function normalizeServerSpecSignature(spec: {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}): string {
  const sortedEnv = spec.env
    ? Object.keys(spec.env)
        .sort()
        .map((k) => `${k}=${spec.env![k]}`)
        .join('\0')
    : '';
  return JSON.stringify([spec.command, spec.args ?? [], sortedEnv, spec.cwd ?? '']);
}

function makeBackupEntryKey(
  agent: AgentId,
  name: string,
  sourcePath: string,
  configKeyPath: string
): string {
  return `${agent}\0${name}\0${path.resolve(sourcePath)}\0${configKeyPath}`;
}

function makeBackupEntryId(
  agent: AgentId,
  name: string,
  sourcePath: string,
  configKeyPath: string
): string {
  const hash = crypto
    .createHash('sha256')
    .update(makeBackupEntryKey(agent, name, sourcePath, configKeyPath))
    .digest('hex')
    .slice(0, 10);
  return `${agent}:${name}:${hash}`;
}

function makeProxyTargetKey(
  sourcePath: string,
  configFormat: 'json' | 'toml',
  configKeyPath: string
): string {
  return `${path.resolve(sourcePath)}\0${configFormat}\0${configKeyPath}`;
}

function buildJsonProxyEntry(
  agent: AgentId,
  configKeyPath: string,
  spec: { command: string; args: string[] }
): Record<string, unknown> {
  if (agent === 'opencode' || configKeyPath === 'mcp') {
    return {
      type: 'local',
      command: [spec.command, ...spec.args],
      enabled: true,
    };
  }
  return {
    command: spec.command,
    args: spec.args,
  };
}

function recomputePlanStats(plan: McpDietPlan): McpDietPlan {
  const candidates = plan.candidates;
  const uniqueUpstreams = new Set(candidates.map((c) => c.proxyKey));
  const affectedClients = [...new Set(candidates.map((c) => c.agent))];
  const affectedFiles = [...new Set(candidates.map((c) => c.sourcePath))];

  let beforeToolCount = 0;
  let beforeToolCountEstimated = false;
  let beforeTokensPerTurn = 0;

  for (const c of candidates) {
    beforeTokensPerTurn += c.estimatedSchemaTokens;
    if (typeof c.toolCount === 'number' && c.toolCount >= 0) {
      beforeToolCount += c.toolCount;
    } else {
      beforeToolCountEstimated = true;
      beforeToolCount += Math.max(1, Math.round(c.estimatedSchemaTokens / 250));
    }
  }

  const hasCandidates = candidates.length > 0;
  const afterProxyCount = hasCandidates ? 1 : 0;
  const afterToolCount = hasCandidates ? PROXY_TOOL_DEFINITIONS.length : 0;
  const afterTokensPerTurn = hasCandidates ? PROXY_TOOL_SCHEMA_TOKENS : 0;
  const savedTokensPerTurn = Math.max(0, beforeTokensPerTurn - afterTokensPerTurn);
  const reductionPct =
    beforeTokensPerTurn > 0 && hasCandidates
      ? Math.max(0, ((beforeTokensPerTurn - afterTokensPerTurn) / beforeTokensPerTurn) * 100)
      : 0;

  return {
    ...plan,
    beforeServerCount: candidates.length,
    uniqueUpstreamCount: uniqueUpstreams.size,
    beforeToolCount,
    beforeToolCountEstimated,
    beforeTokensPerTurn,
    afterProxyCount,
    afterToolCount,
    afterTokensPerTurn,
    savedTokensPerTurn,
    reductionPct,
    affectedClients,
    affectedFiles,
  };
}

/**
 * Pure dry-run planner for `--diet-mcp`.
 * Selects high-tax stdio MCP servers (>= minTokens or explicitly named via `--servers`),
 * skips `tokenfat`, `tokenfat-proxy`, disabled entries, HTTP-only servers, and JSONC-commented files,
 * and computes exact Before vs After per-turn schema token savings.
 */
export function planMcpDiet(
  servers: ConfiguredMcpServer[],
  opts?: McpDietPlanOptions
): McpDietPlan {
  const minTokens =
    typeof opts?.minTokens === 'number' && Number.isFinite(opts.minTokens) && opts.minTokens >= 0
      ? Math.round(opts.minTokens)
      : DEFAULT_MCP_DIET_MIN_TOKENS;
  const explicitList =
    opts?.servers && opts.servers.length > 0
      ? opts.servers.map((s) => s.trim()).filter(Boolean)
      : undefined;
  const explicitSet = explicitList ? new Set(explicitList.map((s) => s.toLowerCase())) : undefined;

  const existingProxy = opts?.homeDir
    ? readMcpProxyConfig(getMcpProxyConfigPath(opts.homeDir))
    : { version: 1 as const, servers: {} };

  const signatureByProxyKey = new Map<string, string>();
  for (const [k, cfg] of Object.entries(existingProxy.servers)) {
    signatureByProxyKey.set(k, normalizeServerSpecSignature(cfg));
  }

  const candidates: McpDietCandidate[] = [];
  const skipped: McpDietSkippedItem[] = [];
  const jsonValidityCache = new Map<string, { ok: boolean; error?: string }>();

  const checkJsonFileWritable = (filePath: string): { ok: boolean; error?: string } => {
    const resolved = path.resolve(filePath);
    const cached = jsonValidityCache.get(resolved);
    if (cached) return cached;
    if (!fs.existsSync(filePath)) {
      const res = { ok: true };
      jsonValidityCache.set(resolved, res);
      return res;
    }
    const parsed = safeReadJsonObject(filePath);
    const res = parsed.ok ? { ok: true } : { ok: false, error: parsed.error };
    jsonValidityCache.set(resolved, res);
    return res;
  };

  for (const srv of servers) {
    const nameLower = srv.name.toLowerCase();

    if (BUILTIN_SELF_NAMES.has(nameLower)) {
      skipped.push({
        agent: srv.agent,
        name: srv.name,
        sourcePath: srv.sourcePath,
        reasonCode: 'builtin-self',
        reason: `Built-in "${srv.name}" is never wrapped by tokenfat-proxy`,
        estimatedSchemaTokens: srv.estimatedSchemaTokens,
      });
      continue;
    }

    if (srv.disabled) {
      skipped.push({
        agent: srv.agent,
        name: srv.name,
        sourcePath: srv.sourcePath,
        reasonCode: 'disabled',
        reason: 'Server is disabled in client config',
        estimatedSchemaTokens: srv.estimatedSchemaTokens,
      });
      continue;
    }

    if (!srv.command || !srv.command.trim()) {
      skipped.push({
        agent: srv.agent,
        name: srv.name,
        sourcePath: srv.sourcePath,
        reasonCode: 'http-only',
        reason: srv.url
          ? `Remote HTTP/SSE server (${srv.url}) kept untouched (only stdio servers are proxied)`
          : 'Server has no stdio command (kept untouched)',
        estimatedSchemaTokens: srv.estimatedSchemaTokens,
      });
      continue;
    }

    if (explicitSet) {
      if (!explicitSet.has(nameLower)) {
        skipped.push({
          agent: srv.agent,
          name: srv.name,
          sourcePath: srv.sourcePath,
          reasonCode: 'not-selected',
          reason: `Excluded by --servers filter`,
          estimatedSchemaTokens: srv.estimatedSchemaTokens,
        });
        continue;
      }
    } else if (srv.estimatedSchemaTokens < minTokens) {
      skipped.push({
        agent: srv.agent,
        name: srv.name,
        sourcePath: srv.sourcePath,
        reasonCode: 'below-threshold',
        reason: `Schema tax ${srv.estimatedSchemaTokens} tok/turn < threshold ${minTokens} tok/turn`,
        estimatedSchemaTokens: srv.estimatedSchemaTokens,
      });
      continue;
    }

    const configFormat: 'json' | 'toml' =
      srv.configFormat ?? (srv.sourcePath.toLowerCase().endsWith('.toml') ? 'toml' : 'json');
    const configKeyPath =
      srv.configKeyPath ??
      (configFormat === 'toml'
        ? `mcp_servers.${srv.name}`
        : srv.agent === 'opencode'
          ? 'mcp'
          : 'mcpServers');

    if (configFormat === 'json') {
      const check = checkJsonFileWritable(srv.sourcePath);
      if (!check.ok) {
        skipped.push({
          agent: srv.agent,
          name: srv.name,
          sourcePath: srv.sourcePath,
          reasonCode: 'jsonc-protected',
          reason: `Preserved ${srv.sourcePath} untouched: ${check.error}`,
          estimatedSchemaTokens: srv.estimatedSchemaTokens,
        });
        continue;
      }
    }

    const command = srv.command.trim();
    const args = srv.args && srv.args.length > 0 ? [...srv.args] : undefined;
    const env = srv.env ? { ...srv.env } : undefined;
    const cwd = extractCwdFromRawEntry(srv.rawEntry);
    const sig = normalizeServerSpecSignature({ command, args, env, cwd });

    let proxyKey = srv.name;
    const existingSig = signatureByProxyKey.get(proxyKey);
    if (existingSig && existingSig !== sig) {
      proxyKey = `${srv.name}__${srv.agent}`;
      let suffix = 2;
      while (signatureByProxyKey.has(proxyKey) && signatureByProxyKey.get(proxyKey) !== sig) {
        proxyKey = `${srv.name}__${srv.agent}_${suffix++}`;
      }
    }
    signatureByProxyKey.set(proxyKey, sig);

    candidates.push({
      agent: srv.agent,
      name: srv.name,
      proxyKey,
      sourcePath: srv.sourcePath,
      configFormat,
      configKeyPath,
      command,
      args,
      env,
      cwd,
      estimatedSchemaTokens: srv.estimatedSchemaTokens,
      toolCount: srv.toolCount,
      measurementSource: srv.measurementSource ?? 'heuristic',
      rawEntry: srv.rawEntry,
      rawTomlBlock: srv.rawTomlBlock,
    });
  }

  return recomputePlanStats({
    minTokens,
    selectedServersFilter: explicitList,
    candidates,
    skipped,
    beforeServerCount: 0,
    uniqueUpstreamCount: 0,
    beforeToolCount: 0,
    beforeToolCountEstimated: false,
    beforeTokensPerTurn: 0,
    afterProxyCount: 0,
    afterToolCount: 0,
    afterTokensPerTurn: 0,
    savedTokensPerTurn: 0,
    reductionPct: 0,
    affectedClients: [],
    affectedFiles: [],
    proxyLaunchSpec: resolveMcpProxyLaunchSpec({ cliPath: opts?.cliPath, nodeBin: opts?.nodeBin }),
  });
}

/**
 * Executes `--diet-mcp` (dry-run preview when `apply: false`, or full atomic migration when `apply: true`):
 * 1. Pre-indexes candidate servers into `~/.tokenfat/mcp-proxy-index.json` via L1 disk cache / L2 stdio probe.
 * 2. Atomically writes `~/.tokenfat/mcp-proxy.json` & `~/.tokenfat/mcp-diet-backup.json` (never overwriting original backups).
 * 3. Safely rewrites JSON (`safeReadJsonObject`) & Codex TOML client configs, replacing migrated servers with a single `tokenfat-proxy`.
 */
export async function executeMcpDiet(
  servers: ConfiguredMcpServer[],
  opts: McpDietExecuteOptions
): Promise<McpDietExecutionResult> {
  const proxyConfigPath = getMcpProxyConfigPath(opts.homeDir);
  const proxyIndexPath = getMcpProxyIndexPath(opts.homeDir);
  const backupPath = getMcpDietBackupPath(opts.homeDir);

  let plan = planMcpDiet(servers, opts);

  if (!opts.apply || plan.candidates.length === 0) {
    return {
      applied: opts.apply,
      plan,
      migrated: [],
      indexedServers: [],
      skipped: [...plan.skipped],
      updatedFiles: [],
      proxyConfigPath,
      proxyIndexPath,
      backupPath,
      warnings: [],
    };
  }

  const warnings: string[] = [];
  const skipped: McpDietSkippedItem[] = [...plan.skipped];
  const indexedServers: string[] = [];
  const nowIso = new Date().toISOString();

  // Validate source files & server presence BEFORE touching any proxy/backup state
  const validatedCandidates: McpDietCandidate[] = [];
  const tomlCache = new Map<string, string>();
  const jsonCache = new Map<string, Record<string, unknown>>();

  for (const cand of plan.candidates) {
    const resolvedPath = path.resolve(cand.sourcePath);
    if (!fs.existsSync(cand.sourcePath)) {
      skipped.push({
        agent: cand.agent,
        name: cand.name,
        sourcePath: cand.sourcePath,
        reasonCode: 'missing-file',
        reason: `Config file not found: ${cand.sourcePath}`,
        estimatedSchemaTokens: cand.estimatedSchemaTokens,
      });
      continue;
    }

    if (cand.configFormat === 'json') {
      let root = jsonCache.get(resolvedPath);
      if (!root) {
        const parsed = safeReadJsonObject(cand.sourcePath);
        if (!parsed.ok) {
          skipped.push({
            agent: cand.agent,
            name: cand.name,
            sourcePath: cand.sourcePath,
            reasonCode: 'jsonc-protected',
            reason: `Preserved ${cand.sourcePath} untouched: ${parsed.error}`,
            estimatedSchemaTokens: cand.estimatedSchemaTokens,
          });
          continue;
        }
        root = parsed.data;
        jsonCache.set(resolvedPath, root);
      }

      const container = resolveJsonKeyContainer(root, cand.configKeyPath, false);
      if (!container || !Object.prototype.hasOwnProperty.call(container, cand.name)) {
        skipped.push({
          agent: cand.agent,
          name: cand.name,
          sourcePath: cand.sourcePath,
          reasonCode: 'not-found',
          reason: `Server "${cand.name}" not found at ${cand.configKeyPath} in ${cand.sourcePath}`,
          estimatedSchemaTokens: cand.estimatedSchemaTokens,
        });
        continue;
      }

      validatedCandidates.push({
        ...cand,
        rawEntry: container[cand.name],
      });
      continue;
    }

    // Codex TOML validation
    let rawToml = tomlCache.get(resolvedPath);
    if (rawToml === undefined) {
      try {
        rawToml = fs.readFileSync(cand.sourcePath, 'utf8');
        tomlCache.set(resolvedPath, rawToml);
      } catch (err) {
        skipped.push({
          agent: cand.agent,
          name: cand.name,
          sourcePath: cand.sourcePath,
          reasonCode: 'write-error',
          reason: `Failed reading ${cand.sourcePath}: ${err instanceof Error ? err.message : String(err)}`,
          estimatedSchemaTokens: cand.estimatedSchemaTokens,
        });
        continue;
      }
    }

    if (!hasCodexTomlMcpServer(rawToml, cand.name)) {
      skipped.push({
        agent: cand.agent,
        name: cand.name,
        sourcePath: cand.sourcePath,
        reasonCode: 'not-found',
        reason: `Server "[mcp_servers.${cand.name}]" not found in ${cand.sourcePath}`,
        estimatedSchemaTokens: cand.estimatedSchemaTokens,
      });
      continue;
    }

    validatedCandidates.push(cand);
  }

  if (validatedCandidates.length === 0) {
    plan = recomputePlanStats({ ...plan, candidates: [], skipped });
    return {
      applied: true,
      plan,
      migrated: [],
      indexedServers: [],
      skipped,
      updatedFiles: [],
      proxyConfigPath,
      proxyIndexPath,
      backupPath,
      warnings,
    };
  }

  // Step 1: Pre-build ~/.tokenfat/mcp-proxy-index.json via L1 disk cache / L2 stdio probe (non-fatal on failure)
  const index = readMcpProxyIndex(proxyIndexPath);
  let indexDirty = false;
  const probedKeys = new Set<string>();
  const measuredByProxyKey = new Map<
    string,
    { toolCount: number; schemaTokens: number; source: 'disk-cache' | 'stdio-probe' }
  >();

  for (const cand of validatedCandidates) {
    if (probedKeys.has(cand.proxyKey)) continue;
    probedKeys.add(cand.proxyKey);

    // L1 client disk schema cache (0ms, 0 subprocesses)
    const diskHit = readMcpDiskCache(opts.homeDir, cand.name, {
      agent: cand.agent,
      extraCacheDirs: opts.cacheDirs,
    });
    if (diskHit && diskHit.tools.length > 0) {
      index.servers[cand.proxyKey] = {
        tools: diskHit.tools.map((t: McpToolSchema): IndexedMcpTool => ({
          name: t.name,
          ...(t.description !== undefined ? { description: t.description } : {}),
          inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
        })),
        schemaTokens: diskHit.estimatedSchemaTokens,
        indexedAt: nowIso,
        source: 'disk-cache',
      };
      indexDirty = true;
      indexedServers.push(cand.proxyKey);
      measuredByProxyKey.set(cand.proxyKey, {
        toolCount: diskHit.toolCount,
        schemaTokens: diskHit.estimatedSchemaTokens,
        source: 'disk-cache',
      });
      continue;
    }

    // L2 lightweight stdio probe (only when not skipped)
    if (!opts.skipProbe) {
      const probeRes = await probeMcpServer({
        command: cand.command,
        args: cand.args,
        env: cand.env,
        cwd: cand.cwd,
        timeoutMs: opts.probeTimeoutMs ?? DEFAULT_MCP_PROBE_TIMEOUT_MS,
      });
      if (probeRes.ok) {
        index.servers[cand.proxyKey] = {
          tools: probeRes.tools.map((t: McpToolSchema): IndexedMcpTool => ({
            name: t.name,
            ...(t.description !== undefined ? { description: t.description } : {}),
            inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
          })),
          schemaTokens: probeRes.estimatedSchemaTokens,
          indexedAt: nowIso,
          source: 'stdio-probe',
        };
        indexDirty = true;
        indexedServers.push(cand.proxyKey);
        measuredByProxyKey.set(cand.proxyKey, {
          toolCount: probeRes.toolCount,
          schemaTokens: probeRes.estimatedSchemaTokens,
          source: 'stdio-probe',
        });
      } else {
        warnings.push(
          `Pre-indexing probe for "${cand.name}" did not complete (${probeRes.reason}); index will be built lazily on first mcp_search.`
        );
      }
    }
  }

  for (const cand of validatedCandidates) {
    const measured = measuredByProxyKey.get(cand.proxyKey);
    if (measured) {
      cand.toolCount = measured.toolCount;
      cand.estimatedSchemaTokens = measured.schemaTokens;
      cand.measurementSource = measured.source;
    }
  }

  if (indexDirty || !fs.existsSync(proxyIndexPath)) {
    writeMcpProxyIndex(proxyIndexPath, index);
  }

  // Step 2: Prepare proxy config & lossless backup BEFORE mutating any client config
  const proxyConfig = readMcpProxyConfig(proxyConfigPath);
  const backup = readMcpDietBackup(opts.homeDir);

  const existingBackupKeys = new Set(
    backup.entries.map((e) => makeBackupEntryKey(e.agent, e.name, e.sourcePath, e.configKeyPath))
  );
  const existingProxyTargets = new Set(
    backup.injectedProxies.map((p) => makeProxyTargetKey(p.sourcePath, p.configFormat, p.configKeyPath))
  );

  // Group candidates by target file so each file is rewritten atomically once
  const byFile = new Map<string, { format: 'json' | 'toml'; filePath: string; items: McpDietCandidate[] }>();
  for (const cand of validatedCandidates) {
    const k = `${path.resolve(cand.sourcePath)}\0${cand.configFormat}`;
    let group = byFile.get(k);
    if (!group) {
      group = { format: cand.configFormat, filePath: cand.sourcePath, items: [] };
      byFile.set(k, group);
    }
    group.items.push(cand);
  }

  // Capture exact TOML blocks up-front so the pre-write backup is 100% complete
  const preparedEntriesByCandidate = new Map<McpDietCandidate, McpDietBackupEntry>();
  const preparedTomlNextByFile = new Map<string, string>();

  for (const group of byFile.values()) {
    if (group.format === 'toml') {
      let currentToml = tomlCache.get(path.resolve(group.filePath)) ?? fs.readFileSync(group.filePath, 'utf8');
      for (const cand of group.items) {
        const stripped = stripCodexTomlMcpServer(currentToml, cand.name);
        if (!stripped.removed || !stripped.rawTomlBlock) {
          skipped.push({
            agent: cand.agent,
            name: cand.name,
            sourcePath: cand.sourcePath,
            reasonCode: 'not-found',
            reason: `Server "[mcp_servers.${cand.name}]" not found in ${cand.sourcePath}`,
            estimatedSchemaTokens: cand.estimatedSchemaTokens,
          });
          continue;
        }
        currentToml = stripped.nextToml;
        const entry: McpDietBackupEntry = {
          id: makeBackupEntryId(cand.agent, cand.name, cand.sourcePath, cand.configKeyPath),
          agent: cand.agent,
          name: cand.name,
          proxyKey: cand.proxyKey,
          sourcePath: cand.sourcePath,
          configFormat: 'toml',
          configKeyPath: cand.configKeyPath,
          rawTomlBlock: stripped.rawTomlBlock,
          migratedAt: nowIso,
        };
        preparedEntriesByCandidate.set(cand, entry);
      }
      const upserted = upsertCodexTomlManagedMcpServer(
        currentToml,
        PROXY_SERVER_NAME,
        plan.proxyLaunchSpec,
        CODEX_PROXY_MARKERS
      );
      preparedTomlNextByFile.set(path.resolve(group.filePath), upserted.nextToml);
    } else {
      for (const cand of group.items) {
        const entry: McpDietBackupEntry = {
          id: makeBackupEntryId(cand.agent, cand.name, cand.sourcePath, cand.configKeyPath),
          agent: cand.agent,
          name: cand.name,
          proxyKey: cand.proxyKey,
          sourcePath: cand.sourcePath,
          configFormat: 'json',
          configKeyPath: cand.configKeyPath,
          rawEntry: cand.rawEntry,
          migratedAt: nowIso,
        };
        preparedEntriesByCandidate.set(cand, entry);
      }
    }
  }

  const readyCandidates = validatedCandidates.filter((c) => preparedEntriesByCandidate.has(c));
  if (readyCandidates.length === 0) {
    plan = recomputePlanStats({ ...plan, candidates: [], skipped });
    return {
      applied: true,
      plan,
      migrated: [],
      indexedServers,
      skipped,
      updatedFiles: [],
      proxyConfigPath,
      proxyIndexPath,
      backupPath,
      warnings,
    };
  }

  // Merge into proxyConfig & backup (preserving existing original backup entries!)
  const newlyBackedUpKeys = new Set<string>();
  const addedBackupEntries: McpDietBackupEntry[] = [];

  for (const cand of readyCandidates) {
    const existingUpstream = proxyConfig.servers[cand.proxyKey];
    const mergedAgents = [
      ...new Set([...(existingUpstream?.originalAgents ?? []), cand.agent]),
    ];
    const upstreamCfg: ProxyUpstreamServerConfig = {
      command: cand.command,
      ...(cand.args && cand.args.length > 0 ? { args: cand.args } : {}),
      ...(cand.env ? { env: cand.env } : {}),
      ...(cand.cwd ? { cwd: cand.cwd } : {}),
      originalAgents: mergedAgents,
    };
    proxyConfig.servers[cand.proxyKey] = upstreamCfg;

    const entry = preparedEntriesByCandidate.get(cand)!;
    const bKey = makeBackupEntryKey(entry.agent, entry.name, entry.sourcePath, entry.configKeyPath);
    if (!existingBackupKeys.has(bKey)) {
      backup.entries.push(entry);
      existingBackupKeys.add(bKey);
      newlyBackedUpKeys.add(bKey);
      addedBackupEntries.push(entry);
    }
  }

  // Atomic backup-first writes before mutating client configs
  proxyConfig.updatedAt = nowIso;
  writeMcpProxyConfig(proxyConfigPath, proxyConfig);
  writeMcpDietBackup(opts.homeDir, backup);

  // Step 3: Safely rewrite each affected client config file
  const migrated: McpDietBackupEntry[] = [];
  const updatedFiles: string[] = [];
  const failedBackupKeys = new Set<string>();

  for (const group of byFile.values()) {
    const groupItems = group.items.filter((c) => preparedEntriesByCandidate.has(c));
    if (groupItems.length === 0) continue;

    if (group.format === 'json') {
      const parsed = safeReadJsonObject(group.filePath);
      if (!parsed.ok) {
        for (const cand of groupItems) {
          const bKey = makeBackupEntryKey(cand.agent, cand.name, cand.sourcePath, cand.configKeyPath);
          failedBackupKeys.add(bKey);
          skipped.push({
            agent: cand.agent,
            name: cand.name,
            sourcePath: cand.sourcePath,
            reasonCode: 'jsonc-protected',
            reason: `Preserved ${cand.sourcePath} untouched: ${parsed.error}`,
            estimatedSchemaTokens: cand.estimatedSchemaTokens,
          });
        }
        continue;
      }

      const keyPathsTouched = new Map<string, AgentId>();
      for (const cand of groupItems) {
        const container = resolveJsonKeyContainer(parsed.data, cand.configKeyPath, false);
        if (!container || !Object.prototype.hasOwnProperty.call(container, cand.name)) {
          continue;
        }
        delete container[cand.name];
        keyPathsTouched.set(cand.configKeyPath, cand.agent);
      }

      for (const [keyPath, agent] of keyPathsTouched.entries()) {
        const container = resolveJsonKeyContainer(parsed.data, keyPath, true);
        if (container) {
          container[PROXY_SERVER_NAME] = buildJsonProxyEntry(agent, keyPath, plan.proxyLaunchSpec);
          const tKey = makeProxyTargetKey(group.filePath, 'json', keyPath);
          if (!existingProxyTargets.has(tKey)) {
            backup.injectedProxies.push({
              agent,
              sourcePath: group.filePath,
              configFormat: 'json',
              configKeyPath: keyPath,
              injectedAt: nowIso,
            });
            existingProxyTargets.add(tKey);
          }
        }
      }

      try {
        atomicWriteJson(group.filePath, parsed.data);
        updatedFiles.push(group.filePath);
        for (const cand of groupItems) {
          migrated.push(preparedEntriesByCandidate.get(cand)!);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const cand of groupItems) {
          const bKey = makeBackupEntryKey(cand.agent, cand.name, cand.sourcePath, cand.configKeyPath);
          failedBackupKeys.add(bKey);
          skipped.push({
            agent: cand.agent,
            name: cand.name,
            sourcePath: cand.sourcePath,
            reasonCode: 'write-error',
            reason: `Failed writing ${group.filePath}: ${msg}`,
            estimatedSchemaTokens: cand.estimatedSchemaTokens,
          });
        }
      }
      continue;
    }

    // Codex TOML rewrite
    const nextToml = preparedTomlNextByFile.get(path.resolve(group.filePath));
    if (nextToml === undefined) continue;
    try {
      atomicWriteFile(group.filePath, nextToml);
      updatedFiles.push(group.filePath);
      const tKey = makeProxyTargetKey(group.filePath, 'toml', `mcp_servers.${PROXY_SERVER_NAME}`);
      if (!existingProxyTargets.has(tKey)) {
        backup.injectedProxies.push({
          agent: groupItems[0].agent,
          sourcePath: group.filePath,
          configFormat: 'toml',
          configKeyPath: `mcp_servers.${PROXY_SERVER_NAME}`,
          injectedAt: nowIso,
        });
        existingProxyTargets.add(tKey);
      }
      for (const cand of groupItems) {
        migrated.push(preparedEntriesByCandidate.get(cand)!);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const cand of groupItems) {
        const bKey = makeBackupEntryKey(cand.agent, cand.name, cand.sourcePath, cand.configKeyPath);
        failedBackupKeys.add(bKey);
        skipped.push({
          agent: cand.agent,
          name: cand.name,
          sourcePath: cand.sourcePath,
          reasonCode: 'write-error',
          reason: `Failed writing ${group.filePath}: ${msg}`,
          estimatedSchemaTokens: cand.estimatedSchemaTokens,
        });
      }
    }
  }

  // Roll back newly-added backup entries for any file write failures, and persist final injectedProxies
  if (failedBackupKeys.size > 0) {
    backup.entries = backup.entries.filter((e) => {
      const k = makeBackupEntryKey(e.agent, e.name, e.sourcePath, e.configKeyPath);
      return !(newlyBackedUpKeys.has(k) && failedBackupKeys.has(k));
    });
  }
  writeMcpDietBackup(opts.homeDir, backup);

  const migratedIds = new Set(migrated.map((m) => m.id));
  const finalCandidates = readyCandidates.filter((c) => {
    const entry = preparedEntriesByCandidate.get(c);
    return entry ? migratedIds.has(entry.id) : false;
  });
  plan = recomputePlanStats({
    ...plan,
    candidates: finalCandidates,
    skipped,
  });

  return {
    applied: true,
    plan,
    migrated,
    indexedServers,
    skipped,
    updatedFiles,
    proxyConfigPath,
    proxyIndexPath,
    backupPath,
    warnings,
  };
}

/**
 * Losslessly restores all MCP servers migrated by `--diet-mcp --apply`:
 * - Removes `tokenfat-proxy` from all affected JSON & Codex TOML client configs.
 * - Restores every backed-up upstream MCP entry back to its exact file, key path, or TOML block.
 * - Idempotent: NEVER overwrites a user-created server with the same name.
 */
export function restoreMcpDiet(homeDir: string): McpDietRestoreResult {
  const backupPath = getMcpDietBackupPath(homeDir);
  const proxyConfigPath = getMcpProxyConfigPath(homeDir);
  const backup = readMcpDietBackup(homeDir);

  if (backup.entries.length === 0 && backup.injectedProxies.length === 0) {
    return {
      restored: [],
      proxiesRemoved: [],
      skipped: [],
      failed: [],
      backupCleared: false,
    };
  }

  const restored: McpDietBackupEntry[] = [];
  const proxiesRemoved: string[] = [];
  const skipped: Array<{ name: string; agent: AgentId; sourcePath: string; reason: string }> = [];
  const failed: string[] = [];
  const remainingEntries: McpDietBackupEntry[] = [];
  const remainingProxies: McpDietInjectedProxyTarget[] = [];

  // Phase A: Collect all proxy targets (recorded + derived fallback from entries) and remove `tokenfat-proxy`
  const proxyTargetMap = new Map<string, McpDietInjectedProxyTarget>();
  for (const target of backup.injectedProxies) {
    proxyTargetMap.set(
      makeProxyTargetKey(target.sourcePath, target.configFormat, target.configKeyPath),
      target
    );
  }
  for (const entry of backup.entries) {
    const targetKeyPath =
      entry.configFormat === 'toml' ? `mcp_servers.${PROXY_SERVER_NAME}` : entry.configKeyPath;
    const k = makeProxyTargetKey(entry.sourcePath, entry.configFormat, targetKeyPath);
    if (!proxyTargetMap.has(k)) {
      proxyTargetMap.set(k, {
        agent: entry.agent,
        sourcePath: entry.sourcePath,
        configFormat: entry.configFormat,
        configKeyPath: targetKeyPath,
        injectedAt: entry.migratedAt,
      });
    }
  }

  for (const target of proxyTargetMap.values()) {
    if (!fs.existsSync(target.sourcePath)) continue;

    if (target.configFormat === 'json') {
      const parsed = safeReadJsonObject(target.sourcePath);
      if (!parsed.ok) {
        failed.push(`Remove ${PROXY_SERVER_NAME} from ${target.sourcePath}: ${parsed.error}`);
        remainingProxies.push(target);
        continue;
      }
      const container = resolveJsonKeyContainer(parsed.data, target.configKeyPath, false);
      if (container && Object.prototype.hasOwnProperty.call(container, PROXY_SERVER_NAME)) {
        delete container[PROXY_SERVER_NAME];
        try {
          atomicWriteJson(target.sourcePath, parsed.data);
          proxiesRemoved.push(`${target.sourcePath} (${target.configKeyPath})`);
        } catch (err) {
          failed.push(
            `Remove ${PROXY_SERVER_NAME} from ${target.sourcePath}: ${err instanceof Error ? err.message : String(err)}`
          );
          remainingProxies.push(target);
        }
      }
      continue;
    }

    // Codex TOML proxy removal
    try {
      const rawToml = fs.readFileSync(target.sourcePath, 'utf8');
      const cleaned = removeCodexTomlManagedMcpServer(rawToml, PROXY_SERVER_NAME, CODEX_PROXY_MARKERS);
      if (cleaned.removed) {
        atomicWriteFile(target.sourcePath, cleaned.nextToml);
        proxiesRemoved.push(`${target.sourcePath} ([mcp_servers.${PROXY_SERVER_NAME}])`);
      }
    } catch (err) {
      failed.push(
        `Remove ${PROXY_SERVER_NAME} from ${target.sourcePath}: ${err instanceof Error ? err.message : String(err)}`
      );
      remainingProxies.push(target);
    }
  }

  // Phase B: Restore every backed-up upstream MCP server losslessly
  for (const entry of backup.entries) {
    if (entry.configFormat === 'json') {
      const parsed = safeReadJsonObject(entry.sourcePath);
      if (!parsed.ok) {
        failed.push(`${entry.name} (${entry.agent}): ${parsed.error}`);
        remainingEntries.push(entry);
        continue;
      }

      const existingContainer = resolveJsonKeyContainer(parsed.data, entry.configKeyPath, false);
      if (existingContainer && Object.prototype.hasOwnProperty.call(existingContainer, entry.name)) {
        skipped.push({
          name: entry.name,
          agent: entry.agent,
          sourcePath: entry.sourcePath,
          reason: `Server "${entry.name}" already exists at ${entry.configKeyPath} (preserved without overwriting)`,
        });
        remainingEntries.push(entry);
        continue;
      }

      const targetContainer = resolveJsonKeyContainer(parsed.data, entry.configKeyPath, true);
      if (!targetContainer) {
        failed.push(`${entry.name} (${entry.agent}): invalid configKeyPath "${entry.configKeyPath}"`);
        remainingEntries.push(entry);
        continue;
      }

      try {
        targetContainer[entry.name] = entry.rawEntry;
        atomicWriteJson(entry.sourcePath, parsed.data);
        restored.push(entry);
      } catch (err) {
        failed.push(
          `${entry.name} (${entry.agent}): ${err instanceof Error ? err.message : String(err)}`
        );
        remainingEntries.push(entry);
      }
      continue;
    }

    // Codex TOML restoration
    if (!entry.rawTomlBlock || !entry.rawTomlBlock.trim()) {
      failed.push(`${entry.name} (${entry.agent}): missing backed-up TOML block`);
      continue;
    }

    let currentToml = '';
    if (fs.existsSync(entry.sourcePath)) {
      try {
        currentToml = fs.readFileSync(entry.sourcePath, 'utf8');
      } catch (err) {
        failed.push(
          `${entry.name} (${entry.agent}): ${err instanceof Error ? err.message : String(err)}`
        );
        remainingEntries.push(entry);
        continue;
      }
    }

    if (hasCodexTomlMcpServer(currentToml, entry.name)) {
      skipped.push({
        name: entry.name,
        agent: entry.agent,
        sourcePath: entry.sourcePath,
        reason: `Server "[mcp_servers.${entry.name}]" already exists in ${entry.sourcePath} (preserved without overwriting)`,
      });
      remainingEntries.push(entry);
      continue;
    }

    try {
      const nextToml = appendCodexTomlMcpBlock(currentToml, entry.rawTomlBlock);
      atomicWriteFile(entry.sourcePath, nextToml);
      restored.push(entry);
    } catch (err) {
      failed.push(
        `${entry.name} (${entry.agent}): ${err instanceof Error ? err.message : String(err)}`
      );
      remainingEntries.push(entry);
    }
  }

  // Phase C: Clean up mcp-proxy.json & mcp-diet-backup.json
  const stillNeededProxyKeys = new Set(remainingEntries.map((e) => e.proxyKey));
  if (fs.existsSync(proxyConfigPath)) {
    const proxyCfg = readMcpProxyConfig(proxyConfigPath);
    let proxyChanged = false;
    for (const restoredEntry of restored) {
      if (!stillNeededProxyKeys.has(restoredEntry.proxyKey) && restoredEntry.proxyKey in proxyCfg.servers) {
        delete proxyCfg.servers[restoredEntry.proxyKey];
        proxyChanged = true;
      }
    }
    if (Object.keys(proxyCfg.servers).length === 0) {
      try {
        fs.unlinkSync(proxyConfigPath);
      } catch {
        // ignore
      }
    } else if (proxyChanged) {
      proxyCfg.updatedAt = new Date().toISOString();
      writeMcpProxyConfig(proxyConfigPath, proxyCfg);
    }
  }

  let backupCleared = false;
  if (remainingEntries.length === 0 && remainingProxies.length === 0) {
    if (fs.existsSync(backupPath)) {
      try {
        fs.unlinkSync(backupPath);
        backupCleared = true;
      } catch {
        writeMcpDietBackup(homeDir, { version: 1, entries: [], injectedProxies: [] });
      }
    }
  } else {
    writeMcpDietBackup(homeDir, {
      version: 1,
      entries: remainingEntries,
      injectedProxies: remainingProxies,
    });
  }

  return {
    restored,
    proxiesRemoved,
    skipped,
    failed,
    backupCleared,
  };
}
