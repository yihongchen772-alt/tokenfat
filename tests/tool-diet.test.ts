import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  installToolDietHooks,
  readLiveActiveSavings,
  shouldAutoDietCommand,
  uninstallToolDietHooks,
} from '../src/index.js';

describe('Live PreToolUse Auto-Diet (Shell Trimmer + Huge-File Shield + Savings Counter)', () => {
  it('matches known verbose commands while strictly skipping piped, redirected, compact, or non-whitelisted commands', () => {
    expect(shouldAutoDietCommand('npm test')).toBe(true);
    expect(shouldAutoDietCommand('cd /tmp/app && pytest -v')).toBe(true);
    expect(shouldAutoDietCommand('git log')).toBe(true);
    expect(shouldAutoDietCommand('find src -type f')).toBe(true);

    // Must NEVER touch diffs, installs, follow/watch streams, piped, compact, or unrelated commands
    expect(shouldAutoDietCommand('git diff HEAD~5')).toBe(false);
    expect(shouldAutoDietCommand('npm install')).toBe(false);
    expect(shouldAutoDietCommand('docker logs -f my-app')).toBe(false);
    expect(shouldAutoDietCommand('kubectl logs --follow pod/api')).toBe(false);
    expect(shouldAutoDietCommand('vitest --watch')).toBe(false);
    expect(shouldAutoDietCommand('npm test | tail -n 50')).toBe(false);
    expect(shouldAutoDietCommand('git diff --stat')).toBe(false);
    expect(shouldAutoDietCommand('npm test > out.log')).toBe(false);
    expect(shouldAutoDietCommand('rm -rf /tmp/foo')).toBe(false);
    expect(shouldAutoDietCommand('echo hello')).toBe(false);
    expect(shouldAutoDietCommand('TOKENFAT_RAW=1 npm test')).toBe(false);
  });

  it('trim-exec.mjs preserves exact failure exit code, keeps key error lines, saves full log, and records live savings', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-trim-'));
    try {
      const { trimExecPath } = installToolDietHooks(tmpHome);

      // Generate a 400-line verbose output with an error in the middle and exit code 1
      const noisyCmd = `node -e 'for(let i=1;i<=400;i++){ if(i===200) console.log("FAIL src/auth.test.ts: expected 200 got 500"); else console.log("verbose test log line #" + i + " " + "x".repeat(40)); } process.exit(1);'`;
      const b64 = Buffer.from(noisyCmd, 'utf8').toString('base64');

      const res = spawnSync(process.execPath, [trimExecPath, '--b64', b64], {
        encoding: 'utf8',
      });

      // Exact exit code preserved!
      expect(res.status).toBe(1);
      // Key error line preserved!
      expect(res.stdout).toContain('FAIL src/auth.test.ts: expected 200 got 500');
      // Digest much shorter than raw (~24KB -> <6KB)
      expect(res.stdout.length).toBeLessThan(6500);
      expect(res.stdout).toContain('[tokenfat auto-diet: trimmed 401 lines');

      // Error Line Indexing + full raw log exists on disk
      expect(res.stdout).toContain('Errors at raw lines: 200');
      const logMatch = /Full log[^:]*:\s*(\S+\.log)/.exec(res.stdout);
      expect(logMatch).not.toBeNull();
      expect(fs.existsSync(logMatch![1])).toBe(true);
      expect(fs.readFileSync(logMatch![1], 'utf8')).toContain('verbose test log line #250');
      fs.unlinkSync(logMatch![1]);

      // Live savings recorded cleanly
      const savings = readLiveActiveSavings(tmpHome, 30);
      expect(savings).toBeDefined();
      expect(savings!.eventsCount).toBe(1);
      expect(savings!.rawTokensSaved).toBeGreaterThan(2000);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('Claude & Antigravity PreToolUse hooks keep Bash untouched by default, rewrite only with --shell-diet opt-in, block lockfiles, and NEVER truncate real >250KB files', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-pretool-'));
    try {
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      // Default install: enableShellRewrite is FALSE (preserves permissions.allow!)
      const defaultInstall = installToolDietHooks(tmpHome);
      expect(defaultInstall.shellDietEnabled).toBe(false);

      const ccBashDefault = execFileSync(process.execPath, [defaultInstall.claudeToolHookPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }),
        encoding: 'utf8',
      });
      expect(ccBashDefault.trim()).toBe('');

      // Opt-in install: enableShellRewrite = true (--shell-diet)
      const { claudeToolHookPath, agyToolHookPath, shellDietEnabled } = installToolDietHooks(tmpHome, {
        enableShellRewrite: true,
      });
      expect(shellDietEnabled).toBe(true);

      // Seed a lockfile & a 300KB legitimate user file
      const lockFile = path.join(tmpHome, 'package-lock.json');
      fs.writeFileSync(lockFile, '{"lock":true}\n'.repeat(1000));
      const hugeFile = path.join(tmpHome, 'big-dataset.json');
      fs.writeFileSync(hugeFile, 'x'.repeat(300_000));

      // 1. Claude PreToolUse Bash rewrite with opt-in --shell-diet (MUST omit permissionDecision!)
      const ccBash = JSON.parse(
        execFileSync(process.execPath, [claudeToolHookPath], {
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }),
          encoding: 'utf8',
        })
      );
      expect(ccBash.hookSpecificOutput.permissionDecision).toBeUndefined();
      expect(ccBash.hookSpecificOutput.updatedInput.command).toContain('trim-exec.mjs');

      // 2. Claude PreToolUse Read lockfile (no line range) -> exit 2 block
      let lockBlocked = 0;
      try {
        execFileSync(process.execPath, [claudeToolHookPath], {
          input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: lockFile } }),
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err: unknown) {
        lockBlocked = (err as { status?: number }).status ?? 0;
      }
      expect(lockBlocked).toBe(2);

      // 3. Claude PreToolUse Read >250KB REAL user file -> NEVER truncated! Passes untouched!
      const ccHuge = execFileSync(process.execPath, [claudeToolHookPath], {
        input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: hugeFile } }),
        encoding: 'utf8',
      });
      expect(ccHuge.trim()).toBe('');

      // 4. Antigravity PreToolUse run_command rewrite with opt-in --shell-diet
      const agyCmd = JSON.parse(
        execFileSync(process.execPath, [agyToolHookPath], {
          input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'pytest' } } }),
          encoding: 'utf8',
        })
      );
      expect(agyCmd.decision).toBe('ask');
      expect(agyCmd.overwrite.CommandLine).toContain('trim-exec.mjs');

      // 5. Antigravity PreToolUse read_file lockfile -> decision: "deny"
      const agyLock = JSON.parse(
        execFileSync(process.execPath, [agyToolHookPath], {
          input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: lockFile } } }),
          encoding: 'utf8',
        })
      );
      expect(agyLock.decision).toBe('deny');

      // 6. Antigravity PreToolUse read_file >250KB REAL user file -> NEVER truncated!
      const agyHuge = JSON.parse(
        execFileSync(process.execPath, [agyToolHookPath], {
          input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: hugeFile } } }),
          encoding: 'utf8',
        })
      );
      expect(agyHuge.decision).toBe('ask');
      expect(agyHuge.overwrite).toBeUndefined();

      // 7. Clean uninstall removes hooks & PreToolUse entry
      const removed = uninstallToolDietHooks(tmpHome);
      expect(removed.length).toBeGreaterThanOrEqual(4);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
