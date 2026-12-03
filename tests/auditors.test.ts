import { describe, expect, it } from 'vitest';
import { buildDemoDataset, runForensicAudit } from '../src/index.js';

describe('Forensic Audit Engines', () => {
  it('detects compounding tool bombs, cache misses, zombie MCPs, secret leaks, and most expensive prompt on demo dataset', () => {
    const demo = buildDemoDataset();
    const report = runForensicAudit(
      demo.sessions,
      demo.staticAudit,
      {
        agents: ['claude', 'gemini', 'codex', 'opencode', 'cursor'],
        days: 30,
        cwd: '/tmp',
        homeDir: '/tmp',
        demo: true,
        lang: 'en',
        redactPrompts: false,
      },
      ['claude', 'gemini', 'codex', 'opencode', 'cursor'],
      12
    );

    expect(report.totalSessions).toBe(8);
    expect(report.totalCostUsd).toBeGreaterThan(5);
    expect(report.totalWastedCostUsd).toBeGreaterThan(2);
    expect(report.fatPct).toBeGreaterThan(20);
    expect(report.fatPct).toBeLessThanOrEqual(88);
    expect(report.topFattestSessions.length).toBeGreaterThan(0);
    expect(report.prescription.estimatedMonthlySavingsUsd).toBeLessThanOrEqual(
      report.totalWastedCostUsd * (30 / report.windowDays) + 0.01
    );

    // Must include Gemini CLI summary
    expect(report.agentSummaries.some((a) => a.agent === 'gemini')).toBe(true);
    expect(report.agentSummaries.some((a) => a.agent === 'cursor' && a.mode === 'lite')).toBe(true);

    // Must catch the iconic "continue" cache miss expensive prompt
    expect(report.mostExpensivePrompt).toBeDefined();
    expect(report.mostExpensivePrompt!.promptText).toBe('continue');

    // Must catch giant npm test compounding bomb
    expect(report.topToolBombs.length).toBeGreaterThan(0);
    expect(report.topToolBombs[0].compoundedTokens).toBeGreaterThan(500_000);

    // Must catch Zombie MCPs (github was called, notion/linear/slack/figma/etc. had 0 calls)
    const zombieNames = report.zombieAssets.map((z) => z.name);
    expect(zombieNames).not.toContain('github');
    expect(zombieNames).toContain('notion');
    expect(zombieNames).toContain('figma');

    // Must catch secret leak and generate diet prescription
    expect(report.staticAudit.secretLeaks.length).toBe(1);
    expect(report.prescription.actions.length).toBeGreaterThanOrEqual(4);
    expect(report.prescription.estimatedMonthlySavingsUsd).toBeGreaterThan(0);
  });

  it('respects --redact flag when formatting prompt snippets', () => {
    const demo = buildDemoDataset();
    const report = runForensicAudit(
      demo.sessions,
      demo.staticAudit,
      {
        agents: ['claude'],
        days: 30,
        cwd: '/tmp',
        homeDir: '/tmp',
        demo: true,
        lang: 'en',
        redactPrompts: true,
      },
      ['claude'],
      5
    );

    expect(report.mostExpensivePrompt?.promptText).toContain('redacted');
  });
});
