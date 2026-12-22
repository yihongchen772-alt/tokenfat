import {
  collapseConsecutiveRepeats,
  isErrorLikeLine,
  isWarningLikeLine,
  normalizeOutputText,
  trimBlankEdges,
} from './common.js';

/**
 * Swift `swift test` (XCTest + swift-testing) compressor:
 * - Folds `[n/m] Compiling/Linking/Emitting...` build progress and every passing test line.
 * - 100% keeps compiler errors/warnings with their source location, failing test cases,
 *   XCTAssert/#expect failure messages, and the final `Executed N tests...` / `Test run with ...` summary.
 */
export function compressSwiftTest(raw: string): string {
  const lines = normalizeOutputText(raw).split('\n');
  let progress = 0;
  let passed = 0;
  const kept: string[] = [];

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^\[\d+\/\d+\]\s/.test(t) || /^(?:Building for|Build complete!|Fetching|Computing version|Resolving|Compiling|Planning build)/.test(t)) {
      progress++;
      continue;
    }
    // XCTest passing lines & suite starts
    if (/^Test Case '.*' passed\b/.test(t) || /^Test Case '.*' started\b/.test(t) || /^Test Suite '.*' started\b/.test(t)) {
      if (/passed/.test(t)) passed++;
      continue;
    }
    if (/^Test Suite '.*' passed\b/.test(t)) continue;
    // swift-testing passing lines (◇ started / ✔ passed)
    if (/^[◇✔]\s+(?:Test|Suite)\b/.test(t) && !/\bfailed\b/.test(t)) {
      if (t.startsWith('✔') && /\bTest\b/.test(t)) passed++;
      continue;
    }
    kept.push(line);
  }

  const out: string[] = [];
  if (progress > 0) out.push(`swift folded: ${progress} build progress lines`);
  if (passed > 0) out.push(`swift folded: ${passed} passing test lines`);
  out.push(...collapseConsecutiveRepeats(kept, 3));
  return trimBlankEdges(out).join('\n');
}

/**
 * `swift build` / `xcodebuild` compressor:
 * - Folds build-progress noise (`[n/m] Compiling`, `CompileSwift`, `Ld`, `ProcessInfoPlistFile`,
 *   `cd ...`/`export ...` command echo blocks, long `builtin-*` and compiler invocation lines).
 * - 100% keeps `error:` / `warning:` diagnostics (deduplicated), their code-context lines,
 *   `** BUILD/TEST SUCCEEDED|FAILED **` banners, and failing test lines.
 */
export function compressSwiftBuild(raw: string): string {
  const lines = normalizeOutputText(raw).split('\n');
  let progress = 0;
  const seenWarnings = new Set<string>();
  const kept: string[] = [];
  let keepContext = 0;

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const isDiag = /(?:^|\s)(?:error|warning|note):\s/.test(t) || isErrorLikeLine(t);
    if (isDiag) {
      if (/warning:/.test(t)) {
        const key = t.replace(/^\S+:\d+:\d+:\s*/, '');
        if (seenWarnings.has(key)) continue;
        seenWarnings.add(key);
      }
      kept.push(line);
      keepContext = 3; // source line + caret marker that follow a diagnostic
      continue;
    }
    if (keepContext > 0 && !/^\[\d+\/\d+\]/.test(t)) {
      keepContext--;
      kept.push(line);
      continue;
    }
    keepContext = 0;
    if (/^\*\*\s.*\s\*\*$/.test(t) || /^(?:Build complete!|Test Suite '.*' failed|Test Case '.*' failed|Executed \d+ tests?)/.test(t)) {
      kept.push(line);
      continue;
    }
    if (isWarningLikeLine(t) && !seenWarnings.has(t)) {
      seenWarnings.add(t);
      kept.push(line);
      continue;
    }
    progress++;
  }

  const out: string[] = [];
  if (progress > 0) out.push(`swift/xcodebuild folded: ${progress} build progress & command echo lines`);
  out.push(...collapseConsecutiveRepeats(kept, 3));
  return trimBlankEdges(out).join('\n');
}

/**
 * `ruff check` / `mypy` compressor:
 * - Keeps every diagnostic for the first 40 findings verbatim, then folds the rest into a
 *   per-rule/per-code tally so huge legacy backlogs don't flood the context.
 * - Drops ruff's code-frame preview blocks (`|`, `^^^`) and help/fix hints beyond the first ones,
 *   and always keeps the final `Found N errors` / `Success:` summary lines.
 */
export function compressPyLint(raw: string): string {
  const lines = normalizeOutputText(raw).split('\n');
  const DIAG_RE = /^(\S+?):(\d+):(?:(\d+):)?\s*(?:(error|warning|note):\s*)?(.*)$/;
  const MAX_VERBATIM = 40;
  const tally = new Map<string, number>();
  const kept: string[] = [];
  const summary: string[] = [];
  let diags = 0;
  let foldedCount = 0;
  let framesFolded = 0;

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^(?:Found \d+ (?:error|errors)|Success:|All checks passed|\[\*\] \d+ fixable|No fixes available|\d+ files? (?:checked|left unchanged))/i.test(t)) {
      summary.push(line);
      continue;
    }
    if (/^\s*(?:\d+\s*)?\|/.test(line) || /^\s*\^+/.test(t) || /^-->\s/.test(t) || /^=\s*help:/.test(t)) {
      framesFolded++;
      continue;
    }
    const m = DIAG_RE.exec(t);
    if (m) {
      if (m[4] === 'note' && diags >= MAX_VERBATIM) continue;
      // Syntax/parse errors break the whole module: never fold them into the tally
      const isFatal = /\bE9\d\d\b|SyntaxError|invalid-syntax|syntax error|\[syntax\]/i.test(m[5]);
      if (diags < MAX_VERBATIM || isFatal) {
        if (!isFatal) diags++;
        else if (diags < MAX_VERBATIM) diags++;
        kept.push(line);
      } else {
        diags++;
        foldedCount++;
        const code = /\[([\w-]+)\]\s*$/.exec(m[5])?.[1] ?? /^([A-Z]+\d+)\b/.exec(m[5])?.[1] ?? 'other';
        tally.set(code, (tally.get(code) ?? 0) + 1);
      }
      continue;
    }
    if (diags <= MAX_VERBATIM) kept.push(line);
  }

  const out: string[] = [...kept];
  if (tally.size > 0) {
    const parts = [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`);
    out.push(`py-lint folded: ${foldedCount} more findings by code: ${parts.join(', ')}`);
  }
  if (framesFolded > 0) out.push(`py-lint folded: ${framesFolded} code-frame lines`);
  out.push(...summary);
  return trimBlankEdges(out).join('\n');
}
