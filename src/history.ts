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
  lockfilesBlocked?: number;
  shellTrims?: number;
  anchorsSaved?: number;
  anchorsRestored?: number;
}

export interface ActiveSavingsBreakdown {
  totalEvents: number;
  lockfilesBlocked: number;
  shellTrims: number;
  anchorsSaved: number;
  anchorsRestored: number;
  rawTokensSaved: number;
  compoundedTokensSaved: number;
  estimatedUsdSaved: number;
}

export function readActiveSavingsSince(homeDir: string, sinceMs: number): ActiveSavingsBreakdown {
  const empty: ActiveSavingsBreakdown = {
    totalEvents: 0,
    lockfilesBlocked: 0,
    shellTrims: 0,
    anchorsSaved: 0,
    anchorsRestored: 0,
    rawTokensSaved: 0,
    compoundedTokensSaved: 0,
    estimatedUsdSaved: 0,
  };
  const p = path.join(homeDir, '.tokenfat', 'savings.jsonl');
  if (!fs.existsSync(p)) return empty;

  let lockfilesBlocked = 0;
  let shellTrims = 0;
  let anchorsSaved = 0;
  let anchorsRestored = 0;
  let totalEvents = 0;
  let rawTokensSaved = 0;

  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as { ts?: number; kind?: string; savedTokens?: number };
        if ((obj.ts ?? 0) < sinceMs) continue;
        const kind = String(obj.kind ?? '');
        const tok = Number(obj.savedTokens ?? 0);
        if (kind === 'noise-file-block') lockfilesBlocked++;
        else if (kind === 'shell-trim') shellTrims++;
        else if (kind === 'compact-anchor') anchorsSaved++;
        else if (kind === 'compact-anchor-restore') anchorsRestored++;

        if (tok > 0) {
          totalEvents++;
          rawTokensSaved += tok;
        }
      } catch {
        // ignore bad line
      }
    }
  } catch {
    return empty;
  }

  // Conservative 8-turn average compounding factor across a coding session
  const compoundedTokensSaved = rawTokensSaved * 8;
  const estimatedUsdSaved = (rawTokensSaved / 1_000_000) * 3.75 + (compoundedTokensSaved / 1_000_000) * 0.4;

  return {
    totalEvents,
    lockfilesBlocked,
    shellTrims,
    anchorsSaved,
    anchorsRestored,
    rawTokensSaved,
    compoundedTokensSaved,
    estimatedUsdSaved,
  };
}

export function readLiveActiveSavings(homeDir: string, windowDays = 30): LiveSavingsSummary | undefined {
  const cutoff = Date.now() - windowDays * 86_400_000;
  const b = readActiveSavingsSince(homeDir, cutoff);
  if (b.totalEvents === 0 && b.anchorsSaved === 0 && b.anchorsRestored === 0) return undefined;
  return {
    eventsCount: b.totalEvents,
    rawTokensSaved: b.rawTokensSaved,
    compoundedTokensSaved: b.compoundedTokensSaved,
    estimatedUsdSaved: b.estimatedUsdSaved,
    lockfilesBlocked: b.lockfilesBlocked,
    shellTrims: b.shellTrims,
    anchorsSaved: b.anchorsSaved,
    anchorsRestored: b.anchorsRestored,
  };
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
