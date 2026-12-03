import type { Lang, NormalizedSession } from '../types.js';
import { readActiveSavingsSince, type ActiveSavingsBreakdown } from '../history.js';
import { c, formatPct, formatTokens, formatUsd } from '../utils/format.js';
import { t } from '../i18n.js';

export interface PeriodMetrics {
  sessionCount: number;
  turnCount: number;
  avgContextTokensPerTurn: number;
  elephantSessionCount: number;
  elephantSharePct: number;
  avgCostPerSessionUsd: number;
  totalCostUsd: number;
}

export interface BeforeAfterComparison {
  cutoffIso: string;
  cutoffSource: 'install-manifest' | 'since-flag';
  hasEnoughData: boolean;
  reasonIfInsufficient?: 'no-before-sessions' | 'insufficient-after-sessions';
  before: PeriodMetrics;
  after: PeriodMetrics;
  deltas: {
    avgContextPerTurnPct: number; // negative = improved
    elephantSharePts: number; // negative = improved
    avgCostPerSessionPct: number; // negative = improved
  };
  activeSavings: ActiveSavingsBreakdown;
}

const ELEPHANT_THRESHOLD = 180_000;

function computePeriodMetrics(sessions: NormalizedSession[]): PeriodMetrics {
  if (sessions.length === 0) {
    return {
      sessionCount: 0,
      turnCount: 0,
      avgContextTokensPerTurn: 0,
      elephantSessionCount: 0,
      elephantSharePct: 0,
      avgCostPerSessionUsd: 0,
      totalCostUsd: 0,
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
  return {
    sessionCount,
    turnCount,
    avgContextTokensPerTurn: turnCount > 0 ? Math.round(totalContextAcrossTurns / turnCount) : 0,
    elephantSessionCount,
    elephantSharePct: Math.round((elephantSessionCount / sessionCount) * 1000) / 10,
    avgCostPerSessionUsd: totalCostUsd / sessionCount,
    totalCostUsd,
  };
}

function pctChange(before: number, after: number): number {
  if (before <= 0) return 0;
  return Math.round(((after - before) / before) * 1000) / 10;
}

/**
 * Splits audited forensic sessions strictly around `cutoffIso` (either manifest `installedAt` or `--since`),
 * computing verifiable Before-vs-After context size, elephant share, per-session cost, and active hook savings.
 */
export function computeBeforeAfterComparison(
  sessions: NormalizedSession[],
  homeDir: string,
  cutoffIso: string,
  cutoffSource: 'install-manifest' | 'since-flag'
): BeforeAfterComparison {
  const cutoffMs = Date.parse(cutoffIso);
  const validCutoffMs = Number.isFinite(cutoffMs) ? cutoffMs : Date.now();
  const normalizedIso = new Date(validCutoffMs).toISOString();

  const forensic = sessions.filter((s) => s.mode === 'forensic' && s.turns.length > 0 && s.startedAt > 0);
  const beforeSessions = forensic.filter((s) => s.startedAt < validCutoffMs);
  const afterSessions = forensic.filter((s) => s.startedAt >= validCutoffMs);

  const before = computePeriodMetrics(beforeSessions);
  const after = computePeriodMetrics(afterSessions);
  const activeSavings = readActiveSavingsSince(homeDir, validCutoffMs);

  let hasEnoughData = true;
  let reasonIfInsufficient: BeforeAfterComparison['reasonIfInsufficient'];
  if (before.sessionCount < 1) {
    hasEnoughData = false;
    reasonIfInsufficient = 'no-before-sessions';
  } else if (after.sessionCount < 2) {
    hasEnoughData = false;
    reasonIfInsufficient = 'insufficient-after-sessions';
  }

  return {
    cutoffIso: normalizedIso,
    cutoffSource,
    hasEnoughData,
    reasonIfInsufficient,
    before,
    after,
    deltas: {
      avgContextPerTurnPct: hasEnoughData
        ? pctChange(before.avgContextTokensPerTurn, after.avgContextTokensPerTurn)
        : 0,
      elephantSharePts: hasEnoughData
        ? Math.round((after.elephantSharePct - before.elephantSharePct) * 10) / 10
        : 0,
      avgCostPerSessionPct: hasEnoughData
        ? pctChange(before.avgCostPerSessionUsd, after.avgCostPerSessionUsd)
        : 0,
    },
    activeSavings,
  };
}

function formatDeltaPct(val: number): string {
  const sign = val > 0 ? '+' : '';
  const text = `${sign}${val.toFixed(1)}%`;
  if (val < 0) return c.brightGreen(c.bold(text));
  if (val > 0) return c.brightRed(text);
  return c.dim('0.0%');
}

function formatDeltaPts(val: number): string {
  const sign = val > 0 ? '+' : '';
  const text = `${sign}${val.toFixed(1)} pts`;
  if (val < 0) return c.brightGreen(c.bold(text));
  if (val > 0) return c.brightRed(text);
  return c.dim('0.0 pts');
}

export function renderBeforeAfterReport(cmp: BeforeAfterComparison, lang: Lang): string {
  const out: string[] = [];
  const line = c.dim('─'.repeat(74));
  const dateLabel = cmp.cutoffIso.slice(0, 10);
  const sourceTag =
    cmp.cutoffSource === 'install-manifest'
      ? t(lang, `installedAt ${dateLabel}`, `安装基线 ${dateLabel}`)
      : t(lang, `--since ${dateLabel}`, `--since ${dateLabel}`);

  out.push('');
  out.push(
    `${c.bold(c.brightCyan('📊 tokenfat --compare'))}  ${c.dim('•')}  ${t(
      lang,
      `Verified Before vs After (${sourceTag})`,
      `实测优化前后对比（${sourceTag}）`
    )}`
  );
  out.push(line);

  if (!cmp.hasEnoughData) {
    const msg =
      cmp.reasonIfInsufficient === 'no-before-sessions'
        ? t(
            lang,
            `Collecting baseline — no sessions found before ${dateLabel} (after: ${cmp.after.sessionCount} session(s)). Pass --since <YYYY-MM-DD> to compare another date.`,
            `正在积累基线数据 — ${dateLabel} 之前暂无会话记录（安装后已有 ${cmp.after.sessionCount} 个会话）。可用 --since YYYY-MM-DD 指定其他对比日期。`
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
          `Sample: Before = ${cmp.before.sessionCount} sess (${cmp.before.turnCount} turns)  vs  After = ${cmp.after.sessionCount} sess (${cmp.after.turnCount} turns)`,
          `样本量：安装前 ${cmp.before.sessionCount} 个会话（${cmp.before.turnCount} 轮）  vs  安装后 ${cmp.after.sessionCount} 个会话（${cmp.after.turnCount} 轮）`
        )
      )}`
    );
    out.push('');
    out.push(
      `  ${c.bold(t(lang, 'Avg Context / Turn:  ', '单轮平均上下文:   '))}` +
        `${formatTokens(cmp.before.avgContextTokensPerTurn).padStart(7)}  →  ` +
        `${c.bold(formatTokens(cmp.after.avgContextTokensPerTurn).padStart(7))}   ` +
        `(${formatDeltaPct(cmp.deltas.avgContextPerTurnPct)})`
    );
    out.push(
      `  ${c.bold(t(lang, 'Elephant Share >180K:', '大象会话占比>180K:'))} ` +
        `${formatPct(cmp.before.elephantSharePct).padStart(7)}  →  ` +
        `${c.bold(formatPct(cmp.after.elephantSharePct).padStart(7))}   ` +
        `(${formatDeltaPts(cmp.deltas.elephantSharePts)})`
    );
    out.push(
      `  ${c.bold(t(lang, 'Avg Cost / Session:  ', '单会话平均成本:   '))}` +
        `${formatUsd(cmp.before.avgCostPerSessionUsd).padStart(7)}  →  ` +
        `${c.bold(formatUsd(cmp.after.avgCostPerSessionUsd).padStart(7))}   ` +
        `(${formatDeltaPct(cmp.deltas.avgCostPerSessionPct)})`
    );
  }

  const a = cmp.activeSavings;
  const totalHookActions = a.lockfilesBlocked + a.shellTrims + a.anchorsSaved + a.anchorsRestored;
  out.push('');
  out.push(c.bold(t(lang, '  Active Hook Events Since Cutoff:', '  基线以来本地 Hook 实测记录：')));
  if (totalHookActions === 0) {
    out.push(c.dim(t(lang, '    No hook interventions logged yet in ~/.tokenfat/savings.jsonl.', '    ~/.tokenfat/savings.jsonl 暂无触发记录。')));
  } else {
    out.push(
      `    • ${t(lang, 'Lockfiles/Bundles Blocked', '拦截锁文件/压缩包')}: ${c.cyan(String(a.lockfilesBlocked))}   ` +
        `• ${t(lang, 'Lossless Anchors', '无损压缩锚点')}: ${c.cyan(`${a.anchorsSaved} saved / ${a.anchorsRestored} restored`)}   ` +
        `• ${t(lang, 'Shell Trims', '日志瘦身')}: ${c.cyan(String(a.shellTrims))}`
    );
    if (a.rawTokensSaved > 0) {
      out.push(
        `    • ${t(lang, 'Direct + Compounded Savings', '直接 + 复利省下')}: ` +
          `${c.brightGreen(c.bold(formatTokens(a.compoundedTokensSaved) + ' tok'))} ` +
          `${c.dim(`(raw ${formatTokens(a.rawTokensSaved)} · ~${formatUsd(a.estimatedUsdSaved)})`)}`
      );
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

  return [
    `  ${c.bold(t(lang, `Before vs After (since ${dateLabel}):`, `实测前后对比（${dateLabel} 起）：`))} ` +
      `Avg ctx/turn ${formatTokens(cmp.before.avgContextTokensPerTurn)} → ${c.bold(formatTokens(cmp.after.avgContextTokensPerTurn))} (${formatDeltaPct(cmp.deltas.avgContextPerTurnPct)}) · ` +
      `Elephant>180K ${formatPct(cmp.before.elephantSharePct)} → ${formatPct(cmp.after.elephantSharePct)} (${formatDeltaPts(cmp.deltas.elephantSharePts)})`,
    `    ${c.dim(
      t(
        lang,
        `Avg cost/sess ${formatUsd(cmp.before.avgCostPerSessionUsd)} → ${formatUsd(cmp.after.avgCostPerSessionUsd)} (${cmp.deltas.avgCostPerSessionPct > 0 ? '+' : ''}${cmp.deltas.avgCostPerSessionPct.toFixed(1)}%) · Run \`npx tokenfat --compare\` for full breakdown.`,
        `单会话均价 ${formatUsd(cmp.before.avgCostPerSessionUsd)} → ${formatUsd(cmp.after.avgCostPerSessionUsd)} (${cmp.deltas.avgCostPerSessionPct > 0 ? '+' : ''}${cmp.deltas.avgCostPerSessionPct.toFixed(1)}%) · 运行 \`npx tokenfat --compare --zh\` 查看完整报告。`
      )
    )}`,
  ];
}
