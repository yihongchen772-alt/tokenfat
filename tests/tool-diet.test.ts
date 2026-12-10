import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  installToolDietHooks,
  readLiveActiveSavings,
  recallSpill,
  shouldAutoDietCommand,
  uninstallToolDietHooks,
} from '../src/index.js';

describe('Live PreToolUse Auto-Diet (Shell Trimmer + Huge-File Shield + Savings Counter)', () => {
  it('matches known verbose commands (including M4 semantic git diff & pkg installs) while strictly skipping piped, redirected, compact, follow/watch, or non-whitelisted commands', () => {
    expect(shouldAutoDietCommand('npm test')).toBe(true);
    expect(shouldAutoDietCommand('cd /tmp/app && pytest -v')).toBe(true);
    expect(shouldAutoDietCommand('git log')).toBe(true);
    expect(shouldAutoDietCommand('find src -type f')).toBe(true);
    // M4 semantic compressors safely handle read-only git diff (lockfiles only) & package installs
    expect(shouldAutoDietCommand('git diff HEAD~5')).toBe(true);
    expect(shouldAutoDietCommand('npm install')).toBe(true);
    expect(shouldAutoDietCommand('pnpm install')).toBe(true);
    expect(shouldAutoDietCommand('uv sync')).toBe(true);
    expect(shouldAutoDietCommand('npx biome check .')).toBe(true);
    expect(shouldAutoDietCommand('node --test')).toBe(true);
    expect(shouldAutoDietCommand('docker build .')).toBe(true);
    expect(shouldAutoDietCommand('kubectl describe pod/api')).toBe(true);

    // Must NEVER touch follow/watch streams, piped, redirected, compact, or unrelated commands
    expect(shouldAutoDietCommand('docker logs -f my-app')).toBe(false);
    expect(shouldAutoDietCommand('kubectl logs --follow pod/api')).toBe(false);
    expect(shouldAutoDietCommand('vitest --watch')).toBe(false);
    expect(shouldAutoDietCommand('npm test | tail -n 50')).toBe(false);
    expect(shouldAutoDietCommand('git diff --stat')).toBe(false);
    expect(shouldAutoDietCommand('git status -s')).toBe(false);
    expect(shouldAutoDietCommand('npm test > out.log')).toBe(false);
    expect(shouldAutoDietCommand('rm -rf /tmp/foo')).toBe(false);
    expect(shouldAutoDietCommand('echo hello')).toBe(false);
    expect(shouldAutoDietCommand('TOKENFAT_RAW=1 npm test')).toBe(false);
  });

  it('trim-exec.mjs preserves exact failure exit code, keeps key error lines, writes Shadow Spill, and records live savings', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-trim-'));
    try {
      const { trimExecPath, usedBundledTrimExec } = installToolDietHooks(tmpHome);
      expect(trimExecPath).toBe(path.join(tmpHome, '.tokenfat', 'hooks', 'trim-exec.mjs'));
      expect(usedBundledTrimExec).toBe(true);

      // Generate a 400-line verbose output with an error in the middle and exit code 1
      const noisyCmd = `node -e 'for(let i=1;i<=400;i++){ if(i===200) console.log("FAIL src/auth.test.ts: expected 200 got 500"); else console.log("verbose test log line #" + i + " " + "x".repeat(40)); } process.exit(1);'`;
      const b64 = Buffer.from(noisyCmd, 'utf8').toString('base64');

      const res = spawnSync(process.execPath, [trimExecPath, '--b64', b64], {
        encoding: 'utf8',
      });

      // Exact exit code preserved!
      expect(res.status).toBe(1);
      // Key error line with 1-based line index preserved!
      expect(res.stdout).toContain('[L200] FAIL src/auth.test.ts: expected 200 got 500');
      // Digest much shorter than raw (~24KB -> <4KB)
      expect(res.stdout.length).toBeLessThan(6500);

      // Compact M4 recall handle + lossless Shadow Spill inside tmpHome/.tokenfat/spill/<id>.log
      const recallMatch = /\[tokenfat: [\d,]+t → [\d,]+t \(-\d+%\) · \S+ \| recall: tokenfat recall ([a-f0-9]{8}) /.exec(
        res.stdout
      );
      expect(recallMatch).not.toBeNull();
      const spillId = recallMatch![1];
      const spillFile = path.join(tmpHome, '.tokenfat', 'spill', `${spillId}.log`);
      expect(fs.existsSync(spillFile)).toBe(true);

      const recalled = recallSpill(spillId, { homeDir: tmpHome, grep: 'line #250' });
      expect(recalled.found).toBe(true);
      expect(recalled.content).toContain('verbose test log line #250');

      // Live savings recorded cleanly in tmpHome (never polluting real ~/)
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

      // 1. Claude PreToolUse Bash rewrite is allowlist-gated: only commands the user's own
      //    allow rules permit are rewritten (and answered `allow`); others stay readable & untouched.
      const ccSettingsPath = path.join(tmpHome, '.claude', 'settings.json');
      const ccSettings = JSON.parse(fs.readFileSync(ccSettingsPath, 'utf8'));
      ccSettings.permissions = { allow: ['Bash(npm test)'], deny: [], ask: ['Bash(npm test -- --update*)'] };
      fs.writeFileSync(ccSettingsPath, JSON.stringify(ccSettings));
      const ccBash = JSON.parse(
        execFileSync(process.execPath, [claudeToolHookPath], {
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }),
          encoding: 'utf8',
        })
      );
      expect(ccBash.hookSpecificOutput.permissionDecision).toBe('allow');
      expect(ccBash.hookSpecificOutput.updatedInput.command).toContain('trim-exec.mjs');
      const ccNotAllowed = execFileSync(process.execPath, [claudeToolHookPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'pytest' } }),
        encoding: 'utf8',
      });
      expect(ccNotAllowed.trim()).toBe('');
      const ccAskRule = execFileSync(process.execPath, [claudeToolHookPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test -- --updateSnapshot' } }),
        encoding: 'utf8',
      });
      expect(ccAskRule.trim()).toBe('');
      const ccBypass = JSON.parse(
        execFileSync(process.execPath, [claudeToolHookPath], {
          input: JSON.stringify({ tool_name: 'Bash', permission_mode: 'bypassPermissions', tool_input: { command: 'pytest' } }),
          encoding: 'utf8',
        })
      );
      expect(ccBypass.hookSpecificOutput.permissionDecision).toBeUndefined();
      expect(ccBypass.hookSpecificOutput.updatedInput.command).toContain('trim-exec.mjs');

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
