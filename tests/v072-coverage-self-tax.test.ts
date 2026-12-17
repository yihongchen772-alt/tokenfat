import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_HYGIENE_RULE_MD,
  commandSignature,
  computeNetGainReport,
  discoverMissedSavings,
  estimateSelfOverhead,
  installHandoffCommands,
  installToolDietHooks,
  isAlreadyCompactDietCommand,
  shouldAutoDietCommand,
  splitLeadingCd,
  uninstallCrossClientIntegrations,
  type NormalizedSession,
} from '../src/index.js';
import { buildSharedMatcherInlineCode } from '../src/cure/tool-diet-hook.js';
import { unwrapPossiblyJsonString } from '../src/utils/json-string.js';

function mkTmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sessionWith(commands: Array<[string, number]>): NormalizedSession {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  return {
    id: 's',
    agent: 'antigravity',
    mode: 'forensic',
    projectPath: '/p',
    projectName: 'p',
    startedAt: Date.now(),
    endedAt: Date.now(),
    model: 'm',
    totalUsage: usage,
    totalCostUsd: 0,
    isEstimatedCost: false,
    turns: [
      {
        index: 0,
        timestamp: Date.now(),
        model: 'm',
        userPromptChars: 0,
        usage,
        costUsd: 0,
        isEstimatedCost: false,
        contextWindowUsed: 0,
        toolCalls: commands.map(([command, resultTokens]) => ({
          id: command,
          name: 'run_command',
          command,
          resultChars: resultTokens * 4,
          resultTokens,
          isError: false,
        })),
      },
    ],
  } as unknown as NormalizedSession;
}

/** Real command shapes seen in Claude Code / Antigravity history, plus adversarial ones. */
const CORPUS = [
  'npm test',
  'cd /tmp/app && pytest -v',
  'export PATH=/opt/homebrew/bin:$PATH && npm test',
  'PATH="/opt/homebrew/bin:$PATH" cd /Users/me/tokenfat && npm test',
  'PATH="/opt/homebrew/bin:$PATH" cd /Users/me/tokenfat && npm run typecheck && npm test',
  'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"\nnode --test tests/a.test.cjs',
  'export PATH="/opt/homebrew/bin:$PATH"\ncd /repo\nnpm run build',
  'export PATH="/opt/homebrew/bin:$PATH"\n\nnpm test',
  'export PATH="/x:$PATH"\nnode -e \'console.log(1)\'',
  'export A=1\ngit status -s\necho done',
  'cd "/a\nnpm test"',
  'npm test \\\n  --coverage',
  'git commit -m "a && npm test"',
  'cd "x && npm test"',
  'export X=$(curl evil) && npm test',
  'npm test | tail -n 40',
  'git status -s',
  'git log --oneline -n 20',
  'docker logs -f api',
  'TOKENFAT_RAW=1 npm test',
  'npm test &&',
  '',
];

describe('v0.7.2 shell-diet coverage, honest discover & lower self-tax', () => {
  it('1. splitLeadingCd accepts Antigravity `PATH=… cd` and newline-separated prefixes, keeping the newline', () => {
    expect(splitLeadingCd('PATH="/opt/homebrew/bin:$PATH" cd /repo && npm test')).toEqual({
      cdPrefix: 'PATH="/opt/homebrew/bin:$PATH" cd /repo',
      core: 'npm test',
    });
    expect(splitLeadingCd('export PATH="/opt/homebrew/bin:$PATH"\nnode --test t.cjs')).toEqual({
      cdPrefix: 'export PATH="/opt/homebrew/bin:$PATH"',
      core: 'node --test t.cjs',
      joiner: '\n',
    });
    expect(splitLeadingCd('export A=1\ncd /repo && npm run build')).toEqual({
      cdPrefix: 'export A=1\ncd /repo',
      core: 'npm run build',
    });
    expect(shouldAutoDietCommand('PATH="/opt/homebrew/bin:$PATH" cd /repo && npm test')).toBe(true);
    expect(shouldAutoDietCommand('export PATH="/x:$PATH"\nnpm run test:desktop')).toBe(true);

    // A split must never land inside a quoted string or a line continuation
    expect(splitLeadingCd('cd "/a\nnpm test"')).toBeNull();
    expect(splitLeadingCd('cd "x && npm test"')).toBeNull();
    expect(splitLeadingCd('npm test \\\n  --coverage')).toBeNull();
    // Only cd/export prefixes may precede the core, newline or not
    expect(splitLeadingCd('export A=1\ngit status -s\necho done')).toBeNull();
    expect(shouldAutoDietCommand('export PATH="/x:$PATH"\nnode -e \'console.log(1)\'')).toBe(false);
  });

  it('2. the inline matcher shipped inside the hooks agrees with the TypeScript one on every corpus command', () => {
    const sandbox: Record<string, unknown> = {};
    vm.createContext(sandbox);
    vm.runInContext(
      `${buildSharedMatcherInlineCode()}\nthis.split = splitLeadingCd; this.should = shouldAutoDietCommand;`,
      sandbox
    );
    const inlineSplit = sandbox.split as (c: string) => unknown;
    const inlineShould = sandbox.should as (c: string) => boolean;
    for (const c of CORPUS) {
      expect(JSON.stringify(inlineSplit(c)), c).toBe(JSON.stringify(splitLeadingCd(c)));
      expect(inlineShould(c), c).toBe(shouldAutoDietCommand(c));
    }
  });

  it('3. the Antigravity hook rewrites `export PATH=…⏎npm test`, keeping the prefix line and its newline outside trim-exec', () => {
    const home = mkTmp('tf-v072-agy-');
    try {
      const { agyToolHookPath } = installToolDietHooks(home, { enableShellRewrite: true });
      const raw = 'export PATH="/opt/homebrew/bin:$PATH"\nnpm test';
      const out = JSON.parse(
        execFileSync(process.execPath, [agyToolHookPath], {
          input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: raw } } }),
          encoding: 'utf8',
        })
      );
      const rewritten: string = out.overwrite.CommandLine;
      expect(rewritten.startsWith('export PATH="/opt/homebrew/bin:$PATH"\n"')).toBe(true);
      expect(rewritten).toContain('trim-exec.mjs');
      expect(rewritten).toContain(`--b64 ${Buffer.from('npm test').toString('base64')}`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('4. truncated JSON-encoded Antigravity commands are decoded; real quoted commands are left alone', () => {
    const full = JSON.stringify('export PATH="/opt/homebrew/bin:$PATH"\nnode -e \'1\'');
    expect(unwrapPossiblyJsonString(full)).toBe('export PATH="/opt/homebrew/bin:$PATH"\nnode -e \'1\'');

    const encoded = JSON.stringify('cd /repo && python3 -c "print(\\"hi\\")"\nfor x in y: pass');
    const truncated = `${encoded.slice(0, 40)}\n<truncated 329 bytes>`;
    expect(unwrapPossiblyJsonString(truncated)).toBe('cd /repo && python3 -c "print(\\"hi\\');
    // Cut right after a backslash: the dangling escape is dropped, not mis-decoded
    expect(unwrapPossiblyJsonString('"echo \\"a\\\n<truncated 9 bytes>')).toBe('echo "a');

    expect(unwrapPossiblyJsonString('"$HOME/.local/bin/ai-timer" status')).toBe('"$HOME/.local/bin/ai-timer" status');
    expect(unwrapPossiblyJsonString('"/usr/bin/python3" run.py "x"')).toBe('"/usr/bin/python3" run.py "x"');
    expect(unwrapPossiblyJsonString('   ')).toBeUndefined();
  });

  it('5. discover names inline scripts and already-compact commands instead of calling them uncovered', () => {
    expect(commandSignature('PATH="/opt/homebrew/bin:$PATH" cd /Users/me/x && npm test')).toBe('npm test');
    expect(commandSignature('/opt/miniconda3/bin/python3 -c "import os"')).toBe('python -c');
    expect(commandSignature('python3 - <<EOF\nprint(1)\nEOF')).toBe('python -c');
    expect(commandSignature('python3 scripts/run.py')).toBe('python');
    expect(commandSignature('export PATH="/x:$PATH"\nnode --input-type=module -e \'1\'')).toBe('node -e');
    expect(commandSignature('node build.mjs')).toBe('node');

    expect(isAlreadyCompactDietCommand('git status -s')).toBe(true);
    expect(isAlreadyCompactDietCommand('git log --oneline -n 25')).toBe(true);
    expect(isAlreadyCompactDietCommand('git status')).toBe(false);
    expect(isAlreadyCompactDietCommand('echo --oneline')).toBe(false);

    const r = discoverMissedSavings([
      sessionWith([
        ['git status -s', 600],
        ['git log --oneline -n 25', 1000],
        ['python3 -c "print(1)"', 900],
        ['PATH="/opt/homebrew/bin:$PATH" cd /repo && npm test', 2000],
      ]),
    ]);
    expect(r.compactTokens).toBe(1600);
    expect(r.rows.find((x) => x.signature.startsWith('git'))).toBeUndefined();
    expect(r.rows.find((x) => x.signature === 'python -c')?.status).toBe('uncovered');
    expect(r.rows.find((x) => x.signature === 'npm test')).toMatchObject({ status: 'missed', rawTokens: 2000 });
  });

  it('6. self-tax: /handoff leaves the Claude listing, CLAUDE.md comments are free, the Antigravity rule drops its marker', () => {
    const home = mkTmp('tf-v072-tax-');
    try {
      // Claude: hygiene block (markers hidden by Claude Code) + tokenfat-managed /handoff command
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.claude', 'CLAUDE.md'),
        '<!-- tokenfat:hygiene:start -->\n- Large path: `npx tokenfat --digest <p>`\n<!-- tokenfat:hygiene:end -->\n'
      );
      const cmdPath = path.join(home, '.claude', 'commands', 'handoff.md');
      fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
      fs.writeFileSync(cmdPath, '---\ndescription: Zero-LLM handoff before /clear (installed by tokenfat)\n---\nbody\n');
      const legacy = estimateSelfOverhead(home).byClient.find((c) => c.client === 'claude');
      expect(legacy?.skillTokens).toBeGreaterThan(0); // old command file is listed every turn
      expect(legacy?.hygieneTokens).toBeLessThan(15); // only the visible line counts

      installHandoffCommands(home, { claude: true, gemini: false });
      expect(fs.readFileSync(cmdPath, 'utf8')).toMatch(/^disable-model-invocation: true$/m);
      expect(estimateSelfOverhead(home).byClient.find((c) => c.client === 'claude')?.skillTokens).toBe(0);

      // A user's own /handoff command is not billed to tokenfat
      fs.writeFileSync(cmdPath, '---\ndescription: my own handoff\n---\n');
      expect(estimateSelfOverhead(home).byClient.find((c) => c.client === 'claude')?.skillTokens).toBe(0);

      // Antigravity: marker-free rule is still measured and still uninstalled; an edited one is kept
      expect(ANTIGRAVITY_HYGIENE_RULE_MD).not.toContain('installed by tokenfat');
      const rule = path.join(home, '.gemini', 'config', 'rules', 'tokenfat-hygiene.md');
      fs.mkdirSync(path.dirname(rule), { recursive: true });
      fs.writeFileSync(rule, ANTIGRAVITY_HYGIENE_RULE_MD);
      const agy = estimateSelfOverhead(home).byClient.find((c) => c.client === 'antigravity');
      expect(agy?.hygieneTokens).toBeGreaterThan(0);
      expect(agy?.hygieneTokens).toBeLessThan(30);
      expect(uninstallCrossClientIntegrations(home).removed).toContain(rule);
      expect(fs.existsSync(rule)).toBe(false);

      fs.mkdirSync(path.dirname(rule), { recursive: true });
      fs.writeFileSync(rule, `${ANTIGRAVITY_HYGIENE_RULE_MD}- my own extra rule\n`);
      uninstallCrossClientIntegrations(home);
      expect(fs.existsSync(rule)).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('7. gain reports how many shell commands the agent trimmed itself, without adding them to savings', () => {
    const home = mkTmp('tf-v072-gain-');
    try {
      const report = computeNetGainReport(home, {
        days: 30,
        sessions: [
          sessionWith([
            ['npm test | tail -n 60', 500],
            ['git log -n 5 | head', 400],
            ['npm test', 800],
          ]),
        ],
      });
      expect(report.shellActivity).toEqual({ shellCommands: 3, agentTrimmed: 2 });
      expect(report.directSavedTokens).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
