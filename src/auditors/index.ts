import type {
  AgentId,
  AgentSummary,
  AuditReport,
  NormalizedSession,
  RoastPersona,
  ScanOptions,
  StaticAuditSnapshot,
  WasteCategoryBreakdown,
} from '../types.js';
import { AGENT_LABELS, gradeFromFatPct, PERSONAS } from '../i18n.js';
import { sumTokens } from '../pricing.js';
import { auditCacheMisses } from './cache-miss.js';
import { auditToolCompounding } from './tool-compound.js';
import { auditBehaviorWaste } from './behavior.js';
import { auditStaticCrossReference } from './static-cross.js';
import { buildDietPrescription } from '../prescriptions/diet-plan.js';

function selectPersona(fatPct: number, categories: WasteCategoryBreakdown[]): RoastPersona {
  if (fatPct < 14) return PERSONAS['lean-machine'];
  const top = [...categories].sort((a, b) => b.wastedCostUsd - a.wastedCostUsd)[0];
  if (!top || top.wastedCostUsd <= 0) return PERSONAS['lean-machine'];

  switch (top.id) {
    case 'cache-miss':
      return PERSONAS['cache-killer'];
    case 'tool-compound':
      return PERSONAS['log-hoarder'];
    case 'zombie-tax':
      return PERSONAS['zombie-collector'];
    case 'repeated-reads':
    case 'thrashing':
      return PERSONAS['loop-victim'];
    case 'elephant-sessions':
      return PERSONAS['elephant-rider'];
    default:
      return PERSONAS['log-hoarder'];
  }
}

export function runForensicAudit(
  sessions: NormalizedSession[],
  staticAudit: StaticAuditSnapshot,
  options: ScanOptions,
  scannedAgents: AgentId[],
  scanDurationMs: number
): AuditReport {
  const cacheRes = auditCacheMisses(sessions, options.redactPrompts);
  const toolRes = auditToolCompounding(sessions);
  const behRes = auditBehaviorWaste(sessions);
  const staticRes = auditStaticCrossReference(sessions, staticAudit);

  const totalSessions = sessions.length;
  const totalTurns = sessions.reduce((s, sess) => s + sess.turns.length, 0);
  const totalTokens = sessions.reduce((s, sess) => s + sumTokens(sess.totalUsage), 0);
  const totalCostUsd = sessions.reduce((s, sess) => s + sess.totalCostUsd, 0);

  // Global cache hit rate across all turns
  const totalCacheRead = sessions.reduce((s, sess) => s + sess.totalUsage.cacheReadTokens, 0);
  const totalPromptBasis = sessions.reduce(
    (s, sess) =>
      s +
      sess.totalUsage.inputTokens +
      sess.totalUsage.cacheReadTokens +
      sess.totalUsage.cacheWrite5mTokens +
      sess.totalUsage.cacheWrite1hTokens,
    0
  );
  const cacheHitRatePct = totalPromptBasis > 0 ? (totalCacheRead / totalPromptBasis) * 100 : 0;

  const rawCategories: Array<Omit<WasteCategoryBreakdown, 'shareOfWastePct'>> = [
    {
      id: 'tool-compound',
      labelEn: 'Tool Output Compounding',
      labelZh: '工具大输出复利核弹',
      wastedTokens: toolRes.totalWastedTokens,
      wastedCostUsd: toolRes.totalWastedCostUsd,
      incidentCount: toolRes.incidents.length,
    },
    {
      id: 'cache-miss',
      labelEn: 'Cache Miss Penalties',
      labelZh: 'Cache Miss 缓存重建暴击',
      wastedTokens: cacheRes.totalWastedTokens,
      wastedCostUsd: cacheRes.totalWastedCostUsd,
      incidentCount: cacheRes.incidents.length,
    },
    {
      id: 'zombie-tax',
      labelEn: 'Zombie MCP & Skill Tax',
      labelZh: '僵尸 MCP / Skill 开局税',
      wastedTokens: staticRes.totalWastedTokens,
      wastedCostUsd: staticRes.totalWastedCostUsd,
      incidentCount: staticRes.zombieAssets.length,
    },
    {
      id: 'repeated-reads',
      labelEn: 'Repeated File Re-Reads',
      labelZh: '重复读取未修改大文件',
      wastedTokens: behRes.repeatedReadsWastedTokens,
      wastedCostUsd: behRes.repeatedReadsWastedCostUsd,
      incidentCount: behRes.repeatedReads.length,
    },
    {
      id: 'thrashing',
      labelEn: 'Retry Loops & Edit Thrash',
      labelZh: '死循环重试与编辑抖动',
      wastedTokens: behRes.thrashingWastedTokens,
      wastedCostUsd: behRes.thrashingWastedCostUsd,
      incidentCount: behRes.thrashing.length,
    },
    {
      id: 'elephant-sessions',
      labelEn: 'Elephant Sessions (>180K)',
      labelZh: '大象会话上下文腐化 (>180K)',
      wastedTokens: behRes.elephantWastedTokens,
      wastedCostUsd: behRes.elephantWastedCostUsd,
      incidentCount: behRes.elephantSessions.length,
    },
  ];

  // Prevent overlapping categories from ever claiming > 88% of total spend
  const rawWasteCost = rawCategories.reduce((s, c) => s + c.wastedCostUsd, 0);
  const rawWasteTokens = rawCategories.reduce((s, c) => s + c.wastedTokens, 0);
  const maxCredibleCost = totalCostUsd > 0 ? totalCostUsd * 0.88 : rawWasteCost;
  const scale = rawWasteCost > maxCredibleCost && rawWasteCost > 0 ? maxCredibleCost / rawWasteCost : 1;

  const totalWastedCostUsd = rawWasteCost * scale;
  const totalWastedTokens = Math.round(rawWasteTokens * scale);

  const categories: WasteCategoryBreakdown[] = rawCategories
    .map((cat) => {
      const scaledCost = cat.wastedCostUsd * scale;
      return {
        ...cat,
        wastedTokens: Math.round(cat.wastedTokens * scale),
        wastedCostUsd: scaledCost,
        shareOfWastePct: totalWastedCostUsd > 0 ? (scaledCost / totalWastedCostUsd) * 100 : 0,
      };
    })
    .filter((cat) => cat.wastedCostUsd > 0 || cat.incidentCount > 0)
    .sort((a, b) => b.wastedCostUsd - a.wastedCostUsd);

  const fatPct = totalCostUsd > 0 ? Math.min(88, (totalWastedCostUsd / totalCostUsd) * 100) : 0;
  const grade = gradeFromFatPct(fatPct);
  const persona = selectPersona(fatPct, categories);

  // Per-agent summary
  const wasteByAgent = new Map<AgentId, number>();
  const bump = (agent: AgentId, usd: number) =>
    wasteByAgent.set(agent, (wasteByAgent.get(agent) ?? 0) + usd * scale);

  for (const inc of toolRes.incidents) bump(inc.agent, inc.wastedCostUsd);
  for (const inc of cacheRes.incidents) bump(inc.agent, inc.extraCostUsd);
  for (const inc of behRes.repeatedReads) bump(inc.agent, inc.wastedCostUsd);
  for (const inc of behRes.thrashing) bump(inc.agent, inc.wastedCostUsd);
  for (const inc of behRes.elephantSessions) bump(inc.agent, inc.wastedCostUsd);
  for (const inc of staticRes.zombieAssets) bump(inc.agent, inc.estimatedWastedCostUsd);

  const agentSummaries: AgentSummary[] = [];
  const allAgentIds: AgentId[] = ['claude', 'antigravity', 'gemini', 'codex', 'opencode', 'cursor'];
  for (const aid of allAgentIds) {
    const agentSessions = sessions.filter((s) => s.agent === aid);
    const hasCursorDisk = aid === 'cursor' && Boolean(staticAudit.cursorDisk);
    if (agentSessions.length === 0 && !hasCursorDisk) continue;

    const aCost = agentSessions.reduce((s, x) => s + x.totalCostUsd, 0);
    const aTokens = agentSessions.reduce((s, x) => s + sumTokens(x.totalUsage), 0);
    const aTurns = agentSessions.reduce((s, x) => s + x.turns.length, 0);
    const aCacheRead = agentSessions.reduce((s, x) => s + x.totalUsage.cacheReadTokens, 0);
    const aPromptBase = agentSessions.reduce(
      (s, x) =>
        s +
        x.totalUsage.inputTokens +
        x.totalUsage.cacheReadTokens +
        x.totalUsage.cacheWrite5mTokens +
        x.totalUsage.cacheWrite1hTokens,
      0
    );
    const aWaste = Math.min(aCost > 0 ? aCost * 0.88 : wasteByAgent.get(aid) ?? 0, wasteByAgent.get(aid) ?? 0);

    agentSummaries.push({
      agent: aid,
      label: AGENT_LABELS[aid][options.lang],
      mode: aid === 'cursor' ? 'lite' : 'forensic',
      sessions: aid === 'cursor' ? staticAudit.cursorDisk?.estimatedSessions ?? 0 : agentSessions.length,
      turns: aTurns,
      totalTokens: aTokens,
      totalCostUsd: aCost,
      wastedCostUsd: aWaste,
      fatPct: aCost > 0 ? (aWaste / aCost) * 100 : 0,
      isEstimatedCost: aid === 'gemini' || aid === 'antigravity' || aid === 'cursor' || agentSessions.every((x) => x.isEstimatedCost),
      cacheHitRatePct: aPromptBase > 0 ? (aCacheRead / aPromptBase) * 100 : 0,
    });
  }

  const baseReport: Omit<AuditReport, 'prescription'> = {
    generatedAt: new Date().toISOString(),
    windowDays: options.days,
    isDemo: options.demo,
    projectFilter: options.projectPath,
    scannedAgents,
    agentSummaries,
    totalSessions,
    totalTurns,
    totalTokens,
    totalCostUsd,
    totalWastedTokens,
    totalWastedCostUsd,
    fatPct,
    grade,
    cacheHitRatePct,
    persona,
    categories,
    mostExpensivePrompt: cacheRes.mostExpensivePrompt,
    topToolBombs: toolRes.incidents.slice(0, 8),
    topCacheMisses: cacheRes.incidents.slice(0, 8),
    topRepeatedReads: behRes.repeatedReads.slice(0, 6),
    topThrashing: behRes.thrashing.slice(0, 6),
    elephantSessions: behRes.elephantSessions.slice(0, 5),
    zombieAssets: staticRes.zombieAssets.slice(0, 12),
    staticAudit,
    sessions,
    scanDurationMs,
  };

  const prescription = buildDietPrescription(
    baseReport,
    toolRes.bashWasteCostUsd * scale,
    toolRes.noisyFilePaths,
    options.cwd
  );

  return {
    ...baseReport,
    prescription,
  };
}
