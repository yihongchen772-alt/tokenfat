import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, AuditReport, FatGrade, NormalizedSession } from '../types.js';
import { getModelPricing } from '../pricing.js';
import { estimateTokens } from '../utils/tokens.js';
import { isManagedAntigravityRuleText } from '../cure/hygiene-rules.js';
import { isSelfTrimmedCommand } from '../utils/shell-trim.js';
import {
  getAntigravityConfigDir,
  getClaudeDesktopConfigPath,
  safeReadJsonObject,
  safeStat,
} from '../utils/paths.js';
import {
  parseCodexTomlMcpServers,
  parseJsonMcpServerEntry,
  parseJsonObjectLenient,
} from '../utils/mcp-config.js';
import { auditToolCompounding } from '../auditors/tool-compound.js';
import { readMcpDiskCache, readProbeCacheFile, computeProbeCacheKey } from '../auditors/mcp-probe.js';

export const DEFAULT_MAX_LEDGER_BYTES = 10 * 1024 * 1024; // 10 MB
export const DEFAULT_COMPOUNDING_TURNS = 4; // Conservative cached carry-over turns after initial ingestion
export const ROUTER_TOKENFAT_MCP_TOKENS = 106; // Measured single-tool `tokenfat` MCP router schema
export const LEGACY_TOKENFAT_MCP_DEFAULT_TOKENS = 893; // Measured legacy v0.6.x 6-tool `tokenfat` MCP schema

const ELEPHANT_THRESHOLD = 180_000;
const MAX_STORED_BASELINES = 50;
const MAX_ARCHIVED_TOP_EVENTS = 25;
const HYGIENE_START_MARKER = '<!-- tokenfat:hygiene:start -->';
const HYGIENE_END_MARKER = '<!-- tokenfat:hygiene:end -->';

// ---------------------------------------------------------------------------
// Path & Atomic Write Helpers
// ---------------------------------------------------------------------------

export function getTokenfatDir(homeDir: string): string {
  return path.join(homeDir, '.tokenfat');
}

export function getBaselinesPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'baselines.json');
}

export function getSavingsLedgerPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'savings.jsonl');
}

export function getLedgerArchivePath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'ledger-archive.json');
}

export function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n');
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function toUtcDayKey(ts: number): string {
  const d = new Date(Number.isFinite(ts) && ts > 0 ? ts : Date.now());
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Shared Forensic Metric Aggregation (Baseline Snapshot + --compare)
// ---------------------------------------------------------------------------

export interface BaselineAgentSlice {
  sessions: number;
  turns: number;
  avgContextTokensPerTurn: number;
  elephantSessionCount: number;
  elephantSharePct: number;
  avgCostPerSessionUsd: number;
  totalCostUsd: number;
  cacheHitRatePct: number;
  toolCompoundSharePct: number;
}

export interface BaselineModelSlice {
  sessions: number;
  turns: number;
  avgContextTokensPerTurn: number;
  avgCostPerSessionUsd: number;
  totalCostUsd: number;
  cacheHitRatePct: number;
}

export interface ForensicSliceMetrics {
  sessionCount: number;
  turnCount: number;
  avgContextTokensPerTurn: number;
  elephantSessionCount: number;
  elephantSharePct: number;
  avgCostPerSessionUsd: number;
  totalCostUsd: number;
  cacheHitRatePct: number;
  toolCompoundSharePct: number;
  byAgent: Partial<Record<AgentId, BaselineAgentSlice>>;
  byModel: Record<string, BaselineModelSlice>;
}

function computeCacheHitPctForSessions(sessions: NormalizedSession[]): number {
  let cacheRead = 0;
  let promptBasis = 0;

  for (const s of sessions) {
    let turnCacheRead = 0;
    let turnPromptBasis = 0;
    for (const turn of s.turns) {
      turnCacheRead += turn.usage.cacheReadTokens;
      turnPromptBasis +=
        turn.usage.inputTokens +
        turn.usage.cacheReadTokens +
        turn.usage.cacheWrite5mTokens +
        turn.usage.cacheWrite1hTokens;
    }
    if (turnPromptBasis > 0) {
      cacheRead += turnCacheRead;
      promptBasis += turnPromptBasis;
    } else {
      cacheRead += s.totalUsage.cacheReadTokens;
      promptBasis +=
        s.totalUsage.inputTokens +
        s.totalUsage.cacheReadTokens +
        s.totalUsage.cacheWrite5mTokens +
        s.totalUsage.cacheWrite1hTokens;
    }
  }

  return promptBasis > 0 ? round1((cacheRead / promptBasis) * 100) : 0;
}

function computeToolCompoundSharePct(
  sessions: NormalizedSession[],
  totalContextAcrossTurns: number,
  totalCostUsd: number
): number {
  if (sessions.length === 0) return 0;
  const toolRes = auditToolCompounding(sessions);
  if (toolRes.totalWastedTokens <= 0 && toolRes.totalWastedCostUsd <= 0) return 0;

  if (totalContextAcrossTurns > 0) {
    return Math.min(100, round1((toolRes.totalWastedTokens / totalContextAcrossTurns) * 100));
  }
  if (totalCostUsd > 0) {
    return Math.min(100, round1((toolRes.totalWastedCostUsd / totalCostUsd) * 100));
  }
  return 0;
}

function primaryModelOfSession(s: NormalizedSession): string {
  if (s.model && s.model.trim() && s.model !== 'unknown') return s.model.trim();
  const counts = new Map<string, number>();
  for (const t of s.turns) {
    const m = (t.model || '').trim();
    if (!m || m === 'unknown') continue;
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  let best = 'unknown';
  let bestCount = 0;
  for (const [m, cnt] of counts) {
    if (cnt > bestCount) {
      best = m;
      bestCount = cnt;
    }
  }
  return best;
}

function computeCoreSliceStats(sessions: NormalizedSession[]): {
  sessionCount: number;
  turnCount: number;
  totalContextAcrossTurns: number;
  avgContextTokensPerTurn: number;
  elephantSessionCount: number;
  elephantSharePct: number;
  avgCostPerSessionUsd: number;
  totalCostUsd: number;
  cacheHitRatePct: number;
  toolCompoundSharePct: number;
} {
  if (sessions.length === 0) {
    return {
      sessionCount: 0,
      turnCount: 0,
      totalContextAcrossTurns: 0,
      avgContextTokensPerTurn: 0,
      elephantSessionCount: 0,
      elephantSharePct: 0,
      avgCostPerSessionUsd: 0,
      totalCostUsd: 0,
      cacheHitRatePct: 0,
      toolCompoundSharePct: 0,
    };
  }

  let turnCount = 0;
  let totalContextAcrossTurns = 0;
  let elephantSessionCount = 0;
  let totalCostUsd = 0;

  for (const s of sessions) {
    let peakCtx = 0;
    for (const turn of s.turns) {
      turnCount++;
      totalContextAcrossTurns += turn.contextWindowUsed;
      if (turn.contextWindowUsed > peakCtx) peakCtx = turn.contextWindowUsed;
    }
    if (peakCtx >= ELEPHANT_THRESHOLD) elephantSessionCount++;
    totalCostUsd += s.totalCostUsd;
  }

  const sessionCount = sessions.length;
  const cacheHitRatePct = computeCacheHitPctForSessions(sessions);
  const toolCompoundSharePct = computeToolCompoundSharePct(
    sessions,
    totalContextAcrossTurns,
    totalCostUsd
  );

  return {
    sessionCount,
    turnCount,
    totalContextAcrossTurns,
    avgContextTokensPerTurn: turnCount > 0 ? Math.round(totalContextAcrossTurns / turnCount) : 0,
    elephantSessionCount,
    elephantSharePct: round1((elephantSessionCount / sessionCount) * 100),
    avgCostPerSessionUsd: round4(totalCostUsd / sessionCount),
    totalCostUsd: round4(totalCostUsd),
    cacheHitRatePct,
    toolCompoundSharePct,
  };
}

/**
 * Computes normalized forensic metrics overall, byAgent, and byModel.
 * Shared by both permanent BaselineSnapshot creation and live Before-vs-After comparison
 * so frozen baselines and live logs are 100% mathematically consistent.
 */
export function computeForensicSliceMetrics(sessions: NormalizedSession[]): ForensicSliceMetrics {
  const forensic = sessions.filter((s) => s.mode === 'forensic' && s.turns.length > 0);
  const overall = computeCoreSliceStats(forensic);

  const agentGroups = new Map<AgentId, NormalizedSession[]>();
  const modelGroups = new Map<string, NormalizedSession[]>();

  for (const s of forensic) {
    const aList = agentGroups.get(s.agent) ?? [];
    aList.push(s);
    agentGroups.set(s.agent, aList);

    const modelKey = primaryModelOfSession(s);
    const mList = modelGroups.get(modelKey) ?? [];
    mList.push(s);
    modelGroups.set(modelKey, mList);
  }

  const byAgent: Partial<Record<AgentId, BaselineAgentSlice>> = {};
  for (const [agent, list] of agentGroups) {
    const st = computeCoreSliceStats(list);
    byAgent[agent] = {
      sessions: st.sessionCount,
      turns: st.turnCount,
      avgContextTokensPerTurn: st.avgContextTokensPerTurn,
      elephantSessionCount: st.elephantSessionCount,
      elephantSharePct: st.elephantSharePct,
      avgCostPerSessionUsd: st.avgCostPerSessionUsd,
      totalCostUsd: st.totalCostUsd,
      cacheHitRatePct: st.cacheHitRatePct,
      toolCompoundSharePct: st.toolCompoundSharePct,
    };
  }

  const byModel: Record<string, BaselineModelSlice> = {};
  for (const [model, list] of modelGroups) {
    const st = computeCoreSliceStats(list);
    byModel[model] = {
      sessions: st.sessionCount,
      turns: st.turnCount,
      avgContextTokensPerTurn: st.avgContextTokensPerTurn,
      avgCostPerSessionUsd: st.avgCostPerSessionUsd,
      totalCostUsd: st.totalCostUsd,
      cacheHitRatePct: st.cacheHitRatePct,
    };
  }

  return {
    sessionCount: overall.sessionCount,
    turnCount: overall.turnCount,
    avgContextTokensPerTurn: overall.avgContextTokensPerTurn,
    elephantSessionCount: overall.elephantSessionCount,
    elephantSharePct: overall.elephantSharePct,
    avgCostPerSessionUsd: overall.avgCostPerSessionUsd,
    totalCostUsd: overall.totalCostUsd,
    cacheHitRatePct: overall.cacheHitRatePct,
    toolCompoundSharePct: overall.toolCompoundSharePct,
    byAgent,
    byModel,
  };
}

// ---------------------------------------------------------------------------
// Permanent Baseline Snapshots (~/.tokenfat/baselines.json)
// ---------------------------------------------------------------------------

export interface BaselineSnapshot {
  id: string;
  label: string;
  createdAt: string;
  windowDays: number;
  totalSessions: number;
  forensicSessions: number;
  totalTurns: number;
  avgContextTokensPerTurn: number;
  elephantSessionCount?: number;
  elephantSharePct: number;
  avgCostPerSessionUsd: number;
  cacheHitRatePct: number;
  toolCompoundSharePct: number;
  totalCostUsd: number;
  totalWastedCostUsd: number;
  fatPct: number;
  grade: FatGrade;
  byAgent: Partial<Record<AgentId, BaselineAgentSlice>>;
  byModel: Record<string, BaselineModelSlice>;
  selfOverheadTokensPerTurn: number;
}

export interface BaselinesStore {
  version: 1;
  activeBaselineId?: string;
  snapshots: BaselineSnapshot[];
}

export function readBaselinesStore(homeDir: string): BaselinesStore {
  const p = getBaselinesPath(homeDir);
  const parsed = safeReadJsonObject(p);
  if (!parsed.ok || !parsed.exists) {
    return { version: 1, snapshots: [] };
  }
  const rawSnaps = Array.isArray(parsed.data.snapshots) ? parsed.data.snapshots : [];
  const snapshots: BaselineSnapshot[] = [];
  for (const item of rawSnaps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.createdAt !== 'string') continue;
    snapshots.push(obj as unknown as BaselineSnapshot);
  }
  return {
    version: 1,
    activeBaselineId:
      typeof parsed.data.activeBaselineId === 'string' && parsed.data.activeBaselineId
        ? parsed.data.activeBaselineId
        : undefined,
    snapshots,
  };
}

export function readBaselines(homeDir: string): BaselineSnapshot[] {
  return readBaselinesStore(homeDir).snapshots;
}

export function getActiveBaseline(homeDir: string, preferredId?: string): BaselineSnapshot | undefined {
  const store = readBaselinesStore(homeDir);
  if (store.snapshots.length === 0) return undefined;
  if (preferredId) {
    const exact = store.snapshots.find((s) => s.id === preferredId);
    if (exact) return exact;
  }
  if (store.activeBaselineId) {
    const active = store.snapshots.find((s) => s.id === store.activeBaselineId);
    if (active) return active;
  }
  return store.snapshots[store.snapshots.length - 1];
}

export function buildBaselineSnapshot(
  report: AuditReport,
  opts?: {
    homeDir?: string;
    id?: string;
    label?: string;
    createdAt?: string;
    sessionsOverride?: NormalizedSession[];
    selfOverheadTokensPerTurn?: number;
  }
): BaselineSnapshot {
  const targetSessions = opts?.sessionsOverride ?? report.sessions;
  const metrics = computeForensicSliceMetrics(targetSessions);
  const createdAt = opts?.createdAt || new Date().toISOString();
  const id =
    opts?.id ||
    `baseline-${createdAt.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const label = opts?.label || 'snapshot';
  const selfOverheadTokensPerTurn =
    typeof opts?.selfOverheadTokensPerTurn === 'number'
      ? Math.max(0, Math.round(opts.selfOverheadTokensPerTurn))
      : opts?.homeDir
        ? estimateSelfOverhead(opts.homeDir).tokensPerTurn
        : 0;

  return {
    id,
    label,
    createdAt,
    windowDays: report.windowDays,
    totalSessions: opts?.sessionsOverride ? opts.sessionsOverride.length : report.totalSessions,
    forensicSessions: metrics.sessionCount,
    totalTurns: metrics.turnCount > 0 ? metrics.turnCount : report.totalTurns,
    avgContextTokensPerTurn: metrics.avgContextTokensPerTurn,
    elephantSessionCount: metrics.elephantSessionCount,
    elephantSharePct: metrics.elephantSharePct,
    avgCostPerSessionUsd: metrics.avgCostPerSessionUsd,
    cacheHitRatePct: metrics.sessionCount > 0 ? metrics.cacheHitRatePct : round1(report.cacheHitRatePct),
    toolCompoundSharePct: metrics.toolCompoundSharePct,
    totalCostUsd: metrics.sessionCount > 0 ? metrics.totalCostUsd : round4(report.totalCostUsd),
    totalWastedCostUsd: round4(report.totalWastedCostUsd),
    fatPct: round1(report.fatPct),
    grade: report.grade,
    byAgent: metrics.byAgent,
    byModel: metrics.byModel,
    selfOverheadTokensPerTurn,
  };
}

export function saveBaselineSnapshot(
  homeDir: string,
  snapshot: BaselineSnapshot,
  opts?: { setAsActive?: boolean; maxSnapshots?: number }
): BaselineSnapshot {
  const store = readBaselinesStore(homeDir);
  const maxSnaps = Math.max(2, opts?.maxSnapshots ?? MAX_STORED_BASELINES);

  const existingIdx = store.snapshots.findIndex((s) => s.id === snapshot.id);
  if (existingIdx >= 0) {
    store.snapshots[existingIdx] = snapshot;
  } else {
    store.snapshots.push(snapshot);
  }

  if (opts?.setAsActive || !store.activeBaselineId) {
    store.activeBaselineId = snapshot.id;
  }

  // Bound snapshot history while NEVER evicting the active pre-install baseline
  if (store.snapshots.length > maxSnaps) {
    const active = store.activeBaselineId
      ? store.snapshots.find((s) => s.id === store.activeBaselineId)
      : undefined;
    const tail = store.snapshots.slice(-(maxSnaps - (active ? 1 : 0)));
    if (active && !tail.some((s) => s.id === active.id)) {
      store.snapshots = [active, ...tail];
    } else {
      store.snapshots = store.snapshots.slice(-maxSnaps);
    }
  }

  atomicWriteJson(getBaselinesPath(homeDir), store);
  return snapshot;
}

/**
 * Freezes a permanent pre-install baseline snapshot during `--cure --apply` ONLY if
 * the current install cycle does not already have one — repeated `--cure --apply` calls
 * never overwrite the original pre-install baseline.
 */
export function freezePreInstallBaseline(
  homeDir: string,
  report: AuditReport,
  existingBaselineId?: string,
  opts?: {
    installedAt?: string;
    label?: string;
    selfOverheadTokensPerTurn?: number;
  }
): { frozen: boolean; snapshot?: BaselineSnapshot } {
  if (existingBaselineId) {
    const existing = readBaselines(homeDir).find((s) => s.id === existingBaselineId);
    if (existing) {
      return { frozen: false, snapshot: existing };
    }
  }

  // If upgrading an existing install that lacked a baselineId, prefer pre-install sessions when available
  let sessionsForBaseline = report.sessions;
  if (opts?.installedAt) {
    const installedMs = Date.parse(opts.installedAt);
    if (Number.isFinite(installedMs)) {
      const preOnly = report.sessions.filter(
        (s) => s.mode === 'forensic' && s.turns.length > 0 && s.startedAt > 0 && s.startedAt < installedMs
      );
      if (preOnly.length > 0) {
        sessionsForBaseline = preOnly;
      }
    }
  }

  const forensicCount = sessionsForBaseline.filter(
    (s) => s.mode === 'forensic' && s.turns.length > 0
  ).length;
  if (forensicCount === 0) {
    return { frozen: false };
  }

  const snapshot = buildBaselineSnapshot(report, {
    homeDir,
    label: opts?.label || 'pre-cure-auto',
    sessionsOverride: sessionsForBaseline,
    selfOverheadTokensPerTurn: opts?.selfOverheadTokensPerTurn,
  });
  saveBaselineSnapshot(homeDir, snapshot, { setAsActive: true });
  return { frozen: true, snapshot };
}

// ---------------------------------------------------------------------------
// Bounded Event Ledger & Circular Archive (~/.tokenfat/savings.jsonl + ledger-archive.json)
// ---------------------------------------------------------------------------

export interface GainEvent {
  ts: number;
  kind: string;
  target?: string;
  compressor?: string;
  model?: string;
  client?: AgentId | string;
  rawChars?: number;
  keptChars?: number;
  rawTokens?: number;
  keptTokens?: number;
  savedTokens: number;
  remainingTurnsEst?: number;
  spillId?: string;
}

export interface ArchivedAggregateBucket {
  /** UTC date YYYY-MM-DD (or YYYY-MM for >365d rollup) */
  day: string;
  minTs: number;
  maxTs: number;
  kind: string;
  compressor: string;
  model: string;
  client: string;
  totalEvents: number;
  savingEvents: number;
  rawTokens: number;
  keptTokens: number;
  savedTokens: number;
  /** Carry-over compounded tokens (savedTokens * remainingTurns) */
  compoundedCarryTokens: number;
  /** Total gross tokens (savedTokens + compoundedCarryTokens) */
  grossTokens: number;
  directUsd: number;
  compoundedCarryUsd: number;
}

export interface LedgerArchive {
  version: 1;
  updatedAt: string;
  compactionCount: number;
  totalArchivedRecords: number;
  buckets: ArchivedAggregateBucket[];
  topEvents: GainEvent[];
}

export interface RecordGainOptions {
  maxBytes?: number;
  /** Default false; set true to skip compaction check even if over maxBytes */
  skipCompaction?: boolean;
}

export interface LedgerCompactionResult {
  compacted: boolean;
  archivedRecords: number;
  retainedRecords: number;
  activeBytesBefore: number;
  activeBytesAfter: number;
}

function inferCompressor(kind: string, compressor?: string): string {
  if (compressor && compressor.trim()) return compressor.trim();
  switch (kind) {
    case 'noise-file-block':
      return 'lockfile-guard';
    case 'shell-trim':
      return 'shell-trim';
    case 'compact-anchor':
      return 'compact-anchor';
    case 'compact-anchor-restore':
      return 'compact-anchor-restore';
    default:
      return kind || 'unknown';
  }
}

function inferModelForEvent(ev: { model?: string; client?: string }, fallbackModel?: string): string {
  if (ev.model && ev.model.trim()) return ev.model.trim();
  if (fallbackModel && fallbackModel.trim()) return fallbackModel.trim();
  switch ((ev.client || '').toLowerCase()) {
    case 'codex':
      return 'gpt-5-codex';
    case 'gemini':
    case 'antigravity':
      return 'gemini-2.5-pro';
    case 'opencode':
      return 'claude-sonnet-4-6';
    case 'claude':
      return 'claude-sonnet-4-6';
    default:
      return '';
  }
}

export function normalizeGainEvent(raw: Record<string, unknown>): GainEvent | null {
  const kind = typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : '';
  if (!kind && typeof raw.savedTokens !== 'number') return null;

  const tsNum = Number(raw.ts);
  const ts = Number.isFinite(tsNum) && tsNum > 0 ? Math.round(tsNum) : Date.now();
  const rawChars =
    typeof raw.rawChars === 'number' && Number.isFinite(raw.rawChars) && raw.rawChars >= 0
      ? Math.round(raw.rawChars)
      : undefined;
  const keptChars =
    typeof raw.keptChars === 'number' && Number.isFinite(raw.keptChars) && raw.keptChars >= 0
      ? Math.round(raw.keptChars)
      : undefined;

  let rawTokens =
    typeof raw.rawTokens === 'number' && Number.isFinite(raw.rawTokens) && raw.rawTokens >= 0
      ? Math.round(raw.rawTokens)
      : undefined;
  let keptTokens =
    typeof raw.keptTokens === 'number' && Number.isFinite(raw.keptTokens) && raw.keptTokens >= 0
      ? Math.round(raw.keptTokens)
      : undefined;

  if (rawTokens === undefined && rawChars !== undefined) {
    rawTokens = Math.round(rawChars / 3.8);
  }
  if (keptTokens === undefined && keptChars !== undefined) {
    keptTokens = Math.round(keptChars / 3.8);
  }

  let savedTokens: number;
  if (typeof raw.savedTokens === 'number' && Number.isFinite(raw.savedTokens)) {
    savedTokens = Math.max(0, Math.round(raw.savedTokens));
  } else if (rawTokens !== undefined && keptTokens !== undefined) {
    savedTokens = Math.max(0, rawTokens - keptTokens);
  } else {
    savedTokens = 0;
  }

  if (rawTokens === undefined && savedTokens > 0) {
    rawTokens = savedTokens + (keptTokens ?? 0);
  }

  const remainingTurnsEst =
    typeof raw.remainingTurnsEst === 'number' &&
    Number.isFinite(raw.remainingTurnsEst) &&
    raw.remainingTurnsEst >= 0
      ? Math.min(30, Math.round(raw.remainingTurnsEst * 10) / 10)
      : undefined;

  return {
    ts,
    kind: kind || 'unknown',
    target: typeof raw.target === 'string' && raw.target ? raw.target.slice(0, 160) : undefined,
    compressor:
      typeof raw.compressor === 'string' && raw.compressor.trim()
        ? raw.compressor.trim()
        : inferCompressor(kind || 'unknown'),
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined,
    client: typeof raw.client === 'string' && raw.client.trim() ? raw.client.trim() : undefined,
    rawChars,
    keptChars,
    rawTokens,
    keptTokens,
    savedTokens,
    remainingTurnsEst,
    spillId: typeof raw.spillId === 'string' && raw.spillId.trim() ? raw.spillId.trim() : undefined,
  };
}

function priceGainEvent(
  ev: { savedTokens: number; remainingTurnsEst?: number; model?: string; client?: string },
  defaultRemainingTurns: number,
  fallbackModel?: string
): {
  directTokens: number;
  carryTurns: number;
  carryTokens: number;
  grossTokens: number;
  directUsd: number;
  carryUsd: number;
  grossUsd: number;
  resolvedModel: string;
} {
  const directTokens = Math.max(0, ev.savedTokens);
  const carryTurns =
    typeof ev.remainingTurnsEst === 'number' && Number.isFinite(ev.remainingTurnsEst)
      ? Math.max(0, ev.remainingTurnsEst)
      : defaultRemainingTurns;
  const carryTokens = Math.round(directTokens * carryTurns);
  const grossTokens = directTokens + carryTokens;
  const resolvedModel = inferModelForEvent(ev, fallbackModel);
  const pricing = getModelPricing(resolvedModel);

  // Direct saved tokens avoid Turn-0 input ingestion; carry tokens avoid subsequent prompt-cache reads
  const directUsd = (directTokens / 1_000_000) * pricing.inputPerM;
  const carryUsd = (carryTokens / 1_000_000) * pricing.cacheReadPerM;
  return {
    directTokens,
    carryTurns,
    carryTokens,
    grossTokens,
    directUsd,
    carryUsd,
    grossUsd: directUsd + carryUsd,
    resolvedModel,
  };
}

export function readLedgerArchive(homeDir: string): LedgerArchive {
  const p = getLedgerArchivePath(homeDir);
  const parsed = safeReadJsonObject(p);
  if (!parsed.ok || !parsed.exists) {
    return {
      version: 1,
      updatedAt: '',
      compactionCount: 0,
      totalArchivedRecords: 0,
      buckets: [],
      topEvents: [],
    };
  }
  const buckets = Array.isArray(parsed.data.buckets)
    ? (parsed.data.buckets as ArchivedAggregateBucket[])
    : [];
  const topEvents = Array.isArray(parsed.data.topEvents)
    ? (parsed.data.topEvents as GainEvent[])
    : [];
  return {
    version: 1,
    updatedAt: typeof parsed.data.updatedAt === 'string' ? parsed.data.updatedAt : '',
    compactionCount:
      typeof parsed.data.compactionCount === 'number' ? parsed.data.compactionCount : 0,
    totalArchivedRecords:
      typeof parsed.data.totalArchivedRecords === 'number' ? parsed.data.totalArchivedRecords : 0,
    buckets,
    topEvents,
  };
}

function mergeEventsIntoArchive(archive: LedgerArchive, events: GainEvent[]): LedgerArchive {
  const bucketMap = new Map<string, ArchivedAggregateBucket>();
  for (const b of archive.buckets) {
    const key = `${b.day}\0${b.kind}\0${b.compressor}\0${b.model}\0${b.client}`;
    bucketMap.set(key, { ...b });
  }

  for (const ev of events) {
    const day = toUtcDayKey(ev.ts);
    const compressor = inferCompressor(ev.kind, ev.compressor);
    const model = ev.model?.trim() || '';
    const client = ev.client?.trim() || '';
    const key = `${day}\0${ev.kind}\0${compressor}\0${model}\0${client}`;

    const priced = priceGainEvent(ev, DEFAULT_COMPOUNDING_TURNS);
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = {
        day,
        minTs: ev.ts,
        maxTs: ev.ts,
        kind: ev.kind,
        compressor,
        model,
        client,
        totalEvents: 0,
        savingEvents: 0,
        rawTokens: 0,
        keptTokens: 0,
        savedTokens: 0,
        compoundedCarryTokens: 0,
        grossTokens: 0,
        directUsd: 0,
        compoundedCarryUsd: 0,
      };
      bucketMap.set(key, bucket);
    }

    bucket.minTs = Math.min(bucket.minTs, ev.ts);
    bucket.maxTs = Math.max(bucket.maxTs, ev.ts);
    bucket.totalEvents += 1;
    if (ev.savedTokens > 0) {
      bucket.savingEvents += 1;
    }
    bucket.rawTokens += ev.rawTokens ?? ev.savedTokens;
    bucket.keptTokens += ev.keptTokens ?? 0;
    bucket.savedTokens += priced.directTokens;
    bucket.compoundedCarryTokens += priced.carryTokens;
    bucket.grossTokens += priced.grossTokens;
    bucket.directUsd += priced.directUsd;
    bucket.compoundedCarryUsd += priced.carryUsd;
  }

  const mergedTop = [...archive.topEvents, ...events.filter((e) => e.savedTokens > 0)]
    .sort((a, b) => b.savedTokens - a.savedTokens || b.ts - a.ts)
    .slice(0, MAX_ARCHIVED_TOP_EVENTS);

  const buckets = [...bucketMap.values()].sort(
    (a, b) => a.day.localeCompare(b.day) || a.kind.localeCompare(b.kind)
  );

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    compactionCount: archive.compactionCount + 1,
    totalArchivedRecords: archive.totalArchivedRecords + events.length,
    buckets,
    topEvents: mergedTop,
  };
}

/**
 * Compacts `~/.tokenfat/savings.jsonl` when it exceeds `maxBytes`, rolling older records into
 * `~/.tokenfat/ledger-archive.json` (atomic tmp+rename) while preserving 100% of cumulative totals.
 */
export function compactSavingsLedger(
  homeDir: string,
  opts?: { maxBytes?: number; keepRatio?: number; force?: boolean }
): LedgerCompactionResult {
  const maxBytes = Math.max(256, opts?.maxBytes ?? DEFAULT_MAX_LEDGER_BYTES);
  const keepRatio = Math.max(0.1, Math.min(0.8, opts?.keepRatio ?? 0.5));
  const savingsPath = getSavingsLedgerPath(homeDir);
  const st = safeStat(savingsPath);
  const activeBytesBefore = st?.size ?? 0;

  if (!st || (!opts?.force && activeBytesBefore <= maxBytes)) {
    return {
      compacted: false,
      archivedRecords: 0,
      retainedRecords: 0,
      activeBytesBefore,
      activeBytesAfter: activeBytesBefore,
    };
  }

  let rawText = '';
  try {
    rawText = fs.readFileSync(savingsPath, 'utf8');
  } catch {
    return {
      compacted: false,
      archivedRecords: 0,
      retainedRecords: 0,
      activeBytesBefore,
      activeBytesAfter: activeBytesBefore,
    };
  }

  const lines = rawText.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return {
      compacted: false,
      archivedRecords: 0,
      retainedRecords: 0,
      activeBytesBefore,
      activeBytesAfter: activeBytesBefore,
    };
  }

  const targetRetainBytes = Math.floor(maxBytes * keepRatio);
  const retainedLines: string[] = [];
  let retainedBytes = 0;

  // Walk backwards from newest lines so the freshest records stay in savings.jsonl
  let splitIdx = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf8') + 1;
    if (retainedBytes + lineBytes > targetRetainBytes) {
      // Allow keeping at least 1 newest line ONLY if it alone stays within maxBytes
      if (retainedLines.length === 0 && lineBytes <= maxBytes && lines.length > 1) {
        retainedLines.unshift(lines[i]);
        retainedBytes += lineBytes;
        splitIdx = i;
      }
      break;
    }
    retainedLines.unshift(lines[i]);
    retainedBytes += lineBytes;
    splitIdx = i;
  }

  // If every single line was somehow larger than targetRetainBytes and splitIdx === lines.length, archive all
  const toArchiveLines = lines.slice(0, splitIdx);
  if (toArchiveLines.length === 0) {
    return {
      compacted: false,
      archivedRecords: 0,
      retainedRecords: retainedLines.length,
      activeBytesBefore,
      activeBytesAfter: activeBytesBefore,
    };
  }

  const parsedToArchive: GainEvent[] = [];
  for (const line of toArchiveLines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const norm = normalizeGainEvent(obj);
      if (norm) parsedToArchive.push(norm);
    } catch {
      // skip corrupted line
    }
  }

  const archive = readLedgerArchive(homeDir);
  const nextArchive = mergeEventsIntoArchive(archive, parsedToArchive);

  // Write archive FIRST, then atomically replace active savings.jsonl so history is never lost on crash
  atomicWriteJson(getLedgerArchivePath(homeDir), nextArchive);
  const nextActiveContent = retainedLines.length > 0 ? retainedLines.join('\n') + '\n' : '';
  atomicWriteFile(savingsPath, nextActiveContent);

  return {
    compacted: true,
    archivedRecords: parsedToArchive.length,
    retainedRecords: retainedLines.length,
    activeBytesBefore,
    activeBytesAfter: Buffer.byteLength(nextActiveContent, 'utf8'),
  };
}

/**
 * Appends a gain event to `~/.tokenfat/savings.jsonl` (compatible with existing hook format
 * + extended M4/M7 fields) and automatically compacts into `ledger-archive.json` when exceeding `maxBytes`.
 */
export function recordGainEvent(
  homeDir: string,
  event: Partial<GainEvent> & { kind: string; savedTokens?: number },
  opts?: RecordGainOptions
): { event: GainEvent; compaction: LedgerCompactionResult } {
  const normalized = normalizeGainEvent({
    ts: Date.now(),
    ...event,
  });
  if (!normalized) {
    throw new Error('Invalid gain event');
  }

  const savingsPath = getSavingsLedgerPath(homeDir);
  fs.mkdirSync(path.dirname(savingsPath), { recursive: true });

  // Strip undefined fields for compact JSONL lines
  const compactObj: Record<string, unknown> = {
    ts: normalized.ts,
    kind: normalized.kind,
    savedTokens: normalized.savedTokens,
  };
  if (normalized.target !== undefined) compactObj.target = normalized.target;
  if (normalized.compressor !== undefined) compactObj.compressor = normalized.compressor;
  if (normalized.model !== undefined) compactObj.model = normalized.model;
  if (normalized.client !== undefined) compactObj.client = normalized.client;
  if (normalized.rawChars !== undefined) compactObj.rawChars = normalized.rawChars;
  if (normalized.keptChars !== undefined) compactObj.keptChars = normalized.keptChars;
  if (normalized.rawTokens !== undefined) compactObj.rawTokens = normalized.rawTokens;
  if (normalized.keptTokens !== undefined) compactObj.keptTokens = normalized.keptTokens;
  if (normalized.remainingTurnsEst !== undefined) compactObj.remainingTurnsEst = normalized.remainingTurnsEst;
  if (normalized.spillId !== undefined) compactObj.spillId = normalized.spillId;

  fs.appendFileSync(savingsPath, JSON.stringify(compactObj) + '\n', 'utf8');

  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_LEDGER_BYTES;
  const compaction = opts?.skipCompaction
    ? {
        compacted: false,
        archivedRecords: 0,
        retainedRecords: 0,
        activeBytesBefore: safeStat(savingsPath)?.size ?? 0,
        activeBytesAfter: safeStat(savingsPath)?.size ?? 0,
      }
    : compactSavingsLedger(homeDir, { maxBytes });

  return { event: normalized, compaction };
}

function readActiveGainEvents(homeDir: string, sinceMs: number): GainEvent[] {
  const p = getSavingsLedgerPath(homeDir);
  if (!fs.existsSync(p)) return [];
  const out: GainEvent[] = [];
  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const norm = normalizeGainEvent(obj);
        if (!norm) continue;
        if (sinceMs > 0 && norm.ts < sinceMs) continue;
        out.push(norm);
      } catch {
        // skip bad line
      }
    }
  } catch {
    return [];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Self-Overhead Measurement (Hygiene + Skills + tokenfat MCP Startup Tax)
// ---------------------------------------------------------------------------

export interface ClientSelfOverhead {
  client: AgentId | 'claude-desktop';
  hygieneTokens: number;
  skillTokens: number;
  mcpTokens: number;
  totalTokensPerTurn: number;
  mcpMode: 'none' | 'router' | 'legacy';
  mcpConfigPath?: string;
}

export interface SelfOverheadEstimate {
  tokensPerTurn: number;
  hygieneTokensPerTurn: number;
  skillTokensPerTurn: number;
  mcpTokensPerTurn: number;
  mcpMode: 'none' | 'router' | 'legacy';
  hasLegacyMcp: boolean;
  legacyMcpLocations: string[];
  byClient: ClientSelfOverhead[];
}

/** Claude Code hides HTML comments in CLAUDE.md from the model, so markers cost nothing there. */
const stripHtmlComments = (text: string): string => text.replace(/<!--[\s\S]*?-->\n?/g, '');

function measureHygieneBlockTokens(filePath: string, opts?: { htmlCommentsHidden?: boolean }): number {
  if (!fs.existsSync(filePath)) return 0;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const visible = (t: string) => estimateTokens(opts?.htmlCommentsHidden ? stripHtmlComments(t) : t);
    const s = text.indexOf(HYGIENE_START_MARKER);
    const e = text.indexOf(HYGIENE_END_MARKER);
    if (s !== -1 && e !== -1 && e > s) {
      return visible(text.slice(s, e + HYGIENE_END_MARKER.length));
    }
    if (path.basename(filePath) === 'tokenfat-hygiene.md' && isManagedAntigravityRuleText(text)) {
      return visible(text);
    }
    if (text.includes('<!-- installed by tokenfat -->')) {
      return visible(text);
    }
    return 0;
  } catch {
    return 0;
  }
}

function measureSkillFrontmatterTokens(skillMdPath: string, opts?: { managedOnly?: boolean }): number {
  if (!fs.existsSync(skillMdPath)) return 0;
  try {
    const text = fs.readFileSync(skillMdPath, 'utf8');
    if (opts?.managedOnly && !text.includes('installed by tokenfat')) return 0;
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (fm) {
      // User-invoked only: the description never enters the model's per-turn listing.
      if (/^disable-model-invocation:\s*true\s*$/m.test(fm[1])) return 0;
      return estimateTokens(fm[1]);
    }
    return Math.min(120, estimateTokens(text));
  } catch {
    return 0;
  }
}

interface DetectedTokenfatMcp {
  client: AgentId | 'claude-desktop';
  configPath: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

function detectConfiguredTokenfatMcps(homeDir: string): DetectedTokenfatMcp[] {
  const found: DetectedTokenfatMcp[] = [];

  const checkJsonFile = (
    client: AgentId | 'claude-desktop',
    filePath: string,
    includeClaudeProjects = false
  ): void => {
    if (!fs.existsSync(filePath)) return;
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      return;
    }
    const obj = parseJsonObjectLenient(raw);
    if (!obj) return;

    const inspectContainer = (container: unknown): void => {
      if (!container || typeof container !== 'object' || Array.isArray(container)) return;
      const rec = container as Record<string, unknown>;
      for (const [name, entry] of Object.entries(rec)) {
        if (name.toLowerCase() !== 'tokenfat') continue;
        const parsed = parseJsonMcpServerEntry(entry);
        if (!parsed || parsed.disabled) continue;
        found.push({
          client,
          configPath: filePath,
          command: parsed.command,
          args: parsed.args,
          env: parsed.env,
        });
      }
    };

    inspectContainer(obj.mcpServers);
    if (includeClaudeProjects && obj.projects && typeof obj.projects === 'object') {
      for (const projVal of Object.values(obj.projects as Record<string, unknown>)) {
        if (projVal && typeof projVal === 'object') {
          inspectContainer((projVal as Record<string, unknown>).mcpServers);
        }
      }
    }
  };

  checkJsonFile('claude', path.join(homeDir, '.claude.json'), true);
  checkJsonFile('claude', path.join(homeDir, '.claude', 'settings.json'));
  checkJsonFile('antigravity', path.join(getAntigravityConfigDir(homeDir), 'mcp_config.json'));
  checkJsonFile('gemini', path.join(homeDir, '.gemini', 'settings.json'));
  checkJsonFile('cursor', path.join(homeDir, '.cursor', 'mcp.json'));
  checkJsonFile('claude-desktop', getClaudeDesktopConfigPath(homeDir));

  // Codex TOML
  const codexToml = path.join(homeDir, '.codex', 'config.toml');
  if (fs.existsSync(codexToml)) {
    try {
      const parsed = parseCodexTomlMcpServers(fs.readFileSync(codexToml, 'utf8'));
      for (const s of parsed) {
        if (s.name.toLowerCase() === 'tokenfat' && !s.disabled) {
          found.push({
            client: 'codex',
            configPath: codexToml,
            command: s.command,
            args: s.args,
            env: s.env,
          });
        }
      }
    } catch {
      // ignore
    }
  }

  return found;
}

function measureTokenfatMcpEntry(
  homeDir: string,
  entry: DetectedTokenfatMcp,
  manifestEnableMcp: boolean
): { tokens: number; mode: 'router' | 'legacy' } {
  const args = entry.args ?? [];
  const env = entry.env ?? {};
  const explicitLegacy =
    args.includes('--mcp-legacy-tools') ||
    env.TOKENFAT_MCP_LEGACY === '1' ||
    env.TOKENFAT_MCP_LEGACY === 'true';

  // Check L1 disk cache (Antigravity) if available
  const diskHit =
    entry.client === 'antigravity'
      ? readMcpDiskCache(homeDir, 'tokenfat', { agent: 'antigravity' })
      : null;

  // Check L2 probe cache if available
  let probeTokens: number | undefined;
  let probeToolCount: number | undefined;
  if (entry.command) {
    const cache = readProbeCacheFile(path.join(homeDir, '.tokenfat', 'mcp-probe-cache.json'));
    const key = computeProbeCacheKey(entry.command, args);
    const hit = cache.entries[key];
    if (hit && hit.estimatedSchemaTokens > 0) {
      probeTokens = hit.estimatedSchemaTokens;
      probeToolCount = hit.toolCount;
    }
  }

  if (explicitLegacy) {
    return {
      tokens: diskHit?.estimatedSchemaTokens ?? probeTokens ?? LEGACY_TOKENFAT_MCP_DEFAULT_TOKENS,
      mode: 'legacy',
    };
  }

  if (diskHit) {
    const isLegacy = diskHit.toolCount > 1 || diskHit.estimatedSchemaTokens > 300;
    return {
      tokens: diskHit.estimatedSchemaTokens,
      mode: isLegacy ? 'legacy' : 'router',
    };
  }

  if (probeTokens !== undefined) {
    const isLegacy = (probeToolCount ?? 1) > 1 || probeTokens > 300;
    return {
      tokens: probeTokens,
      mode: isLegacy ? 'legacy' : 'router',
    };
  }

  // If manifest does NOT have opt-in M1 enableMcp: true, an existing tokenfat MCP entry is legacy v0.6.x!
  if (!manifestEnableMcp) {
    return { tokens: LEGACY_TOKENFAT_MCP_DEFAULT_TOKENS, mode: 'legacy' };
  }

  return { tokens: ROUTER_TOKENFAT_MCP_TOKENS, mode: 'router' };
}

/**
 * Transparently measures tokenfat's OWN per-turn startup overhead (Hygiene rules + Skill metadata + tokenfat MCP)
 * directly from the user's current local configuration & install-manifest.json.
 */
export function estimateSelfOverhead(homeDir: string): SelfOverheadEstimate {
  const manifestRes = safeReadJsonObject(path.join(homeDir, '.tokenfat', 'install-manifest.json'));
  const manifestEnableMcp = manifestRes.ok && manifestRes.exists && manifestRes.data.enableMcp === true;

  const agyCfg = getAntigravityConfigDir(homeDir);
  const mcps = detectConfiguredTokenfatMcps(homeDir);
  const mcpByClient = new Map<AgentId | 'claude-desktop', DetectedTokenfatMcp>();
  for (const m of mcps) {
    if (!mcpByClient.has(m.client)) mcpByClient.set(m.client, m);
  }

  const clientSpecs: Array<{
    client: AgentId | 'claude-desktop';
    hygienePaths: string[];
    skillPaths: string[];
    htmlCommentsHidden?: boolean;
    managedCommandPaths?: string[];
  }> = [
    {
      client: 'claude',
      hygienePaths: [path.join(homeDir, '.claude', 'CLAUDE.md')],
      htmlCommentsHidden: true,
      skillPaths: [
        path.join(homeDir, '.claude', 'skills', 'tokenfat', 'SKILL.md'),
        path.join(homeDir, '.claude', 'skills', 'handoff', 'SKILL.md'),
      ],
      // Legacy commands are listed like skills (unless disable-model-invocation is set)
      managedCommandPaths: [path.join(homeDir, '.claude', 'commands', 'handoff.md')],
    },
    {
      client: 'antigravity',
      hygienePaths: [path.join(agyCfg, 'rules', 'tokenfat-hygiene.md')],
      skillPaths: [
        path.join(agyCfg, 'skills', 'tokenfat', 'SKILL.md'),
        path.join(agyCfg, 'skills', 'handoff', 'SKILL.md'),
      ],
    },
    {
      client: 'gemini',
      hygienePaths: [path.join(homeDir, '.gemini', 'GEMINI.md')],
      skillPaths: [path.join(homeDir, '.gemini', 'skills', 'tokenfat', 'SKILL.md')],
    },
    {
      client: 'codex',
      hygienePaths: [],
      skillPaths: [path.join(homeDir, '.codex', 'skills', 'tokenfat', 'SKILL.md')],
    },
    {
      client: 'cursor',
      hygienePaths: [],
      skillPaths: [],
    },
    {
      client: 'claude-desktop',
      hygienePaths: [],
      skillPaths: [],
    },
  ];

  const byClient: ClientSelfOverhead[] = [];
  const legacyMcpLocations: string[] = [];

  for (const spec of clientSpecs) {
    let hygieneTokens = 0;
    for (const hp of spec.hygienePaths) {
      hygieneTokens += measureHygieneBlockTokens(hp, { htmlCommentsHidden: spec.htmlCommentsHidden });
    }
    let skillTokens = 0;
    for (const sp of spec.skillPaths) {
      skillTokens += measureSkillFrontmatterTokens(sp);
    }
    for (const cp of spec.managedCommandPaths ?? []) {
      skillTokens += measureSkillFrontmatterTokens(cp, { managedOnly: true });
    }
    const mcpEntry = mcpByClient.get(spec.client);
    let mcpTokens = 0;
    let mcpMode: 'none' | 'router' | 'legacy' = 'none';
    if (mcpEntry) {
      const measured = measureTokenfatMcpEntry(homeDir, mcpEntry, manifestEnableMcp);
      mcpTokens = measured.tokens;
      mcpMode = measured.mode;
      if (mcpMode === 'legacy') {
        legacyMcpLocations.push(`${spec.client} (${mcpEntry.configPath})`);
      }
    }

    const totalTokensPerTurn = hygieneTokens + skillTokens + mcpTokens;
    if (totalTokensPerTurn > 0) {
      byClient.push({
        client: spec.client,
        hygieneTokens,
        skillTokens,
        mcpTokens,
        totalTokensPerTurn,
        mcpMode,
        mcpConfigPath: mcpEntry?.configPath,
      });
    }
  }

  // Representative per-turn overhead: pick the heaviest active client (most conservative / honest)
  const dominant = [...byClient].sort((a, b) => b.totalTokensPerTurn - a.totalTokensPerTurn)[0];
  const hasLegacyMcp = legacyMcpLocations.length > 0;
  const mcpMode: 'none' | 'router' | 'legacy' = hasLegacyMcp
    ? 'legacy'
    : byClient.some((c) => c.mcpMode === 'router')
      ? 'router'
      : 'none';

  return {
    tokensPerTurn: dominant?.totalTokensPerTurn ?? 0,
    hygieneTokensPerTurn: dominant?.hygieneTokens ?? 0,
    skillTokensPerTurn: dominant?.skillTokens ?? 0,
    mcpTokensPerTurn: dominant?.mcpTokens ?? 0,
    mcpMode,
    hasLegacyMcp,
    legacyMcpLocations,
    byClient,
  };
}

// ---------------------------------------------------------------------------
// Active Savings & Honest Net Gain Computation (Real Pricing - Self Overhead)
// ---------------------------------------------------------------------------

export interface ActiveSavingsSummary {
  totalEvents: number;
  lockfilesBlocked: number;
  shellTrims: number;
  anchorsSaved: number;
  anchorsRestored: number;
  rawTokensSaved: number;
  compoundedTokensSaved: number;
  estimatedUsdSaved: number;
  directUsdSaved?: number;
  compoundedCarryTokens?: number;
  compoundedCarryUsd?: number;
}

function bucketOverlapFraction(bucket: ArchivedAggregateBucket, sinceMs: number): number {
  if (sinceMs <= 0) return 1;
  if (bucket.maxTs < sinceMs) return 0;
  if (bucket.minTs >= sinceMs) return 1;
  const span = Math.max(1, bucket.maxTs - bucket.minTs);
  return Math.max(0, Math.min(1, (bucket.maxTs - sinceMs) / span));
}

function isShellTrimEventKind(kind: string): boolean {
  return (
    kind === 'shell-trim' ||
    kind === 'command-compress' ||
    kind === 'shell-diet' ||
    kind === 'run'
  );
}

/**
 * Reads combined active + archived savings since `sinceMs` (0 = all time),
 * priced accurately using `src/pricing.ts` (replacing legacy hardcoded ×8 / $3.75).
 * Strictly READ-ONLY — never writes to disk.
 */
export function readLedgerSavingsSince(
  homeDir: string,
  sinceMs: number,
  opts?: { dominantModel?: string; defaultRemainingTurns?: number }
): ActiveSavingsSummary {
  const defaultTurns = opts?.defaultRemainingTurns ?? DEFAULT_COMPOUNDING_TURNS;
  const fallbackModel = opts?.dominantModel;

  let totalEvents = 0;
  let lockfilesBlocked = 0;
  let shellTrims = 0;
  let anchorsSaved = 0;
  let anchorsRestored = 0;
  let directTokens = 0;
  let carryTokens = 0;
  let directUsd = 0;
  let carryUsd = 0;

  // 1. Archived buckets
  const archive = readLedgerArchive(homeDir);
  for (const b of archive.buckets) {
    const frac = bucketOverlapFraction(b, sinceMs);
    if (frac <= 0) continue;

    const evCount = Math.round(b.totalEvents * frac);
    const savingCount = Math.round(b.savingEvents * frac);
    if (b.kind === 'noise-file-block') lockfilesBlocked += evCount;
    else if (isShellTrimEventKind(b.kind)) shellTrims += evCount;
    else if (b.kind === 'compact-anchor') anchorsSaved += evCount;
    else if (b.kind === 'compact-anchor-restore') anchorsRestored += evCount;

    const bDirect = Math.round(b.savedTokens * frac);
    const bCarry = Math.round(b.compoundedCarryTokens * frac);
    totalEvents += savingCount;
    directTokens += bDirect;
    carryTokens += bCarry;

    if (b.model || !fallbackModel) {
      directUsd += b.directUsd * frac;
      carryUsd += b.compoundedCarryUsd * frac;
    } else {
      const p = getModelPricing(inferModelForEvent({ client: b.client }, fallbackModel));
      directUsd += (bDirect / 1_000_000) * p.inputPerM;
      carryUsd += (bCarry / 1_000_000) * p.cacheReadPerM;
    }
  }

  // 2. Active savings.jsonl events
  const activeEvents = readActiveGainEvents(homeDir, sinceMs);
  for (const ev of activeEvents) {
    if (ev.kind === 'noise-file-block') lockfilesBlocked++;
    else if (isShellTrimEventKind(ev.kind)) shellTrims++;
    else if (ev.kind === 'compact-anchor') anchorsSaved++;
    else if (ev.kind === 'compact-anchor-restore') anchorsRestored++;

    if (ev.savedTokens > 0) {
      totalEvents++;
      const priced = priceGainEvent(ev, defaultTurns, fallbackModel);
      directTokens += priced.directTokens;
      carryTokens += priced.carryTokens;
      directUsd += priced.directUsd;
      carryUsd += priced.carryUsd;
    }
  }

  const grossTokens = directTokens + carryTokens;
  const grossUsd = directUsd + carryUsd;

  return {
    totalEvents,
    lockfilesBlocked,
    shellTrims,
    anchorsSaved,
    anchorsRestored,
    rawTokensSaved: directTokens,
    compoundedTokensSaved: grossTokens,
    estimatedUsdSaved: grossUsd,
    directUsdSaved: directUsd,
    compoundedCarryTokens: carryTokens,
    compoundedCarryUsd: carryUsd,
  };
}

export interface GainCategoryBreakdown {
  kind: string;
  compressor: string;
  eventsCount: number;
  savingEventsCount: number;
  directSavedTokens: number;
  compoundedCarryTokens: number;
  grossSavedTokens: number;
  directSavedUsd: number;
  grossSavedUsd: number;
}

export interface GainTopInterception {
  ts: number;
  kind: string;
  compressor: string;
  target: string;
  model?: string;
  client?: string;
  directSavedTokens: number;
  grossSavedTokens: number;
  directSavedUsd: number;
  grossSavedUsd: number;
  spillId?: string;
}

export interface CompoundingAssumptions {
  defaultRemainingTurns: number;
  effectiveAvgRemainingTurns: number;
  effectiveMultiplier: number;
  pricingModelUsed: string;
  noteEn: string;
  noteZh: string;
}

export interface LedgerHealthSummary {
  activeBytes: number;
  archiveBytes: number;
  maxBytes: number;
  compactionCount: number;
  totalArchivedRecords: number;
  activeRecords: number;
}

export interface NetGainReport {
  generatedAt: string;
  windowDays: number | 'all';
  sinceIso?: string;
  isDemo: boolean;
  totalRecords: number;
  savingEventsCount: number;
  anchorsSaved: number;
  anchorsRestored: number;
  directSavedTokens: number;
  directSavedUsd: number;
  compoundedCarryTokens: number;
  compoundedCarryUsd: number;
  grossSavedTokens: number;
  grossSavedUsd: number;
  selfOverhead: SelfOverheadEstimate & {
    windowTurns: number;
    windowSessions: number;
    totalTokens: number;
    totalUsd: number;
  };
  selfOverheadTokens: number;
  selfOverheadUsd: number;
  netSavedTokens: number;
  netSavedUsd: number;
  netDirectSavedTokens: number;
  isNetNegative: boolean;
  remediationHint?: { en: string; zh: string };
  /** Shell commands in the window, and how many the agent already trimmed itself (`| tail`...). Never counted as savings. */
  shellActivity?: { shellCommands: number; agentTrimmed: number };
  compoundingAssumptions: CompoundingAssumptions;
  byKind: GainCategoryBreakdown[];
  byCompressor: GainCategoryBreakdown[];
  topEvents: GainTopInterception[];
  ledgerHealth: LedgerHealthSummary;
}

export interface NetGainOptions {
  /** Number of days to look back, or 'all' for full history (default: 30) */
  days?: number | 'all';
  /** Optional explicit cutoff timestamp (overrides `days` when provided) */
  sinceMs?: number;
  /** Audited sessions within window (used for exact per-client overhead turns & dominant model pricing) */
  sessions?: NormalizedSession[];
  /** Explicit turn count override when sessions are not supplied */
  windowTurns?: number;
  /** Explicit session count override when sessions are not supplied */
  windowSessions?: number;
  /** Explicit fallback pricing model when events omit `model` */
  dominantModel?: string;
  /** Conservative carry-over turns assumption (default: 4) */
  defaultRemainingTurns?: number;
  /** Override self-overhead estimate (useful for deterministic unit tests / demo) */
  selfOverheadOverride?: SelfOverheadEstimate;
  /** Override max ledger bytes displayed in health metadata */
  maxLedgerBytes?: number;
}

export function resolveDominantModelFromSessions(sessions: NormalizedSession[]): string {
  const counts = new Map<string, number>();
  for (const s of sessions) {
    if (s.mode !== 'forensic') continue;
    for (const turn of s.turns) {
      const m = (turn.model || s.model || '').trim();
      if (!m || m === 'unknown') continue;
      counts.set(m, (counts.get(m) ?? 0) + 1);
    }
  }
  let best = '';
  let bestCount = 0;
  for (const [m, cnt] of counts) {
    if (cnt > bestCount) {
      best = m;
      bestCount = cnt;
    }
  }
  return best;
}

/**
 * Computes the honest Net Verified Savings report:
 *   grossSaved = directSaved (real pricing inputPerM) + conservative compounded carry (cacheReadPerM)
 *   selfOverhead = measured tokenfat Hygiene + Skill + MCP tax × turns in window
 *   netSaved = grossSaved - selfOverhead
 * Strictly READ-ONLY — never writes to disk.
 */
export function computeNetGainReport(homeDir: string, opts: NetGainOptions = {}): NetGainReport {
  const windowDays: number | 'all' = opts.days ?? 30;
  const now = Date.now();
  const sinceMs =
    typeof opts.sinceMs === 'number'
      ? opts.sinceMs
      : windowDays === 'all'
        ? 0
        : now - windowDays * 86_400_000;
  const defaultRemainingTurns = opts.defaultRemainingTurns ?? DEFAULT_COMPOUNDING_TURNS;

  const forensicSessions = (opts.sessions ?? []).filter(
    (s) =>
      s.mode === 'forensic' &&
      s.turns.length > 0 &&
      (sinceMs <= 0 ||
        s.startedAt >= sinceMs ||
        s.endedAt >= sinceMs ||
        s.turns.some((turn) => turn.timestamp >= sinceMs))
  );
  const windowTurnInScope = (s: NormalizedSession, turnTs: number): boolean =>
    sinceMs <= 0 || (turnTs > 0 ? turnTs >= sinceMs : s.endedAt >= sinceMs || s.startedAt >= sinceMs);
  const dominantModel =
    opts.dominantModel ||
    resolveDominantModelFromSessions(
      sinceMs > 0
        ? forensicSessions.map((s) => ({
            ...s,
            turns: s.turns.filter((turn) => windowTurnInScope(s, turn.timestamp)),
          }))
        : forensicSessions
    ) ||
    'claude-sonnet-4-6';

  const archive = readLedgerArchive(homeDir);
  const activeEvents = readActiveGainEvents(homeDir, sinceMs);

  let totalRecords = 0;
  let savingEventsCount = 0;
  let anchorsSaved = 0;
  let anchorsRestored = 0;
  let directSavedTokens = 0;
  let directSavedUsd = 0;
  let compoundedCarryTokens = 0;
  let compoundedCarryUsd = 0;

  const kindMap = new Map<string, GainCategoryBreakdown>();
  const compMap = new Map<string, GainCategoryBreakdown>();

  const bumpCategory = (
    map: Map<string, GainCategoryBreakdown>,
    key: string,
    kind: string,
    compressor: string,
    delta: {
      events: number;
      savingEvents: number;
      directTokens: number;
      carryTokens: number;
      directUsd: number;
      carryUsd: number;
    }
  ) => {
    const existing = map.get(key) ?? {
      kind,
      compressor,
      eventsCount: 0,
      savingEventsCount: 0,
      directSavedTokens: 0,
      compoundedCarryTokens: 0,
      grossSavedTokens: 0,
      directSavedUsd: 0,
      grossSavedUsd: 0,
    };
    existing.eventsCount += delta.events;
    existing.savingEventsCount += delta.savingEvents;
    existing.directSavedTokens += delta.directTokens;
    existing.compoundedCarryTokens += delta.carryTokens;
    existing.grossSavedTokens += delta.directTokens + delta.carryTokens;
    existing.directSavedUsd += delta.directUsd;
    existing.grossSavedUsd += delta.directUsd + delta.carryUsd;
    map.set(key, existing);
  };

  // 1. Fold archived buckets inside window
  for (const b of archive.buckets) {
    const frac = bucketOverlapFraction(b, sinceMs);
    if (frac <= 0) continue;

    const evCount = Math.round(b.totalEvents * frac);
    const savCount = Math.round(b.savingEvents * frac);
    const bDirect = Math.round(b.savedTokens * frac);
    const bCarry = Math.round(b.compoundedCarryTokens * frac);

    let bDirectUsd = b.directUsd * frac;
    let bCarryUsd = b.compoundedCarryUsd * frac;
    if (!b.model && dominantModel) {
      const p = getModelPricing(inferModelForEvent({ client: b.client }, dominantModel));
      bDirectUsd = (bDirect / 1_000_000) * p.inputPerM;
      bCarryUsd = (bCarry / 1_000_000) * p.cacheReadPerM;
    }

    totalRecords += evCount;
    savingEventsCount += savCount;
    if (b.kind === 'compact-anchor') anchorsSaved += evCount;
    else if (b.kind === 'compact-anchor-restore') anchorsRestored += evCount;

    directSavedTokens += bDirect;
    compoundedCarryTokens += bCarry;
    directSavedUsd += bDirectUsd;
    compoundedCarryUsd += bCarryUsd;

    bumpCategory(kindMap, b.kind, b.kind, b.compressor, {
      events: evCount,
      savingEvents: savCount,
      directTokens: bDirect,
      carryTokens: bCarry,
      directUsd: bDirectUsd,
      carryUsd: bCarryUsd,
    });
    bumpCategory(compMap, b.compressor, b.kind, b.compressor, {
      events: evCount,
      savingEvents: savCount,
      directTokens: bDirect,
      carryTokens: bCarry,
      directUsd: bDirectUsd,
      carryUsd: bCarryUsd,
    });
  }

  // 2. Fold active events inside window
  const candidateTop: GainTopInterception[] = [];
  for (const ev of archive.topEvents) {
    if (sinceMs > 0 && ev.ts < sinceMs) continue;
    if (ev.savedTokens <= 0) continue;
    const priced = priceGainEvent(ev, defaultRemainingTurns, dominantModel);
    candidateTop.push({
      ts: ev.ts,
      kind: ev.kind,
      compressor: inferCompressor(ev.kind, ev.compressor),
      target: ev.target || ev.kind,
      model: ev.model,
      client: ev.client,
      directSavedTokens: priced.directTokens,
      grossSavedTokens: priced.grossTokens,
      directSavedUsd: priced.directUsd,
      grossSavedUsd: priced.grossUsd,
      spillId: ev.spillId,
    });
  }

  for (const ev of activeEvents) {
    totalRecords++;
    if (ev.kind === 'compact-anchor') anchorsSaved++;
    else if (ev.kind === 'compact-anchor-restore') anchorsRestored++;

    const compressor = inferCompressor(ev.kind, ev.compressor);
    const priced = priceGainEvent(ev, defaultRemainingTurns, dominantModel);
    const isSaving = ev.savedTokens > 0;
    if (isSaving) savingEventsCount++;

    directSavedTokens += priced.directTokens;
    compoundedCarryTokens += priced.carryTokens;
    directSavedUsd += priced.directUsd;
    compoundedCarryUsd += priced.carryUsd;

    bumpCategory(kindMap, ev.kind, ev.kind, compressor, {
      events: 1,
      savingEvents: isSaving ? 1 : 0,
      directTokens: priced.directTokens,
      carryTokens: priced.carryTokens,
      directUsd: priced.directUsd,
      carryUsd: priced.carryUsd,
    });
    bumpCategory(compMap, compressor, ev.kind, compressor, {
      events: 1,
      savingEvents: isSaving ? 1 : 0,
      directTokens: priced.directTokens,
      carryTokens: priced.carryTokens,
      directUsd: priced.directUsd,
      carryUsd: priced.carryUsd,
    });

    if (isSaving) {
      candidateTop.push({
        ts: ev.ts,
        kind: ev.kind,
        compressor,
        target: ev.target || ev.kind,
        model: ev.model,
        client: ev.client,
        directSavedTokens: priced.directTokens,
        grossSavedTokens: priced.grossTokens,
        directSavedUsd: priced.directUsd,
        grossSavedUsd: priced.grossUsd,
        spillId: ev.spillId,
      });
    }
  }

  const grossSavedTokens = directSavedTokens + compoundedCarryTokens;
  const grossSavedUsd = directSavedUsd + compoundedCarryUsd;

  // 3. Deduct tokenfat's OWN startup tax across turns in window
  // Respect install-manifest installedAt so pre-install historical turns are never misattributed as tokenfat overhead!
  const manifestRes = safeReadJsonObject(path.join(homeDir, '.tokenfat', 'install-manifest.json'));
  const manifestInstalledMs =
    manifestRes.ok && manifestRes.exists && typeof manifestRes.data.installedAt === 'string'
      ? Date.parse(manifestRes.data.installedAt)
      : NaN;

  let earliestEventTs = Infinity;
  for (const ev of activeEvents) {
    if (ev.ts > 0 && ev.ts < earliestEventTs) earliestEventTs = ev.ts;
  }
  for (const b of archive.buckets) {
    if (bucketOverlapFraction(b, sinceMs) > 0 && b.minTs > 0 && b.minTs < earliestEventTs) {
      earliestEventTs = b.minTs;
    }
  }
  let overheadStartMs = sinceMs;
  if (Number.isFinite(manifestInstalledMs)) {
    const activeSince = Number.isFinite(earliestEventTs)
      ? Math.min(manifestInstalledMs, earliestEventTs)
      : manifestInstalledMs;
    overheadStartMs = Math.max(sinceMs, activeSince);
  }

  const overheadEst = opts.selfOverheadOverride ?? estimateSelfOverhead(homeDir);
  const overheadByClientMap = new Map(overheadEst.byClient.map((c) => [c.client, c]));

  let windowTurns = 0;
  let windowSessions = 0;
  let selfOverheadTokens = 0;
  let selfOverheadUsd = 0;

  if (forensicSessions.length > 0 && opts.windowTurns === undefined) {
    for (const s of forensicSessions) {
      const eligibleTurns =
        overheadStartMs > 0
          ? s.turns.filter((turn) => (turn.timestamp > 0 ? turn.timestamp : s.startedAt) >= overheadStartMs).length
          : s.turns.length;
      if (eligibleTurns <= 0) continue;

      windowSessions++;
      windowTurns += eligibleTurns;
      const clientOverhead = overheadByClientMap.get(s.agent);
      const perTurn = clientOverhead?.totalTokensPerTurn ?? 0;
      if (perTurn <= 0) continue;

      const pricing = getModelPricing(primaryModelOfSession(s) || dominantModel);
      const writeTokens = perTurn;
      const readTokens = perTurn * Math.max(0, eligibleTurns - 1);
      selfOverheadTokens += writeTokens + readTokens;
      selfOverheadUsd +=
        (writeTokens / 1_000_000) * pricing.cacheWrite5mPerM +
        (readTokens / 1_000_000) * pricing.cacheReadPerM;
    }
  } else {
    windowTurns = Math.max(0, Math.round(opts.windowTurns ?? 0));
    windowSessions =
      opts.windowSessions !== undefined
        ? Math.max(0, Math.round(opts.windowSessions))
        : windowTurns > 0
          ? Math.max(1, Math.round(windowTurns / 10))
          : 0;
    if (windowTurns > 0 && overheadEst.tokensPerTurn > 0) {
      const pricing = getModelPricing(dominantModel);
      const writeSessions = Math.min(windowTurns, Math.max(1, windowSessions));
      const writeTokens = overheadEst.tokensPerTurn * writeSessions;
      const readTokens = overheadEst.tokensPerTurn * Math.max(0, windowTurns - writeSessions);
      selfOverheadTokens = writeTokens + readTokens;
      selfOverheadUsd =
        (writeTokens / 1_000_000) * pricing.cacheWrite5mPerM +
        (readTokens / 1_000_000) * pricing.cacheReadPerM;
    }
  }

  let shellCommands = 0;
  let agentTrimmed = 0;
  for (const s of forensicSessions) {
    for (const turn of s.turns) {
      if (!windowTurnInScope(s, turn.timestamp)) continue;
      for (const call of turn.toolCalls) {
        if (!call.command) continue;
        shellCommands++;
        if (isSelfTrimmedCommand(call.command)) agentTrimmed++;
      }
    }
  }

  const netSavedTokens = grossSavedTokens - selfOverheadTokens;
  const netSavedUsd = grossSavedUsd - selfOverheadUsd;
  const netDirectSavedTokens = directSavedTokens - selfOverheadTokens;
  const isNetNegative = netSavedTokens < 0 || netSavedUsd < 0;

  let remediationHint: { en: string; zh: string } | undefined;
  if (overheadEst.hasLegacyMcp) {
    remediationHint = {
      en: `Legacy persistent tokenfat MCP detected (~${overheadEst.mcpTokensPerTurn} tok/turn in ${overheadEst.legacyMcpLocations.join(', ')}). Run \`npx tokenfat --cure --apply\` now to switch to 0-MCP default and stop the startup tax bleed.`,
      zh: `检测到旧版常驻 tokenfat MCP（每轮消耗 ~${overheadEst.mcpTokensPerTurn} tok，位于 ${overheadEst.legacyMcpLocations.join('、')}）。请立即运行 \`npx tokenfat --cure --apply --zh\` 切换为默认 0 常驻 MCP 止血！`,
    };
  } else if (isNetNegative) {
    remediationHint = {
      en: `Self-overhead (${selfOverheadTokens} tok) currently exceeds recorded hook savings in this window. Run \`npx tokenfat --cure --apply\` to ensure 0-MCP minimal hygiene with default shell compression, or use \`npx tokenfat --digest <path>\` to capture more savings.`,
      zh: `当前周期内 tokenfat 自身启动税（${selfOverheadTokens} tok）高于已记录的拦截收益。建议运行 \`npx tokenfat --cure --apply --zh\` 确保 0 常驻 MCP 与默认终端压缩已开启，或使用 \`npx tokenfat --digest <path>\` 放大净收益。`,
    };
  }

  const effectiveAvgRemainingTurns =
    directSavedTokens > 0 ? round1(compoundedCarryTokens / directSavedTokens) : defaultRemainingTurns;
  const effectiveMultiplier = round1(1 + effectiveAvgRemainingTurns);

  const byKind = [...kindMap.values()].sort(
    (a, b) => b.grossSavedTokens - a.grossSavedTokens || b.eventsCount - a.eventsCount
  );
  const byCompressor = [...compMap.values()].sort(
    (a, b) => b.grossSavedTokens - a.grossSavedTokens || b.eventsCount - a.eventsCount
  );

  // Deduplicate top events (in case of overlap) and pick Top 5
  const seenTop = new Set<string>();
  const topEvents: GainTopInterception[] = [];
  for (const item of candidateTop.sort((a, b) => b.directSavedTokens - a.directSavedTokens || b.ts - a.ts)) {
    const key = `${item.ts}:${item.kind}:${item.directSavedTokens}:${item.target}`;
    if (seenTop.has(key)) continue;
    seenTop.add(key);
    topEvents.push(item);
    if (topEvents.length >= 5) break;
  }

  const activeBytes = safeStat(getSavingsLedgerPath(homeDir))?.size ?? 0;
  const archiveBytes = safeStat(getLedgerArchivePath(homeDir))?.size ?? 0;

  return {
    generatedAt: new Date(now).toISOString(),
    windowDays,
    sinceIso: sinceMs > 0 ? new Date(sinceMs).toISOString() : undefined,
    isDemo: false,
    totalRecords,
    savingEventsCount,
    anchorsSaved,
    anchorsRestored,
    directSavedTokens,
    directSavedUsd,
    compoundedCarryTokens,
    compoundedCarryUsd,
    grossSavedTokens,
    grossSavedUsd,
    selfOverhead: {
      ...overheadEst,
      windowTurns,
      windowSessions,
      totalTokens: selfOverheadTokens,
      totalUsd: selfOverheadUsd,
    },
    selfOverheadTokens,
    selfOverheadUsd,
    netSavedTokens,
    netSavedUsd,
    netDirectSavedTokens,
    isNetNegative,
    remediationHint,
    shellActivity: shellCommands > 0 ? { shellCommands, agentTrimmed } : undefined,
    compoundingAssumptions: {
      defaultRemainingTurns,
      effectiveAvgRemainingTurns,
      effectiveMultiplier,
      pricingModelUsed: dominantModel,
      noteEn: `Direct savings priced at real model input rate (${dominantModel}); conservative carry-over assumes ${effectiveAvgRemainingTurns} subsequent cached turns (${effectiveMultiplier}x gross total) at model cache-read rate.`,
      noteZh: `直接截省按真实模型输入价核算（${dominantModel}）；保守复利按后续 ${effectiveAvgRemainingTurns} 轮缓存重读估算（合计 ${effectiveMultiplier}×）并按模型 cache-read 价折算。`,
    },
    byKind,
    byCompressor,
    topEvents,
    ledgerHealth: {
      activeBytes,
      archiveBytes,
      maxBytes: opts.maxLedgerBytes ?? DEFAULT_MAX_LEDGER_BYTES,
      compactionCount: archive.compactionCount,
      totalArchivedRecords: archive.totalArchivedRecords,
      activeRecords: activeEvents.length,
    },
  };
}

/**
 * Generates an in-memory realistic demo NetGainReport for `tokenfat gain --demo` (zero disk writes).
 */
export function buildDemoNetGainReport(windowDays: number | 'all' = 30): NetGainReport {
  const now = Date.now();
  const day = 86_400_000;
  const demoEvents: GainEvent[] = [
    {
      ts: now - 1 * day,
      kind: 'noise-file-block',
      compressor: 'lockfile-guard',
      target: 'package-lock.json',
      model: 'claude-opus-4-6',
      client: 'claude',
      rawTokens: 48_200,
      keptTokens: 0,
      savedTokens: 48_200,
      remainingTurnsEst: 5,
    },
    {
      ts: now - 2 * day,
      kind: 'shell-trim',
      compressor: 'vitest',
      target: 'npm test -- --verbose',
      model: 'claude-sonnet-4-6',
      client: 'claude',
      rawTokens: 34_600,
      keptTokens: 1_200,
      savedTokens: 33_400,
      remainingTurnsEst: 4,
    },
    {
      ts: now - 4 * day,
      kind: 'shell-trim',
      compressor: 'cargo-test',
      target: 'cargo test --workspace',
      model: 'gpt-5-codex',
      client: 'codex',
      rawTokens: 27_100,
      keptTokens: 1_400,
      savedTokens: 25_700,
      remainingTurnsEst: 4,
    },
    {
      ts: now - 5 * day,
      kind: 'noise-file-block',
      compressor: 'lockfile-guard',
      target: 'dist/bundle.min.js.map',
      model: 'claude-sonnet-4-6',
      client: 'antigravity',
      rawTokens: 22_900,
      keptTokens: 0,
      savedTokens: 22_900,
      remainingTurnsEst: 4,
    },
    {
      ts: now - 6 * day,
      kind: 'shell-trim',
      compressor: 'pytest',
      target: 'pytest tests/integration -v',
      model: 'gemini-2.5-pro',
      client: 'gemini',
      rawTokens: 18_400,
      keptTokens: 900,
      savedTokens: 17_500,
      remainingTurnsEst: 4,
    },
    {
      ts: now - 3 * day,
      kind: 'compact-anchor',
      compressor: 'compact-anchor',
      target: 'saas-billing',
      client: 'claude',
      savedTokens: 0,
    },
    {
      ts: now - 3 * day + 2000,
      kind: 'compact-anchor-restore',
      compressor: 'compact-anchor-restore',
      target: 'saas-billing',
      client: 'claude',
      savedTokens: 0,
    },
  ];

  const sinceMs = windowDays === 'all' ? 0 : now - windowDays * day;
  const inWindow = demoEvents.filter((e) => sinceMs <= 0 || e.ts >= sinceMs);

  let directSavedTokens = 0;
  let directSavedUsd = 0;
  let compoundedCarryTokens = 0;
  let compoundedCarryUsd = 0;
  let savingEventsCount = 0;
  let anchorsSaved = 0;
  let anchorsRestored = 0;

  const kindMap = new Map<string, GainCategoryBreakdown>();
  const compMap = new Map<string, GainCategoryBreakdown>();
  const topEvents: GainTopInterception[] = [];

  for (const ev of inWindow) {
    if (ev.kind === 'compact-anchor') anchorsSaved++;
    if (ev.kind === 'compact-anchor-restore') anchorsRestored++;
    const compressor = inferCompressor(ev.kind, ev.compressor);
    const priced = priceGainEvent(ev, DEFAULT_COMPOUNDING_TURNS, 'claude-sonnet-4-6');
    const isSaving = ev.savedTokens > 0;
    if (isSaving) savingEventsCount++;

    directSavedTokens += priced.directTokens;
    compoundedCarryTokens += priced.carryTokens;
    directSavedUsd += priced.directUsd;
    compoundedCarryUsd += priced.carryUsd;

    const bump = (map: Map<string, GainCategoryBreakdown>, key: string) => {
      const cur = map.get(key) ?? {
        kind: ev.kind,
        compressor,
        eventsCount: 0,
        savingEventsCount: 0,
        directSavedTokens: 0,
        compoundedCarryTokens: 0,
        grossSavedTokens: 0,
        directSavedUsd: 0,
        grossSavedUsd: 0,
      };
      cur.eventsCount++;
      if (isSaving) cur.savingEventsCount++;
      cur.directSavedTokens += priced.directTokens;
      cur.compoundedCarryTokens += priced.carryTokens;
      cur.grossSavedTokens += priced.grossTokens;
      cur.directSavedUsd += priced.directUsd;
      cur.grossSavedUsd += priced.grossUsd;
      map.set(key, cur);
    };
    bump(kindMap, ev.kind);
    bump(compMap, compressor);

    if (isSaving) {
      topEvents.push({
        ts: ev.ts,
        kind: ev.kind,
        compressor,
        target: ev.target || ev.kind,
        model: ev.model,
        client: ev.client,
        directSavedTokens: priced.directTokens,
        grossSavedTokens: priced.grossTokens,
        directSavedUsd: priced.directUsd,
        grossSavedUsd: priced.grossUsd,
      });
    }
  }

  const grossSavedTokens = directSavedTokens + compoundedCarryTokens;
  const grossSavedUsd = directSavedUsd + compoundedCarryUsd;
  const demoOverheadPerTurn = 82; // M1 zero-MCP default: ~46 hygiene + ~36 skill metadata + 0 MCP
  const windowTurns = 120;
  const windowSessions = 12;
  const selfOverheadTokens = demoOverheadPerTurn * windowTurns;
  const p = getModelPricing('claude-sonnet-4-6');
  const selfOverheadUsd =
    ((demoOverheadPerTurn * windowSessions) / 1_000_000) * p.cacheWrite5mPerM +
    ((demoOverheadPerTurn * (windowTurns - windowSessions)) / 1_000_000) * p.cacheReadPerM;

  const effectiveAvgRemainingTurns =
    directSavedTokens > 0 ? round1(compoundedCarryTokens / directSavedTokens) : DEFAULT_COMPOUNDING_TURNS;
  const effectiveMultiplier = round1(1 + effectiveAvgRemainingTurns);

  return {
    generatedAt: new Date(now).toISOString(),
    windowDays,
    sinceIso: sinceMs > 0 ? new Date(sinceMs).toISOString() : undefined,
    isDemo: true,
    totalRecords: inWindow.length,
    savingEventsCount,
    anchorsSaved,
    anchorsRestored,
    directSavedTokens,
    directSavedUsd,
    compoundedCarryTokens,
    compoundedCarryUsd,
    grossSavedTokens,
    grossSavedUsd,
    selfOverhead: {
      tokensPerTurn: demoOverheadPerTurn,
      hygieneTokensPerTurn: 46,
      skillTokensPerTurn: 36,
      mcpTokensPerTurn: 0,
      mcpMode: 'none',
      hasLegacyMcp: false,
      legacyMcpLocations: [],
      byClient: [
        {
          client: 'claude',
          hygieneTokens: 46,
          skillTokens: 36,
          mcpTokens: 0,
          totalTokensPerTurn: 82,
          mcpMode: 'none',
        },
      ],
      windowTurns,
      windowSessions,
      totalTokens: selfOverheadTokens,
      totalUsd: selfOverheadUsd,
    },
    selfOverheadTokens,
    selfOverheadUsd,
    netSavedTokens: grossSavedTokens - selfOverheadTokens,
    netSavedUsd: grossSavedUsd - selfOverheadUsd,
    netDirectSavedTokens: directSavedTokens - selfOverheadTokens,
    isNetNegative: false,
    compoundingAssumptions: {
      defaultRemainingTurns: DEFAULT_COMPOUNDING_TURNS,
      effectiveAvgRemainingTurns,
      effectiveMultiplier,
      pricingModelUsed: 'claude-sonnet-4-6',
      noteEn: `Direct savings priced per event model; conservative carry-over assumes ${effectiveAvgRemainingTurns} subsequent cached turns (${effectiveMultiplier}x gross total) at each model's cache-read rate.`,
      noteZh: `直接截省按各事件真实模型输入价核算；保守复利按后续 ${effectiveAvgRemainingTurns} 轮缓存重读估算（合计 ${effectiveMultiplier}×）并按各模型 cache-read 价折算。`,
    },
    byKind: [...kindMap.values()].sort((a, b) => b.grossSavedTokens - a.grossSavedTokens),
    byCompressor: [...compMap.values()].sort((a, b) => b.grossSavedTokens - a.grossSavedTokens),
    topEvents: topEvents.sort((a, b) => b.directSavedTokens - a.directSavedTokens).slice(0, 5),
    ledgerHealth: {
      activeBytes: 1420,
      archiveBytes: 0,
      maxBytes: DEFAULT_MAX_LEDGER_BYTES,
      compactionCount: 0,
      totalArchivedRecords: 0,
      activeRecords: inWindow.length,
    },
  };
}
