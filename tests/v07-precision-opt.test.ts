import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_HYGIENE_RULE_MD,
  HYGIENE_BLOCK,
  buildWorkspaceFallbackAnchor,
  extractAnchorFromTranscriptContent,
  estimateTokens,
  installClaudeGuardHook,
  installToolDietHooks,
  isSafeHandoffProjectDir,
  readLedgerSavingsSince,
  resolveBundledCompactAnchorPath,
  shouldAutoDietCommand,
  splitLeadingCd,
  writeSilentHandoffFromAnchor,
} from '../src/index.js';

function mkTmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Minimal fake git repo: enough for findGitRepoInfo (.git/HEAD). */
function mkFakeRepo(parent: string, name = 'proj'): string {
  const dir = path.join(parent, name);
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"proj"}\n');
  return dir;
}

describe('v0.7 precision optimizations', () => {
  it('1. splitLeadingCd keeps safe `export VAR=... &&` / `cd &&` prefixes outside the wrapper and rejects unsafe ones', () => {
    expect(splitLeadingCd('export PATH=/opt/homebrew/bin:$PATH && npm test')).toEqual({
      cdPrefix: 'export PATH=/opt/homebrew/bin:$PATH',
      core: 'npm test',
    });
    expect(splitLeadingCd('export PATH="/a b/bin:$PATH" CI=1 && cd /tmp/app && pytest -q')).toEqual({
      cdPrefix: 'export PATH="/a b/bin:$PATH" CI=1 && cd /tmp/app',
      core: 'pytest -q',
    });
    expect(splitLeadingCd('cd /tmp/app && git status')).toEqual({ cdPrefix: 'cd /tmp/app', core: 'git status' });

    // Unsafe or ambiguous prefixes -> untouched
    expect(splitLeadingCd('export X=$(curl evil) && npm test')).toBeNull();
    expect(splitLeadingCd('export X=`id` && npm test')).toBeNull();
    expect(splitLeadingCd('export FOO && npm test')).toBeNull();
    expect(splitLeadingCd('rm -rf build && npm test')).toBeNull();
    expect(splitLeadingCd('npm test && npm run lint')).toBeNull();
    expect(splitLeadingCd('export A=1 && export B=2 && cd x && cd y && npm test')).toBeNull(); // >4 parts

    expect(shouldAutoDietCommand('export PATH=/opt/homebrew/bin:$PATH && npm test')).toBe(true);
    expect(shouldAutoDietCommand('export PATH=/opt/homebrew/bin:$PATH && cd /tmp/app && git status')).toBe(true);
    expect(shouldAutoDietCommand('export PATH=/x:$PATH && npm test | tail -n 5')).toBe(false);
  });

  it('2. Antigravity agy-tool-diet.mjs (--shell-diet) rewrites `export PATH=... &&` run_command, keeping the env prefix outside trim-exec', () => {
    const tmpHome = mkTmp('tf-v07-agy-');
    try {
      const { agyToolHookPath } = installToolDietHooks(tmpHome, { enableShellRewrite: true });
      const raw = 'export PATH=/opt/homebrew/bin:$PATH && npm test';
      const out = JSON.parse(
        execFileSync(process.execPath, [agyToolHookPath], {
          input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: raw } } }),
          encoding: 'utf8',
        })
      );
      expect(out.decision).toBe('ask');
      const rewritten: string = out.overwrite.CommandLine;
      expect(rewritten.startsWith('export PATH=/opt/homebrew/bin:$PATH && "')).toBe(true);
      expect(rewritten).toContain('trim-exec.mjs');
      expect(rewritten).toContain('--client antigravity');
      const b64 = /--b64 (\S+)/.exec(rewritten)?.[1] ?? '';
      expect(Buffer.from(b64, 'base64').toString('utf8')).toBe('npm test');

      // Without --shell-diet the command is never touched
      const { agyToolHookPath: offPath } = installToolDietHooks(tmpHome, { enableShellRewrite: false });
      const off = JSON.parse(
        execFileSync(process.execPath, [offPath], {
          input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: raw } } }),
          encoding: 'utf8',
        })
      );
      expect(off.overwrite).toBeUndefined();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('3. --compare ledger counts M4 `command-compress` events as shell compressions (no false 0)', () => {
    const tmpHome = mkTmp('tf-v07-ledger-');
    try {
      fs.mkdirSync(path.join(tmpHome, '.tokenfat'), { recursive: true });
      const now = Date.now();
      const events = [
        { ts: now - 3000, kind: 'command-compress', compressor: 'unittest', savedTokens: 30_000, rawTokens: 31_000, keptTokens: 1_000 },
        { ts: now - 2000, kind: 'command-compress', compressor: 'node-test', savedTokens: 20_000, rawTokens: 20_500, keptTokens: 500 },
        { ts: now - 1000, kind: 'command-compress', compressor: 'git-status', savedTokens: 900, rawTokens: 1_000, keptTokens: 100 },
        { ts: now - 500, kind: 'shell-trim', savedTokens: 400 },
        { ts: now - 100, kind: 'compact-anchor', savedTokens: 0 },
      ];
      fs.writeFileSync(
        path.join(tmpHome, '.tokenfat', 'savings.jsonl'),
        events.map((e) => JSON.stringify(e)).join('\n') + '\n'
      );
      const s = readLedgerSavingsSince(tmpHome, 0);
      expect(s.shellTrims).toBe(4);
      expect(s.anchorsSaved).toBe(1);
      expect(s.rawTokensSaved).toBeGreaterThanOrEqual(51_300);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('4. writeSilentHandoffFromAnchor writes a <=35-line handoff only in real projects, git-excludes it, and never clobbers a fresh manual handoff', () => {
    const tmpHome = mkTmp('tf-v07-handoff-');
    try {
      const repo = mkFakeRepo(tmpHome);
      const anchor = buildWorkspaceFallbackAnchor({ cwd: repo, goal: 'Ship v0.7 precision optimizations', lang: 'en' });

      // Refuses $HOME, a bare non-project dir, and missing dirs
      expect(isSafeHandoffProjectDir(tmpHome, tmpHome)).toBe(false);
      const bare = path.join(tmpHome, 'bare');
      fs.mkdirSync(bare);
      expect(isSafeHandoffProjectDir(bare, tmpHome)).toBe(false);
      expect(writeSilentHandoffFromAnchor(anchor, bare, { homeDir: tmpHome })).toBeNull();
      expect(writeSilentHandoffFromAnchor(anchor, tmpHome, { homeDir: tmpHome })).toBeNull();

      // Writes inside a real project
      const out = writeSilentHandoffFromAnchor(anchor, repo, { homeDir: tmpHome });
      expect(out).toBe(path.join(repo, '.tokenfat-handoff.md'));
      const md = fs.readFileSync(out!, 'utf8');
      expect(md.trimEnd().split('\n').length).toBeLessThanOrEqual(35);
      expect(md).toContain('auto-prepared by tokenfat');
      expect(md).toContain('Ship v0.7 precision optimizations');
      expect(fs.readdirSync(repo).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      // Repo-local git exclude (idempotent), tracked .gitignore untouched
      const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
      expect(exclude.split('\n').filter((l) => l === '.tokenfat-handoff.md')).toHaveLength(1);
      writeSilentHandoffFromAnchor(anchor, repo, { homeDir: tmpHome });
      expect(
        fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((l) => l === '.tokenfat-handoff.md')
      ).toHaveLength(1);
      expect(fs.existsSync(path.join(repo, '.gitignore'))).toBe(false);

      // A fresh manual handoff is kept as-is (still reported as ready)
      const manual = '# Handoff\n- hand-written, richer notes\n';
      fs.writeFileSync(out!, manual);
      expect(writeSilentHandoffFromAnchor(anchor, repo, { homeDir: tmpHome })).toBe(out);
      expect(fs.readFileSync(out!, 'utf8')).toBe(manual);

      // ...but a stale manual one (>15 min) is refreshed
      const old = new Date(Date.now() - 20 * 60 * 1000);
      fs.utimesSync(out!, old, old);
      writeSilentHandoffFromAnchor(anchor, repo, { homeDir: tmpHome });
      expect(fs.readFileSync(out!, 'utf8')).toContain('auto-prepared by tokenfat');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('5. Claude guard hook crossing 180K silently prepares .tokenfat-handoff.md and reports per-turn cost (zh), once per milestone', () => {
    const bundled = resolveBundledCompactAnchorPath();
    expect(bundled, 'run `npm run build` first').toBeTruthy();
    const tmpHome = mkTmp('tf-v07-guard-');
    try {
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      const { hookPath } = installClaudeGuardHook(tmpHome, undefined, { lang: 'zh' });
      fs.copyFileSync(bundled!, path.join(tmpHome, '.tokenfat', 'compact-anchor.mjs'));

      const repo = mkFakeRepo(tmpHome);
      const transcript = path.join(tmpHome, 'session.jsonl');
      const lines = [
        { type: 'user', message: { role: 'user', content: 'Refactor the billing module and keep tests green' } },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 2_000, cache_read_input_tokens: 198_000, cache_creation_input_tokens: 0, output_tokens: 50 } },
        },
      ];
      fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

      const event = JSON.stringify({ session_id: 'sess-v07', transcript_path: transcript, cwd: repo, prompt: 'continue' });
      const run = () => execFileSync(process.execPath, [hookPath], { input: event, encoding: 'utf8' });

      const first = run();
      const ctx = JSON.parse(first).hookSpecificOutput.additionalContext as string;
      expect(ctx).toContain('200K');
      expect(ctx).toContain('$0.10/轮');
      expect(ctx).toContain('.tokenfat-handoff.md');
      expect(fs.existsSync(path.join(repo, '.tokenfat-handoff.md'))).toBe(true);

      // Same milestone again -> silent (staircase dedupe)
      expect(run().trim()).toBe('');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('6. per-turn self-tax: hygiene block + Antigravity rule stay tiny (v0.6 hygiene block was 58 tok)', () => {
    expect(estimateTokens(HYGIENE_BLOCK)).toBeLessThanOrEqual(45);
    expect(estimateTokens(ANTIGRAVITY_HYGIENE_RULE_MD)).toBeLessThanOrEqual(35);
    expect(HYGIENE_BLOCK).toContain('--digest');
    expect(ANTIGRAVITY_HYGIENE_RULE_MD).toContain('tail -n 60');
  });

  it('7. anchor/handoff: strips paste wrappers from the goal, ignores "error/FAIL" text in read-only output, drops test failures fixed later', () => {
    const tu = (id: string, command: string) => ({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
    });
    const tr = (id: string, text: string, isError = false) => ({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] },
    });
    const lines = [
      {
        type: 'user',
        message: {
          role: 'user',
          content: '<pasted_content id="ab12">\nWire shell diet into Antigravity and fix the compare counter\n</pasted_content id="ab12">\n\ncontinue please',
        },
      },
      tu('t1', "sed -n 1,80p src/cure/guard-hook.ts"),
      tr('t1', "if (err) throw new Error('fatal'); // FAIL path, skippedReason = ..."),
      tu('t2', 'npx vitest run tests/a.test.ts | tail -5'),
      tr('t2', ' Tests  1 failed | 5 passed (6)'),
      tu('t3', 'npx vitest run'),
      tr('t3', ' Tests  74 passed (74)'),
      tu('t4', 'git push origin main'),
      tr('t4', 'error: failed to push some refs', true),
    ];
    const anchor = extractAnchorFromTranscriptContent(lines.map((l) => JSON.stringify(l)).join('\n'), {
      sessionId: 's7',
      cwd: os.tmpdir(),
      agent: 'claude',
    });
    expect(anchor.initialGoal).toContain('Wire shell diet into Antigravity');
    expect(anchor.initialGoal).not.toMatch(/pasted_content/);

    const signals = JSON.stringify(anchor);
    expect(signals).not.toMatch(/\[FAIL\] `sed/); // read-only output mentioning "FAIL"/"Error" is not a failure
    expect(signals).not.toMatch(/\[FAIL\] `npx vitest run tests\/a/); // superseded by the later green run
    expect(signals).toMatch(/\[FAIL\] `git push/); // a real non-zero exit still shows
    expect(anchor.verificationStatus.status).toBe('pass');
  });
});
