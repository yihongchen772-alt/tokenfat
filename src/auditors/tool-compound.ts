import type { NormalizedSession, ToolCompoundIncident } from '../types.js';
import { getModelPricing } from '../pricing.js';
import { truncate } from '../utils/format.js';

export interface ToolCompoundAuditResult {
  incidents: ToolCompoundIncident[];
  totalWastedTokens: number;
  totalWastedCostUsd: number;
  bashWasteCostUsd: number;
  noisyFilePaths: string[];
}

function isShellTool(name: string): boolean {
  return /^(bash|shell|run_command|execute_command|terminal|run_shell_command)$/i.test(name);
}

function isReadTool(name: string): boolean {
  return /^(read|read_file|view_file|read_many_files|cat)$/i.test(name);
}

export function isNoiseFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim();
  return (
    /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|.*\.min\.(?:js|css)|.*\.js\.map|.*\.css\.map|.*\.log)$/i.test(
      normalized
    ) || /(?:^|\/)(?:dist|build|\.next|coverage|node_modules)\//i.test(normalized)
  );
}

/**
 * Tool Output Compounding Bomb Detector:
 * Distinguishes avoidable noise dumps (verbose test/build logs, lockfiles, bundles, massive >10K reads)
 * from normal source code reads, and respects mid-session `/compact` context drops!
 */
export function auditToolCompounding(sessions: NormalizedSession[]): ToolCompoundAuditResult {
  const incidents: ToolCompoundIncident[] = [];
  let totalWastedTokens = 0;
  let totalWastedCostUsd = 0;
  let bashWasteCostUsd = 0;
  const noisyFiles = new Map<string, number>();

  for (const session of sessions) {
    if (session.mode !== 'forensic') continue;
    const totalTurns = session.turns.length;

    // Detect mid-session /compact drops (>45% context drop from >=30K) so earlier outputs stop compounding past compact!
    const compactTurnIndices: number[] = [];
    for (let i = 1; i < totalTurns; i++) {
      const prevCtx = session.turns[i - 1].contextWindowUsed;
      const curCtx = session.turns[i].contextWindowUsed;
      if (prevCtx >= 30_000 && curCtx > 0 && curCtx < prevCtx * 0.55) {
        compactTurnIndices.push(i);
      }
    }

    for (let i = 0; i < totalTurns; i++) {
      const turn = session.turns[i];
      const nextCompact = compactTurnIndices.find((idx) => idx > i);
      const endTurn = nextCompact ?? totalTurns;
      const remainingTurns = Math.max(0, endTurn - 1 - i);
      const pricing = getModelPricing(turn.model);

      for (const tc of turn.toolCalls) {
        const isShell = isShellTool(tc.name);
        const isRead = isReadTool(tc.name);
        const isNoiseFile = Boolean(tc.filePath && isNoiseFilePath(tc.filePath));

        let avoidableTokens = 0;
        if (isShell) {
          if (tc.resultTokens < 2_000) continue;
          avoidableTokens = Math.max(0, tc.resultTokens - 500);
        } else if (isNoiseFile) {
          if (tc.resultTokens < 1_500) continue;
          avoidableTokens = Math.round(tc.resultTokens * 0.9);
        } else if (isRead) {
          // Normal source code reads are legitimate work! Only flag truly massive >10K unread dumps.
          if (tc.resultTokens < 10_000) continue;
          avoidableTokens = Math.max(0, tc.resultTokens - 3_000);
        } else {
          if (tc.resultTokens < 3_000) continue;
          avoidableTokens = Math.max(0, tc.resultTokens - 1_000);
        }

        if (avoidableTokens < 1_000) continue;
        if (remainingTurns === 0 && avoidableTokens < 8_000) continue;

        const effectiveRemaining = Math.max(1, remainingTurns);
        const compoundedTokens = avoidableTokens * effectiveRemaining;
        const carryCostUsd = (compoundedTokens / 1_000_000) * pricing.cacheReadPerM;
        // Count initial ingestion bloat for massive noise dumps (>= 5,000 avoidable tokens)
        const initialNoiseUsd =
          avoidableTokens >= 5_000
            ? ((avoidableTokens * 0.7) / 1_000_000) * pricing.cacheWrite5mPerM
            : 0;
        const wastedCostUsd = carryCostUsd + initialNoiseUsd;

        if (wastedCostUsd < 0.002) continue;

        const target = tc.command
          ? truncate(tc.command, 60)
          : tc.filePath
            ? truncate(tc.filePath, 60)
            : tc.name;

        incidents.push({
          agent: session.agent,
          sessionId: session.id,
          projectName: session.projectName,
          timestamp: turn.timestamp,
          toolName: tc.name,
          target,
          outputTokens: tc.resultTokens,
          remainingTurns,
          compoundedTokens,
          wastedCostUsd,
        });

        totalWastedTokens += compoundedTokens;
        totalWastedCostUsd += wastedCostUsd;

        if (isShell) {
          bashWasteCostUsd += wastedCostUsd;
        }
        // Only record actual noise files (never package.json / source code) for auto-deny prescriptions!
        if (tc.filePath && isNoiseFile) {
          noisyFiles.set(tc.filePath, (noisyFiles.get(tc.filePath) ?? 0) + wastedCostUsd);
        }
      }
    }
  }

  incidents.sort((a, b) => b.wastedCostUsd - a.wastedCostUsd);
  const noisyFilePaths = [...noisyFiles.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([fp]) => fp);

  return {
    incidents,
    totalWastedTokens,
    totalWastedCostUsd,
    bashWasteCostUsd,
    noisyFilePaths,
  };
}
