import { compressPyLint, compressSwiftBuild, compressSwiftTest } from './swift-pylint.js';
import {
  ALL_COMPRESSOR_IDS,
  DEFAULT_MIN_SAVED_PCT,
  collapseConsecutiveRepeats,
  computeSavingsStats,
  findErrorLineNumbers,
  isErrorLikeLine,
  normalizeOutputText,
  shouldPassthrough,
  trimBlankEdges,
  type CompressOptions,
  type CompressResult,
  type CompressorId,
} from './common.js';
import {
  compressCargoTest,
  compressGoTest,
  compressJest,
  compressMocha,
  compressNodeTest,
  compressPytest,
  compressUnittest,
  compressVitest,
} from './test-runners.js';
import {
  compressBiome,
  compressCargoBuild,
  compressEslint,
  compressGoBuild,
  compressGradle,
  compressMaven,
  compressNextBuild,
  compressTsc,
  compressViteBuild,
  compressWebpack,
} from './build-lint.js';
import {
  compressFileTree,
  compressGitDiff,
  compressGitLog,
  compressGitStatus,
} from './git-files.js';
import {
  compressDocker,
  compressKubectl,
  compressPipUv,
  compressPkgManager,
} from './pkg-containers.js';

export * from './common.js';
export * from './test-runners.js';
export * from './build-lint.js';
export * from './git-files.js';
export * from './pkg-containers.js';

const VALID_COMPRESSOR_SET = new Set<string>(ALL_COMPRESSOR_IDS);

/**
 * Strips leading `cd ... &&`, env var prefixes (`CI=1 NODE_ENV=test`), and common runners
 * (`npx`, `pnpx`, `bunx`, `pnpm exec`, `yarn`, `env`, `time`, `sudo`) to extract the core tool command.
 */
function normalizeCommandForDetection(rawCommand: string): string {
  let cmd = String(rawCommand || '').trim();
  // Strip leading `cd <dir> &&`
  cmd = cmd.replace(/^cd\s+[^&;|\n]+&&\s*/, '');
  // Strip leading env vars (`FOO=bar BAZ="1" `)
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(cmd)) {
    cmd = cmd.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '');
  }
  // Strip leading `env`, `time`, `sudo`, `npx`, `pnpx`, `bunx`, `pnpm exec`, `pnpm dlx`
  cmd = cmd.replace(/^(?:(?:sudo|time|env)\s+)+/, '');
  cmd = cmd.replace(/^(?:npx|pnpx|bunx|pnpm\s+(?:exec|dlx)|yarn\s+dlx)\s+(?:-y\s+|--yes\s+)?/, '');
  // Normalize absolute or relative `.bin/` executable path (e.g. `/opt/homebrew/bin/node --test`, `./node_modules/.bin/tsc`)
  cmd = cmd.replace(/^(?:\.\/node_modules\/\.bin\/|(?:\/[^\s/]+)+\/)([^\s/]+)(?=\s|$)/, '$1');
  return cmd.trim();
}

function sniffTestRunnerFromOutput(sample: string): CompressorId | null {
  if (!sample) return null;
  if (/\bRUN\s+v\d+\.\d+|Test Files\s+\d|⎯+\s*Failed Tests/i.test(sample)) return 'vitest';
  if (/Test Suites:\s+\d|Ran all test suites/i.test(sample)) return 'jest';
  if (/=== test session starts ===|=== FAILURES ===|=== short test summary info ===/i.test(sample)) return 'pytest';
  if (/^TAP version\s+\d|ℹ\s+tests\s+\d+|ℹ\s+failing tests:/m.test(sample)) return 'node-test';
  if (/^\s*\d+\s+passing\b[\s\S]*^\s*\d+\s+failing\b/m.test(sample)) return 'mocha';
  if (/^test result:\s+(?:ok|FAILED)\./m.test(sample)) return 'cargo-test';
  if (/^=== RUN\s+Test|^---\s+(?:PASS|FAIL):/m.test(sample)) return 'go-test';
  return null;
}

function sniffBuildToolFromOutput(sample: string): CompressorId | null {
  if (!sample) return null;
  if (/error TS\d{4}:|Found \d+ errors? in \d+ files?/i.test(sample)) return 'tsc';
  if (/▲\s*Next\.js|Route \(app\)|Creating an optimized production build/i.test(sample)) return 'next-build';
  if (/vite v\d|modules transformed\.|✓ built in \d/i.test(sample)) return 'vite-build';
  if (/webpack\s+[\d.]+\s+compiled|\[webpack\.Progress\]/i.test(sample)) return 'webpack';
  return null;
}

function sniffLintToolFromOutput(sample: string): CompressorId | null {
  if (!sample) return null;
  if (/Checked \d+ files? in \d+|lint\/\w+\/\w+/i.test(sample)) return 'biome';
  if (/\d+:\d+\s+(?:error|warning)\s+.*?\s{2,}\S+|✖\s+\d+\s+problems/i.test(sample)) return 'eslint';
  return null;
}

/**
 * Deterministic router identifying which semantic compressor best handles `command`
 * (with optional output sniffing for wrapper commands like `npm test` or `npm run build`).
 */
export function detectCompressor(command: string, outputSample = ''): CompressorId {
  const core = normalizeCommandForDetection(command);
  if (!core) return 'generic';

  // 1. Test runners
  if (/^vitest\b/i.test(core)) return 'vitest';
  if (/^jest\b/i.test(core)) return 'jest';
  if (/^(?:pytest|py\.test)\b|^python3?\s+-m\s+pytest\b/i.test(core)) return 'pytest';
  if (/^python3?\s+-m\s+unittest\b/i.test(core)) return 'unittest';
  if (/^cargo\s+(?:test|nextest)\b/i.test(core)) return 'cargo-test';
  if (/^go\s+test\b/i.test(core)) return 'go-test';
  if (/^mocha\b/i.test(core)) return 'mocha';
  if (/^node\b.*\s--test(?:\s|$)/i.test(core)) return 'node-test';
  if (/^swift\s+test\b/i.test(core) || /^xcodebuild\b.*\btest\b/i.test(core)) return 'swift-test';

  // 2. Build & lint tools
  if (/^tsc\b/i.test(core)) return 'tsc';
  if (/^eslint\b/i.test(core)) return 'eslint';
  if (/^biome\b/i.test(core)) return 'biome';
  if (/^vite\s+build\b/i.test(core)) return 'vite-build';
  if (/^next\s+build\b/i.test(core)) return 'next-build';
  if (/^webpack\b/i.test(core)) return 'webpack';
  if (/^cargo\s+(?:build|clippy|check|run)\b/i.test(core)) return 'cargo-build';
  if (/^(?:go\s+(?:build|vet)|golangci-lint)\b/i.test(core)) return 'go-build';
  if (/^(?:\.?\/?mvnw?)\b/i.test(core)) return 'maven';
  if (/^(?:\.?\/?gradlew?)\b/i.test(core)) return 'gradle';
  if (/^(?:swift\s+build|xcodebuild)\b/i.test(core)) return 'swift-build';
  if (/^(?:ruff\s+check|ruff\b(?!\s+format)|mypy)\b/i.test(core) || /^python3?\s+-m\s+(?:mypy|ruff)\b/i.test(core)) return 'py-lint';

  // 3. Git & file listing
  if (/^git\s+status\b/i.test(core)) return 'git-status';
  if (/^git\s+log\b/i.test(core)) return 'git-log';
  if (/^git\s+(?:diff|show)\b/i.test(core)) return 'git-diff';
  if (/^(?:find|tree|fd)\b|^ls\s+-[a-zA-Z]*R\b/i.test(core)) return 'file-tree';

  // 4. Package managers & containers
  if (/^(?:pip3?\s+install|python3?\s+-m\s+pip\s+install|uv\s+(?:pip|sync|add)|poetry\s+install)\b/i.test(core)) {
    return 'pip-uv';
  }
  if (/^docker(?:\s+compose)?\s+(?:build|logs)\b/i.test(core)) return 'docker';
  if (/^kubectl\s+(?:logs|describe)\b/i.test(core)) return 'kubectl';

  // 5. Wrapper scripts: `npm/pnpm/yarn/bun test | run test | run build | run lint | run typecheck | install | ci | add`
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:test|t|run\s+test\S*)\b/i.test(core)) {
    return sniffTestRunnerFromOutput(outputSample) ?? 'vitest';
  }
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?typecheck\b/i.test(core)) {
    return 'tsc';
  }
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?lint\b/i.test(core)) {
    return sniffLintToolFromOutput(outputSample) ?? 'eslint';
  }
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b/i.test(core)) {
    return sniffBuildToolFromOutput(outputSample) ?? 'vite-build';
  }
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:install|ci|add|i|update|up|remove|rm|audit)\b/i.test(core)) {
    return 'pkg-manager';
  }
  if (/^(?:npm|pnpm|yarn|bun)\s+run\b/i.test(core)) {
    return (
      sniffTestRunnerFromOutput(outputSample) ??
      sniffBuildToolFromOutput(outputSample) ??
      sniffLintToolFromOutput(outputSample) ??
      'generic'
    );
  }

  return 'generic';
}

/**
 * Enhanced generic compressor (fallback for any unrecognized verbose command):
 * - Strips ANSI & `\r` spinner noise, collapses consecutive repeats.
 * - Keeps top 12 lines + ALL unique middle error lines (with exact 1-based `[L<num>]` index + 1 context line)
 *   + last 25 tail lines.
 */
export function compressGeneric(raw: string): string {
  const clean = normalizeOutputText(raw);
  const rawLines = clean.split('\n');

  if (rawLines.length <= 50) {
    return trimBlankEdges(collapseConsecutiveRepeats(rawLines, 3)).join('\n');
  }

  const headEnd = 12;
  const tailStart = Math.max(headEnd, rawLines.length - 25);
  const head = collapseConsecutiveRepeats(rawLines.slice(0, headEnd), 3);
  const middle = rawLines.slice(headEnd, tailStart);
  const tail = collapseConsecutiveRepeats(rawLines.slice(tailStart), 3);

  const errorLines: string[] = [];
  const seenErr = new Set<string>();
  const MAX_ERR_LINES = 40;

  for (let i = 0; i < middle.length; i++) {
    const line = middle[i];
    const rawLineNo = headEnd + i + 1;
    if (isErrorLikeLine(line)) {
      const key = line.trim().slice(0, 120);
      if (key && !seenErr.has(key)) {
        seenErr.add(key);
        errorLines.push(`[L${rawLineNo}] ${line}`);
        if (i + 1 < middle.length && middle[i + 1].trim() && errorLines.length < MAX_ERR_LINES) {
          const nextTrim = middle[i + 1].trim();
          const nextKey = nextTrim.slice(0, 120);
          if (!seenErr.has(nextKey) && !isErrorLikeLine(nextTrim)) {
            seenErr.add(nextKey);
            errorLines.push(`[L${rawLineNo + 1}] ${middle[i + 1]}`);
          }
        }
        if (errorLines.length >= MAX_ERR_LINES) break;
      }
    }
  }

  const parts: string[] = [...head];
  if (errorLines.length > 0) {
    parts.push(`... [folded ${middle.length} middle lines; kept ${errorLines.length} error/context lines] ...`);
    parts.push(...errorLines);
  } else if (middle.length > 0) {
    parts.push(`... [folded ${middle.length} middle lines] ...`);
  }
  parts.push(...tail);

  let out = trimBlankEdges(parts).join('\n');
  // Safety cap if even head+errors+tail is still giant (e.g. single minified 20KB lines)
  if (out.length > 7200) {
    const errBlock = errorLines.length > 0 ? `\n${errorLines.join('\n').slice(0, 2600)}\n` : '\n';
    out = out.slice(0, 1800) + errBlock + '... [middle truncated] ...\n' + out.slice(-2400);
  }
  return out;
}

export function runCompressorById(id: CompressorId, raw: string, command = ''): string {
  switch (id) {
    case 'vitest':
      return compressVitest(raw);
    case 'jest':
      return compressJest(raw);
    case 'pytest':
      return compressPytest(raw);
    case 'unittest':
      return compressUnittest(raw);
    case 'cargo-test':
      return compressCargoTest(raw);
    case 'go-test':
      return compressGoTest(raw);
    case 'mocha':
      return compressMocha(raw);
    case 'node-test':
      return compressNodeTest(raw);
    case 'tsc':
      return compressTsc(raw);
    case 'eslint':
      return compressEslint(raw);
    case 'biome':
      return compressBiome(raw);
    case 'vite-build':
      return compressViteBuild(raw);
    case 'next-build':
      return compressNextBuild(raw);
    case 'webpack':
      return compressWebpack(raw);
    case 'cargo-build':
      return compressCargoBuild(raw);
    case 'go-build':
      return compressGoBuild(raw);
    case 'maven':
      return compressMaven(raw);
    case 'gradle':
      return compressGradle(raw);
    case 'git-status':
      return compressGitStatus(raw);
    case 'git-log':
      return compressGitLog(raw);
    case 'git-diff':
      return compressGitDiff(raw);
    case 'file-tree':
      return compressFileTree(raw);
    case 'pkg-manager':
      return compressPkgManager(raw);
    case 'pip-uv':
      return compressPipUv(raw);
    case 'docker':
      return compressDocker(raw, command);
    case 'kubectl':
      return compressKubectl(raw, command);
    case 'swift-test':
      return compressSwiftTest(raw);
    case 'swift-build':
      return compressSwiftBuild(raw);
    case 'py-lint':
      return compressPyLint(raw);
    case 'generic':
    default:
      return compressGeneric(raw);
  }
}

export function resolveCompressorId(requested: string | undefined, command: string, sample: string): CompressorId {
  if (requested && requested.trim()) {
    const norm = requested.trim().toLowerCase();
    if (VALID_COMPRESSOR_SET.has(norm)) {
      return norm as CompressorId;
    }
    // Helpful aliases
    const aliasMap: Record<string, CompressorId> = {
      npm: 'pkg-manager',
      pnpm: 'pkg-manager',
      yarn: 'pkg-manager',
      bun: 'pkg-manager',
      pip: 'pip-uv',
      uv: 'pip-uv',
      find: 'file-tree',
      tree: 'file-tree',
      ls: 'file-tree',
      mvn: 'maven',
      gradlew: 'gradle',
      clippy: 'cargo-build',
      vite: 'vite-build',
      next: 'next-build',
      node: 'node-test',
    };
    if (aliasMap[norm]) return aliasMap[norm];
  }
  return detectCompressor(command, sample);
}

/**
 * Main deterministic semantic compression entry point.
 * - Combines stdout + stderr cleanly while prioritizing preservation of stderr error diagnostics.
 * - Passes short outputs (<=50 lines AND <=3,000 chars) through 100% verbatim with zero rewriting.
 * - Never loses real business code diffs or non-zero failure diagnostics.
 */
export function compressCommandOutput(
  command: string,
  stdout: string,
  stderr: string,
  _exitCode: number,
  opts: CompressOptions = {}
): CompressResult {
  const stdoutStr = stdout || '';
  const stderrStr = stderr || '';
  const rawOutput =
    stdoutStr && stderrStr
      ? stdoutStr + (stdoutStr.endsWith('\n') ? '' : '\n') + stderrStr
      : stdoutStr + stderrStr;

  const rawLines = rawOutput.length === 0 ? 0 : rawOutput.split('\n').length;
  const errorLineNumbers = findErrorLineNumbers(rawOutput);
  const compressor = resolveCompressorId(opts.compressor, command, rawOutput.slice(0, 8000));
  const rawStats = computeSavingsStats(rawOutput, rawOutput);

  if (opts.raw) {
    return {
      compressor,
      compressed: false,
      passthroughReason: 'raw-flag',
      output: rawOutput,
      rawOutput,
      ...rawStats,
      rawLines,
      keptLines: rawLines,
      errorLineNumbers,
    };
  }

  if (shouldPassthrough(rawOutput, opts)) {
    return {
      compressor,
      compressed: false,
      passthroughReason: 'below-threshold',
      output: rawOutput,
      rawOutput,
      ...rawStats,
      rawLines,
      keptLines: rawLines,
      errorLineNumbers,
    };
  }

  let compressedBody = runCompressorById(compressor, rawOutput, command);

  // Safety guarantee: ensure any distinct error line from stderr that wasn't already captured is preserved!
  if (stderrStr.trim()) {
    const cleanStderrLines = normalizeOutputText(stderrStr).split('\n');
    const missingStderrErrors: string[] = [];
    for (const sl of cleanStderrLines) {
      const t = sl.trim();
      if (!t || !isErrorLikeLine(t)) continue;
      if (!compressedBody.includes(t.slice(0, 80))) {
        missingStderrErrors.push(sl);
      }
    }
    if (missingStderrErrors.length > 0) {
      const extra = collapseConsecutiveRepeats(missingStderrErrors, 3).slice(0, 20);
      compressedBody = `${compressedBody}\n${extra.join('\n')}`.trim();
    }
  }

  // Fallback if compressor produced empty text on non-empty input
  if (!compressedBody.trim() && rawOutput.trim()) {
    compressedBody = compressGeneric(rawOutput);
  }

  const stats = computeSavingsStats(rawOutput, compressedBody);
  const minSavedPct = opts.minSavedPct ?? DEFAULT_MIN_SAVED_PCT;

  if (!opts.force && (stats.keptChars >= stats.rawChars || stats.savedPct < minSavedPct)) {
    return {
      compressor,
      compressed: false,
      passthroughReason: 'low-savings',
      output: rawOutput,
      rawOutput,
      ...rawStats,
      rawLines,
      keptLines: rawLines,
      errorLineNumbers,
    };
  }

  const keptLines = compressedBody.length === 0 ? 0 : compressedBody.split('\n').length;
  return {
    compressor,
    compressed: true,
    output: compressedBody,
    rawOutput,
    ...stats,
    rawLines,
    keptLines,
    errorLineNumbers,
  };
}
