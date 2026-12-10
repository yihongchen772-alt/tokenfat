import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from '../utils/paths.js';
import { redactInlineSecrets } from '../utils/redact.js';

/** Spill logs hold raw command output: keep them private to the current user. */
const SPILL_DIR_MODE = 0o700;
const SPILL_FILE_MODE = 0o600;

function ensurePrivateSpillDir(spillDir: string): void {
  fs.mkdirSync(spillDir, { recursive: true, mode: SPILL_DIR_MODE });
  try {
    fs.chmodSync(spillDir, SPILL_DIR_MODE);
  } catch {
    // non-POSIX filesystems
  }
}

export const DEFAULT_SPILL_MAX_BYTES = 20 * 1024 * 1024; // 20 MB hard circular cap
export const DEFAULT_SPILL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours TTL

const SPILL_HEADER_MAGIC = '# tokenfat-spill v1';
const SPILL_BODY_DELIMITER = '# --- RAW OUTPUT ---';
const SAFE_SPILL_ID_RE = /^[a-z0-9]{4,32}$/i;

export interface SpillMetadata {
  id: string;
  cmd: string;
  compressor: string;
  exitCode: number;
  rawTokens: number;
  keptTokens: number;
  createdAt: string;
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface WriteSpillInput {
  cmd: string;
  compressor: string;
  exitCode: number;
  rawTokens: number;
  keptTokens: number;
  content: string;
  createdAt?: string;
  id?: string;
}

export interface SpillCleanupOptions {
  maxTotalBytes?: number;
  ttlMs?: number;
  nowMs?: number;
  preserveId?: string;
}

export interface SpillCleanupResult {
  deletedExpired: number;
  deletedEvicted: number;
  remainingFiles: number;
  totalBytes: number;
}

export interface SpillRecord extends SpillMetadata {
  cleanup: SpillCleanupResult;
}

export interface RecallOptions {
  grep?: string;
  ignoreCase?: boolean;
  lines?: string | { start?: number; end?: number };
  context?: number;
  head?: number;
  tail?: number;
  all?: boolean;
  maxLines?: number;
}

export interface RecallResult {
  found: boolean;
  error?: string;
  id?: string;
  filePath?: string;
  metadata?: SpillMetadata;
  totalLines: number;
  returnedLines: number;
  truncated: boolean;
  matchedCount?: number;
  content: string;
}

export function getSpillDir(homeDir = getHomeDir()): string {
  return path.join(homeDir, '.tokenfat', 'spill');
}

function sanitizeHeaderValue(v: string): string {
  return String(v ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 500);
}

function generateShortId(spillDir: string): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = crypto.randomBytes(4).toString('hex');
    if (!fs.existsSync(path.join(spillDir, `${id}.log`))) {
      return id;
    }
  }
  return crypto.randomBytes(6).toString('hex');
}

function formatSpillFile(meta: Omit<SpillMetadata, 'filePath' | 'sizeBytes' | 'mtimeMs'>, content: string): string {
  const header = [
    SPILL_HEADER_MAGIC,
    `# id: ${sanitizeHeaderValue(meta.id)}`,
    `# cmd: ${sanitizeHeaderValue(meta.cmd)}`,
    `# compressor: ${sanitizeHeaderValue(meta.compressor)}`,
    `# exitCode: ${Number.isFinite(meta.exitCode) ? Math.trunc(meta.exitCode) : 0}`,
    `# rawTokens: ${Math.max(0, Math.round(meta.rawTokens || 0))}`,
    `# keptTokens: ${Math.max(0, Math.round(meta.keptTokens || 0))}`,
    `# createdAt: ${sanitizeHeaderValue(meta.createdAt)}`,
    SPILL_BODY_DELIMITER,
  ].join('\n');
  return `${header}\n${content}`;
}

export function parseSpillFileContent(
  rawFileText: string,
  filePath: string,
  stats?: { sizeBytes?: number; mtimeMs?: number }
): { metadata: SpillMetadata; body: string; hasHeader: boolean } {
  const fallbackId = path.basename(filePath).replace(/\.log$/i, '');
  const sizeBytes = stats?.sizeBytes ?? Buffer.byteLength(rawFileText, 'utf8');
  const mtimeMs = stats?.mtimeMs ?? 0;

  if (rawFileText.startsWith(SPILL_HEADER_MAGIC)) {
    const delimToken = `\n${SPILL_BODY_DELIMITER}\n`;
    const delimIdx = rawFileText.indexOf(delimToken);
    const delimEndOnly = rawFileText.endsWith(`\n${SPILL_BODY_DELIMITER}`)
      ? rawFileText.length - SPILL_BODY_DELIMITER.length - 1
      : -1;
    const splitIdx = delimIdx !== -1 ? delimIdx : delimEndOnly;

    if (splitIdx !== -1) {
      const headerText = rawFileText.slice(0, splitIdx);
      const body = delimIdx !== -1 ? rawFileText.slice(delimIdx + delimToken.length) : '';
      const kv: Record<string, string> = {};
      for (const line of headerText.split('\n')) {
        const m = /^#\s*([a-zA-Z0-9_]+):\s*(.*)$/.exec(line);
        if (m) kv[m[1]] = m[2].trim();
      }
      return {
        hasHeader: true,
        body,
        metadata: {
          id: kv.id || fallbackId,
          cmd: kv.cmd || '',
          compressor: kv.compressor || 'generic',
          exitCode: kv.exitCode !== undefined && Number.isFinite(Number(kv.exitCode)) ? Number(kv.exitCode) : 0,
          rawTokens: kv.rawTokens !== undefined && Number.isFinite(Number(kv.rawTokens)) ? Number(kv.rawTokens) : 0,
          keptTokens: kv.keptTokens !== undefined && Number.isFinite(Number(kv.keptTokens)) ? Number(kv.keptTokens) : 0,
          createdAt: kv.createdAt || (mtimeMs ? new Date(mtimeMs).toISOString() : ''),
          filePath,
          sizeBytes,
          mtimeMs,
        },
      };
    }
  }

  // Legacy plain log file compatibility (no tokenfat-spill header)
  return {
    hasHeader: false,
    body: rawFileText,
    metadata: {
      id: fallbackId,
      cmd: '',
      compressor: 'legacy',
      exitCode: 0,
      rawTokens: 0,
      keptTokens: 0,
      createdAt: mtimeMs ? new Date(mtimeMs).toISOString() : '',
      filePath,
      sizeBytes,
      mtimeMs,
    },
  };
}

function readSpillHeaderOnly(filePath: string, st: fs.Stats): SpillMetadata {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(2048, st.size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      const prefix = buf.toString('utf8');
      const parsed = parseSpillFileContent(prefix, filePath, {
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
      return parsed.metadata;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {
      id: path.basename(filePath).replace(/\.log$/i, ''),
      cmd: '',
      compressor: 'unknown',
      exitCode: 0,
      rawTokens: 0,
      keptTokens: 0,
      createdAt: new Date(st.mtimeMs).toISOString(),
      filePath,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
    };
  }
}

/**
 * Enforces 24h TTL expiry + hard total byte cap (oldest mtime evicted first) inside `~/.tokenfat/spill/`.
 */
export function cleanupSpills(homeDir = getHomeDir(), opts?: SpillCleanupOptions): SpillCleanupResult {
  const spillDir = getSpillDir(homeDir);
  if (!fs.existsSync(spillDir)) {
    return { deletedExpired: 0, deletedEvicted: 0, remainingFiles: 0, totalBytes: 0 };
  }

  const maxTotalBytes = Math.max(0, opts?.maxTotalBytes ?? DEFAULT_SPILL_MAX_BYTES);
  const ttlMs = Math.max(0, opts?.ttlMs ?? DEFAULT_SPILL_TTL_MS);
  const nowMs = opts?.nowMs ?? Date.now();
  const preserveFile = opts?.preserveId ? `${opts.preserveId}.log` : undefined;
  try {
    fs.chmodSync(spillDir, SPILL_DIR_MODE);
  } catch {
    // ignore
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(spillDir).filter((name) => name.endsWith('.log'));
  } catch {
    return { deletedExpired: 0, deletedEvicted: 0, remainingFiles: 0, totalBytes: 0 };
  }

  const files: Array<{ name: string; fullPath: string; size: number; mtimeMs: number }> = [];
  let deletedExpired = 0;

  for (const name of entries) {
    const fullPath = path.join(spillDir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(fullPath);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }

    if (name !== preserveFile && ttlMs > 0 && nowMs - st.mtimeMs > ttlMs) {
      try {
        fs.unlinkSync(fullPath);
        deletedExpired++;
        continue;
      } catch {
        // if unlink fails, keep accounting accurate
      }
    }

    // Migrate logs written by older versions (0644) to owner-only
    if ((st.mode & 0o077) !== 0) {
      try {
        fs.chmodSync(fullPath, SPILL_FILE_MODE);
      } catch {
        // ignore
      }
    }
    files.push({ name, fullPath, size: st.size, mtimeMs: st.mtimeMs });
  }

  // Sort oldest-first for circular ring eviction
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  let totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  let deletedEvicted = 0;
  let remainingFiles = files.length;

  if (totalBytes > maxTotalBytes) {
    for (const f of files) {
      if (totalBytes <= maxTotalBytes) break;
      if (f.name === preserveFile) continue;
      try {
        fs.unlinkSync(f.fullPath);
        totalBytes -= f.size;
        deletedEvicted++;
        remainingFiles--;
      } catch {
        // ignore deletion race
      }
    }
  }

  return {
    deletedExpired,
    deletedEvicted,
    remainingFiles: Math.max(0, remainingFiles),
    totalBytes: Math.max(0, totalBytes),
  };
}

/**
 * Losslessly writes raw command output to `~/.tokenfat/spill/<short-id>.log` with metadata header,
 * then automatically runs 24h TTL + circular byte-cap cleanup so spill storage never bloats disk.
 */
export function writeSpill(
  homeDir = getHomeDir(),
  input: WriteSpillInput,
  opts?: SpillCleanupOptions
): SpillRecord {
  const spillDir = getSpillDir(homeDir);
  ensurePrivateSpillDir(spillDir);

  const id =
    input.id && SAFE_SPILL_ID_RE.test(input.id) ? input.id.toLowerCase() : generateShortId(spillDir);
  const createdAt = input.createdAt || new Date().toISOString();
  const filePath = path.join(spillDir, `${id}.log`);

  const serialized = formatSpillFile(
    {
      id,
      cmd: redactInlineSecrets(input.cmd),
      compressor: input.compressor,
      exitCode: input.exitCode,
      rawTokens: input.rawTokens,
      keptTokens: input.keptTokens,
      createdAt,
    },
    // Secrets never land on disk (API keys, tokens, private keys, *_PASSWORD=...)
    redactInlineSecrets(input.content)
  );

  // Atomic write via tmp + rename
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: SPILL_FILE_MODE });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  const st = fs.statSync(filePath);
  const cleanup = cleanupSpills(homeDir, {
    ...opts,
    preserveId: id,
  });

  return {
    id,
    cmd: sanitizeHeaderValue(redactInlineSecrets(input.cmd)),
    compressor: sanitizeHeaderValue(input.compressor),
    exitCode: input.exitCode,
    rawTokens: Math.max(0, Math.round(input.rawTokens || 0)),
    keptTokens: Math.max(0, Math.round(input.keptTokens || 0)),
    createdAt,
    filePath,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    cleanup,
  };
}

/**
 * Lists recent Shadow Spill entries sorted newest-first.
 */
export function listSpills(homeDir = getHomeDir(), opts?: { limit?: number }): SpillMetadata[] {
  const spillDir = getSpillDir(homeDir);
  if (!fs.existsSync(spillDir)) return [];

  const limit = Math.max(1, opts?.limit ?? 50);
  let names: string[];
  try {
    names = fs.readdirSync(spillDir).filter((n) => n.endsWith('.log'));
  } catch {
    return [];
  }

  const withStats: Array<{ fullPath: string; st: fs.Stats }> = [];
  for (const name of names) {
    const fullPath = path.join(spillDir, name);
    try {
      const st = fs.statSync(fullPath);
      if (st.isFile()) withStats.push({ fullPath, st });
    } catch {
      // skip
    }
  }

  withStats.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || b.fullPath.localeCompare(a.fullPath));
  return withStats.slice(0, limit).map(({ fullPath, st }) => readSpillHeaderOnly(fullPath, st));
}

/**
 * Resolves a spill short ID (exact, unambiguous >=4-char prefix, `latest`/`last`),
 * or a direct file path (backwards compatibility for legacy `/tmp/tokenfat-logs/*.log` paths).
 */
export function resolveSpillPath(homeDir = getHomeDir(), idOrPath: string): string | null {
  const raw = String(idOrPath ?? '').trim();
  if (!raw) return null;

  const spillDir = getSpillDir(homeDir);
  const lower = raw.toLowerCase();

  // Convenience alias: latest / last
  if (lower === 'latest' || lower === 'last') {
    const latest = listSpills(homeDir, { limit: 1 })[0];
    return latest ? latest.filePath : null;
  }

  // Exact or prefix short ID lookup in ~/.tokenfat/spill/
  const cleanId = lower.replace(/\.log$/, '');
  if (SAFE_SPILL_ID_RE.test(cleanId)) {
    const exact = path.join(spillDir, `${cleanId}.log`);
    if (fs.existsSync(exact)) return exact;

    if (fs.existsSync(spillDir)) {
      try {
        const matches = fs
          .readdirSync(spillDir)
          .filter((n) => n.toLowerCase().startsWith(cleanId) && n.endsWith('.log'));
        if (matches.length === 1) {
          return path.join(spillDir, matches[0]);
        }
      } catch {
        // ignore
      }
    }
  }

  // Direct file path compatibility (absolute or relative existing file)
  const resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  } catch {
    // ignore
  }

  return null;
}

function parseLineRange(
  spec: string | { start?: number; end?: number } | undefined,
  totalLines: number
): { start: number; end: number } | null {
  if (!spec) return null;
  if (typeof spec === 'object') {
    const start = Math.max(1, Math.trunc(spec.start ?? 1));
    const end = Math.min(totalLines, Math.trunc(spec.end ?? totalLines));
    return { start, end: Math.max(start, end) };
  }
  const s = spec.trim();
  if (!s) return null;

  // Formats: "10-80", "10:80", "42", "10-", "-80"
  const rangeMatch = /^(\d*)\s*[-:]\s*(\d*)$/.exec(s);
  if (rangeMatch) {
    const start = rangeMatch[1] ? Math.max(1, parseInt(rangeMatch[1], 10)) : 1;
    const end = rangeMatch[2] ? Math.min(totalLines, parseInt(rangeMatch[2], 10)) : totalLines;
    return { start, end: Math.max(start, end) };
  }
  const singleMatch = /^(\d+)$/.exec(s);
  if (singleMatch) {
    const n = Math.max(1, Math.min(totalLines, parseInt(singleMatch[1], 10)));
    return { start: n, end: n };
  }
  return null;
}

function buildGrepRegex(pattern: string, ignoreCase = true): RegExp {
  const flags = ignoreCase ? 'i' : '';
  try {
    return new RegExp(pattern, flags);
  } catch {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, flags);
  }
}

/**
 * Losslessly recalls slices from a Shadow Spill file by short ID (or legacy path),
 * supporting `--lines start-end`, `--grep <pattern>` + `-C/--context <n>`, `--head <n>`, and `--tail <n>`.
 */
export function recallSpill(
  idOrPath: string,
  opts: RecallOptions & { homeDir?: string } = {}
): RecallResult {
  const homeDir = opts.homeDir ?? getHomeDir();
  const resolved = resolveSpillPath(homeDir, idOrPath);
  if (!resolved) {
    return {
      found: false,
      error: `Spill "${idOrPath}" not found in ${getSpillDir(homeDir)} (or expired after 24h TTL / evicted).`,
      totalLines: 0,
      returnedLines: 0,
      truncated: false,
      content: '',
    };
  }

  let rawText = '';
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
    rawText = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    return {
      found: false,
      error: `Failed to read spill file ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
      totalLines: 0,
      returnedLines: 0,
      truncated: false,
      content: '',
    };
  }

  const parsed = parseSpillFileContent(rawText, resolved, {
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
  });
  const allLines = parsed.body.length === 0 ? [] : parsed.body.split('\n');
  const totalLines = allLines.length;

  // Step 1: Narrow to requested 1-based line range (if provided)
  let sliceStart = 1;
  let sliceEnd = totalLines;
  if (opts.lines !== undefined) {
    const range = parseLineRange(opts.lines, totalLines);
    if (!range) {
      return {
        found: true,
        id: parsed.metadata.id,
        filePath: resolved,
        metadata: parsed.metadata,
        totalLines,
        returnedLines: 0,
        truncated: false,
        error: `Invalid line range "${String(opts.lines)}" (expected e.g. 1-80 or 42).`,
        content: '',
      };
    }
    sliceStart = range.start;
    sliceEnd = range.end;
  }

  const numbered: Array<{ lineNo: number; text: string }> = [];
  for (let ln = sliceStart; ln <= sliceEnd && ln <= totalLines; ln++) {
    numbered.push({ lineNo: ln, text: allLines[ln - 1] });
  }

  // Step 2: Apply --grep + --context
  if (opts.grep !== undefined && opts.grep !== '') {
    const re = buildGrepRegex(opts.grep, opts.ignoreCase !== false);
    const ctx = Math.max(0, Math.min(50, Math.trunc(opts.context ?? 0)));
    const matchIndices: number[] = [];
    for (let i = 0; i < numbered.length; i++) {
      if (re.test(numbered[i].text)) {
        matchIndices.push(i);
      }
    }

    if (matchIndices.length === 0) {
      return {
        found: true,
        id: parsed.metadata.id,
        filePath: resolved,
        metadata: parsed.metadata,
        totalLines,
        returnedLines: 0,
        matchedCount: 0,
        truncated: false,
        content: '',
      };
    }

    const matchSet = new Set(matchIndices);
    const included = new Set<number>();
    for (const idx of matchIndices) {
      const lo = Math.max(0, idx - ctx);
      const hi = Math.min(numbered.length - 1, idx + ctx);
      for (let j = lo; j <= hi; j++) included.add(j);
    }

    const sortedIdx = [...included].sort((a, b) => a - b);
    const maxLines = opts.all ? Number.POSITIVE_INFINITY : (opts.maxLines ?? 400);
    const outLines: string[] = [];
    let prevIdx = -1;
    let returned = 0;
    let truncated = false;

    for (const idx of sortedIdx) {
      if (returned >= maxLines) {
        truncated = true;
        break;
      }
      if (prevIdx !== -1 && idx > prevIdx + 1) {
        outLines.push('--');
      }
      const entry = numbered[idx];
      const marker = matchSet.has(idx) ? ':' : '-';
      outLines.push(`${entry.lineNo}${marker} ${entry.text}`);
      prevIdx = idx;
      returned++;
    }

    return {
      found: true,
      id: parsed.metadata.id,
      filePath: resolved,
      metadata: parsed.metadata,
      totalLines,
      returnedLines: returned,
      matchedCount: matchIndices.length,
      truncated,
      content: outLines.join('\n'),
    };
  }

  // Step 3: Apply --head / --tail
  if (opts.head !== undefined || opts.tail !== undefined) {
    const headN = opts.head !== undefined ? Math.max(0, Math.trunc(opts.head)) : 0;
    const tailN = opts.tail !== undefined ? Math.max(0, Math.trunc(opts.tail)) : 0;

    let selected: Array<{ lineNo: number; text: string } | null> = [];
    if (opts.head !== undefined && opts.tail !== undefined) {
      if (headN + tailN >= numbered.length) {
        selected = numbered;
      } else {
        selected = [
          ...numbered.slice(0, headN),
          null,
          ...numbered.slice(numbered.length - tailN),
        ];
      }
    } else if (opts.head !== undefined) {
      selected = numbered.slice(0, headN);
    } else {
      selected = tailN > 0 ? numbered.slice(-tailN) : [];
    }

    const out = selected.map((item) => (item === null ? '...' : `${item.lineNo}: ${item.text}`));
    const returnedLines = selected.filter((x) => x !== null).length;
    return {
      found: true,
      id: parsed.metadata.id,
      filePath: resolved,
      metadata: parsed.metadata,
      totalLines,
      returnedLines,
      truncated: returnedLines < numbered.length,
      content: out.join('\n'),
    };
  }

  // Step 4: Explicit --lines returns the full requested slice; otherwise cap at maxLines (default 200) unless --all
  const effectiveMax =
    opts.lines !== undefined || opts.all ? Number.POSITIVE_INFINITY : (opts.maxLines ?? 200);
  const sliced = numbered.slice(0, effectiveMax);
  const truncated = sliced.length < numbered.length;
  const content = sliced.map((e) => `${e.lineNo}: ${e.text}`).join('\n');

  return {
    found: true,
    id: parsed.metadata.id,
    filePath: resolved,
    metadata: parsed.metadata,
    totalLines,
    returnedLines: sliced.length,
    truncated,
    content,
  };
}
