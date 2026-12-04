import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  cleanupSpills,
  collapseCarriageReturns,
  collapseConsecutiveRepeats,
  compressCommandOutput,
  detectCompressor,
  getSpillDir,
  listSpills,
  recallSpill,
  runWithDiet,
  stripAnsi,
  writeSpill,
  type CompressorId,
} from '../src/index.js';

const CLI_DIST = path.resolve(process.cwd(), 'dist', 'cli.js');

interface BenchmarkSample {
  name: string;
  command: string;
  expectedCompressor: CompressorId;
  stdout: string;
  stderr?: string;
  exitCode: number;
  /** Critical substrings that MUST have 100% recall in compressed output */
  mustPreserve: string[];
}

function build28RealisticSamples(): BenchmarkSample[] {
  const samples: BenchmarkSample[] = [];

  // 1. Vitest
  samples.push({
    name: 'vitest',
    command: 'npx vitest run',
    expectedCompressor: 'vitest',
    exitCode: 1,
    stdout: [
      '\x1b[36mRUN  v2.1.9 /workspace/app\x1b[0m',
      '⠋ running...\r⠙ running...\r✓ tests/suite-0.test.ts (12 tests) 14ms',
      ...Array.from({ length: 90 }, (_, i) => ` \x1b[32m✓\x1b[0m tests/unit/mod-${i + 1}.test.ts (${(i % 9) + 3} tests) ${10 + i}ms`),
      ' ❯ tests/billing/invoice.test.ts (4 tests | 1 failed) 41ms',
      '   ✓ creates draft invoice',
      '   × calculates prorated refund',
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
      ' FAIL  tests/billing/invoice.test.ts > InvoiceEngine > calculates prorated refund',
      'AssertionError: expected 1990 to be 2000',
      '- Expected',
      '+ Received',
      '- 2000',
      '+ 1990',
      ' ❯ src/billing/invoice.ts:88:12',
      '    at Proxy.assert (node_modules/vitest/dist/chunks/chai.js:112:9)',
      '    at Proxy.method (node_modules/vitest/dist/chunks/chai.js:199:14)',
      '    at Proxy.run (node_modules/vitest/dist/chunks/runner.js:412:22)',
      ' Test Files  1 failed | 90 passed (91)',
      '      Tests  1 failed | 540 passed (541)',
      '   Duration  2.84s',
    ].join('\n'),
    mustPreserve: [
      'calculates prorated refund',
      'AssertionError: expected 1990 to be 2000',
      'src/billing/invoice.ts:88:12',
      'Test Files  1 failed | 90 passed (91)',
    ],
  });

  // 2. Jest
  samples.push({
    name: 'jest',
    command: 'npx jest --verbose',
    expectedCompressor: 'jest',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 80 }, (_, i) =>
        `PASS src/modules/feature-${i + 1}.spec.ts (${1.1 + (i % 5) * 0.2} s)\n  ✓ handles case A-${i + 1} (3 ms)\n  ✓ handles case B-${i + 1} (2 ms)`
      ),
      'FAIL src/billing/billing.spec.ts',
      '  ● BillingService › charges prorated plan',
      '    expect(received).toBe(expected)',
      '    Expected: 4900',
      '    Received: 5000',
      '      44 |     expect(charge.cents).toBe(4900);',
      '      at Object.<anonymous> (src/billing/billing.spec.ts:44:21)',
      '      at Promise.then.completed (node_modules/jest-circus/build/utils.js:298:28)',
      '      at new Promise (<anonymous>)',
      '      at callAsyncCircusFn (node_modules/jest-circus/build/utils.js:231:10)',
      'Test Suites: 1 failed, 80 passed, 81 total',
      'Tests:       1 failed, 160 passed, 161 total',
      'Time:        6.42 s',
    ].join('\n'),
    mustPreserve: [
      'BillingService › charges prorated plan',
      'Expected: 4900',
      'Received: 5000',
      'src/billing/billing.spec.ts:44:21',
      'Test Suites: 1 failed, 80 passed, 81 total',
    ],
  });

  // 3. Pytest
  samples.push({
    name: 'pytest',
    command: 'pytest -v',
    expectedCompressor: 'pytest',
    exitCode: 1,
    stdout: [
      '============================= test session starts ==============================',
      'platform darwin -- Python 3.12.4, pytest-8.2.0',
      'collected 121 items',
      ...Array.from({ length: 120 }, (_, i) => `tests/test_core.py::test_case_${i + 1} PASSED [ ${Math.min(99, i)}%]`),
      'tests/test_auth.py::test_refresh_token FAILED [100%]',
      '=================================== FAILURES ===================================',
      '______________________________ test_refresh_token ______________________________',
      '    def test_refresh_token():',
      '        resp = client.post("/auth/refresh")',
      '>       assert resp.status_code == 200',
      'E       assert 401 == 200',
      'tests/test_auth.py:73: AssertionError',
      '=========================== short test summary info ============================',
      'FAILED tests/test_auth.py::test_refresh_token - assert 401 == 200',
      '======================== 1 failed, 120 passed in 3.41s =========================',
    ].join('\n'),
    mustPreserve: [
      'test_refresh_token',
      'assert 401 == 200',
      'tests/test_auth.py:73: AssertionError',
      '1 failed, 120 passed',
    ],
  });

  // 4. Python unittest
  samples.push({
    name: 'unittest',
    command: 'python3 -m unittest -v',
    expectedCompressor: 'unittest',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 100 }, (_, i) => `test_operation_${i + 1} (tests.test_ops.TestOps) ... ok`),
      'test_rate_limiter (tests.test_limiter.TestLimiter) ... FAIL',
      '======================================================================',
      'FAIL: test_rate_limiter (tests.test_limiter.TestLimiter)',
      '----------------------------------------------------------------------',
      'Traceback (most recent call last):',
      '  File "src/limiter.py", line 51, in test_rate_limiter',
      '    self.assertEqual(status, 200)',
      'AssertionError: 429 != 200',
      '----------------------------------------------------------------------',
      'Ran 101 tests in 1.124s',
      'FAILED (failures=1)',
    ].join('\n'),
    mustPreserve: [
      'test_rate_limiter',
      'src/limiter.py", line 51',
      'AssertionError: 429 != 200',
      'FAILED (failures=1)',
    ],
  });

  // 5. Cargo test
  samples.push({
    name: 'cargo-test',
    command: 'cargo test',
    expectedCompressor: 'cargo-test',
    exitCode: 101,
    stdout: [
      ...Array.from({ length: 65 }, (_, i) => `   Compiling dep_crate_${i + 1} v0.${i + 1}.0`),
      '    Finished `test` profile [unoptimized + debuginfo] target(s) in 4.21s',
      '     Running unittests src/lib.rs',
      'running 111 tests',
      ...Array.from({ length: 110 }, (_, i) => `test engine::tests::test_rule_${i + 1} ... ok`),
      'test parser::tests::handles_utf8 ... FAILED',
      'failures:',
      '---- parser::tests::handles_utf8 stdout ----',
      "thread 'parser::tests::handles_utf8' panicked at src/parser.rs:142:9:",
      'assertion `left == right` failed',
      '  left: 3',
      ' right: 4',
      'failures:',
      '    parser::tests::handles_utf8',
      'test result: FAILED. 110 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
    ].join('\n'),
    mustPreserve: [
      'parser::tests::handles_utf8',
      'src/parser.rs:142:9',
      'left: 3',
      'right: 4',
      'test result: FAILED. 110 passed; 1 failed',
    ],
  });

  // 6. Go test
  samples.push({
    name: 'go-test',
    command: 'go test -v ./...',
    expectedCompressor: 'go-test',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 90 }, (_, i) =>
        `=== RUN   TestHandler_${i + 1}\n    handler_test.go:${10 + i}: debug payload=ok step=1\n--- PASS: TestHandler_${i + 1} (0.00s)`
      ),
      '=== RUN   TestWebhookVerify',
      '    webhook_test.go:67: expected valid HMAC signature, got mismatch',
      '--- FAIL: TestWebhookVerify (0.01s)',
      'FAIL\tgithub.com/acme/api/webhook\t0.142s',
      ...Array.from({ length: 20 }, (_, i) => `ok  \tgithub.com/acme/api/pkg${i + 1}\t0.0${i + 1}s`),
    ].join('\n'),
    mustPreserve: [
      '--- FAIL: TestWebhookVerify',
      'webhook_test.go:67: expected valid HMAC signature',
      'FAIL\tgithub.com/acme/api/webhook',
    ],
  });

  // 7. Mocha
  samples.push({
    name: 'mocha',
    command: 'npx mocha',
    expectedCompressor: 'mocha',
    exitCode: 1,
    stdout: [
      '  QueueWorker',
      ...Array.from({ length: 110 }, (_, i) => `    ✔ processes job batch #${i + 1} (4ms)`),
      '    1) retries dead-letter jobs',
      '',
      '  110 passing (2s)',
      '  1 failing',
      '',
      '  1) QueueWorker retries dead-letter jobs:',
      '     AssertionError [ERR_ASSERTION]: expected 3 to equal 5',
      '      + expected - actual',
      '      -3',
      '      +5',
      '      at Context.<anonymous> (src/queue.js:94:11)',
      '      at callFn (node_modules/mocha/lib/runnable.js:366:21)',
      '      at Runnable.run (node_modules/mocha/lib/runnable.js:354:5)',
    ].join('\n'),
    mustPreserve: [
      'retries dead-letter jobs',
      'AssertionError [ERR_ASSERTION]: expected 3 to equal 5',
      'src/queue.js:94:11',
      '1 failing',
    ],
  });

  // 8. Node --test (TAP)
  samples.push({
    name: 'node-test',
    command: 'node --test',
    expectedCompressor: 'node-test',
    exitCode: 1,
    stdout: [
      'TAP version 13',
      ...Array.from({ length: 100 }, (_, i) =>
        `ok ${i + 1} - parses token case ${i + 1}\n  ---\n  duration_ms: 0.412\n  ...`
      ),
      'not ok 101 - rejects expired JWT',
      '  ---',
      '  duration_ms: 1.21',
      "  error: 'Expected 401 Unauthorized'",
      '  code: ERR_ASSERTION',
      '  location: src/jwt.mjs:39:5',
      '  ...',
      '1..101',
      '# tests 101',
      '# pass 100',
      '# fail 1',
    ].join('\n'),
    mustPreserve: [
      'not ok 101 - rejects expired JWT',
      'ERR_ASSERTION',
      'src/jwt.mjs:39:5',
      '# fail 1',
    ],
  });

  // 9. TypeScript tsc
  samples.push({
    name: 'tsc',
    command: 'npx tsc --noEmit --listFiles',
    expectedCompressor: 'tsc',
    exitCode: 2,
    stdout: [
      ...Array.from({ length: 150 }, (_, i) => `/workspace/app/src/generated/file_${i + 1}.ts`),
      ...Array.from({ length: 40 }, (_, i) => `/workspace/app/node_modules/@types/pkg-${i}/index.d.ts`),
      "src/api/orders.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      '  42   const total: number = order.totalText;',
      '       ~~~~~',
      "src/api/users.ts(19,3): error TS2345: Argument of type 'null' is not assignable to parameter of type 'User'.",
      '  19   saveUser(null);',
      '                ~~~~',
      'Found 2 errors in 2 files.',
    ].join('\n'),
    mustPreserve: [
      'src/api/orders.ts',
      '42:7',
      'TS2322',
      'src/api/users.ts',
      '19:3',
      'TS2345',
      'Found 2 errors in 2 files.',
    ],
  });

  // 10. ESLint
  samples.push({
    name: 'eslint',
    command: 'npx eslint src/',
    expectedCompressor: 'eslint',
    exitCode: 1,
    stdout: [
      '/workspace/app/src/legacy/helpers.ts',
      ...Array.from({ length: 120 }, (_, i) =>
        `  ${i + 1}:5  warning  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any`
      ),
      '/workspace/app/src/security/csrf.ts',
      '  88:14  error  eval can be harmful  no-eval',
      '  92:7   error  Unsafe regular expression  security/detect-unsafe-regex',
      '',
      '✖ 122 problems (2 errors, 120 warnings)',
    ].join('\n'),
    mustPreserve: [
      '/workspace/app/src/security/csrf.ts',
      '88:14  error  eval can be harmful  no-eval',
      '92:7  error  Unsafe regular expression  security/detect-unsafe-regex',
      '✖ 122 problems (2 errors, 120 warnings)',
    ],
  });

  // 11. Biome
  samples.push({
    name: 'biome',
    command: 'npx biome check .',
    expectedCompressor: 'biome',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 40 }, (_, i) => [
        `src/utils/util-${i}.ts:${10 + i}:3 lint/style/useConst ━━━━━━━━━━━━━━━━━━━━━━━━━━`,
        `  ℹ This variable is only assigned once.`,
        `    ${9 + i} │ function run() {`,
        `    ${10 + i} │   let x = ${i};`,
        `       │   ^^^^^^^`,
        `    ${11 + i} │   return x;`,
        `    ${12 + i} │ }`,
        `  ℹ Safe fix: Use const instead.`,
      ].join('\n')),
      'src/db/pool.ts:61:5 lint/correctness/noInvalidUseBeforeDeclaration ━━━━━━━━━━━━━━━━━',
      '  × Variable `pool` is used before its declaration.',
      '  > 61 │   return pool.query(sql);',
      '       │          ^^^^',
      'Checked 184 files in 31ms. No fixes applied.',
      'Found 1 error.',
    ].join('\n'),
    mustPreserve: [
      'src/db/pool.ts:61:5',
      'Variable `pool` is used before its declaration',
      'Found 1 error.',
    ],
  });

  // 12. Vite build
  samples.push({
    name: 'vite-build',
    command: 'npx vite build',
    expectedCompressor: 'vite-build',
    exitCode: 1,
    stdout: [
      'vite v5.4.0 building for production...',
      ...Array.from({ length: 60 }, (_, i) => `transforming (${(i + 1) * 10}) src/components/Widget${i}.tsx`),
      '✓ 600 modules transformed.',
      ...Array.from({ length: 70 }, (_, i) => `dist/assets/chunk-${i}-ab12cd.js    ${(12.4 + i).toFixed(2)} kB │ gzip: ${(4.1 + i * 0.3).toFixed(2)} kB`),
      'error during build:',
      'RollupError: Could not resolve "./missing-sdk" from "src/pages/Checkout.tsx"',
      'file: /workspace/app/src/pages/Checkout.tsx:112:8',
    ].join('\n'),
    mustPreserve: [
      'error during build:',
      'Could not resolve "./missing-sdk"',
      'src/pages/Checkout.tsx:112:8',
    ],
  });

  // 13. Next.js build
  samples.push({
    name: 'next-build',
    command: 'npx next build',
    expectedCompressor: 'next-build',
    exitCode: 1,
    stdout: [
      '  ▲ Next.js 15.1.0',
      '  Creating an optimized production build ...',
      ...Array.from({ length: 110 }, (_, i) => `├ ○ /docs/section-${i + 1}/overview                 2.41 kB         98.2 kB`),
      'Failed to compile.',
      './app/billing/page.tsx:55:14',
      "Type error: Property 'planId' does not exist on type 'Subscription'.",
    ].join('\n'),
    mustPreserve: [
      'Failed to compile.',
      './app/billing/page.tsx:55:14',
      "Property 'planId' does not exist",
    ],
  });

  // 14. Webpack
  samples.push({
    name: 'webpack',
    command: 'npx webpack --mode production',
    expectedCompressor: 'webpack',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 70 }, (_, i) => `[webpack.Progress] ${i + 1}% building ${i * 3}/300 modules active`),
      ...Array.from({ length: 50 }, (_, i) => `asset chunk.${i}.js 45.2 KiB [emitted] [minimized]`),
      ...Array.from({ length: 40 }, (_, i) => `./src/components/Item${i}.tsx 1.8 KiB [built] [code generated]`),
      'ERROR in ./src/charts/render.ts 77:4-18',
      "Module not found: Error: Can't resolve 'd3-scale' in '/workspace/app/src/charts'",
      'webpack 5.95.0 compiled with 1 error in 4821 ms',
    ].join('\n'),
    mustPreserve: [
      'ERROR in ./src/charts/render.ts 77:4-18',
      "Can't resolve 'd3-scale'",
      'webpack 5.95.0 compiled with 1 error',
    ],
  });

  // 15. Cargo build / clippy
  samples.push({
    name: 'cargo-build',
    command: 'cargo clippy --all-targets',
    expectedCompressor: 'cargo-build',
    exitCode: 101,
    stdout: [
      ...Array.from({ length: 110 }, (_, i) => `   Compiling crate_dep_${i + 1} v1.${i}.0`),
      ...Array.from({ length: 20 }, (_, i) => `warning: unused import: \`std::fmt\`\n --> src/util_${i}.rs:2:5\n  |\n2 | use std::fmt;\n  |     ^^^^^^^^\n`),
      'error[E0382]: borrow of moved value: `payload`',
      '   --> src/worker.rs:103:21',
      '    |',
      '103 |     log_payload(&payload);',
      '    |                 ^^^^^^^^ value borrowed here after move',
      'error: could not compile `worker` (bin "worker") due to 1 previous error',
    ].join('\n'),
    mustPreserve: [
      'error[E0382]: borrow of moved value: `payload`',
      'src/worker.rs:103:21',
      'could not compile `worker`',
    ],
  });

  // 16. Go build
  samples.push({
    name: 'go-build',
    command: 'go build ./...',
    expectedCompressor: 'go-build',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 100 }, (_, i) => `go: downloading github.com/dep/pkg-${i + 1} v1.${i}.0`),
      '# myapp/internal/cache',
      'internal/cache/lru.go:84:12: undefined: maxEntries',
    ].join('\n'),
    mustPreserve: ['# myapp/internal/cache', 'internal/cache/lru.go:84:12: undefined: maxEntries'],
  });

  // 17. Maven
  samples.push({
    name: 'maven',
    command: 'mvn test',
    expectedCompressor: 'maven',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 130 }, (_, i) => `[INFO] Downloading from central: https://repo.maven.apache.org/maven2/org/dep/art-${i}/1.0/art-${i}-1.0.jar`),
      '[INFO] Running com.acme.PaymentServiceTest',
      '[ERROR] Tests run: 42, Failures: 1, Errors: 0, Skipped: 0 -- in com.acme.PaymentServiceTest',
      '[ERROR] com.acme.PaymentServiceTest.testRefund:91 expected:<200> but was:<500> <<< FAILURE!',
      '[INFO] BUILD FAILURE',
      '[INFO] Total time:  12.418 s',
    ].join('\n'),
    mustPreserve: [
      'com.acme.PaymentServiceTest.testRefund:91 expected:<200> but was:<500>',
      'BUILD FAILURE',
    ],
  });

  // 18. Gradle
  samples.push({
    name: 'gradle',
    command: './gradlew build',
    expectedCompressor: 'gradle',
    exitCode: 1,
    stdout: [
      'Starting a Gradle Daemon, 1 busy Daemon could not be reused',
      ...Array.from({ length: 100 }, (_, i) => `> Task :module-${i + 1}:compileKotlin UP-TO-DATE`),
      '> Task :core:compileKotlin FAILED',
      'e: file:///app/core/Auth.kt:33:18 Unresolved reference: verifyToken',
      '* What went wrong:',
      'Execution failed for task \':core:compileKotlin\'.',
      'BUILD FAILED in 8s',
      '101 actionable tasks: 1 executed, 100 up-to-date',
    ].join('\n'),
    mustPreserve: [
      '> Task :core:compileKotlin FAILED',
      'Auth.kt:33:18 Unresolved reference: verifyToken',
      'BUILD FAILED in 8s',
    ],
  });

  // 19. git status
  samples.push({
    name: 'git-status',
    command: 'git status',
    expectedCompressor: 'git-status',
    exitCode: 0,
    stdout: [
      'On branch feat/m4-diet',
      'Your branch is ahead of \'origin/main\' by 2 commits.',
      '  (use "git push" to publish your local commits)',
      '',
      'Unmerged paths:',
      '  (use "git add <file>..." to mark resolution)',
      '\tboth modified:   src/payments/stripe.ts',
      '\tboth modified:   src/payments/webhook.ts',
      '',
      'Changes not staged for commit:',
      '  (use "git add <file>..." to update what will be committed)',
      ...Array.from({ length: 80 }, (_, i) => `\tmodified:   src/components/ui/Widget${i + 1}.tsx`),
      '',
      'Untracked files:',
      '  (use "git add <file>..." to include in what will be committed)',
      ...Array.from({ length: 70 }, (_, i) => `\tdocs/generated/page-${i + 1}.html`),
    ].join('\n'),
    mustPreserve: [
      'On branch feat/m4-diet',
      'src/payments/stripe.ts',
      'src/payments/webhook.ts',
      'src/components/',
      'docs/generated/',
    ],
  });

  // 20. git log
  samples.push({
    name: 'git-log',
    command: 'git log',
    expectedCompressor: 'git-log',
    exitCode: 0,
    stdout: Array.from({ length: 80 }, (_, i) => [
      `commit ${(10000000 + i).toString(16).padStart(40, 'a')}`,
      `Author: Alice Engineer <alice@example.com>`,
      `Date:   Fri Dec 4 10:${String(i % 60).padStart(2, '0')}:00 2026 +0800`,
      '',
      `    feat(core): implement step ${i + 1} for context compression pipeline`,
      `    Detailed body explanation paragraph line 1 for commit ${i + 1} explaining background context.`,
      `    Detailed body explanation paragraph line 2 for commit ${i + 1} with benchmark numbers.`,
      '',
    ].join('\n')).join('\n'),
    mustPreserve: [
      'feat(core): implement step 1 for context compression pipeline',
      'feat(core): implement step 80 for context compression pipeline',
    ],
  });

  // 21. git diff (lockfiles + minified folded, business code 100% verbatim!)
  const businessDiffBlock = [
    'diff --git a/src/auth/session.ts b/src/auth/session.ts',
    'index 1111111..2222222 100644',
    '--- a/src/auth/session.ts',
    '+++ b/src/auth/session.ts',
    '@@ -40,6 +40,9 @@ export function verifySession(token: string): boolean {',
    '   if (!token) return false;',
    '-  return legacyVerify(token);',
    '+  const decoded = strictVerifyJwt(token, { clockToleranceSec: 5 });',
    '+  if (decoded.revoked) return false;',
    '+  return decoded.exp > Date.now() / 1000;',
    ' }',
  ].join('\n');

  samples.push({
    name: 'git-diff',
    command: 'git diff HEAD~1',
    expectedCompressor: 'git-diff',
    exitCode: 0,
    stdout: [
      'diff --git a/package-lock.json b/package-lock.json',
      'index aaaa..bbbb 100644',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      '@@ -1,300 +1,300 @@',
      ...Array.from({ length: 220 }, (_, i) => `+    "pkg-${i}": { "version": "1.2.${i}", "integrity": "sha512-${'x'.repeat(40)}" },`),
      ...Array.from({ length: 120 }, (_, i) => `-    "old-${i}": { "version": "1.0.${i}", "integrity": "sha512-${'y'.repeat(40)}" },`),
      businessDiffBlock,
      'diff --git a/dist/app.min.js b/dist/app.min.js',
      'index cccc..dddd 100644',
      '--- a/dist/app.min.js',
      '+++ b/dist/app.min.js',
      '@@ -1,2 +1,2 @@',
      ...Array.from({ length: 80 }, (_, i) => `+var _min_${i}=function(){return "${'z'.repeat(80)}";};`),
      'diff --git a/Cargo.lock b/Cargo.lock',
      'index eeee..ffff 100644',
      '--- a/Cargo.lock',
      '+++ b/Cargo.lock',
      ...Array.from({ length: 120 }, (_, i) => `+checksum = "${i.toString(16).padStart(64, '0')}"`),
    ].join('\n'),
    mustPreserve: [
      businessDiffBlock,
      'diff --git a/package-lock.json b/package-lock.json',
      '+220/-120 lines folded',
      'diff --git a/dist/app.min.js b/dist/app.min.js',
      'diff --git a/Cargo.lock b/Cargo.lock',
    ],
  });

  // 22. find / file-tree
  samples.push({
    name: 'file-tree',
    command: 'find . -type f',
    expectedCompressor: 'file-tree',
    exitCode: 1,
    stdout: [
      './package.json',
      './tsconfig.json',
      ...Array.from({ length: 180 }, (_, i) => `./node_modules/pkg-${i}/dist/index.js`),
      ...Array.from({ length: 90 }, (_, i) => `./src/components/Card${i + 1}.tsx`),
      'find: ./restricted-vault: Permission denied',
    ].join('\n'),
    mustPreserve: [
      'node_modules/',
      'src/components/',
      'find: ./restricted-vault: Permission denied',
    ],
  });

  // 23. npm install (pkg-manager)
  samples.push({
    name: 'pkg-manager',
    command: 'npm install',
    expectedCompressor: 'pkg-manager',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 110 }, (_, i) => `npm http fetch GET 200 https://registry.npmjs.org/pkg-${i + 1} 42ms (cache miss)`),
      ...Array.from({ length: 25 }, (_, i) => `npm warn deprecated old-lib-${i + 1}@1.0.0: no longer maintained`),
      'npm ERR! code ERESOLVE',
      'npm ERR! ERESOLVE unable to resolve dependency tree',
      'npm ERR! peer react@"^18.0.0" from react-dom@18.3.1',
      'added 412 packages, and audited 413 packages in 6s',
    ].join('\n'),
    mustPreserve: [
      'npm ERR! code ERESOLVE',
      'npm ERR! ERESOLVE unable to resolve dependency tree',
      'added 412 packages',
    ],
  });

  // 24. pip / uv install
  samples.push({
    name: 'pip-uv',
    command: 'pip install -r requirements.txt',
    expectedCompressor: 'pip-uv',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 90 }, (_, i) => `Requirement already satisfied: lib_${i + 1}==2.${i}.0 in /venv/lib/python3.12/site-packages`),
      ...Array.from({ length: 40 }, (_, i) => `Downloading wheel_${i + 1}-1.0-py3-none-any.whl (2.4 MB)\n   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 2.4/2.4 MB 12.1 MB/s`),
      'ERROR: Could not find a version that satisfies the requirement torch-cuda==99.0',
      'ERROR: No matching distribution found for torch-cuda==99.0',
    ].join('\n'),
    mustPreserve: [
      'ERROR: Could not find a version that satisfies the requirement torch-cuda==99.0',
      'ERROR: No matching distribution found for torch-cuda==99.0',
    ],
  });

  // 25. docker build
  samples.push({
    name: 'docker-build',
    command: 'docker build -t acme/api:latest .',
    expectedCompressor: 'docker',
    exitCode: 1,
    stdout: [
      ...Array.from({ length: 40 }, (_, i) => `#${i + 1} CACHED`),
      ...Array.from({ length: 90 }, (_, i) => `#42 ${(i * 0.1).toFixed(3)} Downloading layer blob sha256:${i.toString(16).padStart(48, '0')}`),
      '#43 ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 2',
      'src/server.ts(18,5): error TS2304: Cannot find name \'PORT\'.',
      'failed to solve: executor failed running [/bin/sh -c npm run build]',
    ].join('\n'),
    mustPreserve: [
      'ERROR: process "/bin/sh -c npm run build"',
      "src/server.ts(18,5): error TS2304: Cannot find name 'PORT'.",
      'failed to solve:',
    ],
  });

  // 26. docker logs
  samples.push({
    name: 'docker-logs',
    command: 'docker logs api-server',
    expectedCompressor: 'docker',
    exitCode: 0,
    stdout: [
      '2026-12-04T10:00:00Z INFO Server listening on :8080',
      ...Array.from({ length: 120 }, (_, i) =>
        `2026-12-04T10:01:${String(i % 60).padStart(2, '0')}Z INFO GET /healthz 200 1.2ms`
      ),
      ...Array.from({ length: 60 }, (_, i) =>
        `2026-12-04T10:02:${String(i % 60).padStart(2, '0')}Z INFO Worker heartbeat ok latency=3ms`
      ),
      '2026-12-04T10:03:11Z ERROR DBConnectionTimeout: failed to connect to pg-primary:5432 at src/db.ts:49',
      '2026-12-04T10:03:12Z INFO POST /api/checkout 503 Service Unavailable 3001ms',
      '2026-12-04T10:03:15Z INFO Retry loop waiting 5s',
    ].join('\n'),
    mustPreserve: [
      'DBConnectionTimeout: failed to connect to pg-primary:5432 at src/db.ts:49',
      'POST /api/checkout 503 Service Unavailable',
    ],
  });

  // 27. kubectl logs
  samples.push({
    name: 'kubectl-logs',
    command: 'kubectl logs deploy/worker',
    expectedCompressor: 'kubectl',
    exitCode: 0,
    stdout: [
      '2026-12-04T11:00:00Z INFO Worker pod worker-7f9c started',
      ...Array.from({ length: 130 }, (_, i) =>
        `2026-12-04T11:01:${String(i % 60).padStart(2, '0')}Z INFO GET /readyz 200 kube-probe/1.30`
      ),
      ...Array.from({ length: 70 }, (_, i) =>
        `2026-12-04T11:02:${String(i % 60).padStart(2, '0')}Z INFO Polling queue shard=default batch=0 2ms`
      ),
      '2026-12-04T11:03:05Z FATAL java.lang.OutOfMemoryError: Java heap space at WorkerPool.java:218',
    ].join('\n'),
    mustPreserve: [
      'FATAL java.lang.OutOfMemoryError: Java heap space at WorkerPool.java:218',
    ],
  });

  // 28. kubectl describe
  samples.push({
    name: 'kubectl-describe',
    command: 'kubectl describe pod/api-7f9c',
    expectedCompressor: 'kubectl',
    exitCode: 0,
    stdout: [
      'Name:             api-7f9c',
      'Namespace:        production',
      'Status:           Running',
      'Annotations:      checksum/config: abcdef123456',
      ...Array.from({ length: 50 }, (_, i) => `                  annotation.example.io/key-${i}: ${'v'.repeat(70)}`),
      '                  kubectl.kubernetes.io/last-applied-configuration: {"apiVersion":"v1","data":"' + 'x'.repeat(1200) + '"}',
      'Containers:',
      '  api:',
      '    Image:          acme/api:v2.4.1',
      '    State:          Waiting',
      '      Reason:       CrashLoopBackOff',
      '    Last State:     Terminated',
      '      Reason:       OOMKilled',
      '      Exit Code:    137',
      '    Ready:          False',
      '    Restart Count:  9',
      '    Environment:',
      ...Array.from({ length: 70 }, (_, i) => `      ENV_VAR_${i}: value_${i}_${'a'.repeat(30)}`),
      '    Mounts:',
      ...Array.from({ length: 30 }, (_, i) => `      /var/run/secret-${i} from vol-${i} (ro)`),
      'Events:',
      '  Type     Reason     Age                From     Message',
      '  ----     ------     ----               ----     -------',
      ...Array.from({ length: 20 }, (_, i) => `  Normal   Pulled     ${i + 1}m   kubelet  Container image already present on machine`),
      '  Warning  BackOff    1m (x9 over 10m)   kubelet  Back-off restarting failed container api in pod api-7f9c',
    ].join('\n'),
    mustPreserve: [
      'Name:             api-7f9c',
      'Reason:       CrashLoopBackOff',
      'Reason:       OOMKilled',
      'Exit Code:    137',
      'Back-off restarting failed container api',
    ],
  });

  return samples;
}

describe('M4 — 20+ Deterministic Reversible Semantic Compressors + Shadow Spill + run & recall', () => {
  it('1. 28-command realistic benchmark: avg compression >= 75%, 100% error/file:line recall, and exact git diff business code preservation', () => {
    const samples = build28RealisticSamples();
    expect(samples.length).toBeGreaterThanOrEqual(20);

    let totalSavedPct = 0;
    let totalRawTokens = 0;
    let totalKeptTokens = 0;
    const perSampleStats: Array<{ name: string; savedPct: number; rawTokens: number; keptTokens: number }> = [];

    for (const sample of samples) {
      expect(detectCompressor(sample.command, sample.stdout)).toBe(sample.expectedCompressor);

      const res = compressCommandOutput(
        sample.command,
        sample.stdout,
        sample.stderr || '',
        sample.exitCode
      );
      expect(res.compressor, `compressor mismatch for ${sample.name}`).toBe(sample.expectedCompressor);
      expect(res.compressed, `expected compression for ${sample.name}`).toBe(true);
      expect(res.savedPct, `expected >= 40% saved on ${sample.name}, got ${res.savedPct}%`).toBeGreaterThanOrEqual(40);

      for (const critical of sample.mustPreserve) {
        expect(
          res.output,
          `MISSING critical line in ${sample.name}: "${critical}"`
        ).toContain(critical);
      }

      totalSavedPct += res.savedPct;
      totalRawTokens += res.rawTokens;
      totalKeptTokens += res.keptTokens;
      perSampleStats.push({
        name: sample.name,
        savedPct: res.savedPct,
        rawTokens: res.rawTokens,
        keptTokens: res.keptTokens,
      });
    }

    const avgSavedPct = totalSavedPct / samples.length;
    const weightedSavedPct = ((totalRawTokens - totalKeptTokens) / totalRawTokens) * 100;
    expect(avgSavedPct).toBeGreaterThanOrEqual(75);
    expect(weightedSavedPct).toBeGreaterThanOrEqual(75);
    expect(perSampleStats).toHaveLength(28);
  });

  it('2. protects purity: pure business git diff & short outputs pass through 100% verbatim; ANSI/\\r/repeats fold cleanly', () => {
    // Pure business code git diff with NO lockfiles/generated files -> NEVER truncated!
    const pureBusinessDiff = [
      'diff --git a/src/billing/calc.ts b/src/billing/calc.ts',
      'index 111..222 100644',
      '--- a/src/billing/calc.ts',
      '+++ b/src/billing/calc.ts',
      '@@ -1,60 +1,65 @@',
      ...Array.from({ length: 80 }, (_, i) => `+  const step${i} = computeLineItem(${i}, currency, taxRate); // important business logic`),
    ].join('\n');

    const diffRes = compressCommandOutput('git diff HEAD~1', pureBusinessDiff, '', 0);
    expect(diffRes.compressor).toBe('git-diff');
    expect(diffRes.compressed).toBe(false);
    expect(diffRes.output).toBe(pureBusinessDiff);

    // Short output (<= 50 lines AND <= 3000 chars) -> 100% verbatim passthrough!
    const shortOut = Array.from({ length: 20 }, (_, i) => `✓ test #${i + 1} passed`).join('\n');
    const shortRes = compressCommandOutput('npx vitest run', shortOut, '', 0);
    expect(shortRes.compressed).toBe(false);
    expect(shortRes.passthroughReason).toBe('below-threshold');
    expect(shortRes.output).toBe(shortOut);

    // Common utilities: ANSI strip, \r progress fold, consecutive repeats
    expect(stripAnsi('\x1b[31mERROR\x1b[0m \x1b[1;32mOK\x1b[0m')).toBe('ERROR OK');
    expect(collapseCarriageReturns('⠋ 10%\r⠙ 50%\r✓ Done\nnext line')).toBe('✓ Done\nnext line');
    expect(
      collapseConsecutiveRepeats(['start', 'heartbeat', 'heartbeat', 'heartbeat', 'heartbeat', 'end'])
    ).toEqual(['start', 'heartbeat (×4 repeated)', 'end']);
  });

  it('3. Shadow Spill enforces 24h TTL expiry, hard ring-cap eviction (4KB test cap), and lossless recall by ID, latest, grep+context, lines, head/tail, and legacy path', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m4-spill-'));
    try {
      const now = Date.now();

      // (a) Write an expired spill and backdate mtime > 24h ago
      const oldRec = writeSpill(
        tmpHome,
        {
          cmd: 'pytest old',
          compressor: 'pytest',
          exitCode: 1,
          rawTokens: 5000,
          keptTokens: 200,
          content: 'line 1\nline 2 old expired\n',
        },
        { maxTotalBytes: 1024 * 1024, ttlMs: 60_000 }
      );
      const expiredTimeSec = (now - 120_000) / 1000;
      fs.utimesSync(oldRec.filePath, expiredTimeSec, expiredTimeSec);

      // Next write triggers TTL cleanup -> expired file deleted!
      const freshRec = writeSpill(
        tmpHome,
        {
          cmd: 'npx vitest run',
          compressor: 'vitest',
          exitCode: 0,
          rawTokens: 8000,
          keptTokens: 250,
          content: Array.from({ length: 120 }, (_, i) =>
            i === 49 ? 'TARGET_NEEDLE: payment failed at order #991' : `normal log row ${i + 1}`
          ).join('\n'),
        },
        { maxTotalBytes: 1024 * 1024, ttlMs: 60_000, nowMs: now }
      );
      expect(freshRec.cleanup.deletedExpired).toBe(1);
      expect(fs.existsSync(oldRec.filePath)).toBe(false);
      expect(fs.existsSync(freshRec.filePath)).toBe(true);
      expect(freshRec.id).toMatch(/^[a-f0-9]{8}$/);

      // Recall by short ID + --grep + --context
      const grepRes = recallSpill(freshRec.id, {
        homeDir: tmpHome,
        grep: 'TARGET_NEEDLE',
        context: 1,
      });
      expect(grepRes.found).toBe(true);
      expect(grepRes.matchedCount).toBe(1);
      expect(grepRes.metadata?.compressor).toBe('vitest');
      expect(grepRes.content).toContain('49- normal log row 49');
      expect(grepRes.content).toContain('50: TARGET_NEEDLE: payment failed at order #991');
      expect(grepRes.content).toContain('51- normal log row 51');

      // Recall by `latest` + --lines 10-15
      const linesRes = recallSpill('latest', { homeDir: tmpHome, lines: '10-15' });
      expect(linesRes.found).toBe(true);
      expect(linesRes.returnedLines).toBe(6);
      expect(linesRes.content).toContain('10: normal log row 10');
      expect(linesRes.content).toContain('15: normal log row 15');

      // Recall with --head & --tail
      const htRes = recallSpill(freshRec.id, { homeDir: tmpHome, head: 2, tail: 2 });
      expect(htRes.content).toContain('1: normal log row 1');
      expect(htRes.content).toContain('...');
      expect(htRes.content).toContain('120: normal log row 120');

      // Backwards-compatible recall via direct legacy file path (no spill header)
      const legacyPath = path.join(tmpHome, 'legacy-cmd.log');
      fs.writeFileSync(legacyPath, 'alpha\nbeta ERROR_LEGACY_99\ngamma\n', 'utf8');
      const legacyRes = recallSpill(legacyPath, { homeDir: tmpHome, grep: 'ERROR_LEGACY_99' });
      expect(legacyRes.found).toBe(true);
      expect(legacyRes.content).toContain('2: beta ERROR_LEGACY_99');

      // (b) Circular ring cap test: 4 KB maxTotalBytes, write 8 x ~1.1 KB files with ascending mtimes
      const ringHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m4-ring-'));
      try {
        const capBytes = 4096;
        const writtenIds: string[] = [];
        const baseSec = Math.floor(Date.now() / 1000) - 100;

        for (let i = 0; i < 8; i++) {
          const rec = writeSpill(
            ringHome,
            {
              cmd: `cmd-${i}`,
              compressor: 'generic',
              exitCode: 0,
              rawTokens: 300,
              keptTokens: 50,
              content: `spill #${i}\n` + 'x'.repeat(1000) + '\n',
            },
            { maxTotalBytes: capBytes, ttlMs: 86_400_000 }
          );
          const t = baseSec + i * 2;
          fs.utimesSync(rec.filePath, t, t);
          writtenIds.push(rec.id);
        }

        const finalCleanup = cleanupSpills(ringHome, { maxTotalBytes: capBytes, ttlMs: 86_400_000 });
        expect(finalCleanup.totalBytes).toBeLessThanOrEqual(capBytes);

        const spillFiles = fs.readdirSync(getSpillDir(ringHome)).filter((f) => f.endsWith('.log'));
        const actualBytes = spillFiles.reduce(
          (sum, f) => sum + fs.statSync(path.join(getSpillDir(ringHome), f)).size,
          0
        );
        expect(actualBytes).toBeLessThanOrEqual(capBytes);
        // Oldest spills evicted; newest spill preserved!
        expect(fs.existsSync(path.join(getSpillDir(ringHome), `${writtenIds[0]}.log`))).toBe(false);
        expect(fs.existsSync(path.join(getSpillDir(ringHome), `${writtenIds[7]}.log`))).toBe(true);
        expect(listSpills(ringHome)[0].id).toBe(writtenIds[7]);
      } finally {
        fs.rmSync(ringHome, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('4. runWithDiet & CLI E2E (`tokenfat run` -> `tokenfat recall` -> `tokenfat gain --json`) preserve non-zero exit codes, compress output, recall slices, and book live savings in isolated HOME', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m4-cli-e2e-'));
    try {
      const env = { ...process.env, HOME: tmpHome, NO_COLOR: '1' };

      // (a) Direct unit check of runWithDiet: short output passes through with zero spill/ledger writes
      const shortRun = runWithDiet('echo hello-short', {
        argv: [process.execPath, '-e', 'console.log("hello-short"); process.exit(7);'],
        homeDir: tmpHome,
      });
      expect(shortRun.exitCode).toBe(7);
      expect(shortRun.compressed).toBe(false);
      expect(shortRun.stdout.trim()).toBe('hello-short');
      expect(listSpills(tmpHome)).toHaveLength(0);

      // (b) CLI E2E: `dist/cli.js run -- node -e "..."` with long output + stderr error + exit code 3
      const script = [
        'for (let i = 1; i <= 260; i++) {',
        '  if (i === 120) console.log("BEFORE_CRITICAL_CONTEXT line 120");',
        '  else if (i === 121) console.log("ERROR CRITICAL_BUG_LINE: invoice total mismatch at src/billing.ts:91");',
        '  else if (i === 122) console.log("AFTER_CRITICAL_CONTEXT line 122");',
        '  else console.log("verbose noise row #" + i + " " + "z".repeat(45));',
        '}',
        'console.error("FATAL stderr diagnostic: connection pool exhausted");',
        'process.exit(3);',
      ].join(' ');

      const runRes = spawnSync(process.execPath, [CLI_DIST, 'run', '--', process.execPath, '-e', script], {
        encoding: 'utf8',
        env,
      });

      // Exact non-zero exit code 3 preserved!
      expect(runRes.status).toBe(3);
      // Critical stdout error + stderr diagnostic preserved!
      expect(runRes.stdout).toContain('CRITICAL_BUG_LINE');
      expect(runRes.stdout).toContain('FATAL stderr diagnostic: connection pool exhausted');
      // Ultra-compact 1-line recall handle present!
      const handleMatch = /\[tokenfat: ([\d,]+)t → ([\d,]+)t \(-(\d+)%\) · (\S+) \| recall: tokenfat recall ([a-f0-9]{8}) --grep <pat> --lines 1-80\]/.exec(
        runRes.stdout
      );
      expect(handleMatch).not.toBeNull();
      const spillId = handleMatch![5];
      const savedPct = Number(handleMatch![3]);
      expect(savedPct).toBeGreaterThanOrEqual(70);

      // (c) CLI E2E: `dist/cli.js recall --list --json`
      const listRes = spawnSync(process.execPath, [CLI_DIST, 'recall', '--list', '--json'], {
        encoding: 'utf8',
        env,
      });
      expect(listRes.status).toBe(0);
      const listJson = JSON.parse(listRes.stdout);
      expect(listJson.count).toBe(1);
      expect(listJson.spills[0].id).toBe(spillId);
      expect(listJson.spills[0].exitCode).toBe(3);

      // (d) CLI E2E: `dist/cli.js recall <id> --grep CRITICAL_BUG_LINE -C 1`
      const recallGrep = spawnSync(
        process.execPath,
        [CLI_DIST, 'recall', spillId, '--grep', 'CRITICAL_BUG_LINE', '-C', '1'],
        { encoding: 'utf8', env }
      );
      expect(recallGrep.status).toBe(0);
      expect(recallGrep.stdout).toContain('120- BEFORE_CRITICAL_CONTEXT line 120');
      expect(recallGrep.stdout).toContain('121: ERROR CRITICAL_BUG_LINE');
      expect(recallGrep.stdout).toContain('122- AFTER_CRITICAL_CONTEXT line 122');

      // (e) CLI E2E: `dist/cli.js recall <id> --lines 10-15`
      const recallLines = spawnSync(
        process.execPath,
        [CLI_DIST, 'recall', spillId, '--lines', '10-15'],
        { encoding: 'utf8', env }
      );
      expect(recallLines.status).toBe(0);
      expect(recallLines.stdout).toContain('10: verbose noise row #10');
      expect(recallLines.stdout).toContain('15: verbose noise row #15');
      expect(recallLines.stdout).not.toContain('16: verbose noise row #16');

      // (f) CLI E2E: `dist/cli.js run --raw -- node -e "..."` bypasses compression completely
      const rawRes = spawnSync(
        process.execPath,
        [CLI_DIST, 'run', '--raw', '--', process.execPath, '-e', 'for (let i=1;i<=120;i++) console.log("raw-" + i + " " + "a".repeat(40));'],
        { encoding: 'utf8', env }
      );
      expect(rawRes.status).toBe(0);
      expect(rawRes.stdout).toContain('raw-60');
      expect(rawRes.stdout).not.toContain('[tokenfat:');

      // (g) CLI E2E: `dist/cli.js gain --json` immediately verifies booked token savings + spillId!
      const gainRes = spawnSync(process.execPath, [CLI_DIST, 'gain', '--json'], {
        encoding: 'utf8',
        env,
      });
      expect(gainRes.status).toBe(0);
      const gainJson = JSON.parse(gainRes.stdout);
      expect(gainJson.savingEventsCount).toBe(1);
      expect(gainJson.directSavedTokens).toBeGreaterThan(2000);
      expect(gainJson.topEvents[0].spillId).toBe(spillId);
      expect(gainJson.topEvents[0].kind).toBe('command-compress');

      // (h) Bilingual `--help` documents `run` and `recall`
      const helpEn = spawnSync(process.execPath, [CLI_DIST, '--help'], { encoding: 'utf8', env });
      expect(helpEn.status).toBe(0);
      expect(helpEn.stdout).toContain('run [--compressor');
      expect(helpEn.stdout).toContain('recall <id>');

      const helpZh = spawnSync(process.execPath, [CLI_DIST, '--help', '--zh'], { encoding: 'utf8', env });
      expect(helpZh.status).toBe(0);
      expect(helpZh.stdout).toContain('Shadow Spill');
      expect(helpZh.stdout).toContain('recall --list');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
