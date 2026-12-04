import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildDemoDataset,
  computeBeforeAfterProof,
  computeNetGainReport,
  estimateSelfOverhead,
  executeCure,
  getActiveBaseline,
  getBaselinesPath,
  getLedgerArchivePath,
  getModelPricing,
  getSavingsLedgerPath,
  readActiveSavingsSince,
  readBaselines,
  readInstallManifest,
  readLedgerArchive,
  recordGainEvent,
  renderBeforeAfterReport,
  renderGainReport,
  runForensicAudit,
  scanAllAgents,
  type NormalizedSession,
} from '../src/index.js';

const CLI_DIST = path.resolve(process.cwd(), 'dist', 'cli.js');

function writeClaudeJsonlSession(
  homeDir: string,
  projectSlug: string,
  sessionId: string,
  opts: {
    startedAtMs: number;
    model: string;
    turns: number;
    contextPerTurn: number;
    cacheReadRatio: number;
    includeToolBomb?: boolean;
  }
): string {
  const projDir = path.join(homeDir, '.claude', 'projects', projectSlug);
  fs.mkdirSync(projDir, { recursive: true });
  const filePath = path.join(projDir, `${sessionId}.jsonl`);
  const lines: string[] = [];

  for (let i = 0; i < opts.turns; i++) {
    const tsUser = new Date(opts.startedAtMs + i * 30_000).toISOString();
    const tsAsst = new Date(opts.startedAtMs + i * 30_000 + 2_000).toISOString();
    const cacheRead = Math.round(opts.contextPerTurn * opts.cacheReadRatio);
    const cacheCreate = Math.max(0, opts.contextPerTurn - cacheRead - 500);
    const inputTokens = Math.max(100, opts.contextPerTurn - cacheRead - cacheCreate);

    lines.push(
      JSON.stringify({
        type: 'user',
        sessionId,
        cwd: `/work/${projectSlug}`,
        timestamp: tsUser,
        message: { role: 'user', content: i === 0 ? 'Fix the failing test suite' : `Follow-up step ${i}` },
      })
    );

    const content: unknown[] = [];
    if (opts.includeToolBomb && i === 0) {
      content.push({
        type: 'tool_use',
        id: `tool-${sessionId}-0`,
        name: 'Bash',
        input: { command: 'npm test -- --verbose' },
      });
    }

    lines.push(
      JSON.stringify({
        type: 'assistant',
        sessionId,
        cwd: `/work/${projectSlug}`,
        timestamp: tsAsst,
        message: {
          id: `msg-${sessionId}-${i}`,
          model: opts.model,
          usage: {
            input_tokens: inputTokens,
            output_tokens: 450,
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheCreate,
          },
          content,
        },
      })
    );

    if (opts.includeToolBomb && i === 0) {
      lines.push(
        JSON.stringify({
          type: 'user',
          sessionId,
          cwd: `/work/${projectSlug}`,
          timestamp: new Date(opts.startedAtMs + i * 30_000 + 4_000).toISOString(),
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: `tool-${sessionId}-0`,
                content: 'VERBOSE LOG LINE: passing test case xyz\n'.repeat(3500),
              },
            ],
          },
        })
      );
    }
  }

  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return filePath;
}

describe('M3 — Permanent Baseline Snapshots, Bounded Net Gain Ledger & Rigorous --compare', () => {
  it('1. --cure --apply auto-freezes permanent baseline, survives 30d log deletion for --compare, detects model mix shifts, and never overwrites initial baseline on repeat --cure --apply', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m3-baseline-'));
    try {
      const now = Date.now();
      const day = 86_400_000;

      // Seed 3 heavy pre-install Claude sessions (Opus + Sonnet, >180K elephants, low cache hit, big tool bombs)
      const oldFiles = [
        writeClaudeJsonlSession(tmpHome, 'billing-app', 'pre-sess-1', {
          startedAtMs: now - 10 * day,
          model: 'claude-opus-4-6',
          turns: 8,
          contextPerTurn: 210_000,
          cacheReadRatio: 0.45,
          includeToolBomb: true,
        }),
        writeClaudeJsonlSession(tmpHome, 'billing-app', 'pre-sess-2', {
          startedAtMs: now - 8 * day,
          model: 'claude-sonnet-4-6',
          turns: 6,
          contextPerTurn: 195_000,
          cacheReadRatio: 0.5,
          includeToolBomb: true,
        }),
        writeClaudeJsonlSession(tmpHome, 'billing-app', 'pre-sess-3', {
          startedAtMs: now - 6 * day,
          model: 'claude-sonnet-4-6',
          turns: 5,
          contextPerTurn: 140_000,
          cacheReadRatio: 0.55,
          includeToolBomb: false,
        }),
      ];

      // Run initial forensic audit + first --cure --apply
      const scanBefore = await scanAllAgents({
        agents: ['claude'],
        days: 30,
        cwd: tmpHome,
        homeDir: tmpHome,
        demo: false,
        lang: 'en',
        redactPrompts: false,
      });
      expect(scanBefore.sessions).toHaveLength(3);

      const reportBefore = runForensicAudit(
        scanBefore.sessions,
        scanBefore.staticAudit,
        { agents: ['claude'], days: 30, cwd: tmpHome, homeDir: tmpHome, demo: false, lang: 'en', redactPrompts: false },
        ['claude'],
        5
      );

      const cure1 = executeCure(reportBefore, {
        homeDir: tmpHome,
        apply: true,
        pruneZombies: false,
        lang: 'en',
      });
      expect(cure1.applied).toBe(true);
      expect(cure1.baselineFrozen).toBe(true);
      expect(cure1.baselineSnapshot).toBeDefined();
      expect(fs.existsSync(getBaselinesPath(tmpHome))).toBe(true);

      const initialBaseline = cure1.baselineSnapshot!;
      expect(initialBaseline.forensicSessions).toBe(3);
      expect(initialBaseline.totalTurns).toBe(19);
      expect(initialBaseline.avgContextTokensPerTurn).toBeGreaterThan(170_000);
      expect(initialBaseline.elephantSharePct).toBeGreaterThan(60);
      expect(initialBaseline.cacheHitRatePct).toBeGreaterThan(40);
      expect(initialBaseline.cacheHitRatePct).toBeLessThan(60);
      expect(initialBaseline.toolCompoundSharePct).toBeGreaterThan(0);
      expect(initialBaseline.byAgent.claude?.sessions).toBe(3);
      expect(initialBaseline.byModel['claude-opus-4-6']?.sessions).toBe(1);
      expect(initialBaseline.byModel['claude-sonnet-4-6']?.sessions).toBe(2);

      const manifest1 = readInstallManifest(tmpHome);
      expect(manifest1.baselineId).toBe(initialBaseline.id);

      // Simulate 30+ days passing: DELETE ALL pre-install client log files!
      for (const f of oldFiles) {
        fs.unlinkSync(f);
      }

      // Backdate manifest.installedAt to 5 days ago and seed 3 lean post-install sessions
      const manifestPath = path.join(tmpHome, '.tokenfat', 'install-manifest.json');
      const mData = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      mData.installedAt = new Date(now - 5 * day).toISOString();
      fs.writeFileSync(manifestPath, JSON.stringify(mData, null, 2) + '\n', 'utf8');

      writeClaudeJsonlSession(tmpHome, 'billing-app', 'post-sess-1', {
        startedAtMs: now - 3 * day,
        model: 'claude-sonnet-4-6',
        turns: 5,
        contextPerTurn: 60_000,
        cacheReadRatio: 0.88,
        includeToolBomb: false,
      });
      writeClaudeJsonlSession(tmpHome, 'billing-app', 'post-sess-2', {
        startedAtMs: now - 2 * day,
        model: 'claude-sonnet-4-6',
        turns: 5,
        contextPerTurn: 55_000,
        cacheReadRatio: 0.9,
        includeToolBomb: false,
      });
      writeClaudeJsonlSession(tmpHome, 'billing-app', 'post-sess-3', {
        startedAtMs: now - 1 * day,
        model: 'claude-opus-4-6',
        turns: 4,
        contextPerTurn: 70_000,
        cacheReadRatio: 0.85,
        includeToolBomb: false,
      });

      // Scan live logs: ZERO pre-install sessions exist on disk now!
      const scanAfter = await scanAllAgents({
        agents: ['claude'],
        days: 30,
        cwd: tmpHome,
        homeDir: tmpHome,
        demo: false,
        lang: 'en',
        redactPrompts: false,
      });
      expect(scanAfter.sessions).toHaveLength(3);
      expect(scanAfter.sessions.every((s) => s.startedAt >= Date.parse(mData.installedAt))).toBe(true);

      // Second `--cure --apply` MUST NOT overwrite the initial frozen pre-install baseline!
      const reportAfter = runForensicAudit(
        scanAfter.sessions,
        scanAfter.staticAudit,
        { agents: ['claude'], days: 30, cwd: tmpHome, homeDir: tmpHome, demo: false, lang: 'en', redactPrompts: false },
        ['claude'],
        5
      );
      const cure2 = executeCure(reportAfter, {
        homeDir: tmpHome,
        apply: true,
        pruneZombies: false,
        lang: 'en',
      });
      expect(cure2.baselineFrozen).toBe(false);
      expect(cure2.baselineSnapshot?.id).toBe(initialBaseline.id);
      expect(readInstallManifest(tmpHome).baselineId).toBe(initialBaseline.id);
      expect(readBaselines(tmpHome)).toHaveLength(1);
      expect(getActiveBaseline(tmpHome, readInstallManifest(tmpHome).baselineId)?.avgContextTokensPerTurn).toBe(
        initialBaseline.avgContextTokensPerTurn
      );

      // Run `--compare` via computeBeforeAfterProof: MUST seamlessly use frozen baseline!
      const frozen = getActiveBaseline(tmpHome, readInstallManifest(tmpHome).baselineId);
      const cmp = computeBeforeAfterProof(
        scanAfter.sessions,
        tmpHome,
        mData.installedAt,
        'install-manifest',
        { frozenBaseline: frozen }
      );

      expect(cmp.status).toBe('ready');
      expect(cmp.hasEnoughData).toBe(true);
      expect(cmp.beforeSource).toBe('frozen-baseline');
      expect(cmp.frozenBaselineId).toBe(initialBaseline.id);
      expect(cmp.before.sessionCount).toBe(3);
      expect(cmp.after.sessionCount).toBe(3);

      // Verify all 5 delta dimensions
      expect(cmp.deltas.avgContextPerTurnPct).toBeLessThan(-50);
      expect(cmp.deltas.elephantSharePts).toBeLessThan(-50);
      expect(cmp.deltas.avgCostPerSessionPct).toBeLessThan(0);
      expect(cmp.deltas.cacheHitRatePts).toBeGreaterThan(25);
      expect(cmp.deltas.toolCompoundSharePts).toBeLessThan(0);

      // Verify normalized byAgent & byModel slices
      const claudeRow = cmp.byAgent.find((r) => r.agent === 'claude');
      expect(claudeRow?.hasEnoughData).toBe(true);
      expect(claudeRow!.deltas.avgContextPerTurnPct).toBeLessThan(-50);
      expect(claudeRow!.deltas.cacheHitRatePts).toBeGreaterThan(25);

      const sonnetRow = cmp.byModel.find((r) => r.model === 'claude-sonnet-4-6');
      const opusRow = cmp.byModel.find((r) => r.model === 'claude-opus-4-6');
      expect(sonnetRow?.hasEnoughData).toBe(true);
      expect(opusRow?.hasEnoughData).toBe(true);
      expect(sonnetRow!.deltas.avgContextPerTurnPct).toBeLessThan(-50);
      expect(opusRow!.deltas.avgContextPerTurnPct).toBeLessThan(-50);

      // Verify bilingual terminal output contains frozen baseline tag & new dimensions
      const renderedZh = renderBeforeAfterReport(cmp, 'zh');
      expect(renderedZh).toContain('永久冻结基线');
      expect(renderedZh).toContain('缓存命中率');
      expect(renderedZh).toContain('工具输出复利占比');
      expect(renderedZh).toContain('分客户端对比');
      expect(renderedZh).toContain('分模型同口径对比');

      // Verify model-mix shift guard: Opus-before vs Gemini-Flash-after triggers honest warning
      const cheapAfter: NormalizedSession[] = scanAfter.sessions.slice(0, 2).map((s, idx) => ({
        ...s,
        id: `cheap-after-${idx}`,
        model: 'gemini-2.5-flash',
        turns: s.turns.map((t) => ({ ...t, model: 'gemini-2.5-flash' })),
      }));
      const cmpMix = computeBeforeAfterProof(
        cheapAfter,
        tmpHome,
        mData.installedAt,
        'install-manifest',
        { frozenBaseline: frozen }
      );
      expect(cmpMix.status).toBe('ready');
      expect(cmpMix.modelMixChanged).toBe(true);
      expect(cmpMix.modelMixNote?.en).toContain('Model mix shifted');
      expect(cmpMix.modelMixNote?.zh).toContain('模型分布变化');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('2. circular ledger compaction keeps savings.jsonl strictly <= maxBytes (2KB) while preserving 100% exact cumulative totals in ledger-archive.json + active log', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m3-compact-'));
    try {
      const maxBytes = 2048;
      const now = Date.now();
      const models = ['claude-opus-4-6', 'claude-sonnet-4-6', 'gpt-5-codex', 'gemini-2.5-flash'];
      const kinds = ['shell-trim', 'noise-file-block', 'command-compress', 'read-compress'];
      const compressors = ['vitest', 'lockfile-guard', 'cargo-test', 'digest'];

      let expectedSavingEvents = 0;
      let expectedTotalRecords = 0;
      let expectedAnchorsSaved = 0;
      let expectedAnchorsRestored = 0;
      let expectedDirectTokens = 0;
      let expectedCarryTokens = 0;
      let expectedDirectUsd = 0;
      let expectedCarryUsd = 0;
      let maxSingleSaved = 0;

      for (let i = 0; i < 240; i++) {
        const ts = now - (240 - i) * 60_000;
        expectedTotalRecords++;

        if (i % 40 === 0) {
          expectedAnchorsSaved++;
          recordGainEvent(
            tmpHome,
            { ts, kind: 'compact-anchor', target: `proj-${i}`, savedTokens: 0 },
            { maxBytes }
          );
          continue;
        }
        if (i % 40 === 1) {
          expectedAnchorsRestored++;
          recordGainEvent(
            tmpHome,
            { ts, kind: 'compact-anchor-restore', target: `proj-${i}`, savedTokens: 0 },
            { maxBytes }
          );
          continue;
        }

        const kind = kinds[i % kinds.length];
        const compressor = compressors[i % compressors.length];
        const model = models[i % models.length];
        const savedTokens = 1000 + ((i * 733) % 45_000);
        const keptTokens = 300;
        const rawTokens = savedTokens + keptTokens;
        const remainingTurnsEst = 2 + (i % 5); // 2..6

        expectedSavingEvents++;
        expectedDirectTokens += savedTokens;
        const carry = Math.round(savedTokens * remainingTurnsEst);
        expectedCarryTokens += carry;
        const p = getModelPricing(model);
        expectedDirectUsd += (savedTokens / 1_000_000) * p.inputPerM;
        expectedCarryUsd += (carry / 1_000_000) * p.cacheReadPerM;
        if (savedTokens > maxSingleSaved) maxSingleSaved = savedTokens;

        recordGainEvent(
          tmpHome,
          {
            ts,
            kind,
            compressor,
            model,
            client: i % 2 === 0 ? 'claude' : 'codex',
            target: `cmd-or-file-${i}`,
            rawTokens,
            keptTokens,
            savedTokens,
            remainingTurnsEst,
            spillId: i % 10 === 0 ? `spill-${i}` : undefined,
          },
          { maxBytes }
        );
      }

      const activeSize = fs.statSync(getSavingsLedgerPath(tmpHome)).size;
      expect(activeSize).toBeLessThanOrEqual(maxBytes);
      expect(fs.existsSync(getLedgerArchivePath(tmpHome))).toBe(true);

      const archive = readLedgerArchive(tmpHome);
      expect(archive.compactionCount).toBeGreaterThanOrEqual(10);
      expect(archive.totalArchivedRecords).toBeGreaterThan(200);

      // Verify 100% lossless cumulative totals across archive + active savings.jsonl
      const gain = computeNetGainReport(tmpHome, { days: 'all', windowTurns: 0, maxLedgerBytes: maxBytes });
      expect(gain.totalRecords).toBe(expectedTotalRecords);
      expect(gain.savingEventsCount).toBe(expectedSavingEvents);
      expect(gain.anchorsSaved).toBe(expectedAnchorsSaved);
      expect(gain.anchorsRestored).toBe(expectedAnchorsRestored);
      expect(gain.directSavedTokens).toBe(expectedDirectTokens);
      expect(gain.compoundedCarryTokens).toBe(expectedCarryTokens);
      expect(gain.grossSavedTokens).toBe(expectedDirectTokens + expectedCarryTokens);
      expect(gain.directSavedUsd).toBeCloseTo(expectedDirectUsd, 6);
      expect(gain.grossSavedUsd).toBeCloseTo(expectedDirectUsd + expectedCarryUsd, 6);
      expect(gain.topEvents).toHaveLength(5);
      expect(gain.topEvents[0].directSavedTokens).toBe(maxSingleSaved);

      // readActiveSavingsSince(homeDir, 0) also agrees 100%
      const activeSum = readActiveSavingsSince(tmpHome, 0);
      expect(activeSum.rawTokensSaved).toBe(expectedDirectTokens);
      expect(activeSum.compoundedTokensSaved).toBe(expectedDirectTokens + expectedCarryTokens);
      expect(activeSum.estimatedUsdSaved).toBeCloseTo(expectedDirectUsd + expectedCarryUsd, 6);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('3. computes honest Net Verified Savings with real pricing.ts, positive net under M1 0-MCP, and negative net + remediation alert under legacy persistent MCP', () => {
    const tmpClean = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m3-net-clean-'));
    const tmpLegacy = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m3-net-legacy-'));
    try {
      // (A) Real pricing.ts verification: Opus vs Gemini Flash for identical 100K direct save
      const opusPricing = getModelPricing('claude-opus-4-6');
      const flashPricing = getModelPricing('gemini-2.5-flash');

      recordGainEvent(tmpClean, {
        ts: Date.now() - 10_000,
        kind: 'noise-file-block',
        compressor: 'lockfile-guard',
        target: 'package-lock.json',
        model: 'claude-opus-4-6',
        savedTokens: 100_000,
        remainingTurnsEst: 4,
      });
      const opusGain = computeNetGainReport(tmpClean, { days: 30, windowTurns: 0 });
      const expectedOpusDirectUsd = (100_000 / 1_000_000) * opusPricing.inputPerM; // $0.50
      const expectedOpusCarryUsd = (400_000 / 1_000_000) * opusPricing.cacheReadPerM; // $0.20
      expect(opusGain.directSavedTokens).toBe(100_000);
      expect(opusGain.compoundedCarryTokens).toBe(400_000);
      expect(opusGain.grossSavedTokens).toBe(500_000);
      expect(opusGain.directSavedUsd).toBeCloseTo(expectedOpusDirectUsd, 6);
      expect(opusGain.grossSavedUsd).toBeCloseTo(expectedOpusDirectUsd + expectedOpusCarryUsd, 6);

      // Compare against Gemini Flash on tmpLegacy before adding MCP
      recordGainEvent(tmpLegacy, {
        ts: Date.now() - 10_000,
        kind: 'noise-file-block',
        compressor: 'lockfile-guard',
        target: 'package-lock.json',
        model: 'gemini-2.5-flash',
        savedTokens: 100_000,
        remainingTurnsEst: 4,
      });
      const flashGain = computeNetGainReport(tmpLegacy, { days: 30, windowTurns: 0 });
      const expectedFlashUsd =
        (100_000 / 1_000_000) * flashPricing.inputPerM +
        (400_000 / 1_000_000) * flashPricing.cacheReadPerM; // $0.042
      expect(flashGain.grossSavedUsd).toBeCloseTo(expectedFlashUsd, 6);
      expect(opusGain.grossSavedUsd).toBeGreaterThan(flashGain.grossSavedUsd * 10);

      // (B) M1 zero-MCP install -> tiny self-overhead, strongly positive net savings
      fs.mkdirSync(path.join(tmpClean, '.claude'), { recursive: true });
      const demo = buildDemoDataset();
      const demoReport = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        { agents: ['claude'], days: 30, cwd: tmpClean, homeDir: tmpClean, demo: true, lang: 'en', redactPrompts: false },
        ['claude'],
        1
      );
      executeCure(demoReport, {
        homeDir: tmpClean,
        apply: true,
        pruneZombies: false,
        lang: 'en',
      });

      const cleanOverhead = estimateSelfOverhead(tmpClean);
      expect(cleanOverhead.mcpMode).toBe('none');
      expect(cleanOverhead.mcpTokensPerTurn).toBe(0);
      expect(cleanOverhead.hasLegacyMcp).toBe(false);
      expect(cleanOverhead.tokensPerTurn).toBeGreaterThan(0);
      expect(cleanOverhead.tokensPerTurn).toBeLessThanOrEqual(160);

      const cleanNet = computeNetGainReport(tmpClean, {
        days: 30,
        windowTurns: 100,
        windowSessions: 10,
        dominantModel: 'claude-opus-4-6',
      });
      expect(cleanNet.selfOverheadTokens).toBe(cleanOverhead.tokensPerTurn * 100);
      expect(cleanNet.netSavedTokens).toBe(cleanNet.grossSavedTokens - cleanNet.selfOverheadTokens);
      expect(cleanNet.netSavedTokens).toBeGreaterThan(400_000);
      expect(cleanNet.netSavedUsd).toBeGreaterThan(0.6);
      expect(cleanNet.isNetNegative).toBe(false);

      // (C) Legacy persistent 6-tool MCP without M1 opt-in -> heavy self-overhead, negative net + remediation CTA!
      const tmpBleed = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m3-bleed-'));
      try {
        const agyCfg = path.join(tmpBleed, '.gemini', 'config');
        fs.mkdirSync(agyCfg, { recursive: true });
        fs.writeFileSync(
          path.join(agyCfg, 'mcp_config.json'),
          JSON.stringify(
            {
              mcpServers: {
                tokenfat: { command: 'npx', args: ['-y', 'tokenfat', '--mcp'] },
              },
            },
            null,
            2
          ),
          'utf8'
        );
        // Only a small saving event across 400 turns
        recordGainEvent(tmpBleed, {
          ts: Date.now() - 5_000,
          kind: 'shell-trim',
          compressor: 'shell-trim',
          target: 'npm test',
          model: 'claude-sonnet-4-6',
          savedTokens: 12_000,
          remainingTurnsEst: 4,
        });

        const legacyOverhead = estimateSelfOverhead(tmpBleed);
        expect(legacyOverhead.hasLegacyMcp).toBe(true);
        expect(legacyOverhead.mcpMode).toBe('legacy');
        expect(legacyOverhead.mcpTokensPerTurn).toBeGreaterThanOrEqual(800);

        const bleedNet = computeNetGainReport(tmpBleed, {
          days: 30,
          windowTurns: 400,
          windowSessions: 40,
          dominantModel: 'claude-sonnet-4-6',
        });
        expect(bleedNet.selfOverheadTokens).toBe(legacyOverhead.tokensPerTurn * 400);
        expect(bleedNet.netSavedTokens).toBe(bleedNet.grossSavedTokens - bleedNet.selfOverheadTokens);
        expect(bleedNet.netSavedTokens).toBeLessThan(0);
        expect(bleedNet.netSavedUsd).toBeLessThan(0);
        expect(bleedNet.isNetNegative).toBe(true);
        expect(bleedNet.remediationHint?.en).toContain('npx tokenfat --cure --apply');
        expect(bleedNet.remediationHint?.zh).toContain('npx tokenfat --cure --apply');

        const renderedEn = renderGainReport(bleedNet, 'en');
        const renderedZh = renderGainReport(bleedNet, 'zh');
        expect(renderedEn).toContain('NET NEGATIVE');
        expect(renderedEn).toContain('npx tokenfat --cure --apply');
        expect(renderedZh).toContain('净收益为负');
        expect(renderedZh).toContain('npx tokenfat --cure --apply');
      } finally {
        fs.rmSync(tmpBleed, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpClean, { recursive: true, force: true });
      fs.rmSync(tmpLegacy, { recursive: true, force: true });
    }
  });

  it('4. CLI E2E smoke: gain --json / gain --zh / --gain --days all / gain --demo / --snapshot / --compare --json / --help all work cleanly in isolated HOME', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m3-cli-e2e-'));
    try {
      const env = { ...process.env, HOME: tmpHome, NO_COLOR: '1' };
      const now = Date.now();
      const day = 86_400_000;

      // Seed 2 sessions + 2 gain events
      writeClaudeJsonlSession(tmpHome, 'e2e-proj', 'cli-pre-1', {
        startedAtMs: now - 8 * day,
        model: 'claude-sonnet-4-6',
        turns: 6,
        contextPerTurn: 190_000,
        cacheReadRatio: 0.5,
        includeToolBomb: true,
      });
      writeClaudeJsonlSession(tmpHome, 'e2e-proj', 'cli-pre-2', {
        startedAtMs: now - 7 * day,
        model: 'claude-sonnet-4-6',
        turns: 5,
        contextPerTurn: 160_000,
        cacheReadRatio: 0.55,
        includeToolBomb: false,
      });
      recordGainEvent(tmpHome, {
        ts: now - 2 * day,
        kind: 'noise-file-block',
        compressor: 'lockfile-guard',
        target: 'pnpm-lock.yaml',
        model: 'claude-sonnet-4-6',
        savedTokens: 32_000,
      });
      recordGainEvent(tmpHome, {
        ts: now - 1 * day,
        kind: 'shell-trim',
        compressor: 'vitest',
        target: 'npm test',
        model: 'claude-sonnet-4-6',
        savedTokens: 18_000,
      });

      // (a) --help mentions gain, --gain, --snapshot, --days <n|all>
      const helpRes = spawnSync(process.execPath, [CLI_DIST, '--help'], { encoding: 'utf8', env });
      expect(helpRes.status).toBe(0);
      expect(helpRes.stdout).toContain('gain');
      expect(helpRes.stdout).toContain('--gain');
      expect(helpRes.stdout).toContain('--snapshot');
      expect(helpRes.stdout).toContain('--days <n|all>');

      // (b) `gain --json` and `--gain --days all --json`
      const gainJsonRes = spawnSync(process.execPath, [CLI_DIST, 'gain', '--json'], { encoding: 'utf8', env });
      expect(gainJsonRes.status).toBe(0);
      const gainJson = JSON.parse(gainJsonRes.stdout);
      expect(gainJson.directSavedTokens).toBe(50_000);
      expect(gainJson.savingEventsCount).toBe(2);
      expect(gainJson.topEvents).toHaveLength(2);
      expect(gainJson.topEvents[0].target).toBe('pnpm-lock.yaml');

      const gainAllRes = spawnSync(process.execPath, [CLI_DIST, '--gain', '--days', 'all', '--json'], {
        encoding: 'utf8',
        env,
      });
      expect(gainAllRes.status).toBe(0);
      expect(JSON.parse(gainAllRes.stdout).windowDays).toBe('all');

      // (c) `gain --zh` & `gain --demo --zh`
      const gainZhRes = spawnSync(process.execPath, [CLI_DIST, 'gain', '--zh', '--days', '30'], {
        encoding: 'utf8',
        env,
      });
      expect(gainZhRes.status).toBe(0);
      expect(gainZhRes.stdout).toContain('实时净省账本');
      expect(gainZhRes.stdout).toContain('净省收益');
      expect(gainZhRes.stdout).toContain('pnpm-lock.yaml');

      const gainDemoRes = spawnSync(process.execPath, [CLI_DIST, 'gain', '--demo', '--zh'], {
        encoding: 'utf8',
        env,
      });
      expect(gainDemoRes.status).toBe(0);
      expect(gainDemoRes.stdout).toContain('DEMO');
      expect(gainDemoRes.stdout).toContain('package-lock.json');

      // (d) `--snapshot pre-e2e --json` freezes permanent baseline
      const snapRes = spawnSync(process.execPath, [CLI_DIST, '--snapshot', 'pre-e2e', '--json'], {
        encoding: 'utf8',
        env,
      });
      expect(snapRes.status).toBe(0);
      const snap = JSON.parse(snapRes.stdout);
      expect(snap.label).toBe('pre-e2e');
      expect(snap.forensicSessions).toBe(2);
      expect(fs.existsSync(getBaselinesPath(tmpHome))).toBe(true);

      // Delete old pre-snapshot sessions, backdate snapshot createdAt, write 2 lean post sessions, then run `--compare --json`
      fs.unlinkSync(path.join(tmpHome, '.claude', 'projects', 'e2e-proj', 'cli-pre-1.jsonl'));
      fs.unlinkSync(path.join(tmpHome, '.claude', 'projects', 'e2e-proj', 'cli-pre-2.jsonl'));
      const bStore = JSON.parse(fs.readFileSync(getBaselinesPath(tmpHome), 'utf8'));
      bStore.snapshots[0].createdAt = new Date(now - 4 * day).toISOString();
      fs.writeFileSync(getBaselinesPath(tmpHome), JSON.stringify(bStore, null, 2) + '\n', 'utf8');

      writeClaudeJsonlSession(tmpHome, 'e2e-proj', 'cli-post-1', {
        startedAtMs: now - 2 * day,
        model: 'claude-sonnet-4-6',
        turns: 4,
        contextPerTurn: 50_000,
        cacheReadRatio: 0.9,
      });
      writeClaudeJsonlSession(tmpHome, 'e2e-proj', 'cli-post-2', {
        startedAtMs: now - 1 * day,
        model: 'claude-sonnet-4-6',
        turns: 4,
        contextPerTurn: 48_000,
        cacheReadRatio: 0.92,
      });

      const cmpRes = spawnSync(process.execPath, [CLI_DIST, '--compare', '--json'], { encoding: 'utf8', env });
      expect(cmpRes.status).toBe(0);
      const cmp = JSON.parse(cmpRes.stdout);
      expect(cmp.status).toBe('ready');
      expect(cmp.beforeSource).toBe('frozen-baseline');
      expect(cmp.deltas.avgContextPerTurnPct).toBeLessThan(-50);
      expect(cmp.deltas.cacheHitRatePts).toBeGreaterThan(20);
      expect(cmp.byAgent.some((a: { agent: string }) => a.agent === 'claude')).toBe(true);
      expect(cmp.byModel.some((m: { model: string }) => m.model === 'claude-sonnet-4-6')).toBe(true);

      // (e) Verify `gain` and `--compare` are strictly READ-ONLY on a fresh HOME (never create ~/.tokenfat)
      const roHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m3-ro-'));
      try {
        const roEnv = { ...process.env, HOME: roHome, NO_COLOR: '1' };
        const roGain = spawnSync(process.execPath, [CLI_DIST, 'gain', '--zh', '--days', '30'], {
          encoding: 'utf8',
          env: roEnv,
        });
        expect(roGain.status).toBe(0);
        const roCmp = spawnSync(process.execPath, [CLI_DIST, '--compare', '--zh'], {
          encoding: 'utf8',
          env: roEnv,
        });
        expect(roCmp.status).toBe(0);
        expect(fs.existsSync(path.join(roHome, '.tokenfat'))).toBe(false);
      } finally {
        fs.rmSync(roHome, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
