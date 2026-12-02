import fs from 'node:fs';
import path from 'node:path';
import type { AuditReport, FatGrade } from './types.js';

export interface HistorySnapshot {
  timestamp: string;
  windowDays: number;
  totalCostUsd: number;
  totalWastedCostUsd: number;
  fatPct: number;
  grade: FatGrade;
}

export interface DietProgressDelta {
  previous: HistorySnapshot;
  fatPctDelta: number; // negative = improved!
  wasteUsdDelta: number; // negative = saved!
  daysSincePrevious: number;
}

export interface LiveSavingsSummary {
  eventsCount: number;
  rawTokensSaved: number;
  compoundedTokensSaved: number;
  estimatedUsdSaved: number;
}

export function readLiveActiveSavings(homeDir: string, windowDays = 30): LiveSavingsSummary | undefined {
  const p = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  if (!fs.existsSync(p)) return undefined;
  const cutoff = Date.now() - windowDays * 86_400_000;
  let eventsCount = 0;
  let rawTokensSaved = 0;
  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as { ts?: number; savedTokens?: number };
        if ((obj.ts ?? 0) >= cutoff && (obj.savedTokens ?? 0) > 0) {
          eventsCount++;
          rawTokensSaved += Number(obj.savedTokens || 0);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    return undefined;
  }
  if (eventsCount === 0) return undefined;
  // Conservative 8-turn average compounding factor across a coding session at ~$0.50/M cache read + write
  const compoundedTokensSaved = rawTokensSaved * 8;
  const estimatedUsdSaved = (rawTokensSaved / 1_000_000) * 3.75 + (compoundedTokensSaved / 1_000_000) * 0.4;
  return { eventsCount, rawTokensSaved, compoundedTokensSaved, estimatedUsdSaved };
}

export function getHistoryPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'history.jsonl');
}

export function readHistory(homeDir: string): HistorySnapshot[] {
  const p = getHistoryPath(homeDir);
  if (!fs.existsSync(p)) return [];
  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
    const snaps: HistorySnapshot[] = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as HistorySnapshot;
        if (typeof obj.fatPct === 'number' && typeof obj.totalCostUsd === 'number') {
          snaps.push(obj);
        }
      } catch {
        // ignore bad line
      }
    }
    return snaps;
  } catch {
    return [];
  }
}

export function recordHistoryAndCompare(
  homeDir: string,
  report: AuditReport
): DietProgressDelta | undefined {
  if (report.isDemo || report.totalSessions === 0) return undefined;

  const history = readHistory(homeDir);
  // Find the earliest snapshot at least 1 hour ago, or most recent prior snapshot if different day
  const now = Date.now();
  let baseline: HistorySnapshot | undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    const ts = Date.parse(history[i].timestamp);
    if (now - ts >= 60 * 60 * 1000) {
      baseline = history[i];
      break;
    }
  }

  const snap: HistorySnapshot = {
    timestamp: report.generatedAt,
    windowDays: report.windowDays,
    totalCostUsd: Math.round(report.totalCostUsd * 100) / 100,
    totalWastedCostUsd: Math.round(report.totalWastedCostUsd * 100) / 100,
    fatPct: Math.round(report.fatPct * 10) / 10,
    grade: report.grade,
  };

  // Avoid spamming identical snapshots within 10 minutes
  const last = history[history.length - 1];
  const lastTs = last ? Date.parse(last.timestamp) : 0;
  if (!last || now - lastTs > 10 * 60 * 1000) {
    try {
      const p = getHistoryPath(homeDir);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.appendFileSync(p, JSON.stringify(snap) + '\n', 'utf8');
    } catch {
      // non-fatal
    }
  }

  if (!baseline) return undefined;
  const daysSincePrevious = Math.max(0, Math.round(((now - Date.parse(baseline.timestamp)) / 86_400_000) * 10) / 10);

  return {
    previous: baseline,
    fatPctDelta: Math.round((report.fatPct - baseline.fatPct) * 10) / 10,
    wasteUsdDelta: Math.round((report.totalWastedCostUsd - baseline.totalWastedCostUsd) * 100) / 100,
    daysSincePrevious,
  };
}
