import {
  collapseConsecutiveRepeats,
  compactStackFrames,
  isErrorLikeLine,
  normalizeOutputText,
  trimBlankEdges,
} from './common.js';

/**
 * Vitest output compressor:
 * - Folds all passing test files/cases and spinner progress lines into a 1-line tally.
 * - 100% preserves FAIL blocks, failing test names, AssertionError/Expected/Received diffs,
 *   source file:line locations, deduplicated stack frames, and final Test Files / Tests summary.
 */
export function compressVitest(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let passedFiles = 0;
  let passedTests = 0;
  let skippedCount = 0;
  const failureBlocks: string[] = [];
  const summaryLines: string[] = [];

  let inFailureSection = false;
  let inFailureDetail = false;
  let seenBlockCount = 0;
  const seenSignatures = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      if (inFailureSection || inFailureDetail) failureBlocks.push('');
      continue;
    }

    // Final summary lines
    if (/^(?:Test Files|Tests|Start at|Duration|Snapshots|Errors)\s+/i.test(trimmed)) {
      inFailureSection = false;
      inFailureDetail = false;
      summaryLines.push(line);
      continue;
    }

    // Vitest banner / progress spinner lines
    if (/^(?:RUN|DEV|RERUN)\s+v\d/i.test(trimmed) || /^[·⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+/.test(trimmed)) {
      continue;
    }

    // Failed tests divider
    if (/^[⎯─=-]{3,}\s*Failed (?:Tests|Suites)\b/i.test(trimmed) || /^FAIL\s+/.test(trimmed)) {
      inFailureSection = true;
      inFailureDetail = true;
      failureBlocks.push(line);
      continue;
    }

    // Passing test file or test case line
    if (/^(?:✓|✔|PASS)\s+/.test(trimmed)) {
      if (/\.(?:test|spec)\.[cm]?[jt]sx?\b/i.test(trimmed) || /\(\d+\s+tests?\)/.test(trimmed)) {
        passedFiles++;
      } else {
        passedTests++;
      }
      inFailureDetail = false;
      continue;
    }
    if (/^(?:↓|○|todo|skipped)\s+/i.test(trimmed)) {
      skippedCount++;
      continue;
    }

    // Failing test marker inside live tree (`❯ ...`, `× ...`, `✕ ...`)
    if (/^(?:×|✕|✗|✖)\s+/.test(trimmed)) {
      inFailureDetail = true;
      failureBlocks.push(line);
      continue;
    }
    if (/^❯\s+/.test(trimmed)) {
      // Keep `❯` only if it's a failing file/stack frame (has :line:col or next lines show failure)
      if (/:\d+:\d+/.test(trimmed) || inFailureSection || inFailureDetail) {
        failureBlocks.push(line);
      }
      continue;
    }

    // Inside failure section: keep assertions, diffs, code frames, error messages
    if (inFailureSection || inFailureDetail) {
      // End divider
      if (/^[⎯─]{6,}$/.test(trimmed)) {
        failureBlocks.push(line);
        seenBlockCount++;
        continue;
      }
      failureBlocks.push(line);
      continue;
    }

    // Stray error lines outside failure section (e.g. unhandled rejection / stderr)
    if (isErrorLikeLine(trimmed)) {
      const sig = trimmed.slice(0, 120);
      if (!seenSignatures.has(sig)) {
        seenSignatures.add(sig);
        failureBlocks.push(line);
      }
    }
  }

  const out: string[] = [];
  if (passedFiles > 0 || passedTests > 0 || skippedCount > 0) {
    const bits: string[] = [];
    if (passedFiles > 0) bits.push(`${passedFiles} passed test files`);
    if (passedTests > 0) bits.push(`${passedTests} passed tests`);
    if (skippedCount > 0) bits.push(`${skippedCount} skipped`);
    out.push(`✓ Folded: ${bits.join(', ')}`);
  }

  const compactedFailures = trimBlankEdges(
    collapseConsecutiveRepeats(compactStackFrames(failureBlocks), 3)
  );
  if (compactedFailures.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compactedFailures);
  }

  if (summaryLines.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...summaryLines);
  } else if (seenBlockCount === 0 && compactedFailures.length === 0) {
    // Fallback keep tail summary if format was unusual
    out.push(...trimBlankEdges(lines.slice(-10)));
  }

  return trimBlankEdges(out).join('\n');
}

/**
 * Jest output compressor:
 * - Folds PASS suites and passing test lines into summary counts.
 * - 100% preserves FAIL suites, `● Suite › test` blocks, Expected/Received diffs, code frames,
 *   source file:line traces, and final Test Suites / Tests / Time summary.
 */
export function compressJest(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let passSuites = 0;
  let passCases = 0;
  let skippedCases = 0;
  const failLines: string[] = [];
  const summaryLines: string[] = [];
  let inFailBlock = false;
  let inConsoleNoise = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^(?:Test Suites:|Tests:|Snapshots:|Time:|Ran all test suites)/i.test(trimmed)) {
      inFailBlock = false;
      inConsoleNoise = false;
      summaryLines.push(line);
      continue;
    }

    if (/^PASS\s+/.test(trimmed)) {
      passSuites++;
      inFailBlock = false;
      inConsoleNoise = false;
      continue;
    }

    if (/^FAIL\s+/.test(trimmed)) {
      inFailBlock = true;
      inConsoleNoise = false;
      failLines.push(line);
      continue;
    }

    if (/^●\s+/.test(trimmed)) {
      inFailBlock = true;
      inConsoleNoise = false;
      failLines.push(line);
      continue;
    }

    // Console logs printed from passing suites (`console.log` banner)
    if (!inFailBlock && /^console\.(?:log|info|debug)\b/.test(trimmed)) {
      inConsoleNoise = true;
      continue;
    }

    if (!inFailBlock) {
      if (/^(?:✓|✔)\s+/.test(trimmed)) {
        passCases++;
        inConsoleNoise = false;
        continue;
      }
      if (/^(?:○|✎)\s+/.test(trimmed)) {
        skippedCases++;
        continue;
      }
      if (inConsoleNoise && !isErrorLikeLine(trimmed)) continue;
      if (isErrorLikeLine(trimmed)) {
        failLines.push(line);
      }
      continue;
    }

    // Inside FAIL block: skip individual passing `✓` sub-items inside a partially failing suite
    if (/^(?:✓|✔)\s+/.test(trimmed)) {
      passCases++;
      continue;
    }
    if (/^(?:○|✎)\s+/.test(trimmed)) {
      skippedCases++;
      continue;
    }

    failLines.push(line);
  }

  const out: string[] = [];
  if (passSuites > 0 || passCases > 0 || skippedCases > 0) {
    const parts: string[] = [];
    if (passSuites > 0) parts.push(`${passSuites} PASS suites`);
    if (passCases > 0) parts.push(`${passCases} passed tests`);
    if (skippedCases > 0) parts.push(`${skippedCases} skipped`);
    out.push(`✓ Folded: ${parts.join(', ')}`);
  }

  const compactedFail = trimBlankEdges(collapseConsecutiveRepeats(compactStackFrames(failLines), 3));
  if (compactedFail.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compactedFail);
  }
  if (summaryLines.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...summaryLines);
  }

  return trimBlankEdges(out).join('\n');
}

/**
 * Pytest output compressor:
 * - Folds PASSED / SKIPPED / XFAIL verbose lines and collection chatter.
 * - 100% preserves FAILURES / ERRORS sections, assertion diffs (`E   assert ...`),
 *   file.py:line locations, short test summary info, and final summary line.
 */
export function compressPytest(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let passed = 0;
  let skipped = 0;
  let xfailed = 0;
  const kept: string[] = [];
  let inImportantSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Section headers (`=== FAILURES ===`, `=== ERRORS ===`, `=== short test summary info ===`, final summary)
    if (/^={3,}\s*(?:FAILURES|ERRORS|short test summary info)\s*={3,}$/i.test(trimmed)) {
      inImportantSection = true;
      kept.push(line);
      continue;
    }
    if (/^={3,}.*\b(?:failed|passed|error|errors|skipped)\b.*\bin\s+[\d.]+s\b.*={3,}$/i.test(trimmed)) {
      inImportantSection = false;
      kept.push(line);
      continue;
    }
    if (/^={3,}\s*(?:test session starts|warnings summary)\s*={3,}$/i.test(trimmed)) {
      inImportantSection = false;
      continue;
    }

    if (inImportantSection) {
      kept.push(line);
      continue;
    }

    // Verbose per-test status lines
    if (/\s+PASSED(?:\s+\[\s*\d+%\])?$/.test(trimmed)) {
      passed++;
      continue;
    }
    if (/\s+SKIPPED(?:\s+\(.*\))?(?:\s+\[\s*\d+%\])?$/.test(trimmed)) {
      skipped++;
      continue;
    }
    if (/\s+XFAIL(?:\s+\[\s*\d+%\])?$/.test(trimmed)) {
      xfailed++;
      continue;
    }
    if (/\s+(?:FAILED|ERROR)(?:\s+\[\s*\d+%\])?$/.test(trimmed) || /^(?:FAILED|ERROR)\s+/.test(trimmed)) {
      kept.push(line);
      continue;
    }

    // Compact dot progress lines (`tests/test_a.py ....... [ 40%]`)
    if (/^\S+\.py\s+[.sSxX]+(?:\s+\[\s*\d+%\])?$/.test(trimmed)) {
      passed += (trimmed.match(/\./g) || []).length;
      skipped += (trimmed.match(/s/g) || []).length;
      continue;
    }

    // Drop boilerplate header lines
    if (
      /^(?:platform\s+|cachedir:|rootdir:|configfile:|plugins:|collecting\s+|collected\s+\d+\s+items)/i.test(
        trimmed
      )
    ) {
      continue;
    }

    if (isErrorLikeLine(trimmed)) {
      kept.push(line);
    }
  }

  const out: string[] = [];
  if (passed > 0 || skipped > 0 || xfailed > 0) {
    const bits: string[] = [];
    if (passed > 0) bits.push(`${passed} PASSED`);
    if (skipped > 0) bits.push(`${skipped} SKIPPED`);
    if (xfailed > 0) bits.push(`${xfailed} XFAIL`);
    out.push(`✓ Folded: ${bits.join(', ')}`);
  }
  const compacted = trimBlankEdges(collapseConsecutiveRepeats(compactStackFrames(kept), 3));
  if (compacted.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compacted);
  }
  return trimBlankEdges(out).join('\n');
}

/**
 * Python `unittest` compressor:
 * - Folds `... ok` / `... skipped` lines.
 * - 100% preserves FAIL / ERROR tracebacks, assertions, `Ran N tests`, and final status.
 */
export function compressUnittest(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let okCount = 0;
  let skippedCount = 0;
  const kept: string[] = [];
  let inFailureBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^={10,}$/.test(trimmed)) {
      inFailureBlock = true;
      kept.push(line);
      continue;
    }
    if (/^-{10,}$/.test(trimmed)) {
      if (inFailureBlock) kept.push(line);
      continue;
    }
    if (/^Ran\s+\d+\s+tests?\s+in\s+/i.test(trimmed) || /^(?:OK|FAILED\s*\()/.test(trimmed)) {
      inFailureBlock = false;
      kept.push(line);
      continue;
    }

    if (inFailureBlock) {
      kept.push(line);
      continue;
    }

    if (/\.\.\.\s+ok$/i.test(trimmed)) {
      okCount++;
      continue;
    }
    if (/\.\.\.\s+skipped\b/i.test(trimmed)) {
      skippedCount++;
      continue;
    }
    if (/\.\.\.\s+(?:FAIL|ERROR)$/i.test(trimmed) || isErrorLikeLine(trimmed)) {
      kept.push(line);
    }
  }

  const out: string[] = [];
  if (okCount > 0 || skippedCount > 0) {
    const bits = [`${okCount} ok`];
    if (skippedCount > 0) bits.push(`${skippedCount} skipped`);
    out.push(`✓ Folded: ${bits.join(', ')}`);
  }
  const compacted = trimBlankEdges(collapseConsecutiveRepeats(compactStackFrames(kept), 3));
  if (compacted.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compacted);
  }
  return trimBlankEdges(out).join('\n');
}

/**
 * Cargo test (`cargo test` / `cargo nextest`) compressor:
 * - Folds `Compiling ...` lines and `test ... ok` / `ignored` lines.
 * - 100% preserves `FAILED` tests, panic locations (`panicked at src/...`), assertion diffs,
 *   `failures:` section, and `test result:` summary lines.
 */
export function compressCargoTest(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let compiledCrates = 0;
  let okTests = 0;
  let ignoredTests = 0;
  const kept: string[] = [];
  let inFailures = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^(?:Compiling|Downloading|Downloaded|Updating|Locking|Fresh|Checking)\s+/.test(trimmed)) {
      if (/^Compiling\s+/.test(trimmed)) compiledCrates++;
      continue;
    }
    if (/^(?:Finished|Running|Doc-tests)\s+/.test(trimmed)) {
      inFailures = false;
      continue;
    }
    if (/^running\s+\d+\s+tests?$/i.test(trimmed)) {
      inFailures = false;
      continue;
    }

    if (/^test result:/i.test(trimmed)) {
      inFailures = false;
      kept.push(line);
      continue;
    }

    if (/^failures:$/i.test(trimmed)) {
      inFailures = true;
      kept.push(line);
      continue;
    }

    if (inFailures) {
      kept.push(line);
      continue;
    }

    if (/^test\s+.+\.\.\.\s+ok$/.test(trimmed)) {
      okTests++;
      continue;
    }
    if (/^test\s+.+\.\.\.\s+ignored\b/.test(trimmed)) {
      ignoredTests++;
      continue;
    }
    if (/^(?:PASS|SKIP)\s+\[\s*[\d.]+s\]/.test(trimmed)) {
      okTests++;
      continue;
    }
    if (/^test\s+.+\.\.\.\s+FAILED$/.test(trimmed) || /^FAIL\s+\[/.test(trimmed) || isErrorLikeLine(trimmed)) {
      kept.push(line);
    }
  }

  const out: string[] = [];
  const foldedBits: string[] = [];
  if (compiledCrates > 0) foldedBits.push(`${compiledCrates} compiled crates`);
  if (okTests > 0) foldedBits.push(`${okTests} ok tests`);
  if (ignoredTests > 0) foldedBits.push(`${ignoredTests} ignored`);
  if (foldedBits.length > 0) {
    out.push(`✓ Folded: ${foldedBits.join(', ')}`);
  }

  const compacted = trimBlankEdges(collapseConsecutiveRepeats(kept, 3));
  if (compacted.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compacted);
  }
  return trimBlankEdges(out).join('\n');
}

/**
 * Go test (`go test ./...` / `go test -v ./...`) compressor:
 * - Tracks per-test `=== RUN` buffers: discards verbose logs of passing tests,
 *   100% preserves all failing test output (`--- FAIL:`, file:line, Error Trace, panic) & package FAIL lines.
 */
export function compressGoTest(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let passTests = 0;
  let okPkgs = 0;
  let skippedTests = 0;
  const kept: string[] = [];

  // Track active test output lines so verbose `t.Log` of passing tests is dropped cleanly
  let currentTestName: string | null = null;
  let currentBuffer: string[] = [];

  const flushFailedOrUnfinished = (): void => {
    if (currentBuffer.length > 0) {
      // Only flush if it actually has a failure/panic/error
      if (currentBuffer.some((l) => /---\s*FAIL:|panic:|fatal error:|FAIL\t/i.test(l))) {
        kept.push(...currentBuffer);
      }
      currentBuffer = [];
      currentTestName = null;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^=== RUN\s+(\S+)/.test(trimmed)) {
      flushFailedOrUnfinished();
      const m = /^=== RUN\s+(\S+)/.exec(trimmed);
      currentTestName = m ? m[1] : null;
      currentBuffer = [line];
      continue;
    }

    if (/^---\s*PASS:\s+/.test(trimmed)) {
      passTests++;
      currentBuffer = [];
      currentTestName = null;
      continue;
    }

    if (/^---\s*SKIP:\s+/.test(trimmed)) {
      skippedTests++;
      currentBuffer = [];
      currentTestName = null;
      continue;
    }

    if (/^---\s*FAIL:\s+/.test(trimmed)) {
      if (currentBuffer.length > 0) {
        kept.push(...currentBuffer);
        currentBuffer = [];
      }
      kept.push(line);
      currentTestName = null;
      continue;
    }

    if (/^ok\s+\S+/.test(trimmed) || /^\?\s+\S+\s+\[no test files\]/.test(trimmed)) {
      flushFailedOrUnfinished();
      okPkgs++;
      continue;
    }

    if (/^(?:PASS|=== PAUSE|=== CONT)\b/.test(trimmed)) {
      continue;
    }

    if (/^FAIL(?:\s|$)/.test(trimmed) || /^#\s+\S+/.test(trimmed) || /^panic:/.test(trimmed)) {
      if (currentBuffer.length > 0) {
        kept.push(...currentBuffer);
        currentBuffer = [];
      }
      kept.push(line);
      continue;
    }

    if (currentTestName !== null) {
      currentBuffer.push(line);
    } else if (trimmed && (isErrorLikeLine(trimmed) || /^\s*\S+\.go:\d+:/.test(line))) {
      kept.push(line);
    }
  }
  flushFailedOrUnfinished();

  const out: string[] = [];
  const bits: string[] = [];
  if (passTests > 0) bits.push(`${passTests} PASS tests`);
  if (okPkgs > 0) bits.push(`${okPkgs} ok packages`);
  if (skippedTests > 0) bits.push(`${skippedTests} skipped`);
  if (bits.length > 0) {
    out.push(`✓ Folded: ${bits.join(', ')}`);
  }
  const compacted = trimBlankEdges(collapseConsecutiveRepeats(kept, 3));
  if (compacted.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compacted);
  }
  return trimBlankEdges(out).join('\n');
}

/**
 * Mocha output compressor:
 * - Folds passing `✔`/`✓` lines and clean describe headers.
 * - 100% preserves failing test counts, numbered failure details (`1) ...`),
 *   AssertionError diffs (`+ expected - actual`), and deduplicated source stack frames.
 */
export function compressMocha(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let passing = 0;
  let pending = 0;
  const kept: string[] = [];
  let inSummaryOrFailures = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^\d+\s+(?:passing|failing|pending)\b/i.test(trimmed)) {
      inSummaryOrFailures = true;
      kept.push(line);
      continue;
    }

    if (inSummaryOrFailures) {
      kept.push(line);
      continue;
    }

    if (/^(?:✔|✓)\s+/.test(trimmed)) {
      passing++;
      continue;
    }
    if (/^-\s+/.test(trimmed)) {
      pending++;
      continue;
    }
    if (/^\d+\)\s+/.test(trimmed) || isErrorLikeLine(trimmed)) {
      kept.push(line);
    }
  }

  const out: string[] = [];
  if (passing > 0 || pending > 0) {
    const bits = [`${passing} passing`];
    if (pending > 0) bits.push(`${pending} pending`);
    out.push(`✓ Folded: ${bits.join(', ')}`);
  }
  const compacted = trimBlankEdges(collapseConsecutiveRepeats(compactStackFrames(kept), 3));
  if (compacted.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compacted);
  }
  return trimBlankEdges(out).join('\n');
}

/**
 * Node built-in test runner (`node --test`) compressor:
 * - Supports both spec reporter (`✔`/`✖`/`ℹ`) and TAP reporter (`ok`/`not ok` + YAML).
 * - Folds passing test lines; 100% preserves failing tests, assertion YAML/diffs, and `ℹ` summary.
 */
export function compressNodeTest(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let passed = 0;
  let skipped = 0;
  const kept: string[] = [];
  let inFailureSection = false;
  let inTapYamlForPass = false;
  let inTapYamlForFail = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Spec summary (`ℹ tests 120`, `ℹ pass 118`, `ℹ fail 2`, ...)
    if (/^ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/i.test(trimmed)) {
      inFailureSection = false;
      kept.push(line);
      continue;
    }

    if (/^ℹ\s+failing tests:/i.test(trimmed)) {
      inFailureSection = true;
      kept.push(line);
      continue;
    }

    // TAP summary lines (`# tests 120`, `# pass 118`, `# fail 2`)
    if (/^#\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+\d/i.test(trimmed)) {
      inTapYamlForPass = false;
      inTapYamlForFail = false;
      kept.push(line);
      continue;
    }

    // TAP YAML block delimiters
    if (trimmed === '---' && (inTapYamlForPass || inTapYamlForFail)) {
      if (inTapYamlForFail) kept.push(line);
      continue;
    }
    if (trimmed === '...' && (inTapYamlForPass || inTapYamlForFail)) {
      if (inTapYamlForFail) kept.push(line);
      inTapYamlForPass = false;
      inTapYamlForFail = false;
      continue;
    }
    if (inTapYamlForPass) continue;
    if (inTapYamlForFail) {
      kept.push(line);
      continue;
    }

    if (inFailureSection) {
      kept.push(line);
      continue;
    }

    // Spec passing / failing lines
    if (/^(?:✔|✓)\s+/.test(trimmed)) {
      passed++;
      continue;
    }
    if (/^(?:✖|✕|✗)\s+/.test(trimmed)) {
      kept.push(line);
      continue;
    }

    // TAP ok / not ok
    if (/^ok\s+\d+\s+-/.test(trimmed)) {
      if (/#\s*SKIP\b/i.test(trimmed)) skipped++;
      else passed++;
      inTapYamlForPass = true;
      continue;
    }
    if (/^not ok\s+\d+\s+-/.test(trimmed)) {
      inTapYamlForFail = true;
      kept.push(line);
      continue;
    }

    if (/^(?:▶|TAP version|1\.\.\d+|#\s*Subtest:)/.test(trimmed)) {
      continue;
    }

    if (isErrorLikeLine(trimmed)) {
      kept.push(line);
    }
  }

  const out: string[] = [];
  if (passed > 0 || skipped > 0) {
    const bits = [`${passed} passing tests`];
    if (skipped > 0) bits.push(`${skipped} skipped`);
    out.push(`✓ Folded: ${bits.join(', ')}`);
  }
  const compacted = trimBlankEdges(collapseConsecutiveRepeats(compactStackFrames(kept), 3));
  if (compacted.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compacted);
  }
  return trimBlankEdges(out).join('\n');
}
