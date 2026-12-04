import {
  collapseConsecutiveRepeats,
  isErrorLikeLine,
  isWarningLikeLine,
  normalizeOutputText,
  trimBlankEdges,
} from './common.js';

/**
 * TypeScript (`tsc` / `npm run typecheck`) compressor:
 * - Aggregates diagnostics by error code & file, deduplicating identical repeated diagnostics
 *   and stripping verbose `--listFiles` / compilation progress chatter.
 * - 100% preserves every distinct file:line error code + message and final `Found N errors` summary.
 */
export function compressTsc(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  interface TscDiag {
    file: string;
    loc: string;
    code: string;
    message: string;
    detailLines: string[];
  }

  const diags: TscDiag[] = [];
  const codeCounts = new Map<string, number>();
  const seenExact = new Set<string>();
  const summaryLines: string[] = [];
  const otherErrors: string[] = [];
  let skippedNoise = 0;

  // Match both `src/a.ts(12,5): error TS2322: ...` and `src/a.ts:12:5 - error TS2322: ...`
  const TSC_ERR_RE =
    /^(.+?)(?:\((\d+,\d+)\)|:(\d+:\d+))\s*[-:]\s*(error|warning)\s+(TS\d+):\s*(.*)$/i;

  let currentDiag: TscDiag | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      currentDiag = null;
      continue;
    }

    if (/^Found\s+\d+\s+errors?\b/i.test(trimmed) || /^Errors\s+Files$/i.test(trimmed)) {
      currentDiag = null;
      summaryLines.push(line);
      continue;
    }

    const m = TSC_ERR_RE.exec(line);
    if (m) {
      const file = m[1].trim();
      const loc = (m[2] || m[3] || '').replace(',', ':');
      const code = m[5].toUpperCase();
      const message = m[6].trim();
      const exactKey = `${file}:${loc}:${code}:${message}`;
      codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);

      if (!seenExact.has(exactKey)) {
        seenExact.add(exactKey);
        currentDiag = { file, loc, code, message, detailLines: [] };
        diags.push(currentDiag);
      } else {
        currentDiag = null;
      }
      continue;
    }

    // Indented continuation detail of current TS diagnostic (keep up to 2 concise detail lines)
    if (currentDiag && /^\s{2,}/.test(line) && !/^\s*\d+\s+/.test(line) && !/^\s*~+/.test(line)) {
      if (currentDiag.detailLines.length < 2) {
        currentDiag.detailLines.push(trimmed);
      }
      continue;
    }

    // Pretty-printed source frame lines (`12   const x: number = "a";`, `     ~~~~`) — skip to save tokens while file:line & message remain intact
    if (currentDiag && (/^\s*\d+\s+/.test(line) || /^\s*[~^]+/.test(line))) {
      skippedNoise++;
      continue;
    }

    // Skip verbose `--listFiles` paths, `> tsc`, `TSFILE:`, `Version X.Y`
    if (
      /^(?:>|Version\s+\d|TSFILE:|message TS\d+:|\S+\.(?:ts|tsx|d\.ts|js|json)$)/i.test(trimmed) ||
      /node_modules\//.test(trimmed)
    ) {
      skippedNoise++;
      continue;
    }

    if (isErrorLikeLine(trimmed)) {
      otherErrors.push(line);
    } else {
      skippedNoise++;
    }
  }

  const out: string[] = [];
  if (codeCounts.size > 0) {
    const codeSummary = [...codeCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([code, cnt]) => `${code} ×${cnt}`)
      .join(', ');
    out.push(`tsc diagnostics (${diags.length} unique, ${skippedNoise} verbose lines folded): ${codeSummary}`);

    // Group by file for ultra-clean compact output without losing ANY file:line or message
    const byFile = new Map<string, TscDiag[]>();
    for (const d of diags) {
      const arr = byFile.get(d.file) ?? [];
      arr.push(d);
      byFile.set(d.file, arr);
    }
    for (const [file, list] of byFile) {
      out.push(`${file} (${list.length}):`);
      for (const d of list) {
        out.push(`  L${d.loc} ${d.code}: ${d.message}`);
        for (const det of d.detailLines) {
          out.push(`    ${det}`);
        }
      }
    }
  }

  if (otherErrors.length > 0) {
    out.push(...collapseConsecutiveRepeats(otherErrors, 3));
  }
  if (summaryLines.length > 0) {
    out.push(...summaryLines);
  }
  if (out.length === 0) {
    out.push(`✓ tsc completed (${skippedNoise} lines folded, 0 errors)`);
  }

  return trimBlankEdges(out).join('\n');
}

/**
 * ESLint compressor:
 * - 100% preserves all `error` lines (file + line:col + message + rule) and final `✖ N problems` summary.
 * - Aggregates repetitive identical warnings per file/rule when flooded.
 */
export function compressEslint(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const out: string[] = [];
  let currentFile = '';
  let fileErrors: string[] = [];
  const fileWarnByRule = new Map<string, { sampleMsg: string; locs: string[] }>();
  const summaryLines: string[] = [];
  let skippedNoise = 0;

  const flushFile = (): void => {
    if (!currentFile) return;
    if (fileErrors.length > 0 || fileWarnByRule.size > 0) {
      out.push(currentFile);
      for (const e of fileErrors) out.push(`  ${e}`);
      for (const [rule, info] of fileWarnByRule) {
        if (info.locs.length <= 3) {
          for (const loc of info.locs) {
            out.push(`  ${loc}  warning  ${info.sampleMsg}  ${rule}`);
          }
        } else {
          out.push(
            `  warning (×${info.locs.length}) ${rule}: ${info.sampleMsg} [lines: ${info.locs.slice(0, 5).join(', ')}${info.locs.length > 5 ? ', …' : ''}]`
          );
        }
      }
    }
    fileErrors = [];
    fileWarnByRule.clear();
  };

  const ISSUE_RE = /^\s*(\d+:\d+)\s+(error|warning)\s+(.*?)\s{2,}(\S+)\s*$/i;
  const FILE_HEADER_RE = /^(?:\/|[A-Za-z]:\\|\.\.?\/|src\/|tests?\/|packages?\/|apps?\/)\S+\.[cm]?[jt]sx?$/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^(?:✖|✗|×)\s+\d+\s+problems?\b/i.test(trimmed) || /^\d+\s+errors?\s+and\s+\d+\s+warnings?\s+potentially\s+fixable/i.test(trimmed)) {
      flushFile();
      currentFile = '';
      summaryLines.push(line);
      continue;
    }

    const issue = ISSUE_RE.exec(line);
    if (issue) {
      const [, loc, sev, msg, rule] = issue;
      if (sev.toLowerCase() === 'error') {
        fileErrors.push(`${loc}  error  ${msg}  ${rule}`);
      } else {
        const entry = fileWarnByRule.get(rule) ?? { sampleMsg: msg, locs: [] };
        entry.locs.push(loc);
        fileWarnByRule.set(rule, entry);
      }
      continue;
    }

    if (FILE_HEADER_RE.test(trimmed)) {
      flushFile();
      currentFile = trimmed;
      continue;
    }

    if (/^Oops!|^ESLint:|^\s*Rule\s+\|\s+Time/i.test(trimmed) || isErrorLikeLine(trimmed)) {
      flushFile();
      currentFile = '';
      out.push(line);
      continue;
    }

    skippedNoise++;
  }
  flushFile();

  if (summaryLines.length > 0) {
    out.push(...summaryLines);
  } else if (out.length === 0) {
    out.push(`✓ eslint completed (${skippedNoise} lines folded, 0 problems)`);
  }

  return trimBlankEdges(out).join('\n');
}

/**
 * Biome (`biome check` / `biome lint` / `biome ci`) compressor:
 * - Preserves all diagnostic headers (`file:line:col rule`), `×` error lines, `>` pointer lines,
 *   and final `Checked N files ... Found X errors` summary.
 * - Strips verbose code-frame padding, `ℹ` informational tips, and clean file listings.
 */
export function compressBiome(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const out: string[] = [];
  let foldedContext = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Diagnostic header: `src/auth.ts:42:10 lint/correctness/noUnusedVariables ━━━`
    if (/^\S+:\d+:\d+\s+\S+/.test(trimmed) && (trimmed.includes('━') || /\b(?:lint|format|parse|assist)\//.test(trimmed))) {
      out.push(trimmed.replace(/\s*━+\s*$/, ''));
      continue;
    }

    // Error / warning bullet & code pointer line (`× ...`, `! ...`, `> 42 │ ...`)
    if (/^(?:×|✖|✕|!|⚠)\s+/.test(trimmed) || /^>\s*\d+\s*│/.test(trimmed)) {
      out.push(line);
      continue;
    }

    // Final summary (`Checked 184 files in 31ms.`, `Found 3 errors.`, `Found 12 warnings.`)
    if (/^(?:Checked\s+\d+\s+files?|Found\s+\d+\s+(?:error|warning|info)|Formatted\s+\d+\s+files?|check\s+━)/i.test(trimmed)) {
      out.push(trimmed);
      continue;
    }

    // Drop surrounding gutter context lines (`  41 │ ...`, `     │ ^^^`) & repetitive `ℹ` hints
    if (/^(?:\d+\s*│|│|ℹ\s+)/.test(trimmed)) {
      foldedContext++;
      continue;
    }

    if (isErrorLikeLine(trimmed)) {
      out.push(line);
    } else {
      foldedContext++;
    }
  }

  if (foldedContext > 0) {
    out.unshift(`biome (${foldedContext} context/info lines folded):`);
  }

  return trimBlankEdges(collapseConsecutiveRepeats(out, 3)).join('\n');
}

/**
 * Vite / Rollup / tsup (`vite build`) compressor:
 * - Strips transforming progress spam and giant dist asset tables (>8 assets folded into summary).
 * - 100% preserves build errors, warnings, Rollup/esbuild syntax/resolve errors, and `✓ built in Xs`.
 */
export function compressViteBuild(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const kept: string[] = [];
  let assetCount = 0;
  let totalKb = 0;
  let largestAsset = '';
  let largestKb = 0;
  let skippedProgress = 0;
  let inErrorBlock = false;

  const ASSET_RE = /^(?:dist|build|out|\.output)\/\S+\s+([\d,.]+)\s*(kB|B|MB)\b/i;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inErrorBlock) kept.push('');
      continue;
    }

    if (/^(?:✓\s*built in|vite v\d|CLI\s+Building|ESM\s+Build\s+start|⚡\s*Build\s+success)/i.test(trimmed)) {
      inErrorBlock = false;
      kept.push(line);
      continue;
    }

    if (/^(?:transforming\s*\(\d+\)|✓\s*\d+\s*modules?\s*transformed|rendering chunks|computing gzip size)/i.test(trimmed)) {
      skippedProgress++;
      continue;
    }

    const assetMatch = ASSET_RE.exec(trimmed);
    if (assetMatch) {
      assetCount++;
      const num = parseFloat(assetMatch[1].replace(/,/g, '')) || 0;
      const unit = assetMatch[2].toLowerCase();
      const kb = unit === 'mb' ? num * 1024 : unit === 'b' ? num / 1024 : num;
      totalKb += kb;
      if (kb >= largestKb) {
        largestKb = kb;
        largestAsset = trimmed.split(/\s+/)[0];
      }
      continue;
    }

    if (
      /^(?:error\s+during\s+build|x\s+Build\s+failed|RollupError|\[vite:|\[plugin:)/i.test(trimmed) ||
      isErrorLikeLine(trimmed)
    ) {
      inErrorBlock = true;
      kept.push(line);
      continue;
    }

    if (inErrorBlock) {
      kept.push(line);
      continue;
    }

    if (isWarningLikeLine(trimmed)) {
      kept.push(line);
    } else {
      skippedProgress++;
    }
  }

  const out: string[] = [];
  if (assetCount > 0 || skippedProgress > 0) {
    const bits: string[] = [];
    if (assetCount > 0) {
      bits.push(
        `${assetCount} bundled assets (~${totalKb.toFixed(1)} kB total${largestAsset ? `, largest: ${largestAsset} ${largestKb.toFixed(1)} kB` : ''})`
      );
    }
    if (skippedProgress > 0) bits.push(`${skippedProgress} progress lines folded`);
    out.push(`vite build: ${bits.join(' · ')}`);
  }
  out.push(...trimBlankEdges(collapseConsecutiveRepeats(kept, 3)));
  return trimBlankEdges(out).join('\n');
}

/**
 * Next.js (`next build`) compressor:
 * - Folds huge Route tables (`┌ ○ /...`, `├ ● /...`) and static generation progress spam.
 * - 100% preserves `Failed to compile.`, TypeScript/ESLint/Webpack/Turbopack errors, warnings, and summary.
 */
export function compressNextBuild(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const kept: string[] = [];
  let routeCount = 0;
  let skippedNoise = 0;
  let inErrorBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inErrorBlock) kept.push('');
      continue;
    }

    if (/^(?:Failed to compile|Type error:|Build error occurred|Error:|Module not found)/i.test(trimmed)) {
      inErrorBlock = true;
      kept.push(line);
      continue;
    }

    if (/^[┌├└│]\s*(?:○|●|ƒ|λ|◐|\+)\s+\//.test(trimmed)) {
      routeCount++;
      inErrorBlock = false;
      continue;
    }

    if (
      /^(?:▲\s*Next\.js|Creating an optimized|✓\s*Compiled successfully|Linting and checking|Collecting page data|Generating static pages|Finalizing page optimization|Route \(app\)|Route \(pages\)|○\s+\(Static\)|ƒ\s+\(Dynamic\)|\+ First Load JS)/i.test(
        trimmed
      )
    ) {
      if (/^✓\s*Compiled|^▲\s*Next\.js|^\+\s*First Load JS/i.test(trimmed)) {
        kept.push(trimmed);
      } else {
        skippedNoise++;
      }
      continue;
    }

    if (inErrorBlock || isErrorLikeLine(trimmed) || isWarningLikeLine(trimmed)) {
      kept.push(line);
    } else {
      skippedNoise++;
    }
  }

  const out: string[] = [];
  if (routeCount > 0 || skippedNoise > 0) {
    const bits: string[] = [];
    if (routeCount > 0) bits.push(`${routeCount} routes folded`);
    if (skippedNoise > 0) bits.push(`${skippedNoise} build-step lines folded`);
    out.push(`next build: ${bits.join(' · ')}`);
  }
  out.push(...trimBlankEdges(collapseConsecutiveRepeats(kept, 3)));
  return trimBlankEdges(out).join('\n');
}

/**
 * Webpack compressor:
 * - Strips `[webpack.Progress]` lines, verbose `asset ... [emitted]` tables, and module built lines.
 * - 100% preserves `ERROR in ...` blocks, warnings (deduplicated), and final `webpack X compiled ...` line.
 */
export function compressWebpack(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const kept: string[] = [];
  let assets = 0;
  let modules = 0;
  let progress = 0;
  let inErrorOrWarn = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inErrorOrWarn) kept.push('');
      continue;
    }

    if (/^webpack\s+[\d.]+\s+compiled\b/i.test(trimmed)) {
      inErrorOrWarn = false;
      kept.push(line);
      continue;
    }

    if (/^(?:ERROR|WARNING)\s+in\s+/i.test(trimmed)) {
      inErrorOrWarn = true;
      kept.push(line);
      continue;
    }

    if (/^\[webpack\.Progress\]/i.test(trimmed) || /^\d+%\s+(?:building|sealing|emitting|compiling)/i.test(trimmed)) {
      progress++;
      continue;
    }

    if (/^asset\s+\S+/i.test(trimmed)) {
      assets++;
      inErrorOrWarn = false;
      continue;
    }

    if (/^(?:runtime modules|orphan modules|cacheable modules|modules by path|chunk\s+\(|\.\.?\/.*\[built\])/i.test(trimmed)) {
      modules++;
      inErrorOrWarn = false;
      continue;
    }

    if (inErrorOrWarn || isErrorLikeLine(trimmed)) {
      kept.push(line);
    } else {
      progress++;
    }
  }

  const out: string[] = [];
  const bits: string[] = [];
  if (assets > 0) bits.push(`${assets} assets`);
  if (modules > 0) bits.push(`${modules} module lines`);
  if (progress > 0) bits.push(`${progress} progress lines`);
  if (bits.length > 0) out.push(`webpack folded: ${bits.join(', ')}`);
  out.push(...trimBlankEdges(collapseConsecutiveRepeats(kept, 3)));
  return trimBlankEdges(out).join('\n');
}

/**
 * Cargo build / clippy / check compressor:
 * - Folds `Downloading` / `Compiling` / `Checking` / `Updating` crate noise into a 1-line summary.
 * - 100% preserves every `error[E0xxx]:` / `error:` block with `--> file.rs:line:col` and final status.
 * - Deduplicates repeated warning blocks when flooded.
 */
export function compressCargoBuild(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let compiled = 0;
  let downloaded = 0;
  const kept: string[] = [];
  const warningCounts = new Map<string, { firstLoc?: string; count: number }>();
  let mode: 'none' | 'error' | 'warning' = 'none';
  let currentWarnKey = '';

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^(?:Compiling|Checking|Fresh)\s+/.test(trimmed)) {
      compiled++;
      mode = 'none';
      continue;
    }
    if (/^(?:Downloading|Downloaded|Updating|Locking|Blocking waiting)\s+/.test(trimmed)) {
      downloaded++;
      mode = 'none';
      continue;
    }
    if (/^(?:Finished\s+|error:\s+could not compile|error:\s+aborting due to)/i.test(trimmed)) {
      mode = 'none';
      kept.push(line);
      continue;
    }

    if (/^error(?:\[E\d+\])?:/i.test(trimmed)) {
      mode = 'error';
      kept.push(line);
      continue;
    }

    if (/^warning(?:\[\w+\])?:/i.test(trimmed)) {
      if (/generated\s+\d+\s+warnings?/i.test(trimmed)) {
        mode = 'none';
        kept.push(line);
        continue;
      }
      mode = 'warning';
      currentWarnKey = trimmed;
      const entry = warningCounts.get(currentWarnKey) ?? { count: 0 };
      entry.count++;
      warningCounts.set(currentWarnKey, entry);
      continue;
    }

    if (mode === 'error') {
      if (!trimmed) {
        kept.push('');
        mode = 'none';
      } else {
        kept.push(line);
      }
      continue;
    }

    if (mode === 'warning') {
      if (!trimmed) {
        mode = 'none';
      } else if (/^-->\s+/.test(trimmed) && currentWarnKey) {
        const entry = warningCounts.get(currentWarnKey);
        if (entry && !entry.firstLoc) entry.firstLoc = trimmed.replace(/^-->\s+/, '');
      }
      continue;
    }

    if (isErrorLikeLine(trimmed)) {
      kept.push(line);
    }
  }

  const out: string[] = [];
  const foldedBits: string[] = [];
  if (compiled > 0) foldedBits.push(`${compiled} crates compiled/checked`);
  if (downloaded > 0) foldedBits.push(`${downloaded} download lines`);
  if (foldedBits.length > 0) out.push(`cargo folded: ${foldedBits.join(', ')}`);

  if (warningCounts.size > 0) {
    for (const [warnMsg, info] of warningCounts) {
      const loc = info.firstLoc ? ` (${info.firstLoc})` : '';
      const mult = info.count > 1 ? ` (×${info.count})` : '';
      out.push(`${warnMsg}${loc}${mult}`);
    }
  }

  const compactedErrors = trimBlankEdges(collapseConsecutiveRepeats(kept, 3));
  if (compactedErrors.length > 0) {
    if (out.length > 0) out.push('');
    out.push(...compactedErrors);
  }
  return trimBlankEdges(out).join('\n');
}

/**
 * Go build / go vet / golangci-lint compressor:
 * - Folds `go: downloading ...` / `go: finding ...` lines.
 * - 100% preserves `# pkg` headers and `file.go:line:col: message` diagnostics.
 */
export function compressGoBuild(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let downloaded = 0;
  const kept: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^go:\s+(?:downloading|finding|extracting|verifying)\s+/i.test(trimmed)) {
      downloaded++;
      continue;
    }
    kept.push(line);
  }

  const out: string[] = [];
  if (downloaded > 0) out.push(`go folded: ${downloaded} module download lines`);
  out.push(...collapseConsecutiveRepeats(kept, 3));
  return trimBlankEdges(out).join('\n');
}

/**
 * Maven (`mvn test|package|compile|verify`) compressor:
 * - Strips `[INFO] Downloading/Downloaded from ...` and verbose plugin lifecycle noise.
 * - 100% preserves all `[ERROR]` lines, test failure summaries, deduplicated `[WARNING]` lines,
 *   `BUILD FAILURE` / `BUILD SUCCESS`, and `Total time:`.
 */
export function compressMaven(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let infoSkipped = 0;
  const kept: string[] = [];
  const warnings = new Map<string, number>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^\[ERROR\]/i.test(trimmed)) {
      kept.push(line);
      continue;
    }
    if (/^\[WARNING\]/i.test(trimmed)) {
      const k = trimmed.slice(0, 140);
      warnings.set(k, (warnings.get(k) ?? 0) + 1);
      continue;
    }
    if (/^\[INFO\]\s*(?:BUILD\s+(?:SUCCESS|FAILURE)|Total time:|Tests run:.*(?:Failures:\s*[1-9]|Errors:\s*[1-9])|Results:)/i.test(trimmed)) {
      kept.push(line);
      continue;
    }
    if (/<<<\s*(?:FAILURE|ERROR)!/.test(trimmed) || isErrorLikeLine(trimmed)) {
      if (!/^\[INFO\]\s*(?:Downloading|Downloaded)\s+from\b/i.test(trimmed)) {
        kept.push(line);
        continue;
      }
    }
    infoSkipped++;
  }

  const out: string[] = [];
  if (infoSkipped > 0) out.push(`maven: folded ${infoSkipped} [INFO]/download lines`);
  for (const [w, cnt] of warnings) {
    out.push(cnt > 1 ? `${w} (×${cnt})` : w);
  }
  out.push(...collapseConsecutiveRepeats(kept, 3));
  return trimBlankEdges(out).join('\n');
}

/**
 * Gradle (`gradle` / `./gradlew`) compressor:
 * - Folds `> Task :... UP-TO-DATE / FROM-CACHE / NO-SOURCE` and download progress lines.
 * - 100% preserves `> Task :... FAILED`, `* What went wrong:`, compiler/test errors, and `BUILD FAILED/SUCCESSFUL`.
 */
export function compressGradle(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let cachedTasks = 0;
  let executedTasks = 0;
  let skippedNoise = 0;
  const kept: string[] = [];
  let inFailureSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inFailureSection) kept.push('');
      continue;
    }

    if (/^>\s*Task\s+:\S+/.test(trimmed)) {
      if (/\bFAILED\b/.test(trimmed)) {
        inFailureSection = true;
        kept.push(line);
      } else if (/\b(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE|SKIPPED)\b/.test(trimmed)) {
        cachedTasks++;
        inFailureSection = false;
      } else {
        executedTasks++;
        inFailureSection = false;
      }
      continue;
    }

    if (/^(?:\*\s*What went wrong:|FAILURE:|BUILD\s+(?:FAILED|SUCCESSFUL))/i.test(trimmed)) {
      inFailureSection = /What went wrong|FAILURE:/i.test(trimmed);
      kept.push(line);
      continue;
    }
    if (/^\*\s*Try:/i.test(trimmed)) {
      inFailureSection = false;
      continue;
    }

    if (/^(?:Downloading\s+http|Starting a Gradle Daemon|Deprecated Gradle features|\d+\s+actionable tasks:)/i.test(trimmed)) {
      if (/actionable tasks:/i.test(trimmed)) kept.push(trimmed);
      else skippedNoise++;
      continue;
    }

    if (inFailureSection || /^e:\s+/.test(trimmed) || isErrorLikeLine(trimmed)) {
      kept.push(line);
    } else {
      skippedNoise++;
    }
  }

  const out: string[] = [];
  const bits: string[] = [];
  if (executedTasks > 0) bits.push(`${executedTasks} executed`);
  if (cachedTasks > 0) bits.push(`${cachedTasks} up-to-date/cached`);
  if (skippedNoise > 0) bits.push(`${skippedNoise} verbose lines folded`);
  if (bits.length > 0) out.push(`gradle tasks: ${bits.join(', ')}`);
  out.push(...trimBlankEdges(collapseConsecutiveRepeats(kept, 3)));
  return trimBlankEdges(out).join('\n');
}
