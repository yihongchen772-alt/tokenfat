import type {
  CacheMissIncident,
  ExpensivePromptFinding,
  NormalizedSession,
} from '../types.js';
import { getModelPricing } from '../pricing.js';
import { redactText, truncate } from '../utils/format.js';

export interface CacheAuditResult {
  incidents: CacheMissIncident[];
  totalWastedTokens: number;
  totalWastedCostUsd: number;
  mostExpensivePrompt?: ExpensivePromptFinding;
}

export function auditCacheMisses(
  sessions: NormalizedSession[],
  redactPrompts: boolean
): CacheAuditResult {
  const incidents: CacheMissIncident[] = [];
  let totalWastedTokens = 0;
  let totalWastedCostUsd = 0;

  const promptCandidates: ExpensivePromptFinding[] = [];

  for (const session of sessions) {
    if (session.mode !== 'forensic' || session.turns.length === 0) continue;

    for (let i = 0; i < session.turns.length; i++) {
      const turn = session.turns[i];
      const prev = i > 0 ? session.turns[i - 1] : null;
      const pricing = getModelPricing(turn.model);

      let extraCacheCostUsd = 0;
      let missedTokens = 0;
      let reason: 'ttl-expired' | 'prefix-busted' | null = null;
      let gapMinutes = 0;

      if (prev) {
        gapMinutes =
          turn.timestamp > 0 && prev.timestamp > 0
            ? Math.max(0, (turn.timestamp - prev.timestamp) / 60_000)
            : 0;

        // Case 1: Anthropic / OpenCode explicit cache write penalty on subsequent turns
        const totalWrite = turn.usage.cacheWrite5mTokens + turn.usage.cacheWrite1hTokens;
        if (totalWrite >= 8_000 && prev.contextWindowUsed >= 12_000) {
          // Only treat as cache miss if a large portion of previous context was rewritten
          const ratioToPrev = totalWrite / Math.max(1, prev.contextWindowUsed);
          if (gapMinutes >= 5 || ratioToPrev >= 0.35) {
            reason = gapMinutes >= 5 ? 'ttl-expired' : 'prefix-busted';
            missedTokens = totalWrite;
            const extra5m =
              (turn.usage.cacheWrite5mTokens / 1_000_000) *
              Math.max(0, pricing.cacheWrite5mPerM - pricing.cacheReadPerM);
            const extra1h =
              (turn.usage.cacheWrite1hTokens / 1_000_000) *
              Math.max(0, pricing.cacheWrite1hPerM - pricing.cacheReadPerM);
            extraCacheCostUsd = extra5m + extra1h;
          }
        }
        // Case 2: Gemini / Antigravity / Codex implicit cache miss (sudden drop in cached reads while non-cached input spikes)
        else if (
          (session.agent === 'gemini' || session.agent === 'antigravity' || session.agent === 'codex') &&
          prev.contextWindowUsed >= 15_000 &&
          turn.usage.inputTokens >= 10_000 &&
          turn.usage.cacheReadTokens < prev.contextWindowUsed * 0.25
        ) {
          reason = gapMinutes >= 5 ? 'ttl-expired' : 'prefix-busted';
          missedTokens = Math.min(turn.usage.inputTokens, prev.contextWindowUsed);
          extraCacheCostUsd =
            (missedTokens / 1_000_000) * Math.max(0, pricing.inputPerM - pricing.cacheReadPerM);
        }

        if (reason && extraCacheCostUsd >= 0.003) {
          totalWastedTokens += missedTokens;
          totalWastedCostUsd += extraCacheCostUsd;

          const rawSnippet = turn.userPrompt || '(tool loop / system turn)';
          const safeSnippet = redactPrompts ? '[redacted]' : truncate(redactText(rawSnippet), 72);

          incidents.push({
            agent: session.agent,
            sessionId: session.id,
            projectName: session.projectName,
            timestamp: turn.timestamp,
            gapMinutes: Math.round(gapMinutes * 10) / 10,
            cacheWriteTokens: missedTokens,
            extraCostUsd: extraCacheCostUsd,
            totalTurnCostUsd: turn.costUsd,
            userPromptSnippet: safeSnippet,
            reason,
          });
        }
      }

      // Track candidates for "Most Expensive Single Message" ("最贵一句废话")
      if (turn.userPrompt && turn.userPrompt.trim().length > 0 && turn.costUsd >= 0.01) {
        const safeText = redactPrompts
          ? `[${turn.userPromptChars} chars redacted]`
          : truncate(redactText(turn.userPrompt), 68);
        promptCandidates.push({
          agent: session.agent,
          sessionId: session.id,
          projectName: session.projectName,
          timestamp: turn.timestamp,
          promptText: safeText,
          promptChars: turn.userPromptChars,
          turnCostUsd: turn.costUsd,
          extraCacheCostUsd,
          contextTokens: turn.contextWindowUsed,
        });
      }
    }
  }

  incidents.sort((a, b) => b.extraCostUsd - a.extraCostUsd);

  // Pick the most shareable expensive prompt: strongly prefer short prompts (<= 48 chars)
  // that burned serious money, otherwise fall back to overall costliest prompt.
  let mostExpensivePrompt: ExpensivePromptFinding | undefined;
  const shortCostly = promptCandidates
    .filter((p) => p.promptChars <= 48 && p.turnCostUsd >= 0.05)
    .sort((a, b) => b.turnCostUsd - a.turnCostUsd);

  if (shortCostly.length > 0) {
    mostExpensivePrompt = shortCostly[0];
  } else if (promptCandidates.length > 0) {
    promptCandidates.sort((a, b) => b.turnCostUsd - a.turnCostUsd);
    mostExpensivePrompt = promptCandidates[0];
  }

  return {
    incidents,
    totalWastedTokens,
    totalWastedCostUsd,
    mostExpensivePrompt,
  };
}
