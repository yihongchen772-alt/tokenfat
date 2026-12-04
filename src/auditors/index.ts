import type {
  AgentId,
  AgentSummary,
  AuditReport,
  FatSessionSummary,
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

function sampleContextCurve(values: number[], maxPoints = 24): number[] {
  if (values.length <= maxPoints) return values;
  const out: number[] = [];
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(values.length - 1, Math.round((i * (values.length - 1)) / (maxPoints - 1)));
    out.push(values[idx]);
  }
  return out;
}

export {
  computeProbeCacheKey,
  enrichStaticAuditWithMcpMeasurements,
  getMcpProbeCachePath,
  isToolSchemaObject,
  measureMcpServers,
  normalizeMcpToolSchema,
  probeMcpServer,
  probeStdioMcpServer,
  readMcpDiskCache,
  readProbeCacheFile,
  type McpDiskCacheHit,
  type McpProbeCacheEntry,
  type McpToolSchema,
  type MeasureMcpOptions,
  type MeasureMcpResult,
  type MeasureMcpStats,
  type StdioProbeOptions,
  type StdioProbeResult,
} from './mcp-probe.js';

export function runForensicAudit(
  sessions: NormalizedSession[],
  staticAudit: StaticAuditSnapshot,
  options: ScanOptions,
  scannedAgents: AgentId[],
  scanDurationMs: number,
  warnings: string[] = []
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

  // Per-agent & per-session waste rollups
  const wasteByAgent = new Map<AgentId, number>();
  const wasteBySession = new Map<string, number>();
  const bumpAgent = (agent: AgentId, usd: number) =>
    wasteByAgent.set(agent, (wasteByAgent.get(agent) ?? 0) + usd * scale);
  const bumpSess = (agent: AgentId, sid: string, usd: number) => {
    const key = `${agent}:${sid}`;
    wasteBySession.set(key, (wasteBySession.get(key) ?? 0) + usd * scale);
  };

  for (const inc of toolRes.incidents) {
    bumpAgent(inc.agent, inc.wastedCostUsd);
    bumpSess(inc.agent, inc.sessionId, inc.wastedCostUsd);
  }
  for (const inc of cacheRes.incidents) {
    bumpAgent(inc.agent, inc.extraCostUsd);
    bumpSess(inc.agent, inc.sessionId, inc.extraCostUsd);
  }
  for (const inc of behRes.repeatedReads) {
    bumpAgent(inc.agent, inc.wastedCostUsd);
    bumpSess(inc.agent, inc.sessionId, inc.wastedCostUsd);
  }
  for (const inc of behRes.thrashing) {
    bumpAgent(inc.agent, inc.wastedCostUsd);
    bumpSess(inc.agent, inc.sessionId, inc.wastedCostUsd);
  }
  for (const inc of behRes.elephantSessions) {
    bumpAgent(inc.agent, inc.wastedCostUsd);
    bumpSess(inc.agent, inc.sessionId, inc.wastedCostUsd);
  }
  for (const inc of staticRes.zombieAssets) {
    bumpAgent(inc.agent, inc.estimatedWastedCostUsd);
  }

  // Top 5 fattest sessions for direct actionable drill-down
  const topFattestSessions: FatSessionSummary[] = sessions
    .filter((s) => s.turns.length > 0 && s.totalCostUsd > 0)
    .map((s) => {
      const curve = s.turns.map((t) => t.contextWindowUsed);
      const peakContextTokens = curve.length > 0 ? Math.max(...curve) : 0;
      const rawSessWaste = wasteBySession.get(`${s.agent}:${s.id}`) ?? 0;
      return {
        agent: s.agent,
        sessionId: s.id,
        projectName: s.projectName,
        model: s.model,
        startedAt: s.startedAt,
        turns: s.turns.length,
        peakContextTokens,
        totalTokens: sumTokens(s.totalUsage),
        totalCostUsd: s.totalCostUsd,
        wastedCostUsd: Math.min(s.totalCostUsd * 0.88, rawSessWaste),
        contextCurve: sampleContextCurve(curve, 24),
      };
    })
    .sort((a, b) => b.wastedCostUsd - a.wastedCostUsd || b.totalCostUsd - a.totalCostUsd)
    .slice(0, 5);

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
    topFattestSessions,
    zombieAssets: staticRes.zombieAssets.slice(0, 12),
    staticAudit,
    warnings: warnings.length > 0 ? warnings : undefined,
    sessions,
    scanDurationMs,
  };

  const prescription = buildDietPrescription(
    baseReport,
    toolRes.bashWasteCostUsd * scale,
    toolRes.noisyFilePaths,
    options.cwd,
    options.homeDir
  );

  return {
    ...baseReport,
    prescription,
  };
}
