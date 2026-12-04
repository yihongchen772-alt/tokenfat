import {
  collapseConsecutiveRepeats,
  isErrorLikeLine,
  isWarningLikeLine,
  normalizeOutputText,
  trimBlankEdges,
} from './common.js';

/**
 * Package managers (`npm` / `pnpm` / `yarn` / `bun` install|ci|add|update|audit) compressor:
 * - Strips HTTP fetch logs, progress bars, resolving/linking chatter, and `idealTree`/`reify` spam.
 * - Aggregates repetitive deprecation warnings (`npm warn deprecated`).
 * - 100% preserves all `npm ERR!`, `ERR_PNPM_*`, `ERESOLVE`, `ELIFECYCLE`, peer-dep errors,
 *   vulnerability summaries, and final install summary lines.
 */
export function compressPkgManager(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let noiseSkipped = 0;
  let deprecatedCount = 0;
  const kept: string[] = [];
  const otherWarnings = new Map<string, number>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Hard errors: always keep 100%
    if (
      /^(?:npm\s+(?:ERR!|error)|ERR_PNPM_|error\b|YN\d{4}:.*error|ERESOLVE|ELIFECYCLE|EACCES|ENOENT|ETARGET|EPEERINVALID)/i.test(
        trimmed
      ) ||
      isErrorLikeLine(trimmed)
    ) {
      // Skip noise like `npm http fetch GET 200 ...` that might accidentally match nothing, keep real errors
      if (!/^npm\s+http\s+fetch\s+GET\s+200\b/i.test(trimmed)) {
        kept.push(line);
        continue;
      }
    }

    // Final install / audit summary lines
    if (
      /^(?:added\s+\d+\s+packages?|removed\s+\d+\s+packages?|changed\s+\d+\s+packages?|up to date|audited\s+\d+\s+packages?|found\s+\d+\s+(?:low|moderate|high|critical|\w+\s+)?vulnerabilit|Done in\s+[\d.]+|Packages:\s+[+-]\d+|Dependencies:|devDependencies:|\d+\s+packages?\s+installed\s+\[|Checked\s+\d+\s+installs)/i.test(
        trimmed
      )
    ) {
      kept.push(trimmed);
      continue;
    }

    // Deprecation warning flood
    if (/(?:npm\s+warn|WARN)\s+deprecated\b/i.test(trimmed)) {
      deprecatedCount++;
      continue;
    }

    // Other warnings (deduplicate)
    if (/^(?:npm\s+warn|WARN|warning\b| WARN )/i.test(trimmed) || isWarningLikeLine(trimmed)) {
      const key = trimmed.slice(0, 140);
      otherWarnings.set(key, (otherWarnings.get(key) ?? 0) + 1);
      continue;
    }

    // Progress / fetch / lockfile / resolution / funding chatter
    if (
      /^(?:npm\s+http\s+fetch|npm\s+timing|npm\s+notice|Progress:\s+resolved|Resolving\s+packages|Fetching\s+packages|Linking\s+dependencies|Building\s+fresh\s+packages|Lockfile\s+is\s+up\s+to\s+date|Already\s+up\s+to\s+date|\[[\d/]+\]\s+(?:Resolving|Fetching|Linking|Building)|[|+\-]{3,}|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|bun\s+install\s+v|\d+\s+packages?\s+are\s+looking\s+for\s+funding|run\s+`npm fund`|To address all issues)/i.test(
        trimmed
      ) ||
      /^[+]\s+\S+@[\d.]+/.test(trimmed) ||
      /^\S+\s+\|\s+Downloading/i.test(trimmed)
    ) {
      noiseSkipped++;
      continue;
    }

    noiseSkipped++;
  }

  const out: string[] = [];
  if (noiseSkipped > 0) {
    out.push(`pkg manager: folded ${noiseSkipped} install/progress/fetch lines`);
  }
  if (deprecatedCount > 0) {
    out.push(`warn: ${deprecatedCount} deprecated package warning(s) folded`);
  }
  for (const [w, cnt] of otherWarnings) {
    out.push(cnt > 1 ? `${w} (×${cnt})` : w);
  }
  out.push(...collapseConsecutiveRepeats(kept, 3));
  return trimBlankEdges(out).join('\n');
}

/**
 * Python package managers (`pip` / `pip3` / `uv` / `poetry`) compressor:
 * - Strips `Collecting`, `Downloading`, `Using cached`, `Requirement already satisfied`, progress bars.
 * - 100% preserves `ERROR:`, `ResolutionImpossible`, compiler/wheel build failures, warnings, and final summary.
 */
export function compressPipUv(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  let satisfiedCount = 0;
  let downloadedCount = 0;
  let noiseSkipped = 0;
  const kept: string[] = [];
  const warnings = new Map<string, number>();
  let inErrorTrace = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inErrorTrace) kept.push('');
      continue;
    }

    if (/^(?:ERROR:|error:|×\s+|Traceback\s+\(|ResolutionImpossible|Building wheel.*failed)/i.test(trimmed)) {
      inErrorTrace = true;
      kept.push(line);
      continue;
    }

    if (/^(?:Successfully installed|Installed\s+\d+\s+packages?|Audited\s+\d+\s+packages?|Resolved\s+\d+\s+packages?\s+in\s+|Prepared\s+\d+\s+packages?\s+in\s+|Uninstalled\s+\d+\s+packages?)/i.test(trimmed)) {
      inErrorTrace = false;
      kept.push(trimmed);
      continue;
    }

    if (inErrorTrace) {
      if (/^(?:Requirement already satisfied|Collecting|Downloading|Using cached)\b/i.test(trimmed)) {
        inErrorTrace = false;
      } else {
        kept.push(line);
        continue;
      }
    }

    if (/^Requirement already satisfied:/i.test(trimmed)) {
      satisfiedCount++;
      continue;
    }
    if (/^(?:Downloading|Using cached|Prepared|Built|Installed\s+\S+==|\+\s+\S+==)/i.test(trimmed)) {
      downloadedCount++;
      continue;
    }
    if (
      /^(?:Collecting\s+|Installing collected packages:|Obtaining\s+|Looking in indexes:|━+|─+|\s*\d+%\s+\|)/i.test(
        trimmed
      )
    ) {
      noiseSkipped++;
      continue;
    }

    if (/^(?:WARNING:|DEPRECATION:|warning:)/i.test(trimmed)) {
      const k = trimmed.slice(0, 140);
      warnings.set(k, (warnings.get(k) ?? 0) + 1);
      continue;
    }

    if (isErrorLikeLine(trimmed)) {
      kept.push(line);
    } else {
      noiseSkipped++;
    }
  }

  const out: string[] = [];
  const bits: string[] = [];
  if (downloadedCount > 0) bits.push(`${downloadedCount} downloaded/installed`);
  if (satisfiedCount > 0) bits.push(`${satisfiedCount} already satisfied`);
  if (noiseSkipped > 0) bits.push(`${noiseSkipped} progress lines folded`);
  if (bits.length > 0) out.push(`pip/uv: ${bits.join(', ')}`);

  for (const [w, cnt] of warnings) {
    out.push(cnt > 1 ? `${w} (×${cnt})` : w);
  }
  out.push(...collapseConsecutiveRepeats(kept, 3));
  return trimBlankEdges(out).join('\n');
}

const HEALTHCHECK_LOG_RE =
  /(?:GET|HEAD)\s+\/(?:healthz?|readyz?|livez?|ping|status|metrics|favicon\.ico)\b.*\b20[04]\b|\b(?:health[_-]?check|readiness|liveness|heartbeat|keepalive)\b.*(?:ok|healthy|200|passed|pong)|kube-probe\//i;

function normalizeLogSignature(line: string): string {
  return line
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<TS>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<TIME>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b(?:req|trace|span|cid)[_-]?id[=:]\s*[a-zA-Z0-9_-]+/gi, 'req_id=<ID>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|µs|us|s)\b/g, '<DUR>')
    .replace(/\s+/g, ' ')
    .trim();
}

function compressContainerLogs(lines: string[], label: string): string {
  let healthchecksFolded = 0;
  let dupInfoFolded = 0;

  const head: string[] = [];
  const important: string[] = [];
  const tailBuffer: string[] = [];
  const seenInfoSig = new Map<string, { firstLine: string; count: number }>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (head.length < 4 && !HEALTHCHECK_LOG_RE.test(trimmed)) {
      head.push(line);
    }

    if (HEALTHCHECK_LOG_RE.test(trimmed) && !isErrorLikeLine(trimmed)) {
      healthchecksFolded++;
      continue;
    }

    tailBuffer.push(line);
    if (tailBuffer.length > 10) tailBuffer.shift();

    // 100% preserve error / fatal / panic / exception / 5xx / warning lines
    const is5xx = /\s(?:50\d|51\d)\s|\bstatus[=:]\s*5\d\d\b/i.test(trimmed);
    if (isErrorLikeLine(trimmed) || is5xx) {
      important.push(`[L${i + 1}] ${line}`);
      // Keep 1 immediate trailing context line (often holds error stack or SQL/URL)
      if (i + 1 < lines.length && lines[i + 1].trim() && !HEALTHCHECK_LOG_RE.test(lines[i + 1])) {
        const nextLine = lines[i + 1];
        if (!isErrorLikeLine(nextLine)) {
          important.push(`[L${i + 2}] ${nextLine}`);
        }
      }
      continue;
    }

    if (isWarningLikeLine(trimmed)) {
      const sig = normalizeLogSignature(trimmed);
      const prev = seenInfoSig.get(`W:${sig}`);
      if (!prev) {
        seenInfoSig.set(`W:${sig}`, { firstLine: line, count: 1 });
        important.push(`[L${i + 1}] ${line}`);
      } else {
        prev.count++;
        dupInfoFolded++;
      }
      continue;
    }

    // Normal info line: deduplicate by timestamp-normalized signature
    const sig = normalizeLogSignature(trimmed);
    const entry = seenInfoSig.get(sig);
    if (!entry) {
      seenInfoSig.set(sig, { firstLine: line, count: 1 });
    } else {
      entry.count++;
      dupInfoFolded++;
    }
  }

  const out: string[] = [];
  const foldedBits: string[] = [];
  if (healthchecksFolded > 0) foldedBits.push(`${healthchecksFolded} healthcheck/heartbeat lines`);
  if (dupInfoFolded > 0) foldedBits.push(`${dupInfoFolded} repetitive info lines`);
  const uniqueNormal = [...seenInfoSig.entries()].filter(([k]) => !k.startsWith('W:')).length;
  out.push(
    `${label} (${lines.length} raw lines · ${uniqueNormal} unique info templates${foldedBits.length > 0 ? ` · folded ${foldedBits.join(', ')}` : ''}):`
  );

  if (head.length > 0) {
    out.push('--- head ---');
    out.push(...head);
  }

  // Deduplicate repeated identical error patterns while ALWAYS preserving distinct errors & line numbers
  const dedupedImportant: string[] = [];
  const errSigCounts = new Map<string, { line: string; count: number }>();
  for (const imp of important) {
    const body = imp.replace(/^\[L\d+\]\s*/, '');
    const sig = normalizeLogSignature(body);
    const existing = errSigCounts.get(sig);
    if (!existing) {
      const rec = { line: imp, count: 1 };
      errSigCounts.set(sig, rec);
      dedupedImportant.push(imp);
    } else {
      existing.count++;
    }
  }

  if (dedupedImportant.length > 0) {
    out.push('--- errors & warnings ---');
    for (const line of dedupedImportant) {
      const body = line.replace(/^\[L\d+\]\s*/, '');
      const rec = errSigCounts.get(normalizeLogSignature(body));
      out.push(rec && rec.count > 1 ? `${line} (×${rec.count} occurrences)` : line);
    }
  }

  // Tail context (excluding lines already printed in head/errors)
  const tailDedup = collapseConsecutiveRepeats(tailBuffer, 2);
  if (tailDedup.length > 0) {
    out.push('--- tail ---');
    out.push(...tailDedup);
  }

  return trimBlankEdges(out).join('\n');
}

function compressDockerBuild(lines: string[]): string {
  let cachedSteps = 0;
  let progressLines = 0;
  const kept: string[] = [];
  let inErrorBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inErrorBlock) kept.push('');
      continue;
    }

    // Final image naming / export / legacy `Successfully built`
    if (
      /^(?:#\d+\s+naming to\s+|#\d+\s+exporting to image|Successfully built\s+|Successfully tagged\s+|=>\s+=>\s+naming to)/i.test(
        trimmed
      )
    ) {
      inErrorBlock = false;
      kept.push(trimmed);
      continue;
    }

    // BuildKit / legacy error lines
    if (
      /^(?:ERROR:|#\d+\s+ERROR:|executor failed running|failed to solve:|The command .* returned a non-zero code)/i.test(
        trimmed
      ) ||
      isErrorLikeLine(trimmed)
    ) {
      inErrorBlock = true;
      kept.push(line);
      continue;
    }

    // BuildKit cached / transfer / sha256 layer progress noise
    if (
      /^#\d+\s+(?:CACHED|DONE\s+[\d.]+s|sha256:|extracting|transferring|resolve image config|load metadata|load build definition|load \.dockerignore)/i.test(
        trimmed
      ) ||
      /^(?:Step\s+\d+\/\d+\s*:|--->\s+(?:Using cache|[0-9a-f]{12})|[0-9a-f]{12}:\s+(?:Pulling|Waiting|Downloading|Verifying|Download complete|Extracting|Pull complete|Already exists))/i.test(
        trimmed
      )
    ) {
      if (/CACHED|Using cache/i.test(trimmed)) cachedSteps++;
      else progressLines++;
      if (/^#\d+\s+DONE/.test(trimmed)) inErrorBlock = false;
      continue;
    }

    // BuildKit `#12 1.452 <stdout line>` — keep if in error block or warning, else fold verbose download chatter
    if (/^#\d+\s+[\d.]+\s+/.test(trimmed)) {
      if (inErrorBlock || isWarningLikeLine(trimmed)) {
        kept.push(line);
      } else {
        progressLines++;
      }
      continue;
    }

    if (inErrorBlock || isWarningLikeLine(trimmed)) {
      kept.push(line);
    } else {
      progressLines++;
    }
  }

  const out: string[] = [];
  const bits: string[] = [];
  if (cachedSteps > 0) bits.push(`${cachedSteps} cached steps`);
  if (progressLines > 0) bits.push(`${progressLines} layer/progress lines folded`);
  if (bits.length > 0) out.push(`docker build: ${bits.join(', ')}`);
  out.push(...trimBlankEdges(collapseConsecutiveRepeats(kept, 3)));
  return trimBlankEdges(out).join('\n');
}

/**
 * Docker (`docker build` / `docker compose build` / `docker logs`) compressor.
 */
export function compressDocker(raw: string, command = ''): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');
  const isBuild =
    /\bdocker(?:\s+compose)?\s+build\b/i.test(command) ||
    lines.some((l) => /^#\d+\s+(?:building with|\[internal\]|CACHED|DONE|naming to)|^Step\s+\d+\/\d+\s*:/i.test(l.trim()));

  if (isBuild) {
    return compressDockerBuild(lines);
  }
  return compressContainerLogs(lines, 'docker logs');
}

function compressKubectlDescribe(lines: string[]): string {
  const out: string[] = [];
  let skippingBlock = false;
  let skippedBlockName = '';
  let skippedCount = 0;
  let inEvents = false;
  const normalEventCounts = new Map<string, number>();

  const flushSkipped = (): void => {
    if (skippingBlock && skippedCount > 0) {
      out.push(`  ... (${skippedCount} ${skippedBlockName} lines folded)`);
    }
    skippingBlock = false;
    skippedBlockName = '';
    skippedCount = 0;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Top-level sections (`Name:`, `Namespace:`, `Status:`, `Conditions:`, `Events:`, `Annotations:`, etc.)
    const topMatch = /^([A-Za-z][A-Za-z0-9 _-]+):(.*)$/.exec(line);
    if (topMatch) {
      flushSkipped();
      const key = topMatch[1].trim();
      inEvents = key === 'Events';
      if (key === 'Annotations' || key === 'Labels') {
        skippingBlock = true;
        skippedBlockName = key;
        out.push(`${key}: (folded verbose metadata)`);
        continue;
      }
      out.push(line);
      continue;
    }

    // Inside `Containers:` — fold giant `Environment:` / `Mounts:` / `Args:` lists while keeping State/Last State/Reason/Exit Code/Restarts/Ready!
    const subMatch = /^(\s{4,})([A-Za-z][A-Za-z0-9 _-]+):(.*)$/.exec(line);
    if (subMatch && !inEvents) {
      const subKey = subMatch[2].trim();
      if (subKey === 'Environment' || subKey === 'Mounts' || subKey === 'Environment Variables from') {
        flushSkipped();
        skippingBlock = true;
        skippedBlockName = subKey;
        out.push(`${subMatch[1]}${subKey}: (folded)`);
        continue;
      }
      if (
        /^(?:Image|State|Reason|Exit Code|Message|Last State|Ready|Restart Count|Limits|Requests|Liveness|Readiness|Port|Command)$/i.test(
          subKey
        )
      ) {
        flushSkipped();
        out.push(line);
        continue;
      }
    }

    if (inEvents) {
      // 100% preserve Warning/BackOff/Failed/OOM/Unhealthy events; collapse repetitive Normal events
      if (/^\s*Type\s+Reason\s+Age/i.test(line) || /^\s*-{4,}/.test(line)) {
        out.push(line);
      } else if (/^\s*Warning\b/i.test(line) || isErrorLikeLine(trimmed)) {
        out.push(line);
      } else if (/^\s*Normal\b/i.test(line)) {
        const sig = trimmed.replace(/\s+\d+[smhd]\b/g, ' <age>');
        normalEventCounts.set(sig, (normalEventCounts.get(sig) ?? 0) + 1);
        if ((normalEventCounts.get(sig) ?? 0) === 1) {
          out.push(line);
        }
      } else {
        out.push(line);
      }
      continue;
    }

    if (skippingBlock) {
      // Never hide error lines even inside skipped blocks
      if (isErrorLikeLine(trimmed)) {
        out.push(line);
      } else {
        skippedCount++;
      }
      continue;
    }

    // Skip verbose `last-applied-configuration` JSON blobs
    if (/kubectl\.kubernetes\.io\/last-applied-configuration/i.test(trimmed)) {
      skippedCount++;
      continue;
    }

    out.push(line);
  }
  flushSkipped();

  return trimBlankEdges(collapseConsecutiveRepeats(out, 3)).join('\n');
}

/**
 * Kubectl (`kubectl logs` / `kubectl describe`) compressor.
 */
export function compressKubectl(raw: string, command = ''): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');
  const isDescribe =
    /\bkubectl\s+describe\b/i.test(command) ||
    (lines.some((l) => /^Name:\s+\S+/.test(l)) && lines.some((l) => /^Namespace:\s+\S+/.test(l)));

  if (isDescribe) {
    return compressKubectlDescribe(lines);
  }
  return compressContainerLogs(lines, 'kubectl logs');
}
