import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Lang } from '../types.js';
import { estimateTokens, estimateTokensFromBytes } from '../utils/tokens.js';
import { formatTokens } from '../utils/format.js';
import { t } from '../i18n.js';
import {
  resolveParserEngine,
  type DigestEngineMode,
  type DigestSymbol,
  type ParsedImport,
  type ParseFileResult,
} from './engine.js';
import { lexerParserEngine } from './lexer-parser.js';

export type {
  DigestEngineMode,
  DigestSymbol,
  ParsedImport,
  ParseFileOptions,
  ParseFileResult,
  ParserEngine,
} from './engine.js';

export interface DigestFileEntry {
  relativePath: string;
  absolutePath: string;
  language: string;
  bytes: number;
  lines: number;
  rawTokens: number;
  symbols: DigestSymbol[];
  imports?: string[];
  summaryNote?: string;
}

export interface DigestDependencyEdge {
  from: string;
  to: string;
}

export interface DigestHotspot {
  path: string;
  importedBy: number;
}

export interface DigestResult {
  kind: 'directory' | 'file';
  targetPath: string;
  displayName: string;
  maxTokens: number;
  engine?: string;
  totalFiles: number;
  skippedIgnored: number;
  skippedBinary: number;
  rawBytes: number;
  rawLines: number;
  rawTokens: number;
  digestTokens: number;
  savedPct: number;
  omittedFiles: number;
  files: DigestFileEntry[];
  dependencies?: DigestDependencyEdge[];
  hotspots?: DigestHotspot[];
  markdown: string;
}

export interface DigestOptions {
  maxTokens?: number;
  lang?: Lang;
  engine?: DigestEngineMode;
}

export interface GitignoreRule {
  baseRel: string; // POSIX relative directory of the .gitignore file ('' for root)
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.svelte-kit',
  'vendor',
  'target',
]);

const SKIP_FILE_REGEX =
  /(?:^|[/\\])(?:\.DS_Store|Thumbs\.db|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|.*\.min\.(?:js|css)|.*\.js\.map|.*\.css\.map)$/i;

const BINARY_EXT_REGEX =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic|pdf|mp4|mov|webm|mkv|avi|mp3|wav|m4a|flac|ogg|zip|tar|gz|bz2|xz|7z|rar|dmg|iso|woff2?|ttf|otf|eot|sqlite3?|db|docx?|xlsx?|pptx?|parquet|wasm|exe|dll|so|dylib|a|o|obj|jar|war|ear|pyc|pyo|class|bin|dat)$/i;

const LOG_ERR_REGEX =
  /(?:\b(?:error|err|fail|failed|failure|exception|traceback|panic|fatal|critical|assertionerror)\b|\bTS\d{4}:|\bERR!)/i;

const MANIFEST_BASENAMES = new Set([
  'readme.md',
  'readme',
  'package.json',
  'cargo.toml',
  'pyproject.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'cmakelists.txt',
]);

const ENTRYPOINT_STEMS = new Set([
  'index',
  'main',
  'cli',
  'app',
  'server',
  'lib',
  'mod',
  '__init__',
]);

export function resolveTargetPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  if (len === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious++;
  }
  return suspicious / len > 0.2;
}

export function detectLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return 'ts';
    case '.tsx':
      return 'tsx';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'js';
    case '.jsx':
      return 'jsx';
    case '.py':
    case '.pyi':
      return 'py';
    case '.go':
      return 'go';
    case '.rs':
      return 'rs';
    case '.java':
      return 'java';
    case '.cs':
      return 'cs';
    case '.kt':
    case '.kts':
      return 'kt';
    case '.swift':
      return 'swift';
    case '.c':
    case '.h':
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.hpp':
    case '.hh':
      return 'cpp';
    case '.md':
    case '.mdx':
      return 'md';
    case '.json':
      return 'json';
    case '.jsonl':
    case '.ndjson':
      return 'jsonl';
    case '.log':
      return 'log';
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.toml':
      return 'toml';
    case '.sql':
      return 'sql';
    case '.css':
    case '.scss':
    case '.less':
      return 'css';
    case '.csv':
    case '.tsv':
      return 'csv';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'sh';
    default:
      return ext ? ext.slice(1) : 'text';
  }
}

// ============================================================================
// Zero-dependency .gitignore parser & matcher
// ============================================================================

function escapeRegexChar(ch: string): string {
  return /[.+^$()|{}\\]/.test(ch) ? '\\' + ch : ch;
}

function compileGitignorePattern(rawPattern: string, anchored: boolean): RegExp {
  let body = '';
  let idx = 0;
  const len = rawPattern.length;

  while (idx < len) {
    if (rawPattern.startsWith('**/', idx)) {
      body += '(?:.*/)?';
      idx += 3;
      continue;
    }
    if (rawPattern.startsWith('/**', idx) && idx + 3 === len) {
      body += '(?:/.*)?';
      idx += 3;
      continue;
    }
    if (rawPattern.startsWith('**', idx)) {
      body += '.*';
      idx += 2;
      continue;
    }
    const ch = rawPattern[idx];
    if (ch === '*') {
      body += '[^/]*';
      idx++;
    } else if (ch === '?') {
      body += '[^/]';
      idx++;
    } else if (ch === '[') {
      const closeIdx = rawPattern.indexOf(']', idx + 1);
      if (closeIdx !== -1) {
        let cls = rawPattern.slice(idx + 1, closeIdx);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        body += '[' + cls + ']';
        idx = closeIdx + 1;
      } else {
        body += '\\[';
        idx++;
      }
    } else if (ch === '\\' && idx + 1 < len) {
      body += escapeRegexChar(rawPattern[idx + 1]);
      idx += 2;
    } else {
      body += escapeRegexChar(ch);
      idx++;
    }
  }

  return anchored ? new RegExp('^' + body + '$') : new RegExp('(?:^|/)' + body + '$');
}

export function parseGitignoreContent(content: string, baseRel = ''): GitignoreRule[] {
  const normalizedBase = baseRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const rules: GitignoreRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    // Strip unescaped trailing spaces
    let line = rawLine.replace(/(?<!\\)\s+$/, '');
    if (!line) continue;
    if (line.startsWith('#')) continue;

    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }

    if (!line) continue;

    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.replace(/\/+$/, '');
    }
    if (!line) continue;

    let anchored = false;
    if (line.startsWith('**/')) {
      line = line.slice(3);
      anchored = false;
    } else if (line.startsWith('/')) {
      line = line.slice(1);
      anchored = true;
    } else if (line.includes('/')) {
      anchored = true;
    }
    if (!line) continue;

    try {
      const regex = compileGitignorePattern(line, anchored);
      rules.push({
        baseRel: normalizedBase,
        raw: rawLine.trim(),
        negated,
        dirOnly,
        regex,
      });
    } catch {
      // Ignore malformed patterns gracefully
    }
  }

  return rules;
}

export function isPathIgnoredByGitignore(
  relPath: string,
  isDir: boolean,
  rules: GitignoreRule[]
): boolean {
  if (rules.length === 0) return false;
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm) return false;

  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let subRel: string;
    if (!rule.baseRel) {
      subRel = norm;
    } else if (norm === rule.baseRel) {
      continue;
    } else if (norm.startsWith(rule.baseRel + '/')) {
      subRel = norm.slice(rule.baseRel.length + 1);
    } else {
      continue;
    }

    if (rule.regex.test(subRel)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function loadDirGitignore(dir: string, baseRel: string): GitignoreRule[] {
  const giPath = path.join(dir, '.gitignore');
  try {
    if (fs.existsSync(giPath) && fs.statSync(giPath).isFile()) {
      const content = fs.readFileSync(giPath, 'utf8');
      return parseGitignoreContent(content, baseRel);
    }
  } catch {
    // ignore unreadable .gitignore
  }
  return [];
}

// ============================================================================
// Non-code / config / doc extractors (Markdown, JSON, Logs, SQL, YAML, etc.)
// ============================================================================

function cleanLabel(s: string, maxLen = 88): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, maxLen - 1).trimEnd() + '…';
}

function extractMarkdownSymbols(lines: string[]): DigestSymbol[] {
  const symbols: DigestSymbol[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (m) {
      const heading = m[2].replace(/\s+#+$/, '').trim();
      symbols.push({
        line: i + 1,
        kind: 'heading',
        name: heading,
        label: cleanLabel(`${m[1]} ${heading}`),
      });
    }
  }
  return symbols;
}

function summarizeJsonValue(val: unknown): string {
  if (val === null) return 'null';
  if (Array.isArray(val)) {
    if (val.length === 0) return '[]';
    const first = val[0];
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const sampleKeys = Object.keys(first as Record<string, unknown>).slice(0, 3).join(', ');
      return `[${val.length} items; keys: ${sampleKeys}${Object.keys(first as Record<string, unknown>).length > 3 ? ', …' : ''}]`;
    }
    return `[${val.length} items]`;
  }
  if (typeof val === 'object') {
    const keys = Object.keys(val as Record<string, unknown>);
    return `{${keys.length} keys}`;
  }
  if (typeof val === 'string') {
    return val.length <= 28 ? JSON.stringify(val) : `string(${val.length} chars)`;
  }
  return String(val);
}

function extractJsonSymbols(text: string, lines: string[]): { symbols: DigestSymbol[]; summaryNote?: string } {
  const symbols: DigestSymbol[] = [];
  const keyLineMap = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s{0,4}"([^"\\]+)"\s*:/.exec(lines[i]);
    if (m && !keyLineMap.has(m[1])) {
      keyLineMap.set(m[1], i + 1);
    }
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      const summary = summarizeJsonValue(parsed);
      symbols.push({ line: 1, endLine: lines.length, kind: 'key', name: 'root', label: `root ${summary}` });
      return { symbols, summaryNote: `JSON Array ${summary}` };
    }
    if (parsed && typeof parsed === 'object') {
      const entries = Object.entries(parsed as Record<string, unknown>);
      for (const [k, v] of entries.slice(0, 60)) {
        symbols.push({
          line: keyLineMap.get(k) ?? 1,
          kind: 'key',
          name: k,
          label: cleanLabel(`"${k}": ${summarizeJsonValue(v)}`),
        });
      }
      const extra = entries.length > 60 ? ` (+${entries.length - 60} more keys)` : '';
      return { symbols, summaryNote: `JSON Object (${entries.length} top-level keys${extra})` };
    }
  } catch {
    for (const [k, ln] of [...keyLineMap.entries()].slice(0, 40)) {
      symbols.push({ line: ln, kind: 'key', name: k, label: `"${k}"` });
    }
  }
  return { symbols };
}

function extractLogSymbols(lines: string[]): { symbols: DigestSymbol[]; summaryNote: string } {
  const symbols: DigestSymbol[] = [];
  let totalErrors = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (LOG_ERR_REGEX.test(line)) {
      totalErrors++;
      if (symbols.length < 35) {
        symbols.push({
          line: i + 1,
          endLine: i + 1,
          kind: 'error',
          label: cleanLabel(line, 92),
        });
      }
    }
  }
  const summaryNote =
    totalErrors > 0
      ? `Log: ${lines.length.toLocaleString('en-US')} lines · ${totalErrors} error/exception line(s) indexed`
      : `Log: ${lines.length.toLocaleString('en-US')} lines · 0 error keywords detected`;
  return { symbols, summaryNote };
}

function extractOtherSymbols(language: string, lines: string[]): { symbols: DigestSymbol[]; summaryNote?: string } {
  const symbols: DigestSymbol[] = [];
  if (language === 'sql') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const m =
        /^(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|INDEX|UNIQUE\s+INDEX|FUNCTION|TRIGGER|PROCEDURE|TYPE)|ALTER\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+)/i.exec(
          trimmed
        );
      if (m) {
        symbols.push({
          line: i + 1,
          kind: 'sql',
          name: m[1].replace(/["`]/g, ''),
          label: cleanLabel(trimmed.replace(/\s*\([\s\S]*$/, '')),
        });
      }
    }
  } else if (language === 'yaml') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(lines[i]);
      if (m && !lines[i].startsWith('#')) {
        symbols.push({
          line: i + 1,
          kind: 'key',
          name: m[1],
          label: cleanLabel(`${m[1]}:${m[2] ? ' ' + m[2] : ''}`),
        });
      }
    }
  } else if (language === 'toml') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^\[[^\]]+\]$/.test(trimmed)) {
        symbols.push({
          line: i + 1,
          kind: 'section',
          name: trimmed.slice(1, -1).trim(),
          label: cleanLabel(trimmed),
        });
      }
    }
  } else if (language === 'sh') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(?:function\s+)?([A-Za-z_]\w*)\s*\(\s*\)\s*\{?/.exec(lines[i].trim());
      if (m) symbols.push({ line: i + 1, kind: 'fn', name: m[1], label: `${m[1]}()` });
    }
  } else if (language === 'css') {
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (raw[0] === ' ' || raw[0] === '\t') continue;
      const trimmed = raw.trim();
      if (/^(?:@media|@keyframes|@layer|@supports|[.#a-zA-Z:][\w\s.,:#>~+[\]="*-]*)\s*\{/.test(trimmed)) {
        const clean = trimmed.replace(/\s*\{[\s\S]*$/, '').trim();
        symbols.push({ line: i + 1, kind: 'section', name: clean, label: cleanLabel(clean) });
      }
    }
  } else if (language === 'csv') {
    const header = lines[0]?.trim() || '';
    const cols = header ? header.split(header.includes('\t') ? '\t' : ',').length : 0;
    const rows = Math.max(0, lines.filter((l) => l.trim().length > 0).length - 1);
    if (header) symbols.push({ line: 1, endLine: 1, kind: 'section', name: 'header', label: cleanLabel(`Columns (${cols}): ${header}`) });
    return { symbols, summaryNote: `${rows.toLocaleString('en-US')} data rows × ${cols} columns` };
  } else if (language === 'jsonl') {
    const nonEmpty = lines.filter((l) => l.trim().length > 0).length;
    const errRes = extractLogSymbols(lines);
    return {
      symbols: errRes.symbols.slice(0, 20),
      summaryNote: `JSONL: ${nonEmpty.toLocaleString('en-US')} records`,
    };
  } else {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (LOG_ERR_REGEX.test(trimmed) && symbols.length < 25) {
        symbols.push({ line: i + 1, endLine: i + 1, kind: 'error', label: cleanLabel(trimmed, 92) });
      }
    }
  }
  return { symbols };
}

function attachFallbackLineRanges(symbols: DigestSymbol[], totalLines: number): DigestSymbol[] {
  if (symbols.length === 0) return symbols;
  return symbols.map((sym, idx) => {
    if (typeof sym.endLine === 'number' && sym.endLine >= sym.line) {
      return sym;
    }
    const next = symbols[idx + 1];
    const endLine = next ? Math.max(sym.line, next.line - 1) : Math.max(sym.line, totalLines);
    return { ...sym, endLine };
  });
}

/**
 * Parses source text using the configured Tier-0 / Tier-1 engine if the language is supported,
 * falling back to structured extractors for docs/configs/logs.
 */
export function parseFileWithEngine(
  text: string,
  language: string,
  opts?: { filePath?: string; includeMethods?: boolean; engine?: DigestEngineMode }
): ParseFileResult & { summaryNote?: string } {
  const mode: DigestEngineMode = opts?.engine ?? 'auto';
  const engine = resolveParserEngine(mode, language, lexerParserEngine);
  if (engine) {
    return engine.parse(text, language, {
      filePath: opts?.filePath,
      includeMethods: opts?.includeMethods,
    });
  }

  const lines = text.split('\n');
  let symbols: DigestSymbol[] = [];
  let summaryNote: string | undefined;

  if (language === 'md') {
    symbols = extractMarkdownSymbols(lines);
  } else if (language === 'json') {
    const r = extractJsonSymbols(text, lines);
    symbols = r.symbols;
    summaryNote = r.summaryNote;
  } else if (language === 'log') {
    const r = extractLogSymbols(lines);
    symbols = r.symbols;
    summaryNote = r.summaryNote;
  } else {
    const r = extractOtherSymbols(language, lines);
    symbols = r.symbols;
    summaryNote = r.summaryNote;
  }

  if (language !== 'log') {
    symbols = attachFallbackLineRanges(symbols, lines.length);
  }

  return {
    symbols,
    imports: [],
    engine: 'structured',
    summaryNote,
  };
}

function analyzeFile(
  absolutePath: string,
  relativePath: string,
  singleFileMode: boolean,
  engineMode: DigestEngineMode
): { entry: DigestFileEntry; parsedImports: ParsedImport[]; usedEngine: string } | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(absolutePath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  const maxReadBytes = 20 * 1024 * 1024;
  let buf: Buffer;
  try {
    if (st.size <= maxReadBytes) {
      buf = fs.readFileSync(absolutePath);
    } else {
      const fd = fs.openSync(absolutePath, 'r');
      try {
        buf = Buffer.alloc(maxReadBytes);
        fs.readSync(fd, buf, 0, maxReadBytes, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return null;
  }

  if (isLikelyBinaryBuffer(buf)) return null;

  const text = buf.toString('utf8');
  const lines = text.split('\n');
  const language = detectLanguage(absolutePath);
  const rawTokens = st.size > maxReadBytes ? estimateTokensFromBytes(st.size) : estimateTokens(text);

  const parsed = parseFileWithEngine(text, language, {
    filePath: absolutePath,
    includeMethods: singleFileMode,
    engine: engineMode,
  });

  // Deduplicate raw import specifiers while preserving order
  const uniqueImports: string[] = [];
  const seenImp = new Set<string>();
  for (const imp of parsed.imports) {
    if (imp.specifier && !seenImp.has(imp.specifier)) {
      seenImp.add(imp.specifier);
      uniqueImports.push(imp.specifier);
    }
  }

  const entry: DigestFileEntry = {
    relativePath,
    absolutePath,
    language,
    bytes: st.size,
    lines: lines.length,
    rawTokens,
    symbols: parsed.symbols,
    ...(uniqueImports.length > 0 ? { imports: uniqueImports } : {}),
    ...(parsed.summaryNote ? { summaryNote: parsed.summaryNote } : {}),
  };

  return {
    entry,
    parsedImports: parsed.imports,
    usedEngine: parsed.engine,
  };
}

// ============================================================================
// Internal Module Dependency Graph & Entrypoint / Hotspot Priority Ranking
// ============================================================================

function resolveInternalImportTarget(
  fromFile: DigestFileEntry,
  specifier: string,
  fileSet: Set<string>,
  dirToFiles: Map<string, string[]>
): string | null {
  const fromDir = path.posix.dirname(fromFile.relativePath);
  const lang = fromFile.language;

  const tryCandidates = (candidates: string[]): string | null => {
    for (const c of candidates) {
      const norm = path.posix.normalize(c).replace(/^\.\//, '');
      if (norm !== fromFile.relativePath && fileSet.has(norm)) {
        return norm;
      }
    }
    return null;
  };

  // TS/JS relative imports (handles ESM `.js` -> `.ts` rewriting)
  if (lang === 'ts' || lang === 'tsx' || lang === 'js' || lang === 'jsx') {
    if (!specifier.startsWith('.')) return null;
    const rawJoined = path.posix.normalize(fromDir === '.' ? specifier : path.posix.join(fromDir, specifier));
    const strippedJs = rawJoined.replace(/\.(?:m?js|cjs|jsx)$/, '');
    const strippedTs = rawJoined.replace(/\.(?:m?ts|cts|tsx)$/, '');
    const bases = [...new Set([rawJoined, strippedJs, strippedTs])];
    const exts = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
    const cands: string[] = [];
    for (const b of bases) {
      for (const ext of exts) cands.push(b + ext);
      cands.push(b + '/index.ts', b + '/index.tsx', b + '/index.js', b + '/index.jsx');
    }
    return tryCandidates(cands);
  }

  // Python imports (relative `.foo` / `..bar` and local package `pkg.mod`)
  if (lang === 'py') {
    if (specifier.startsWith('.')) {
      const m = /^(\.+)(.*)$/.exec(specifier);
      if (!m) return null;
      const dots = m[1].length;
      const rest = m[2].replace(/\./g, '/');
      let baseDir = fromDir === '.' ? '' : fromDir;
      for (let d = 1; d < dots; d++) {
        baseDir = baseDir.includes('/') ? baseDir.slice(0, baseDir.lastIndexOf('/')) : '';
      }
      const joined = baseDir ? (rest ? `${baseDir}/${rest}` : baseDir) : rest;
      if (!joined) return null;
      return tryCandidates([`${joined}.py`, `${joined}/__init__.py`]);
    }
    const modPath = specifier.replace(/\./g, '/');
    return tryCandidates([
      `${modPath}.py`,
      `${modPath}/__init__.py`,
      `src/${modPath}.py`,
      `src/${modPath}/__init__.py`,
    ]);
  }

  // Rust `use` and `mod`
  if (lang === 'rs') {
    if (specifier.startsWith('./')) {
      const relMod = specifier.slice(2);
      const base = fromDir === '.' ? relMod : `${fromDir}/${relMod}`;
      return tryCandidates([`${base}.rs`, `${base}/mod.rs`]);
    }
    if (specifier.startsWith('crate::') || specifier.startsWith('super::') || specifier.startsWith('self::')) {
      const clean = specifier.replace(/::\{[\s\S]*$/, '').replace(/::\*$/, '');
      const parts = clean.split('::').filter(Boolean);
      const root = parts[0];
      const rest = parts.slice(1);
      const cands: string[] = [];
      let baseDir = fromDir === '.' ? '' : fromDir;
      if (root === 'super') {
        baseDir = baseDir.includes('/') ? baseDir.slice(0, baseDir.lastIndexOf('/')) : '';
      }
      for (let cut = rest.length; cut >= 1; cut--) {
        const sub = rest.slice(0, cut).join('/');
        if (root === 'crate') {
          cands.push(`src/${sub}.rs`, `src/${sub}/mod.rs`, `${sub}.rs`, `${sub}/mod.rs`);
        } else {
          const joined = baseDir ? `${baseDir}/${sub}` : sub;
          cands.push(`${joined}.rs`, `${joined}/mod.rs`);
        }
      }
      return tryCandidates(cands);
    }
    return null;
  }

  // Go package imports (match local package directories by trailing path suffix)
  if (lang === 'go') {
    const segs = specifier.split('/').filter(Boolean);
    for (let start = 0; start < segs.length; start++) {
      const suffix = segs.slice(start).join('/');
      const dirFiles = dirToFiles.get(suffix);
      if (dirFiles && dirFiles.length > 0) {
        const target = dirFiles.find((p) => p !== fromFile.relativePath);
        if (target) return target;
      }
    }
    return null;
  }

  // C / C++ `#include "local.h"`
  if (lang === 'cpp' || lang === 'c' || lang === 'h') {
    const base = fromDir === '.' ? specifier : path.posix.join(fromDir, specifier);
    return tryCandidates([base, specifier, `include/${specifier}`, `src/${specifier}`]);
  }

  return null;
}

function buildDependencyGraph(files: DigestFileEntry[]): {
  edges: DigestDependencyEdge[];
  inDegree: Map<string, number>;
  outMap: Map<string, string[]>;
  hotspots: DigestHotspot[];
} {
  const fileSet = new Set<string>(files.map((f) => f.relativePath));
  const dirToFiles = new Map<string, string[]>();
  for (const f of files) {
    const dir = path.posix.dirname(f.relativePath);
    const key = dir === '.' ? '' : dir;
    const list = dirToFiles.get(key) ?? [];
    list.push(f.relativePath);
    dirToFiles.set(key, list);
  }

  const edges: DigestDependencyEdge[] = [];
  const inDegree = new Map<string, number>();
  const outMap = new Map<string, string[]>();

  for (const f of files) {
    if (!f.imports || f.imports.length === 0) continue;
    const seenTargets = new Set<string>();
    const targets: string[] = [];
    for (const spec of f.imports) {
      const target = resolveInternalImportTarget(f, spec, fileSet, dirToFiles);
      if (target && !seenTargets.has(target)) {
        seenTargets.add(target);
        targets.push(target);
        edges.push({ from: f.relativePath, to: target });
        inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
      }
    }
    if (targets.length > 0) {
      outMap.set(f.relativePath, targets);
    }
  }

  const hotspots: DigestHotspot[] = [...inDegree.entries()]
    .map(([p, importedBy]) => ({ path: p, importedBy }))
    .sort((a, b) => b.importedBy - a.importedBy || a.path.localeCompare(b.path));

  return { edges, inDegree, outMap, hotspots };
}

function computeFilePriorityScore(file: DigestFileEntry, inDegree: Map<string, number>): number {
  const norm = file.relativePath.replace(/\\/g, '/');
  const depth = norm.split('/').length - 1;
  const baseLower = path.posix.basename(norm).toLowerCase();
  const ext = path.posix.extname(baseLower);
  const stem = ext ? baseLower.slice(0, -ext.length) : baseLower;
  const importedCount = inDegree.get(norm) ?? 0;

  let score = 0;

  // 1. Project manifests & READMEs (highest when near root)
  if (MANIFEST_BASENAMES.has(baseLower)) {
    score += Math.max(300, 1200 - depth * 220);
  }

  // 2. Entrypoint files (`index.*`, `main.*`, `cli.*`, `app.*`, `server.*`, `lib.*`, `mod.*`)
  if (ENTRYPOINT_STEMS.has(stem)) {
    score += Math.max(250, 950 - depth * 120);
  }

  // 3. Internal hotspot popularity (number of internal modules importing this file)
  score += importedCount * 160;

  // 4. Mild bonus for shallower architectural files & symbol richness
  score += Math.max(0, 60 - depth * 12);
  score += Math.min(file.symbols.length, 25);

  return score;
}

// ============================================================================
// Rendering
// ============================================================================

function formatLineRange(sym: DigestSymbol): string {
  if (sym.endLine && sym.endLine > sym.line) {
    return `L${sym.line}-${sym.endLine}`;
  }
  return `L${sym.line}`;
}

function renderDigestBody(
  kind: 'directory' | 'file',
  displayName: string,
  targetPath: string,
  files: DigestFileEntry[],
  stats: {
    totalFiles: number;
    skippedIgnored: number;
    skippedBinary: number;
    rawBytes: number;
    rawLines: number;
    rawTokens: number;
  },
  depGraph: {
    edges: DigestDependencyEdge[];
    inDegree: Map<string, number>;
    outMap: Map<string, string[]>;
    hotspots: DigestHotspot[];
  },
  maxSymbolsPerFile: number,
  maxOutlineFiles: number,
  maxDepLines: number,
  lang: Lang
): { markdown: string; omittedFiles: number } {
  const out: string[] = [];
  const omittedFiles = Math.max(0, files.length - maxOutlineFiles);
  const shownFiles = files.slice(0, maxOutlineFiles);

  if (kind === 'file' && files.length === 1) {
    const f = files[0];
    out.push(`# Smart File Digest: \`${displayName}\``);
    out.push(
      `- **Path**: \`${targetPath}\` · **Language**: \`${f.language}\` · **Size**: ${f.lines.toLocaleString('en-US')} lines (~${formatTokens(f.rawTokens)} raw tok)`
    );
    if (f.summaryNote) {
      out.push(`- **Summary**: ${f.summaryNote}`);
    }
    if (f.imports && f.imports.length > 0) {
      const shownImps = f.imports.slice(0, 10).map((s) => `\`${s}\``).join(', ');
      const extra = f.imports.length > 10 ? ` (+${f.imports.length - 10})` : '';
      out.push(`- **Imports** (${f.imports.length}): ${shownImps}${extra}`);
    }
    out.push('');
    out.push(`## ${t(lang, 'Structural Outline (exact 1-based line ranges)', '结构化行号大纲（精确 1-based 行号区间）')}`);
    if (f.symbols.length === 0) {
      out.push(
        t(
          lang,
          '- _(No top-level symbols/headings detected; read targeted line slices with StartLine/EndLine or `tokenfat read file:1-80`.)_',
          '- _（未检测到顶层符号/标题；可用行号分片或 `tokenfat read file:1-80` 直接读取完整内容。）_'
        )
      );
    } else {
      const cap = Math.max(1, maxSymbolsPerFile);
      for (const sym of f.symbols.slice(0, cap)) {
        const range = formatLineRange(sym);
        const indent = sym.parent && sym.kind === 'method' ? '  ' : '';
        out.push(`${indent}- \`${range}\` ${sym.label}`);
      }
      if (f.symbols.length > cap) {
        out.push(`- _... (+${f.symbols.length - cap} more entries omitted to fit budget)_`);
      }
    }
    out.push('');
    out.push(
      t(
        lang,
        '> Tip: Read any symbol directly with `tokenfat read <file>#<Symbol>` or exact `Lstart-end` range — zero full-file bloat.',
        '> 提示：可用 `tokenfat read <file>#<Symbol>` 或精确 `L起始-结束` 行号区间直读目标符号，零整文件膨胀。'
      )
    );
    return { markdown: out.join('\n') + '\n', omittedFiles: 0 };
  }

  // Directory digest
  out.push(`# Smart Folder Digest: \`${displayName}/\``);
  out.push(
    `- **Path**: \`${targetPath}\` · **Files**: ${stats.totalFiles} source/text (${stats.rawLines.toLocaleString('en-US')} lines · ~${formatTokens(stats.rawTokens)} raw tok)` +
      (stats.skippedIgnored + stats.skippedBinary > 0
        ? ` · skipped ${stats.skippedIgnored} ignored, ${stats.skippedBinary} binary`
        : '')
  );
  out.push('');
  out.push(`## ${t(lang, 'File Map & Structural Outlines', '目录文件索引与符号行号地图')}`);

  for (const f of shownFiles) {
    const inDeg = depGraph.inDegree.get(f.relativePath) ?? 0;
    const hotBadge = inDeg >= 2 ? ` · ←${inDeg}` : '';
    out.push(
      `- **\`${f.relativePath}\`** (${f.lines} lines · ~${formatTokens(f.rawTokens)} tok${hotBadge})${f.summaryNote ? ` — ${f.summaryNote}` : ''}`
    );
    if (maxSymbolsPerFile > 0 && f.symbols.length > 0) {
      const cap = Math.min(f.symbols.length, maxSymbolsPerFile);
      for (let i = 0; i < cap; i++) {
        const sym = f.symbols[i];
        const range = formatLineRange(sym);
        out.push(`  - \`${range}\` ${sym.label}`);
      }
      if (f.symbols.length > cap) {
        out.push(`  - _... +${f.symbols.length - cap} more_`);
      }
    }
  }

  if (omittedFiles > 0) {
    out.push(
      `- _... and ${omittedFiles} more lower-priority file(s) omitted to stay within maxTokens budget (entrypoints & hotspots preserved)._`
    );
  }

  // Compact Module Dependencies section (only when internal dependency edges exist and budget allows)
  if (maxDepLines > 0 && depGraph.edges.length > 0) {
    out.push('');
    out.push(`## ${t(lang, 'Module Dependencies', '模块依赖拓扑')}`);
    if (depGraph.hotspots.length > 0) {
      const topHot = depGraph.hotspots
        .slice(0, 5)
        .map((h) => `\`${h.path}\` (←${h.importedBy})`)
        .join(', ');
      out.push(`- **${t(lang, 'Core Hotspots', '核心热点模块')}**: ${topHot}`);
    }
    const edgeEntries = [...depGraph.outMap.entries()].sort(
      (a, b) =>
        (depGraph.inDegree.get(b[0]) ?? 0) - (depGraph.inDegree.get(a[0]) ?? 0) ||
        b[1].length - a[1].length ||
        a[0].localeCompare(b[0])
    );
    const shownEdges = edgeEntries.slice(0, maxDepLines);
    for (const [from, targets] of shownEdges) {
      const shownTargets = targets.slice(0, 5).map((tgt) => `\`${tgt}\``).join(', ');
      const extra = targets.length > 5 ? ` (+${targets.length - 5})` : '';
      out.push(`- \`${from}\` → ${shownTargets}${extra}`);
    }
    if (edgeEntries.length > shownEdges.length) {
      out.push(`- _... +${edgeEntries.length - shownEdges.length} more module edge groups_`);
    }
  }

  out.push('');
  out.push(
    t(
      lang,
      '> Tip: Jump straight to any symbol via `tokenfat read <file>#<Symbol>` or exact `Lstart-end` line ranges — zero guesswork.',
      '> 提示：可用 `tokenfat read <file>#<Symbol>` 或精确 `L起始-结束` 行号直读完整实现，零盲扫不爆上下文。'
    )
  );

  return { markdown: out.join('\n') + '\n', omittedFiles };
}

/**
 * Generates a fast, zero-dependency, line-indexed structural digest of a whole directory or a large single file.
 */
export function digestTarget(
  rawTargetPath: string,
  opts?: DigestOptions
): DigestResult {
  const targetPath = resolveTargetPath(rawTargetPath);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Target path does not exist: ${targetPath}`);
  }
  const st = fs.statSync(targetPath);
  const maxTokens = Math.max(400, Math.min(50_000, Math.round(opts?.maxTokens ?? 4000)));
  const lang: Lang = opts?.lang ?? 'en';
  const engineMode: DigestEngineMode = opts?.engine ?? 'auto';

  let skippedIgnored = 0;
  let skippedBinary = 0;
  let usedEngine: string = engineMode === 'lexer' ? 'lexer' : 'lexer';
  const files: DigestFileEntry[] = [];

  if (st.isFile()) {
    const analyzed = analyzeFile(targetPath, path.basename(targetPath), true, engineMode);
    if (!analyzed) {
      throw new Error(`Target file appears to be binary or unreadable: ${targetPath}`);
    }
    files.push(analyzed.entry);
    usedEngine = analyzed.usedEngine;
  } else if (st.isDirectory()) {
    const MAX_WALK_FILES = 1500;
    const visit = (dir: string, depth: number, inheritedRules: GitignoreRule[]): void => {
      if (depth > 12 || files.length >= MAX_WALK_FILES) return;
      const baseRel = depth === 0 ? '' : path.relative(targetPath, dir).replace(/\\/g, '/');
      const localRules = loadDirGitignore(dir, baseRel);
      const activeRules = localRules.length > 0 ? [...inheritedRules, ...localRules] : inheritedRules;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (files.length >= MAX_WALK_FILES) break;
        const full = path.join(dir, ent.name);
        const rel = path.relative(targetPath, full).replace(/\\/g, '/');

        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name) || isPathIgnoredByGitignore(rel, true, activeRules)) {
            skippedIgnored++;
            continue;
          }
          visit(full, depth + 1, activeRules);
        } else if (ent.isFile()) {
          if (SKIP_FILE_REGEX.test(full) || isPathIgnoredByGitignore(rel, false, activeRules)) {
            skippedIgnored++;
            continue;
          }
          if (BINARY_EXT_REGEX.test(full)) {
            skippedBinary++;
            continue;
          }
          const analyzed = analyzeFile(full, rel, false, engineMode);
          if (!analyzed) {
            skippedBinary++;
            continue;
          }
          if (analyzed.usedEngine !== 'structured') {
            usedEngine = analyzed.usedEngine;
          }
          files.push(analyzed.entry);
        }
      }
    };
    visit(targetPath, 0, []);
  } else {
    throw new Error(`Target path is neither a file nor a directory: ${targetPath}`);
  }

  const kind: 'directory' | 'file' = st.isDirectory() ? 'directory' : 'file';
  const displayName = path.basename(targetPath.replace(/[/\\]+$/, '')) || targetPath;

  // Build internal module dependency graph & prioritize entrypoints + hotspots in directory mode
  const depGraph =
    kind === 'directory'
      ? buildDependencyGraph(files)
      : { edges: [], inDegree: new Map<string, number>(), outMap: new Map<string, string[]>(), hotspots: [] };

  if (kind === 'directory' && files.length > 1) {
    files.sort((a, b) => {
      const scoreDiff =
        computeFilePriorityScore(b, depGraph.inDegree) -
        computeFilePriorityScore(a, depGraph.inDegree);
      if (scoreDiff !== 0) return scoreDiff;
      return a.relativePath.localeCompare(b.relativePath);
    });
  }

  const rawBytes = files.reduce((s, f) => s + f.bytes, 0);
  const rawLines = files.reduce((s, f) => s + f.lines, 0);
  const rawTokens = files.reduce((s, f) => s + f.rawTokens, 0);

  const stats = {
    totalFiles: files.length,
    skippedIgnored,
    skippedBinary,
    rawBytes,
    rawLines,
    rawTokens,
  };

  // Fit within maxTokens budget gracefully without dropping prioritized files unless necessary
  const tiers: Array<{ symCap: number; depCap: number }> =
    kind === 'file'
      ? [
          { symCap: 150, depCap: 0 },
          { symCap: 100, depCap: 0 },
          { symCap: 60, depCap: 0 },
          { symCap: 35, depCap: 0 },
          { symCap: 15, depCap: 0 },
        ]
      : [
          { symCap: 20, depCap: 14 },
          { symCap: 12, depCap: 12 },
          { symCap: 8, depCap: 10 },
          { symCap: 5, depCap: 8 },
          { symCap: 3, depCap: 6 },
          { symCap: 2, depCap: 5 },
          { symCap: 1, depCap: 4 },
          { symCap: 0, depCap: 4 },
          { symCap: 0, depCap: 0 },
        ];

  let bestMarkdown = '';
  let bestOmitted = 0;

  for (const tier of tiers) {
    const attempt = renderDigestBody(
      kind,
      displayName,
      targetPath,
      files,
      stats,
      depGraph,
      tier.symCap,
      files.length,
      tier.depCap,
      lang
    );
    bestMarkdown = attempt.markdown;
    bestOmitted = attempt.omittedFiles;
    if (estimateTokens(attempt.markdown) <= maxTokens) {
      break;
    }
  }

  // If even file list alone exceeds maxTokens (massive repo), trim lower-priority tail cleanly
  if (kind === 'directory' && estimateTokens(bestMarkdown) > maxTokens && files.length > 5) {
    let lo = 1;
    let hi = files.length;
    const depCapForTrim = depGraph.edges.length > 0 && maxTokens >= 600 ? 4 : 0;
    let fitted = false;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const attempt = renderDigestBody(
        kind,
        displayName,
        targetPath,
        files,
        stats,
        depGraph,
        0,
        mid,
        depCapForTrim,
        lang
      );
      if (estimateTokens(attempt.markdown) <= maxTokens) {
        lo = mid;
        bestMarkdown = attempt.markdown;
        bestOmitted = attempt.omittedFiles;
        fitted = true;
      } else {
        hi = mid - 1;
      }
    }
    if (!fitted) {
      const attempt = renderDigestBody(kind, displayName, targetPath, files, stats, depGraph, 0, lo, 0, lang);
      bestMarkdown = attempt.markdown;
      bestOmitted = attempt.omittedFiles;
    }
  }

  // Inject exact compression ratio into header line 2
  const preTokens = estimateTokens(bestMarkdown) + 12;
  const savedPct =
    rawTokens > 0 ? Math.max(0, Math.round((1 - preTokens / rawTokens) * 1000) / 10) : 0;
  const ratioLine =
    `- **${t(lang, 'Compression', '压缩效果')}**: \`${formatTokens(rawTokens)}\` raw → \`${formatTokens(preTokens)}\` digest` +
    (rawTokens > preTokens ? ` (**${savedPct.toFixed(1)}% ${t(lang, 'saved', '节省')}**)` : '');

  const mdLines = bestMarkdown.split('\n');
  mdLines.splice(2, 0, ratioLine);
  const finalMarkdown = mdLines.join('\n');
  const digestTokens = estimateTokens(finalMarkdown);
  const finalSavedPct =
    rawTokens > 0 ? Math.max(0, Math.round((1 - digestTokens / rawTokens) * 1000) / 10) : 0;

  return {
    kind,
    targetPath,
    displayName,
    maxTokens,
    engine: usedEngine,
    totalFiles: files.length,
    skippedIgnored,
    skippedBinary,
    rawBytes,
    rawLines,
    rawTokens,
    digestTokens,
    savedPct: finalSavedPct,
    omittedFiles: bestOmitted,
    files,
    ...(kind === 'directory' ? { dependencies: depGraph.edges, hotspots: depGraph.hotspots } : {}),
    markdown: finalMarkdown,
  };
}
