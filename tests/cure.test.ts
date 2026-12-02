import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  archiveZombieSkills,
  evaluateGuardTranscript,
  executeUncure,
  injectHygieneIntoFile,
  installClaudeGuardHook,
  installHandoffCommands,
  recordHistoryAndCompare,
  removeHygieneFromFile,
  restoreArchivedSkills,
} from '../src/index.js';
import { buildDemoDataset, runForensicAudit } from '../src/index.js';

describe('Active Cure Engine (Guard Hook, /handoff, Hygiene, Zombie Archive, Progress)', () => {
  it('Guard Hook script accurately allows lean sessions, warns on elephant sessions, and blocks strict cache-miss throwaway prompts', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-guard-'));
    try {
      const { hookPath, settingsPath } = installClaudeGuardHook(tmpHome, {
        warnTokens: 150_000,
        critTokens: 220_000,
        strictCacheBlock: true,
        ttlMinutes: 5,
      });

      expect(fs.existsSync(hookPath)).toBe(true);
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      expect(settings.hooks.UserPromptSubmit.length).toBe(1);

      const now = Date.now();
      const transcriptPath = path.join(tmpHome, 'session.jsonl');

      // 1. Lean session (40K) -> exit 0, empty stdout
      fs.writeFileSync(
        transcriptPath,
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 30_000).toISOString(),
          message: { usage: { input_tokens: 100, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 0 } },
        }) + '\n'
      );
      const outLean = execFileSync(process.execPath, [hookPath], {
        input: JSON.stringify({ transcript_path: transcriptPath, prompt: 'continue' }),
        encoding: 'utf8',
      });
      expect(outLean.trim()).toBe('');

      // 2. Elephant session (260K, recent 1m) -> exit 0 + additionalContext warning JSON
      fs.writeFileSync(
        transcriptPath,
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 60_000).toISOString(),
          message: { usage: { input_tokens: 100, cache_read_input_tokens: 260_000, cache_creation_input_tokens: 0 } },
        }) + '\n'
      );
      const outElephant = execFileSync(process.execPath, [hookPath], {
        input: JSON.stringify({ transcript_path: transcriptPath, prompt: 'refactor the billing webhook handler' }),
        encoding: 'utf8',
      });
      const parsed = JSON.parse(outElephant);
      expect(parsed.hookSpecificOutput.additionalContext).toContain('CRITICAL');
      expect(parsed.hookSpecificOutput.additionalContext).toContain('/handoff');

      // 3. Strict Cache-Miss Shield (190K, idle 12m, short prompt "continue") -> exit 2 BLOCK!
      fs.writeFileSync(
        transcriptPath,
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 12 * 60_000).toISOString(),
          message: { usage: { input_tokens: 100, cache_read_input_tokens: 190_000, cache_creation_input_tokens: 0 } },
        }) + '\n'
      );
      let blockedExitCode = 0;
      let blockedStderr = '';
      try {
        execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ transcript_path: transcriptPath, prompt: 'continue' }),
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: string };
        blockedExitCode = e.status ?? 0;
        blockedStderr = String(e.stderr ?? '');
      }
      expect(blockedExitCode).toBe(2);
      expect(blockedStderr).toContain('Blocked accidental Cache-Miss');

      // 4. Bypass with "!" prefix -> exit 0
      const outBypass = execFileSync(process.execPath, [hookPath], {
        input: JSON.stringify({ transcript_path: transcriptPath, prompt: '!continue' }),
        encoding: 'utf8',
      });
      expect(outBypass.trim()).toBe('');

      // Pure evaluator parity check
      const evalRes = evaluateGuardTranscript(fs.readFileSync(transcriptPath, 'utf8'), 'continue', now, {
        warnTokens: 150_000,
        critTokens: 220_000,
        strictCacheBlock: true,
        ttlMinutes: 5,
      });
      expect(evalRes.action).toBe('block');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('installs and cleanly removes /handoff commands for Claude Code + Gemini CLI, idempotent hygiene rules, and reversible zombie skill archive', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-cure-'));
    try {
      // 1. /handoff commands
      const cmds = installHandoffCommands(tmpHome);
      expect(cmds).toHaveLength(2);
      expect(fs.existsSync(path.join(tmpHome, '.claude', 'commands', 'handoff.md'))).toBe(true);
      expect(fs.existsSync(path.join(tmpHome, '.gemini', 'commands', 'handoff.toml'))).toBe(true);

      // 2. Idempotent CLAUDE.md hygiene injection preserving existing content
      const claudeMd = path.join(tmpHome, '.claude', 'CLAUDE.md');
      fs.writeFileSync(claudeMd, '# My Personal Rules\nAlways use pnpm.\n', 'utf8');
      expect(injectHygieneIntoFile(claudeMd)).toBe('updated');
      expect(injectHygieneIntoFile(claudeMd)).toBe('unchanged'); // idempotent!
      expect(fs.readFileSync(claudeMd, 'utf8')).toContain('Always use pnpm.');
      expect(removeHygieneFromFile(claudeMd)).toBe(true);
      expect(fs.readFileSync(claudeMd, 'utf8').trim()).toBe('# My Personal Rules\nAlways use pnpm.');

      // 3. Reversible zombie skill archiving
      const skillDir = path.join(tmpHome, '.claude', 'skills', 'unused-k8s');
      fs.mkdirSync(skillDir, { recursive: true });
      const skillMd = path.join(skillDir, 'SKILL.md');
      fs.writeFileSync(skillMd, '# Unused Skill\n', 'utf8');

      const arch = archiveZombieSkills(tmpHome, [
        {
          kind: 'skill',
          agent: 'claude',
          name: 'unused-k8s',
          sourcePath: skillMd,
          estimatedTokensPerSession: 150,
          callsInWindow: 0,
          estimatedWastedCostUsd: 0.5,
        },
      ]);
      expect(arch.archived).toHaveLength(1);
      expect(fs.existsSync(skillDir)).toBe(false);

      const rest = restoreArchivedSkills(tmpHome);
      expect(rest.restored).toHaveLength(1);
      expect(fs.existsSync(skillMd)).toBe(true);

      // 4. Full uncure clean sweep
      installClaudeGuardHook(tmpHome);
      injectHygieneIntoFile(claudeMd);
      const uncureRes = executeUncure(tmpHome);
      expect(uncureRes.guardRemoved).toBe(true);
      expect(uncureRes.handoffRemoved).toHaveLength(2);
      expect(uncureRes.hygieneRemoved).toHaveLength(1);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('tracks Diet Progress across checkups in ~/.tokenfat/history.jsonl', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-hist-'));
    try {
      const histFile = path.join(tmpHome, '.tokenfat', 'history.jsonl');
      fs.mkdirSync(path.dirname(histFile), { recursive: true });
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
      fs.writeFileSync(
        histFile,
        JSON.stringify({
          timestamp: twoDaysAgo,
          windowDays: 30,
          totalCostUsd: 100,
          totalWastedCostUsd: 65,
          fatPct: 65.0,
          grade: 'F',
        }) + '\n'
      );

      const demo = buildDemoDataset();
      const report = runForensicAudit(
        demo.sessions,
        demo.staticAudit,
        {
          agents: ['claude', 'gemini'],
          days: 30,
          cwd: tmpHome,
          homeDir: tmpHome,
          demo: false, // simulate real run so history records
          lang: 'en',
          redactPrompts: false,
        },
        ['claude', 'gemini'],
        10
      );
      report.fatPct = 24.5;
      const delta = recordHistoryAndCompare(tmpHome, report);
      expect(delta).toBeDefined();
      expect(delta!.fatPctDelta).toBe(-40.5);
      expect(delta!.daysSincePrevious).toBeGreaterThanOrEqual(1.9);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
