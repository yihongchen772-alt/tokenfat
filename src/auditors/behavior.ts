import type {
  ElephantSessionFinding,
  NormalizedSession,
  RepeatedReadIncident,
  ThrashingIncident,
} from '../types.js';
import { getModelPricing } from '../pricing.js';
import { truncate } from '../utils/format.js';

export interface BehaviorAuditResult {
  repeatedReads: RepeatedReadIncident[];
  repeatedReadsWastedTokens: number;
  repeatedReadsWastedCostUsd: number;
  thrashing: ThrashingIncident[];
  thrashingWastedTokens: number;
  thrashingWastedCostUsd: number;
  elephantSessions: ElephantSessionFinding[];
  elephantWastedTokens: number;
  elephantWastedCostUsd: number;
}

function isReadTool(name: string): boolean {
  return /^(read|read_file|view_file|read_many_files|cat)$/i.test(name);
}

function isEditTool(name: string): boolean {
  return /^(edit|edit_file|write|write_file|replace|replace_file_content|multi_replace_file_content|multi_edit|str_replace_editor|apply_patch|notebook_edit|notebookedit)$/i.test(
    name
  );
}

export function auditBehaviorWaste(sessions: NormalizedSession[]): BehaviorAuditResult {
  const repeatedReads: RepeatedReadIncident[] = [];
  let repeatedReadsWastedTokens = 0;
  let repeatedReadsWastedCostUsd = 0;

  const thrashing: ThrashingIncident[] = [];
  let thrashingWastedTokens = 0;
  let thrashingWastedCostUsd = 0;

  const elephantSessions: ElephantSessionFinding[] = [];
  let elephantWastedTokens = 0;
  let elephantWastedCostUsd = 0;

  for (const session of sessions) {
    if (session.mode !== 'forensic') continue;
    const totalTurns = session.turns.length;

    // 1. Repeated unmodified file reads inside the same session (range-aware so paginated slices are NOT flagged!)
    const fileReadState = new Map<
      string,
      {
        seenRanges: Set<string>;
        redundantReads: number;
        redundantTokens: number;
        redundantCostUsd: number;
      }
    >();
    const editCounts = new Map<string, { count: number; tokens: number; costUsd: number }>();

    let errorStreakTool = '';
    let errorStreakCount = 0;
    let errorStreakTokens = 0;
    let errorStreakCost = 0;

    let peakContext = 0;
    let turnsAboveThreshold = 0;
    let elephantSessionWasteTokens = 0;
    let elephantSessionWasteUsd = 0;

    for (let i = 0; i < totalTurns; i++) {
      const turn = session.turns[i];
      const pricing = getModelPricing(turn.model);
      const remainingTurns = Math.max(1, totalTurns - 1 - i);

      // Elephant Session (Context Rot > 180K tokens)
      if (turn.contextWindowUsed > peakContext) peakContext = turn.contextWindowUsed;
      const rotThreshold = Math.min(180_000, Math.round(pricing.contextWindow * 0.75));
      if (turn.contextWindowUsed > rotThreshold) {
        turnsAboveThreshold++;
        const excessTokens = turn.contextWindowUsed - rotThreshold;
        const excessCost = (excessTokens / 1_000_000) * pricing.cacheReadPerM;
        elephantSessionWasteTokens += excessTokens;
        elephantSessionWasteUsd += excessCost;
      }

      for (const tc of turn.toolCalls) {
        // Repeated read tracking (respects paginated line ranges!)
        if (isReadTool(tc.name) && tc.filePath) {
          const state = fileReadState.get(tc.filePath) ?? {
            seenRanges: new Set<string>(),
            redundantReads: 0,
            redundantTokens: 0,
            redundantCostUsd: 0,
          };
          const rangeKey = tc.lineRange ?? 'FULL';
          const isDuplicate = state.seenRanges.has(rangeKey) || state.seenRanges.has('FULL');
          state.seenRanges.add(rangeKey);
          if (isDuplicate) {
            state.redundantReads += 1;
            const tok = Math.max(300, tc.resultTokens);
            const wasted = tok * Math.min(remainingTurns, 8);
            const cost = (wasted / 1_000_000) * pricing.cacheReadPerM;
            state.redundantTokens += wasted;
            state.redundantCostUsd += cost;
          }
          fileReadState.set(tc.filePath, state);
        }

        // Edit tracking (resets unmodified read cache, tracks genuine edit thrashing >=6 edits)
        if (isEditTool(tc.name) && tc.filePath) {
          const prevRead = fileReadState.get(tc.filePath);
          if (prevRead) prevRead.seenRanges.clear();

          const ec = editCounts.get(tc.filePath) ?? { count: 0, tokens: 0, costUsd: 0 };
          ec.count += 1;
          if (ec.count >= 5) {
            ec.tokens += turn.usage.outputTokens + Math.round(turn.contextWindowUsed * 0.12);
            ec.costUsd += turn.costUsd * 0.35;
          }
          editCounts.set(tc.filePath, ec);
        }

        // Error retry loop tracking
        const sig = tc.command ? `${tc.name}:${truncate(tc.command, 40)}` : tc.name;
        if (tc.isError) {
          if (sig === errorStreakTool) {
            errorStreakCount += 1;
            errorStreakTokens += tc.resultTokens + turn.usage.outputTokens;
            errorStreakCost += turn.costUsd * 0.65;
          } else {
            if (errorStreakCount >= 3 && errorStreakCost >= 0.005) {
              thrashing.push({
                agent: session.agent,
                sessionId: session.id,
                projectName: session.projectName,
                kind: 'retry-loop',
                target: errorStreakTool,
                occurrences: errorStreakCount,
                wastedTokens: errorStreakTokens,
                wastedCostUsd: errorStreakCost,
              });
              thrashingWastedTokens += errorStreakTokens;
              thrashingWastedCostUsd += errorStreakCost;
            }
            errorStreakTool = sig;
            errorStreakCount = 1;
            errorStreakTokens = tc.resultTokens + turn.usage.outputTokens;
            errorStreakCost = turn.costUsd * 0.65;
          }
        } else if (errorStreakCount >= 3 && errorStreakCost >= 0.005) {
          thrashing.push({
            agent: session.agent,
            sessionId: session.id,
            projectName: session.projectName,
            kind: 'retry-loop',
            target: errorStreakTool,
            occurrences: errorStreakCount,
            wastedTokens: errorStreakTokens,
            wastedCostUsd: errorStreakCost,
          });
          thrashingWastedTokens += errorStreakTokens;
          thrashingWastedCostUsd += errorStreakCost;
          errorStreakTool = '';
          errorStreakCount = 0;
        } else {
          errorStreakTool = '';
          errorStreakCount = 0;
        }
      }
    }

    // Flush trailing retry streak
    if (errorStreakCount >= 3 && errorStreakCost >= 0.005) {
      thrashing.push({
        agent: session.agent,
        sessionId: session.id,
        projectName: session.projectName,
        kind: 'retry-loop',
        target: errorStreakTool,
        occurrences: errorStreakCount,
        wastedTokens: errorStreakTokens,
        wastedCostUsd: errorStreakCost,
      });
      thrashingWastedTokens += errorStreakTokens;
      thrashingWastedCostUsd += errorStreakCost;
    }

    for (const [fp, st] of fileReadState.entries()) {
      if (st.redundantReads >= 1 && st.redundantCostUsd >= 0.002) {
        repeatedReads.push({
          agent: session.agent,
          sessionId: session.id,
          projectName: session.projectName,
          filePath: truncate(fp, 58),
          readCount: st.redundantReads + 1,
          wastedTokens: st.redundantTokens,
          wastedCostUsd: st.redundantCostUsd,
        });
        repeatedReadsWastedTokens += st.redundantTokens;
        repeatedReadsWastedCostUsd += st.redundantCostUsd;
      }
    }

    for (const [fp, ec] of editCounts.entries()) {
      if (ec.count >= 6 && ec.costUsd >= 0.01) {
        thrashing.push({
          agent: session.agent,
          sessionId: session.id,
          projectName: session.projectName,
          kind: 'edit-thrash',
          target: truncate(fp, 58),
          occurrences: ec.count,
          wastedTokens: ec.tokens,
          wastedCostUsd: ec.costUsd,
        });
        thrashingWastedTokens += ec.tokens;
        thrashingWastedCostUsd += ec.costUsd;
      }
    }

    if (turnsAboveThreshold >= 2 && elephantSessionWasteUsd >= 0.005) {
      elephantSessions.push({
        agent: session.agent,
        sessionId: session.id,
        projectName: session.projectName,
        peakContextTokens: peakContext,
        turnsAboveThreshold,
        wastedCostUsd: elephantSessionWasteUsd,
      });
      elephantWastedTokens += elephantSessionWasteTokens;
      elephantWastedCostUsd += elephantSessionWasteUsd;
    }
  }

  repeatedReads.sort((a, b) => b.wastedCostUsd - a.wastedCostUsd);
  thrashing.sort((a, b) => b.wastedCostUsd - a.wastedCostUsd);
  elephantSessions.sort((a, b) => b.wastedCostUsd - a.wastedCostUsd);

  return {
    repeatedReads,
    repeatedReadsWastedTokens,
    repeatedReadsWastedCostUsd,
    thrashing,
    thrashingWastedTokens,
    thrashingWastedCostUsd,
    elephantSessions,
    elephantWastedTokens,
    elephantWastedCostUsd,
  };
}
