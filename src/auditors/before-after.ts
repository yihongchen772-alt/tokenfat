import type { AgentId, Lang, NormalizedSession } from '../types.js';
import { readActiveSavingsSince, type ActiveSavingsBreakdown } from '../history.js';
import {
  computeForensicSliceMetrics,
  computeNetGainReport,
  resolveDominantModelFromSessions,
  type BaselineAgentSlice,
  type BaselineModelSlice,
  type BaselineSnapshot,
  type NetGainReport,
} from '../storage/ledger.js';
import { getModelPricing } from '../pricing.js';
import { c, formatPct, formatTokens, formatUsd, padDisplayEnd, truncate } from '../utils/format.js';
import { AGENT_LABELS, t } from '../i18n.js';

export interface PeriodMetrics {
  sessionCount: number;
  turnCount: number;
  avgContextTokensPerTurn: number;
  elephantSessionCount: number;
  elephantSharePct: number;
  avgCostPerSessionUsd: number;
  totalCostUsd: number;
  cacheHitRatePct: number;
  toolCompoundSharePct: number;
}

export interface AgentComparisonRow {
  agent: AgentId;
  before: BaselineAgentSlice;
  after: BaselineAgentSlice;
  hasEnoughData: boolean;
  deltas: {
    avgContextPerTurnPct: number; // negative = improved
    elephantSharePts: number; // negative = improved
    avgCostPerSessionPct: number; // negative = improved
    cacheHitRatePts: number; // positive = improved
    toolCompoundSharePts: number; // negative = improved
  };
}

export interface ModelComparisonRow {
  model: string;
  before: BaselineModelSlice;
  after: BaselineModelSlice;
  hasEnoughData: boolean;
  deltas: {
    avgContextPerTurnPct: number; // negative = improved
    avgCostPerSessionPct: number; // negative = improved
    cacheHitRatePts: number; // positive = improved
  };
}

export interface CompareOptions {
  frozenBaseline?: BaselineSnapshot;
  /** Prefer frozenBaseline over live before-logs even when live before-logs still exist. */
  preferFrozenBaseline?: boolean;
  dominantModel?: string;
}

export interface BeforeAfterComparison {
  status: 'ready' | 'insufficient-data';
  cutoffIso: string;
  cutoffSource: 'install-manifest' | 'since-flag' | 'frozen-baseline';
  beforeSource: 'frozen-baseline' | 'live-logs';
  frozenBaselineId?: string;
  frozenBaselineLabel?: string;
  frozenBaselineCreatedAt?: string;
  hasEnoughData: boolean;
  reasonIfInsufficient?: 'no-before-sessions' | 'insufficient-after-sessions';
  before: PeriodMetrics;
  after: PeriodMetrics;
  deltas: {
    avgContextPerTurnPct: number; // negative = improved
    elephantSharePts: number; // negative = improved
    avgCostPerSessionPct: number; // negative = improved
    cacheHitRatePts: number; // positive = improved
    toolCompoundSharePts: number; // negative = improved
  };
  byAgent: AgentComparisonRow[];
  byModel: ModelComparisonRow[];
  modelMixChanged: boolean;
  modelMixNote?: { en: string; zh: string };
  activeSavings: ActiveSavingsBreakdown;
  netGain?: NetGainReport;
}

function emptyAgentSlice(): BaselineAgentSlice {
  return {
    sessions: 0,
    turns: 0,
    avgContextTokensPerTurn: 0,
    elephantSessionCount: 0,
    elephantSharePct: 0,
    avgCostPerSessionUsd: 0,
    totalCostUsd: 0,
    cacheHitRatePct: 0,
    toolCompoundSharePct: 0,
  };
}

function emptyModelSlice(): BaselineModelSlice {
  return {
    sessions: 0,
    turns: 0,
    avgContextTokensPerTurn: 0,
    avgCostPerSessionUsd: 0,
    totalCostUsd: 0,
    cacheHitRatePct: 0,
  };
}

function pctChange(before: number, after: number): number {
  if (before <= 0) return 0;
  return Math.round(((after - before) / before) * 1000) / 10;
}

function ptsChange(before: number, after: number): number {
  return Math.round((after - before) * 10) / 10;
}

function isBaselineSnapshot(v: unknown): v is BaselineSnapshot {
  return Boolean(
    v &&
      typeof v === 'object' &&
      'id' in v &&
      'forensicSessions' in v &&
      'avgContextTokensPerTurn' in v
  );
}

function baselineToPeriodMetrics(b: BaselineSnapshot): PeriodMetrics {
  const elephantSessionCount =
    typeof b.elephantSessionCount === 'number'
      ? b.elephantSessionCount
      : Math.round((b.forensicSessions * b.elephantSharePct) / 100);
  return {
    sessionCount: b.forensicSessions,
    turnCount: b.totalTurns,
    avgContextTokensPerTurn: b.avgContextTokensPerTurn,
    elephantSessionCount,
    elephantSharePct: b.elephantSharePct,
    avgCostPerSessionUsd: b.avgCostPerSessionUsd,
    totalCostUsd: b.totalCostUsd,
    cacheHitRatePct: b.cacheHitRatePct,
    toolCompoundSharePct: b.toolCompoundSharePct,
  };
}

function detectModelMixShift(
  beforeModels: Record<string, BaselineModelSlice>,
  afterModels: Record<string, BaselineModelSlice>
): { changed: boolean; note?: { en: string; zh: string } } {
  const beforeEntries = Object.entries(beforeModels).filter(([, v]) => v.sessions > 0);
  const afterEntries = Object.entries(afterModels).filter(([, v]) => v.sessions > 0);
  if (beforeEntries.length === 0 || afterEntries.length === 0) {
    return { changed: false };
  }

  const beforeTotal = beforeEntries.reduce((s, [, v]) => s + v.sessions, 0);
  const afterTotal = afterEntries.reduce((s, [, v]) => s + v.sessions, 0);
  if (beforeTotal <= 0 || afterTotal <= 0) return { changed: false };

  const allModels = new Set([...beforeEntries.map(([m]) => m), ...afterEntries.map(([m]) => m)]);
  let tvd = 0;
  let beforeWeightedPrice = 0;
  let afterWeightedPrice = 0;

  for (const m of allModels) {
    const bShare = (beforeModels[m]?.sessions ?? 0) / beforeTotal;
    const aShare = (afterModels[m]?.sessions ?? 0) / afterTotal;
    tvd += Math.abs(bShare - aShare);
    const p = getModelPricing(m).inputPerM;
    beforeWeightedPrice += bShare * p;
    afterWeightedPrice += aShare * p;
  }
  tvd *= 0.5;

  const priceShiftRatio =
    beforeWeightedPrice > 0
      ? Math.abs(afterWeightedPrice - beforeWeightedPrice) / beforeWeightedPrice
      : 0;

  if (tvd >= 0.35 || priceShiftRatio >= 0.2) {
    const topBefore = [...beforeEntries].sort((a, b) => b[1].sessions - a[1].sessions)[0][0];
    const topAfter = [...afterEntries].sort((a, b) => b[1].sessions - a[1].sessions)[0][0];
    return {
      changed: true,
      note: {
        en: `Model mix shifted (${topBefore} → ${topAfter}); check By-Model rows below to separate real context compression from model price changes.`,
        zh: `检测到优化前后模型分布变化（${topBefore} → ${topAfter}）；请结合下方「分模型对比」核对同模型真实减脂效果，避免将换便宜模型误计为压缩省钱。`,
      },
    };
  }
  return { changed: false };
}

function buildAgentComparisonRows(
  beforeByAgent: Partial<Record<AgentId, BaselineAgentSlice>>,
  afterByAgent: Partial<Record<AgentId, BaselineAgentSlice>>
): AgentComparisonRow[] {
  const agents = new Set<AgentId>([
    ...(Object.keys(beforeByAgent) as AgentId[]),
    ...(Object.keys(afterByAgent) as AgentId[]),
  ]);

  const rows: AgentComparisonRow[] = [];
  for (const agent of agents) {
    const b = beforeByAgent[agent] ?? emptyAgentSlice();
    const a = afterByAgent[agent] ?? emptyAgentSlice();
    if (b.sessions === 0 && a.sessions === 0) continue;
    const hasEnoughData = b.sessions >= 1 && a.sessions >= 1;
    rows.push({
      agent,
      before: b,
      after: a,
      hasEnoughData,
      deltas: {
        avgContextPerTurnPct: hasEnoughData
          ? pctChange(b.avgContextTokensPerTurn, a.avgContextTokensPerTurn)
          : 0,
        elephantSharePts: hasEnoughData ? ptsChange(b.elephantSharePct, a.elephantSharePct) : 0,
        avgCostPerSessionPct: hasEnoughData
          ? pctChange(b.avgCostPerSessionUsd, a.avgCostPerSessionUsd)
          : 0,
        cacheHitRatePts: hasEnoughData ? ptsChange(b.cacheHitRatePct, a.cacheHitRatePct) : 0,
        toolCompoundSharePts: hasEnoughData
          ? ptsChange(b.toolCompoundSharePct, a.toolCompoundSharePct)
          : 0,
      },
    });
  }

  return rows.sort(
    (x, y) =>
      Number(y.hasEnoughData) - Number(x.hasEnoughData) ||
      y.before.sessions + y.after.sessions - (x.before.sessions + x.after.sessions)
  );
}

function buildModelComparisonRows(
  beforeByModel: Record<string, BaselineModelSlice>,
  afterByModel: Record<string, BaselineModelSlice>
): ModelComparisonRow[] {
  const models = new Set<string>([...Object.keys(beforeByModel), ...Object.keys(afterByModel)]);
  const rows: ModelComparisonRow[] = [];
  for (const model of models) {
    const b = beforeByModel[model] ?? emptyModelSlice();
    const a = afterByModel[model] ?? emptyModelSlice();
    if (b.sessions === 0 && a.sessions === 0) continue;
    const hasEnoughData = b.sessions >= 1 && a.sessions >= 1;
    rows.push({
      model,
      before: b,
      after: a,
      hasEnoughData,
      deltas: {
        avgContextPerTurnPct: hasEnoughData
          ? pctChange(b.avgContextTokensPerTurn, a.avgContextTokensPerTurn)
          : 0,
        avgCostPerSessionPct: hasEnoughData
          ? pctChange(b.avgCostPerSessionUsd, a.avgCostPerSessionUsd)
          : 0,
        cacheHitRatePts: hasEnoughData ? ptsChange(b.cacheHitRatePct, a.cacheHitRatePct) : 0,
      },
    });
  }

  return rows.sort(
    (x, y) =>
      Number(y.hasEnoughData) - Number(x.hasEnoughData) ||
      y.before.sessions + y.after.sessions - (x.before.sessions + x.after.sessions)
  );
}

/**
 * Splits audited forensic sessions strictly around `cutoffIso`, or seamlessly falls back to a
 * permanently frozen `BaselineSnapshot` when pre-install logs have rotated away (>30 days).
 * Computes normalized Before-vs-After context size, elephant share, per-session cost,
 * cache hit rate, tool compounding share, per-agent & per-model breakdowns, and real net savings.
 */
export function computeBeforeAfterComparison(
  sessions: NormalizedSession[],
  homeDir: string,
  cutoffIso: string,
  cutoffSource: 'install-manifest' | 'since-flag' | 'frozen-baseline',
  optionsOrBaseline?: BaselineSnapshot | CompareOptions
): BeforeAfterComparison {
  const opts: CompareOptions = isBaselineSnapshot(optionsOrBaseline)
    ? { frozenBaseline: optionsOrBaseline }
    : optionsOrBaseline ?? {};

  const cutoffMs = Date.parse(cutoffIso);
  const validCutoffMs = Number.isFinite(cutoffMs) ? cutoffMs : Date.now();
  const normalizedIso = new Date(validCutoffMs).toISOString();

  const forensic = sessions.filter((s) => s.mode === 'forensic' && s.turns.length > 0 && s.startedAt > 0);
  const beforeSessions = forensic.filter((s) => s.startedAt < validCutoffMs);
  const afterSessions = forensic.filter((s) => s.startedAt >= validCutoffMs);

  const afterMetrics = computeForensicSliceMetrics(afterSessions);
  const after: PeriodMetrics = {
    sessionCount: afterMetrics.sessionCount,
    turnCount: afterMetrics.turnCount,
    avgContextTokensPerTurn: afterMetrics.avgContextTokensPerTurn,
    elephantSessionCount: afterMetrics.elephantSessionCount,
    elephantSharePct: afterMetrics.elephantSharePct,
    avgCostPerSessionUsd: afterMetrics.avgCostPerSessionUsd,
    totalCostUsd: afterMetrics.totalCostUsd,
    cacheHitRatePct: afterMetrics.cacheHitRatePct,
    toolCompoundSharePct: afterMetrics.toolCompoundSharePct,
  };

  // Decide Before source: immune to 30-day log rotation!
  const fb = opts.frozenBaseline;
  const usableFrozen = Boolean(fb && fb.forensicSessions >= 1);
  const useFrozen =
    usableFrozen &&
    (beforeSessions.length === 0 ||
      opts.preferFrozenBaseline === true ||
      (fb!.forensicSessions > beforeSessions.length && cutoffSource !== 'since-flag'));

  let before: PeriodMetrics;
  let beforeByAgent: Partial<Record<AgentId, BaselineAgentSlice>>;
  let beforeByModel: Record<string, BaselineModelSlice>;
  let beforeSource: 'frozen-baseline' | 'live-logs';

  if (useFrozen && fb) {
    beforeSource = 'frozen-baseline';
    before = baselineToPeriodMetrics(fb);
    beforeByAgent = fb.byAgent ?? {};
    beforeByModel = fb.byModel ?? {};
  } else {
    beforeSource = 'live-logs';
    const liveBefore = computeForensicSliceMetrics(beforeSessions);
    before = {
      sessionCount: liveBefore.sessionCount,
      turnCount: liveBefore.turnCount,
      avgContextTokensPerTurn: liveBefore.avgContextTokensPerTurn,
      elephantSessionCount: liveBefore.elephantSessionCount,
      elephantSharePct: liveBefore.elephantSharePct,
      avgCostPerSessionUsd: liveBefore.avgCostPerSessionUsd,
      totalCostUsd: liveBefore.totalCostUsd,
      cacheHitRatePct: liveBefore.cacheHitRatePct,
      toolCompoundSharePct: liveBefore.toolCompoundSharePct,
    };
    beforeByAgent = liveBefore.byAgent;
    beforeByModel = liveBefore.byModel;
  }

  const dominantModel = opts.dominantModel || resolveDominantModelFromSessions(afterSessions) || undefined;

  const activeSavings = readActiveSavingsSince(homeDir, validCutoffMs, { dominantModel });
  const netGain = computeNetGainReport(homeDir, {
    sinceMs: validCutoffMs,
    sessions: afterSessions,
    dominantModel,
  });

  let hasEnoughData = true;
  let reasonIfInsufficient: BeforeAfterComparison['reasonIfInsufficient'];
  if (before.sessionCount < 1) {
    hasEnoughData = false;
    reasonIfInsufficient = 'no-before-sessions';
  } else if (after.sessionCount < 2) {
    hasEnoughData = false;
    reasonIfInsufficient = 'insufficient-after-sessions';
  }

  const byAgent = buildAgentComparisonRows(beforeByAgent, afterMetrics.byAgent);
  const byModel = buildModelComparisonRows(beforeByModel, afterMetrics.byModel);
  const mix = hasEnoughData
    ? detectModelMixShift(beforeByModel, afterMetrics.byModel)
    : { changed: false };

  return {
    status: hasEnoughData ? 'ready' : 'insufficient-data',
    cutoffIso: normalizedIso,
    cutoffSource,
    beforeSource,
    frozenBaselineId: useFrozen && fb ? fb.id : undefined,
    frozenBaselineLabel: useFrozen && fb ? fb.label : undefined,
    frozenBaselineCreatedAt: useFrozen && fb ? fb.createdAt : undefined,
    hasEnoughData,
    reasonIfInsufficient,
    before,
    after,
    deltas: {
      avgContextPerTurnPct: hasEnoughData
        ? pctChange(before.avgContextTokensPerTurn, after.avgContextTokensPerTurn)
        : 0,
      elephantSharePts: hasEnoughData
        ? ptsChange(before.elephantSharePct, after.elephantSharePct)
        : 0,
      avgCostPerSessionPct: hasEnoughData
        ? pctChange(before.avgCostPerSessionUsd, after.avgCostPerSessionUsd)
        : 0,
      cacheHitRatePts: hasEnoughData
        ? ptsChange(before.cacheHitRatePct, after.cacheHitRatePct)
        : 0,
      toolCompoundSharePts: hasEnoughData
        ? ptsChange(before.toolCompoundSharePct, after.toolCompoundSharePct)
        : 0,
    },
    byAgent,
    byModel,
    modelMixChanged: mix.changed,
    modelMixNote: mix.note,
    activeSavings,
    netGain,
  };
}

/**
 * First-class M3 alias for `computeBeforeAfterComparison` supporting permanent frozen baselines.
 */
export const computeBeforeAfterProof = computeBeforeAfterComparison;

function formatDeltaPct(val: number, higherIsBetter = false): string {
  const sign = val > 0 ? '+' : '';
  const text = `${sign}${val.toFixed(1)}%`;
  const improved = higherIsBetter ? val > 0 : val < 0;
  const regressed = higherIsBetter ? val < 0 : val > 0;
  if (improved) return c.brightGreen(c.bold(text));
  if (regressed) return c.brightRed(text);
  return c.dim('0.0%');
}

function formatDeltaPts(val: number, higherIsBetter = false): string {
  const sign = val > 0 ? '+' : '';
  const text = `${sign}${val.toFixed(1)} pts`;
  const improved = higherIsBetter ? val > 0 : val < 0;
  const regressed = higherIsBetter ? val < 0 : val > 0;
  if (improved) return c.brightGreen(c.bold(text));
  if (regressed) return c.brightRed(text);
  return c.dim('0.0 pts');
}

function formatSignedUsd(amount: number): string {
  if (!Number.isFinite(amount) || Math.abs(amount) < 0.00005) return '$0.00';
  return `${amount < 0 ? '-' : '+'}${formatUsd(Math.abs(amount))}`;
}

function formatSignedTokens(n: number): string {
  if (!Number.isFinite(n) || Math.round(n) === 0) return '0';
  return `${n < 0 ? '-' : '+'}${formatTokens(Math.abs(n))}`;
}

export function renderBeforeAfterReport(cmp: BeforeAfterComparison, lang: Lang): string {
  const out: string[] = [];
  const line = c.dim('─'.repeat(74));
  const dateLabel = cmp.cutoffIso.slice(0, 10);
  const sourceTag =
    cmp.cutoffSource === 'install-manifest'
      ? t(lang, `installedAt ${dateLabel}`, `安装基线 ${dateLabel}`)
      : cmp.cutoffSource === 'frozen-baseline'
        ? t(lang, `baseline ${dateLabel}`, `冻结基线 ${dateLabel}`)
        : t(lang, `--since ${dateLabel}`, `--since ${dateLabel}`);

  const beforeSourceBadge =
    cmp.beforeSource === 'frozen-baseline'
      ? c.brightCyan(
          t(
            lang,
            `[Frozen Baseline${cmp.frozenBaselineLabel ? `: ${cmp.frozenBaselineLabel}` : ''}]`,
            `[永久冻结基线${cmp.frozenBaselineLabel ? `：${cmp.frozenBaselineLabel}` : ''}]`
          )
        )
      : c.dim(t(lang, '[Live Logs]', '[实时日志]'));

  out.push('');
  out.push(
    `${c.bold(c.brightCyan('📊 tokenfat --compare'))}  ${c.dim('•')}  ${t(
      lang,
      `Verified Before vs After (${sourceTag})`,
      `实测优化前后对比（${sourceTag}）`
    )}  ${beforeSourceBadge}`
  );
  out.push(line);

  if (!cmp.hasEnoughData) {
    const msg =
      cmp.reasonIfInsufficient === 'no-before-sessions'
        ? t(
            lang,
            `Collecting baseline — no sessions found before ${dateLabel} (after: ${cmp.after.sessionCount} session(s)). Run \`npx tokenfat --snapshot\` to freeze a permanent baseline, or pass --since <YYYY-MM-DD>.`,
            `正在积累基线数据 — ${dateLabel} 之前暂无会话记录（安装后已有 ${cmp.after.sessionCount} 个会话）。可运行 \`npx tokenfat --snapshot\` 永久冻结基线，或用 --since YYYY-MM-DD 指定其他对比日期。`
          )
        : t(
            lang,
            `Collecting baseline — check back after a few sessions (before: ${cmp.before.sessionCount} session(s), after: ${cmp.after.sessionCount} session(s); need >=2 post-install sessions for honest comparison).`,
            `正在积累基线数据 — 再用几个会话后回来查看真实对比（安装前 ${cmp.before.sessionCount} 个会话，安装后 ${cmp.after.sessionCount} 个会话；至少需 2 个安装后会话才出对比，绝不虚报数据）。`
          );
    out.push(`  ${c.yellow('⏳')} ${msg}`);
  } else {
    out.push(
      `  ${c.dim(
        t(
          lang,
          `Sample: Before (${cmp.beforeSource === 'frozen-baseline' ? 'frozen' : 'live'}) = ${cmp.before.sessionCount} sess (${cmp.before.turnCount} turns)  vs  After = ${cmp.after.sessionCount} sess (${cmp.after.turnCount} turns)`,
          `样本量：安装前（${cmp.beforeSource === 'frozen-baseline' ? '永久基线' : '实时日志'}）${cmp.before.sessionCount} 个会话（${cmp.before.turnCount} 轮）  vs  安装后 ${cmp.after.sessionCount} 个会话（${cmp.after.turnCount} 轮）`
        )
      )}`
    );
    out.push('');
    out.push(
      `  ${c.bold(padDisplayEnd(t(lang, 'Avg Context / Turn:', '单轮平均上下文:'), 23))} ` +
        `${formatTokens(cmp.before.avgContextTokensPerTurn).padStart(7)}  →  ` +
        `${c.bold(formatTokens(cmp.after.avgContextTokensPerTurn).padStart(7))}   ` +
        `(${formatDeltaPct(cmp.deltas.avgContextPerTurnPct)})`
    );
    out.push(
      `  ${c.bold(padDisplayEnd(t(lang, 'Elephant Share >180K:', '大象会话占比>180K:'), 23))} ` +
        `${formatPct(cmp.before.elephantSharePct).padStart(7)}  →  ` +
        `${c.bold(formatPct(cmp.after.elephantSharePct).padStart(7))}   ` +
        `(${formatDeltaPts(cmp.deltas.elephantSharePts)})`
    );
    out.push(
      `  ${c.bold(padDisplayEnd(t(lang, 'Avg Cost / Session:', '单会话平均成本:'), 23))} ` +
        `${formatUsd(cmp.before.avgCostPerSessionUsd).padStart(7)}  →  ` +
        `${c.bold(formatUsd(cmp.after.avgCostPerSessionUsd).padStart(7))}   ` +
        `(${formatDeltaPct(cmp.deltas.avgCostPerSessionPct)})`
    );
    out.push(
      `  ${c.bold(padDisplayEnd(t(lang, 'Cache Hit Rate:', '缓存命中率:'), 23))} ` +
        `${formatPct(cmp.before.cacheHitRatePct).padStart(7)}  →  ` +
        `${c.bold(formatPct(cmp.after.cacheHitRatePct).padStart(7))}   ` +
        `(${formatDeltaPts(cmp.deltas.cacheHitRatePts, true)})`
    );
    out.push(
      `  ${c.bold(padDisplayEnd(t(lang, 'Tool Compound Share:', '工具输出复利占比:'), 23))} ` +
        `${formatPct(cmp.before.toolCompoundSharePct).padStart(7)}  →  ` +
        `${c.bold(formatPct(cmp.after.toolCompoundSharePct).padStart(7))}   ` +
        `(${formatDeltaPts(cmp.deltas.toolCompoundSharePts)})`
    );

    if (cmp.modelMixChanged && cmp.modelMixNote) {
      out.push('');
      out.push(`  ${c.yellow('⚠')} ${c.yellow(lang === 'zh' ? cmp.modelMixNote.zh : cmp.modelMixNote.en)}`);
    }

    if (cmp.byAgent.length > 0) {
      out.push('');
      out.push(c.bold(t(lang, '  By Client (Normalized):', '  分客户端对比：')));
      for (const row of cmp.byAgent) {
        const label = AGENT_LABELS[row.agent]?.[lang] ?? row.agent;
        if (row.hasEnoughData) {
          out.push(
            `    • ${c.cyan(padDisplayEnd(label, 14))} ` +
              `ctx ${formatTokens(row.before.avgContextTokensPerTurn)} → ${c.bold(formatTokens(row.after.avgContextTokensPerTurn))} (${formatDeltaPct(row.deltas.avgContextPerTurnPct)})  ` +
              `cache ${formatPct(row.before.cacheHitRatePct)} → ${formatPct(row.after.cacheHitRatePct)} (${formatDeltaPts(row.deltas.cacheHitRatePts, true)})  ` +
              `${c.dim(`${row.before.sessions}→${row.after.sessions} sess`)}`
          );
        } else {
          out.push(
            `    • ${c.cyan(padDisplayEnd(label, 14))} ${c.dim(
              t(
                lang,
                `before: ${row.before.sessions} sess · after: ${row.after.sessions} sess (need both sides)`,
                `前 ${row.before.sessions} 会话 · 后 ${row.after.sessions} 会话（需双侧均有样本）`
              )
            )}`
          );
        }
      }
    }

    if (cmp.byModel.length > 0) {
      out.push('');
      out.push(c.bold(t(lang, '  By Model (Apples-to-Apples):', '  分模型同口径对比（排除换便宜模型干扰）：')));
      for (const row of cmp.byModel.slice(0, 6)) {
        const mLabel = truncate(row.model, 22);
        if (row.hasEnoughData) {
          out.push(
            `    • ${c.magenta(padDisplayEnd(mLabel, 22))} ` +
              `ctx ${formatTokens(row.before.avgContextTokensPerTurn)} → ${c.bold(formatTokens(row.after.avgContextTokensPerTurn))} (${formatDeltaPct(row.deltas.avgContextPerTurnPct)})  ` +
              `cost ${formatUsd(row.before.avgCostPerSessionUsd)} → ${formatUsd(row.after.avgCostPerSessionUsd)} (${formatDeltaPct(row.deltas.avgCostPerSessionPct)})  ` +
              `${c.dim(`${row.before.sessions}→${row.after.sessions} sess`)}`
          );
        } else {
          out.push(
            `    • ${c.magenta(padDisplayEnd(mLabel, 22))} ${c.dim(
              t(
                lang,
                `before: ${row.before.sessions} sess (${formatUsd(row.before.avgCostPerSessionUsd)}/s) · after: ${row.after.sessions} sess (${formatUsd(row.after.avgCostPerSessionUsd)}/s)`,
                `前 ${row.before.sessions} 会话（均 ${formatUsd(row.before.avgCostPerSessionUsd)}） · 后 ${row.after.sessions} 会话（均 ${formatUsd(row.after.avgCostPerSessionUsd)}）`
              )
            )}`
          );
        }
      }
    }
  }

  const a = cmp.activeSavings;
  const legacyOtherEvents = Math.max(0, a.totalEvents - a.lockfilesBlocked - a.shellTrims);
  const totalHookActions = a.lockfilesBlocked + a.shellTrims + legacyOtherEvents + a.anchorsSaved + a.anchorsRestored;
  out.push('');
  out.push(c.bold(t(lang, '  Active Hook Events & Net Ledger Since Cutoff:', '  基线以来本地 Hook 实测与净省账本：')));
  if (totalHookActions === 0 && (!cmp.netGain || cmp.netGain.selfOverheadTokens === 0)) {
    out.push(
      c.dim(
        t(
          lang,
          '    No hook interventions logged yet in ~/.tokenfat/savings.jsonl.',
          '    ~/.tokenfat/savings.jsonl 暂无触发记录。'
        )
      )
    );
  } else {
    out.push(
      `    • ${t(lang, 'Lockfiles/Bundles Blocked', '拦截锁文件/压缩包')}: ${c.cyan(String(a.lockfilesBlocked))}   ` +
        `• ${t(lang, 'Lossless Anchors', '无损压缩锚点')}: ${c.cyan(`${a.anchorsSaved} saved / ${a.anchorsRestored} restored`)}   ` +
        `• ${t(lang, 'Shell Trims', '日志瘦身')}: ${c.cyan(String(a.shellTrims))}` +
        (legacyOtherEvents > 0
          ? `   • ${t(lang, 'Other/Legacy', '其他/旧版拦截')}: ${c.cyan(String(legacyOtherEvents))}`
          : '')
    );
    if (a.rawTokensSaved > 0 || (cmp.netGain && cmp.netGain.selfOverheadTokens > 0)) {
      const modelTag = cmp.netGain?.compoundingAssumptions.pricingModelUsed
        ? ` · ${cmp.netGain.compoundingAssumptions.pricingModelUsed}`
        : '';
      out.push(
        `    • ${t(lang, 'Direct + Conservative Compounded', '直接截省 + 保守复利')}: ` +
          `${c.brightGreen(c.bold(formatTokens(a.compoundedTokensSaved) + ' tok'))} ` +
          `${c.dim(`(direct ${formatTokens(a.rawTokensSaved)} · ~${formatUsd(a.estimatedUsdSaved)}${modelTag})`)}`
      );
    }
    if (cmp.netGain && (cmp.netGain.selfOverheadTokens > 0 || cmp.netGain.grossSavedTokens > 0)) {
      const ng = cmp.netGain;
      const netColor = ng.isNetNegative ? c.brightRed : c.brightGreen;
      out.push(
        `    • ${t(lang, 'Net Verified (after self-tax)', '扣除自身启动税后净省')}: ` +
          `${netColor(c.bold(formatSignedTokens(ng.netSavedTokens) + ' tok'))} ` +
          `${netColor(`(${formatSignedUsd(ng.netSavedUsd)})`)} ` +
          `${c.dim(`− self-tax ${formatTokens(ng.selfOverheadTokens)} tok (${formatUsd(ng.selfOverheadUsd)})`)}`
      );
      if (ng.remediationHint) {
        out.push(`    ${c.yellow('⚠')} ${c.yellow(lang === 'zh' ? ng.remediationHint.zh : ng.remediationHint.en)}`);
      }
    }
  }
  out.push(line);
  out.push('');
  return out.join('\n');
}

/**
 * Concise 2-line summary embedded inside `npx tokenfat --status` when `installedAt` exists.
 */
export function renderBeforeAfterCompactLines(cmp: BeforeAfterComparison, lang: Lang): string[] {
  const dateLabel = cmp.cutoffIso.slice(0, 10);
  if (!cmp.hasEnoughData) {
    return [
      `  ${c.bold(t(lang, 'Before vs After:', '前后对比:'))} ${c.dim(
        t(
          lang,
          `Collecting baseline since ${dateLabel} (${cmp.after.sessionCount} post-install session(s) so far — check back after a few sessions).`,
          `正在积累 ${dateLabel} 后的基线数据（目前安装后 ${cmp.after.sessionCount} 个会话，再用几个会话后查看真实对比）。`
        )
      )}`,
    ];
  }

  const srcTag = cmp.beforeSource === 'frozen-baseline' ? t(lang, 'frozen', '冻结基线') : t(lang, 'live', '实时');
  return [
    `  ${c.bold(t(lang, `Before vs After (since ${dateLabel}, ${srcTag}):`, `实测前后对比（${dateLabel} 起，${srcTag}）：`))} ` +
      `Avg ctx/turn ${formatTokens(cmp.before.avgContextTokensPerTurn)} → ${c.bold(formatTokens(cmp.after.avgContextTokensPerTurn))} (${formatDeltaPct(cmp.deltas.avgContextPerTurnPct)}) · ` +
      `Cache ${formatPct(cmp.before.cacheHitRatePct)} → ${formatPct(cmp.after.cacheHitRatePct)} (${formatDeltaPts(cmp.deltas.cacheHitRatePts, true)})`,
    `    ${c.dim(
      t(
        lang,
        `Elephant>180K ${formatPct(cmp.before.elephantSharePct)} → ${formatPct(cmp.after.elephantSharePct)} · Avg cost/sess ${formatUsd(cmp.before.avgCostPerSessionUsd)} → ${formatUsd(cmp.after.avgCostPerSessionUsd)} (${cmp.deltas.avgCostPerSessionPct > 0 ? '+' : ''}${cmp.deltas.avgCostPerSessionPct.toFixed(1)}%) · Run \`npx tokenfat --compare\` for full breakdown.`,
        `大象>180K ${formatPct(cmp.before.elephantSharePct)} → ${formatPct(cmp.after.elephantSharePct)} · 单会话均价 ${formatUsd(cmp.before.avgCostPerSessionUsd)} → ${formatUsd(cmp.after.avgCostPerSessionUsd)} (${cmp.deltas.avgCostPerSessionPct > 0 ? '+' : ''}${cmp.deltas.avgCostPerSessionPct.toFixed(1)}%) · 运行 \`npx tokenfat --compare --zh\` 查看完整报告。`
      )
    )}`,
  ];
}
