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

/**
 * Tool Output Compounding Bomb Detector:
 * When a tool dumps e.g. 25,000 tokens (npm test / git diff / lockfile) into context,
 * EVERY subsequent turn in that session re-reads those tokens!
 * Conservative waste formula:
 *   compoundedTokens = outputTokens * remainingTurns
 *   wastedCostUsd    = (compoundedTokens / 1M) * model.cacheReadPerM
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

    for (let i = 0; i < totalTurns; i++) {
      const turn = session.turns[i];
      const remainingTurns = Math.max(0, totalTurns - 1 - i);
      const pricing = getModelPricing(turn.model);

      for (const tc of turn.toolCalls) {
        // Flag tool results >= 1,500 tokens that get carried forward (or massive >= 8,000 token single dumps)
        if (tc.resultTokens < 1_500) continue;
        if (remainingTurns === 0 && tc.resultTokens < 8_000) continue;

        const effectiveRemaining = Math.max(1, remainingTurns);
        const compoundedTokens = tc.resultTokens * effectiveRemaining;
        const carryCostUsd = (compoundedTokens / 1_000_000) * pricing.cacheReadPerM;
        // Also count initial ingestion bloat for truly massive logs (> 4,000 tokens, assume 75% noise)
        const initialNoiseUsd =
          tc.resultTokens >= 4_000
            ? ((tc.resultTokens * 0.75) / 1_000_000) * pricing.cacheWrite5mPerM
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

        if (isShellTool(tc.name)) {
          bashWasteCostUsd += wastedCostUsd;
        }
        if (tc.filePath) {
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
