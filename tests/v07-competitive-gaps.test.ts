import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  commandSignature,
  detectCompressor,
  discoverMissedSavings,
  estimateTokens,
  isBashCommandAllowedByRules,
  readClaudeBashRules,
  runCompressorById,
  shouldAutoDietCommand,
  writeSpill,
  type NormalizedSession,
} from '../src/index.js';

function mkTmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('v0.7 competitive gaps', () => {
  it('1. spill logs are secret-redacted on disk and private to the user (0700 dir / 0600 files, old files migrated)', () => {
    const home = mkTmp('tf-v07-spill-');
    try {
      const spillDir = path.join(home, '.tokenfat', 'spill');
      fs.mkdirSync(spillDir, { recursive: true, mode: 0o755 });
      const legacy = path.join(spillDir, 'aaaaaaaa.log');
      fs.writeFileSync(legacy, '# tokenfat-spill v1\n', { mode: 0o644 });
      fs.chmodSync(legacy, 0o644);

      const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV';
      const rec = writeSpill(home, {
        cmd: `ANTHROPIC_API_KEY=${secret} npm test`,
        compressor: 'vitest',
        exitCode: 1,
        rawTokens: 100,
        keptTokens: 10,
        content: [
          `token=${secret}`,
          'DB_PASSWORD=hunter2hunter2',
          '-----BEGIN RSA PRIVATE KEY-----',
          'MIIEowIBAAKCAQEA',
          '-----END RSA PRIVATE KEY-----',
          'FAIL src/a.test.ts > keeps the real error line',
        ].join('\n'),
      });
      const file = path.join(spillDir, `${rec.id}.log`);
      const text = fs.readFileSync(file, 'utf8');
      expect(text).not.toContain(secret);
      expect(text).not.toContain('hunter2hunter2');
      expect(text).not.toContain('MIIEowIBAAKCAQEA');
      expect(text).toContain('FAIL src/a.test.ts > keeps the real error line');
      expect(rec.cmd).not.toContain(secret);

      if (process.platform !== 'win32') {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(spillDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(legacy).mode & 0o777).toBe(0o600);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('2. shell diet is allowlist-gated: only commands the user already allows (and no deny/ask hit) are rewritten', () => {
    const rules = {
      allow: ['Bash(npm test)', 'Bash(git status:*)', 'Bash(swift *)', 'Read(**)'],
      deny: ['Bash(git push:*)'],
      ask: ['Bash(swift package reset)'],
    };
    expect(isBashCommandAllowedByRules('npm test', rules)).toBe(true);
    expect(isBashCommandAllowedByRules('npm test -- --watch', rules)).toBe(false); // exact rule
    expect(isBashCommandAllowedByRules('git status --porcelain', rules)).toBe(true); // prefix rule
    expect(isBashCommandAllowedByRules('swift test', rules)).toBe(true); // glob rule
    expect(isBashCommandAllowedByRules('swift package reset', rules)).toBe(false); // ask rule wins
    expect(isBashCommandAllowedByRules('cd /tmp/app && npm test', rules)).toBe(true); // cd prefix
    expect(isBashCommandAllowedByRules('export PATH=/x:$PATH && npm test', rules)).toBe(true);
    expect(isBashCommandAllowedByRules('rm -rf build && npm test', rules)).toBe(false); // rm not allowed
    expect(isBashCommandAllowedByRules('pytest', rules)).toBe(false);
    expect(isBashCommandAllowedByRules('npm test', { allow: ['Bash'], deny: [], ask: [] })).toBe(true);
    expect(isBashCommandAllowedByRules('npm test', { allow: [], deny: [], ask: [] })).toBe(false);

    const home = mkTmp('tf-v07-rules-');
    try {
      const proj = path.join(home, 'proj');
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }));
      fs.writeFileSync(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Bash(npm test)'] } }));
      fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), '{ not json');
      const merged = readClaudeBashRules(home, proj, (f) => fs.readFileSync(f, 'utf8'));
      expect(merged.allow).toEqual(['Bash(npm test)']);
      expect(isBashCommandAllowedByRules('npm test', merged)).toBe(false); // project deny overrides
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('3. discover groups real-world command shapes and classifies missed / uncovered / content reads', () => {
    expect(commandSignature('export PATH="/opt/homebrew/bin:$PATH" && cd /x && npm run build')).toBe('npm run build');
    expect(commandSignature('PATH="/opt/homebrew/bin:$PATH" npx tsc --noEmit')).toBe('tsc');
    expect(commandSignature('"/opt/homebrew/bin/python3" -m pytest -q')).toBe('python -m pytest');
    expect(commandSignature('cd /Users/me/qtimer && swift test')).toBe('swift test');
    expect(commandSignature('for f in *.ts; do echo $f; done')).toBe('inline script');
    expect(commandSignature('export A=1\nnode build.mjs')).toBe('node');

    const call = (command: string, resultTokens: number) => ({
      id: command,
      name: 'Bash',
      command,
      resultChars: resultTokens * 4,
      resultTokens,
      isError: false,
    });
    const session = {
      id: 's',
      agent: 'claude',
      mode: 'forensic',
      projectPath: '/p',
      projectName: 'p',
      startedAt: 0,
      endedAt: 0,
      model: 'm',
      totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      totalCostUsd: 0,
      isEstimatedCost: false,
      turns: [
        {
          index: 0,
          timestamp: 0,
          model: 'm',
          userPromptChars: 0,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
          costUsd: 0,
          isEstimatedCost: false,
          contextWindowUsed: 0,
          toolCalls: [
            call('git diff HEAD~3', 5000),
            call('git diff HEAD~1', 3000),
            call('terraform plan', 4000),
            call('sed -n 1,400p src/big.ts', 9000),
            call('npm test | tail -n 40', 8000),
            call('"/opt/homebrew/bin/node" "/h/.tokenfat/hooks/trim-exec.mjs" --b64 eA==', 200),
            call('ls', 50),
          ],
        },
      ],
    } as unknown as NormalizedSession;
    const r = discoverMissedSavings([session]);
    expect(r.shellCalls).toBe(7);
    expect(r.alreadyCompressed).toBe(1);
    expect(r.selfTrimmed).toBe(1);
    expect(r.rows[0]).toMatchObject({ signature: 'git diff', status: 'missed', compressor: 'git-diff', calls: 2, rawTokens: 8000 });
    expect(r.rows.find((x) => x.signature === 'terraform plan')?.status).toBe('uncovered');
    expect(r.rows.find((x) => x.signature === 'sed')).toBeUndefined(); // content reads are not candidates
    expect(r.contentReadTokens).toBe(9000);
    expect(r.missedTokens).toBe(8000);
  });

  it('4. new Swift / xcodebuild / ruff / mypy compressors are auto-eligible (incl. inline env prefixes) and pass the 20% + zero-error-loss gate', () => {
    for (const c of [
      'swift test',
      'cd /x && swift build',
      'xcodebuild -scheme App test',
      'ruff check .',
      'mypy src',
      'git show HEAD',
      'PATH="/opt/homebrew/bin:$PATH" npm run build',
      'CI=1 npx vitest run',
    ]) {
      expect(shouldAutoDietCommand(c), c).toBe(true);
    }
    expect(shouldAutoDietCommand('PATH="$(evil)" npm test')).toBe(false);
    expect(shouldAutoDietCommand('ruff format .')).toBe(false);

    expect(detectCompressor('swift test')).toBe('swift-test');
    expect(detectCompressor('xcodebuild -scheme App test')).toBe('swift-test');
    expect(detectCompressor('swift build -c release')).toBe('swift-build');
    expect(detectCompressor('ruff check .')).toBe('py-lint');
    expect(detectCompressor('python3 -m mypy src')).toBe('py-lint');

    const swiftTest = [
      'Building for debugging...',
      ...Array.from({ length: 60 }, (_, i) => `[${i + 1}/60] Compiling QTimer File${i}.swift`),
      'Build complete! (12.34s)',
      "Test Suite 'All tests' started at 2026-12-11 03:00:00.000.",
      ...Array.from({ length: 80 }, (_, i) => `Test Case '-[QTimerTests.T test${i}]' passed (0.001 seconds).`),
      "/Users/me/qtimer/Tests/QTimerTests/TimerTests.swift:42: error: -[QTimerTests.TimerTests testPause] : XCTAssertEqual failed: (\"1\") is not equal to (\"2\")",
      "Test Case '-[QTimerTests.TimerTests testPause]' failed (0.002 seconds).",
      "Test Suite 'All tests' failed at 2026-12-11 03:00:01.000.",
      '\t Executed 81 tests, with 1 failure (0 unexpected) in 0.120 (0.130) seconds',
    ].join('\n');

    const xcodebuild = [
      ...Array.from({ length: 50 }, (_, i) => `CompileSwift normal arm64 /Users/me/App/Sources/F${i}.swift (in target 'App' from project 'App')`),
      ...Array.from({ length: 30 }, () => '    cd /Users/me/App'),
      "/Users/me/App/Sources/View.swift:10:5: error: cannot find 'foo' in scope",
      '    foo()',
      '    ^~~',
      "/Users/me/App/Sources/Old.swift:3:1: warning: 'bar' is deprecated",
      "/Users/me/App/Sources/Old.swift:9:1: warning: 'bar' is deprecated",
      '** BUILD FAILED **',
    ].join('\n');

    const ruff = [
      ...Array.from({ length: 120 }, (_, i) => `src/mod${i % 7}.py:${i + 1}:1: F401 [*] \`os\` imported but unused`),
      'src/core.py:12:5: E999 SyntaxError: unexpected indent',
      'Found 121 errors.',
      '[*] 120 fixable with the `--fix` option.',
    ].join('\n');

    const cases: Array<[string, string, string[]]> = [
      ['swift-test', swiftTest, ['XCTAssertEqual failed', "testPause]' failed", 'Executed 81 tests, with 1 failure']],
      ['swift-build', xcodebuild, ["error: cannot find 'foo' in scope", '** BUILD FAILED **', "'bar' is deprecated"]],
      ['py-lint', ruff, ['Found 121 errors.', 'src/mod0.py:1:1: F401']],
    ];
    for (const [id, raw, mustKeep] of cases) {
      const out = runCompressorById(id as never, raw);
      const saved = 1 - estimateTokens(out) / estimateTokens(raw);
      expect(saved, `${id} saved ${(saved * 100).toFixed(1)}%`).toBeGreaterThanOrEqual(0.2);
      for (const k of mustKeep) expect(out, `${id} must keep: ${k}`).toContain(k);
    }
    // xcodebuild: duplicate warnings are deduped, ruff overflow is tallied by rule code
    expect(runCompressorById('swift-build' as never, xcodebuild).match(/'bar' is deprecated/g)).toHaveLength(1);
    const ruffOut = runCompressorById('py-lint' as never, ruff);
    expect(ruffOut).toMatch(/folded: 80 more findings by code: F401×80$/m);
    expect(ruffOut).toContain('src/core.py:12:5: E999 SyntaxError: unexpected indent'); // fatal never folded
  });
});
