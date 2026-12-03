import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Lang } from '../types.js';
import { estimateTokens, estimateTokensFromBytes } from '../utils/tokens.js';
import { formatTokens } from '../utils/format.js';
import { t } from '../i18n.js';

export interface DigestSymbol {
  line: number; // 1-based
  endLine?: number; // 1-based inclusive span (populated in single-file mode)
  kind: string;
  label: string;
}

export interface DigestFileEntry {
  relativePath: string;
  absolutePath: string;
  language: string;
  bytes: number;
  lines: number;
  rawTokens: number;
  symbols: DigestSymbol[];
  summaryNote?: string;
}

export interface DigestResult {
  kind: 'directory' | 'file';
  targetPath: string;
  displayName: string;
  maxTokens: number;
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
  markdown: string;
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
]);

const SKIP_FILE_REGEX =
  /(?:^|[/\\])(?:\.DS_Store|Thumbs\.db|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|.*\.min\.(?:js|css)|.*\.js\.map|.*\.css\.map)$/i;

const BINARY_EXT_REGEX =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic|pdf|mp4|mov|webm|mkv|avi|mp3|wav|m4a|flac|ogg|zip|tar|gz|bz2|xz|7z|rar|dmg|iso|woff2?|ttf|otf|eot|sqlite3?|db|docx?|xlsx?|pptx?|parquet|wasm|exe|dll|so|dylib|a|o|obj|jar|war|ear|pyc|pyo|class|bin|dat)$/i;

const LOG_ERR_REGEX =
  /(?:\b(?:error|err|fail|failed|failure|exception|traceback|panic|fatal|critical|assertionerror)\b|\bTS\d{4}:|\bERR!)/i;

function resolveTargetPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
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

function detectLanguage(filePath: string): string {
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
    case '.hpp':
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

function cleanLabel(s: string, maxLen = 88): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, maxLen - 1).trimEnd() + '…';
}

function extractTsJsSymbols(lines: string[], includeMethods: boolean): DigestSymbol[] {
  const symbols: DigestSymbol[] = [];
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    const lineNo = i + 1;
    const isTopLevel = raw.length > 0 && raw[0] !== ' ' && raw[0] !== '\t';

    // Export declarations
    let m =
      /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(
        trimmed
      );
    if (m) {
      const sig = trimmed.replace(/\s*\{[\s\S]*$/, '').replace(/\s*=\s*\{[\s\S]*$/, '');
      symbols.push({ line: lineNo, kind: 'export', label: cleanLabel(sig) });
      continue;
    }

    // Exported const arrow fn / function / major symbol
    m = /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.+)/.exec(trimmed);
    if (m) {
      const rhs = m[2];
      const isFn = /^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|^function\b/.test(rhs);
      const tag = isFn ? `export const ${m[1]} = (...) =>` : `export const ${m[1]}`;
      symbols.push({ line: lineNo, kind: isFn ? 'fn' : 'export', label: cleanLabel(tag) });
      continue;
    }

    if (trimmed.startsWith('export default ')) {
      symbols.push({
        line: lineNo,
        kind: 'export',
        label: cleanLabel(trimmed.replace(/\s*\{[\s\S]*$/, '')),
      });
      continue;
    }

    // Non-exported top-level declarations
    if (isTopLevel) {
      m = /^(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(
        trimmed
      );
      if (m) {
        const sig = trimmed.replace(/\s*\{[\s\S]*$/, '');
        symbols.push({ line: lineNo, kind: m[1].startsWith('function') ? 'fn' : m[1], label: cleanLabel(sig) });
        continue;
      }
      m = /^const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(
        trimmed
      );
      if (m) {
        symbols.push({ line: lineNo, kind: 'fn', label: cleanLabel(`const ${m[1]} = (...) =>`) });
        continue;
      }
    } else if (includeMethods) {
      m = /^(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]+>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/.exec(
        trimmed
      );
      if (m && !/^(?:if|for|while|switch|catch|constructor|return|function)$/.test(m[1])) {
        const sig = trimmed.replace(/\s*\{[\s\S]*$/, '');
        symbols.push({ line: lineNo, kind: 'method', label: cleanLabel('  ' + sig) });
      }
    }
  }
  return symbols;
}

function extractPythonSymbols(lines: string[]): DigestSymbol[] {
  const symbols: DigestSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const m = /^(\s*)(class|async\s+def|def)\s+([A-Za-z_]\w*[^:]*):/.exec(raw);
    if (!m) continue;
    const indent = m[1].length > 0 ? '  ' : '';
    const kind = m[2] === 'class' ? 'class' : 'fn';
    symbols.push({
      line: i + 1,
      kind,
      label: cleanLabel(`${indent}${m[2]} ${m[3]}`),
    });
  }
  return symbols;
}

function extractGoSymbols(lines: string[]): DigestSymbol[] {
  const symbols: DigestSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^func\s+/.test(trimmed)) {
      symbols.push({
        line: i + 1,
        kind: 'fn',
        label: cleanLabel(trimmed.replace(/\s*\{[\s\S]*$/, '')),
      });
    } else if (/^type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b/.test(trimmed)) {
      symbols.push({
        line: i + 1,
        kind: 'type',
        label: cleanLabel(trimmed.replace(/\s*\{[\s\S]*$/, '')),
      });
    }
  }
  return symbols;
}

function extractRustSymbols(lines: string[]): DigestSymbol[] {
  const symbols: DigestSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const m =
      /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(fn|struct|enum|trait|impl|mod|type)\s+(.+)/.exec(
        trimmed
      );
    if (!m) continue;
    const sig = trimmed.replace(/\s*\{[\s\S]*$/, '').replace(/\s*where\b[\s\S]*$/, '');
    symbols.push({
      line: i + 1,
      kind: m[1],
      label: cleanLabel(sig),
    });
  }
  return symbols;
}

function extractJvmCsSwiftSymbols(lines: string[]): DigestSymbol[] {
  const symbols: DigestSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    if (
      /^(?:(?:public|private|protected|internal|open|abstract|final|sealed|static|partial|data|value|actor)\s+)*(?:class|interface|enum|record|struct|protocol|object)\s+[A-Za-z_]\w*/.test(
        trimmed
      )
    ) {
      symbols.push({
        line: i + 1,
        kind: 'class',
        label: cleanLabel(trimmed.replace(/\s*\{[\s\S]*$/, '')),
      });
      continue;
    }
    if (
      /^(?:(?:public|private|protected|internal|open|override|static|suspend|async|final|virtual)\s+)*(?:fun|func)\s+[A-Za-z_]\w*/.test(
        trimmed
      ) ||
      /^(?:public|protected|static)\s+(?:(?:static|final|async|synchronized|override|virtual)\s+)*[A-Za-z_][\w<>[\]?,\s]*\s+[A-Za-z_]\w*\s*\([^;]*$/.test(
        trimmed
      )
    ) {
      if (!/^(?:if|for|while|switch|catch|return)\b/.test(trimmed)) {
        symbols.push({
          line: i + 1,
          kind: 'fn',
          label: cleanLabel(trimmed.replace(/\s*\{[\s\S]*$/, '')),
        });
      }
    }
  }
  return symbols;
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
      symbols.push({
        line: i + 1,
        kind: 'heading',
        label: cleanLabel(`${m[1]} ${m[2].replace(/\s+#+$/, '')}`),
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
  // Build quick map of first line where `"key":` appears at shallow indent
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
      symbols.push({ line: 1, kind: 'key', label: `root ${summary}` });
      return { symbols, summaryNote: `JSON Array ${summary}` };
    }
    if (parsed && typeof parsed === 'object') {
      const entries = Object.entries(parsed as Record<string, unknown>);
      for (const [k, v] of entries.slice(0, 60)) {
        symbols.push({
          line: keyLineMap.get(k) ?? 1,
          kind: 'key',
          label: cleanLabel(`"${k}": ${summarizeJsonValue(v)}`),
        });
      }
      const extra = entries.length > 60 ? ` (+${entries.length - 60} more keys)` : '';
      return { symbols, summaryNote: `JSON Object (${entries.length} top-level keys${extra})` };
    }
  } catch {
    // Fallback for JSONC or large non-strict JSON
    for (const [k, ln] of [...keyLineMap.entries()].slice(0, 40)) {
      symbols.push({ line: ln, kind: 'key', label: `"${k}"` });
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
      const t = lines[i].trim();
      if (/^(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|INDEX|UNIQUE\s+INDEX|FUNCTION|TRIGGER|PROCEDURE|TYPE)|ALTER\s+TABLE)\b/i.test(t)) {
        symbols.push({ line: i + 1, kind: 'sql', label: cleanLabel(t.replace(/\s*\([\s\S]*$/, '')) });
      }
    }
  } else if (language === 'yaml') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(lines[i]);
      if (m && !lines[i].startsWith('#')) {
        symbols.push({ line: i + 1, kind: 'key', label: cleanLabel(`${m[1]}:${m[2] ? ' ' + m[2] : ''}`) });
      }
    }
  } else if (language === 'toml') {
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (/^\[[^\]]+\]$/.test(t)) {
        symbols.push({ line: i + 1, kind: 'section', label: cleanLabel(t) });
      }
    }
  } else if (language === 'sh') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(?:function\s+)?([A-Za-z_]\w*)\s*\(\s*\)\s*\{?/.exec(lines[i].trim());
      if (m) symbols.push({ line: i + 1, kind: 'fn', label: `${m[1]}()` });
    }
  } else if (language === 'css') {
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (raw[0] === ' ' || raw[0] === '\t') continue;
      const t = raw.trim();
      if (/^(?:@media|@keyframes|@layer|@supports|[.#a-zA-Z:][\w\s.,:#>~+[\]="*-]*)\s*\{/.test(t)) {
        symbols.push({ line: i + 1, kind: 'section', label: cleanLabel(t.replace(/\s*\{[\s\S]*$/, '')) });
      }
    }
  } else if (language === 'csv') {
    const header = lines[0]?.trim() || '';
    const cols = header ? header.split(header.includes('\t') ? '\t' : ',').length : 0;
    const rows = Math.max(0, lines.filter((l) => l.trim().length > 0).length - 1);
    if (header) symbols.push({ line: 1, kind: 'section', label: cleanLabel(`Columns (${cols}): ${header}`) });
    return { symbols, summaryNote: `${rows.toLocaleString('en-US')} data rows × ${cols} columns` };
  } else if (language === 'jsonl') {
    const nonEmpty = lines.filter((l) => l.trim().length > 0).length;
    const errRes = extractLogSymbols(lines);
    return {
      symbols: errRes.symbols.slice(0, 20),
      summaryNote: `JSONL: ${nonEmpty.toLocaleString('en-US')} records`,
    };
  } else if (language === 'cpp') {
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (raw[0] === ' ' || raw[0] === '\t') continue;
      const t = raw.trim();
      if (/^(?:class|struct|enum|namespace)\s+[A-Za-z_]\w*/.test(t)) {
        symbols.push({ line: i + 1, kind: 'type', label: cleanLabel(t.replace(/\s*\{[\s\S]*$/, '')) });
      } else if (/^[A-Za-z_][\w:*&<>\s]+\s+[A-Za-z_][\w:~]*\s*\([^;]*\)\s*(?:const\s*)?\{?$/.test(t) && !/^(?:if|for|while|switch|return)\b/.test(t)) {
        symbols.push({ line: i + 1, kind: 'fn', label: cleanLabel(t.replace(/\s*\{[\s\S]*$/, '')) });
      }
    }
  } else {
    // Generic text: index headings or error lines if present
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (LOG_ERR_REGEX.test(t) && symbols.length < 25) {
        symbols.push({ line: i + 1, kind: 'error', label: cleanLabel(t, 92) });
      }
    }
  }
  return { symbols };
}

function attachLineRanges(symbols: DigestSymbol[], totalLines: number): DigestSymbol[] {
  if (symbols.length === 0) return symbols;
  return symbols.map((sym, idx) => {
    const next = symbols[idx + 1];
    const endLine = next ? Math.max(sym.line, next.line - 1) : Math.max(sym.line, totalLines);
    return { ...sym, endLine };
  });
}

function analyzeFile(absolutePath: string, relativePath: string, singleFileMode: boolean): DigestFileEntry | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(absolutePath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  // Cap single-file read to 20MB to avoid OOM on gigantic artifacts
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

  let symbols: DigestSymbol[] = [];
  let summaryNote: string | undefined;

  if (language === 'ts' || language === 'tsx' || language === 'js' || language === 'jsx') {
    symbols = extractTsJsSymbols(lines, singleFileMode);
  } else if (language === 'py') {
    symbols = extractPythonSymbols(lines);
  } else if (language === 'go') {
    symbols = extractGoSymbols(lines);
  } else if (language === 'rs') {
    symbols = extractRustSymbols(lines);
  } else if (language === 'java' || language === 'cs' || language === 'kt' || language === 'swift') {
    symbols = extractJvmCsSwiftSymbols(lines);
  } else if (language === 'md') {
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

  if (singleFileMode && language !== 'log') {
    symbols = attachLineRanges(symbols, lines.length);
  }

  return {
    relativePath,
    absolutePath,
    language,
    bytes: st.size,
    lines: lines.length,
    rawTokens,
    symbols,
    summaryNote,
  };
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
  maxSymbolsPerFile: number,
  maxOutlineFiles: number,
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
    out.push('');
    out.push(`## ${t(lang, 'Structural Outline (exact 1-based line ranges)', '结构化行号大纲（精确 1-based 行号区间）')}`);
    if (f.symbols.length === 0) {
      out.push(
        t(
          lang,
          '- _(No top-level symbols/headings detected; read targeted line slices with StartLine/EndLine or offset/limit.)_',
          '- _（未检测到顶层符号/标题；可按行号分片直接读取完整内容。）_'
        )
      );
    } else {
      const cap = Math.max(1, maxSymbolsPerFile);
      for (const sym of f.symbols.slice(0, cap)) {
        const range = sym.endLine && sym.endLine > sym.line ? `L${sym.line}-L${sym.endLine}` : `L${sym.line}`;
        out.push(`- \`${range}\` ${sym.label}`);
      }
      if (f.symbols.length > cap) {
        out.push(`- _... (+${f.symbols.length - cap} more entries omitted to fit budget)_`);
      }
    }
    out.push('');
    out.push(
      t(
        lang,
        '> Tip: Read any section in full using its exact `Lstart-Lend` range — zero full-file bloat.',
        '> 提示：拿到精确 `L起始-L结束` 行号区间后，直接按区间完整读取目标段落即可。'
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
    out.push(
      `- **\`${f.relativePath}\`** (${f.lines} lines · ~${formatTokens(f.rawTokens)} tok)${f.summaryNote ? ` — ${f.summaryNote}` : ''}`
    );
    if (maxSymbolsPerFile > 0 && f.symbols.length > 0) {
      const cap = Math.min(f.symbols.length, maxSymbolsPerFile);
      for (let i = 0; i < cap; i++) {
        const sym = f.symbols[i];
        out.push(`  - \`L${sym.line}\` ${sym.label}`);
      }
      if (f.symbols.length > cap) {
        out.push(`  - _... +${f.symbols.length - cap} more_`);
      }
    }
  }

  if (omittedFiles > 0) {
    out.push(
      `- _... and ${omittedFiles} more file(s) omitted to stay within maxTokens budget._`
    );
  }

  out.push('');
  out.push(
    t(
      lang,
      '> Tip: Jump straight to the exact file + line numbers above to read full implementations with zero guesswork.',
      '> 提示：直接根据上方文件路径与精确行号定向读取完整实现，零盲扫不爆上下文。'
    )
  );

  return { markdown: out.join('\n') + '\n', omittedFiles };
}

/**
 * Generates a fast, zero-dependency, line-indexed structural digest of a whole directory or a large single file.
 */
export function digestTarget(
  rawTargetPath: string,
  opts?: { maxTokens?: number; lang?: Lang }
): DigestResult {
  const targetPath = resolveTargetPath(rawTargetPath);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Target path does not exist: ${targetPath}`);
  }
  const st = fs.statSync(targetPath);
  const maxTokens = Math.max(400, Math.min(50_000, Math.round(opts?.maxTokens ?? 4000)));
  const lang: Lang = opts?.lang ?? 'en';

  let skippedIgnored = 0;
  let skippedBinary = 0;
  const files: DigestFileEntry[] = [];

  if (st.isFile()) {
    const entry = analyzeFile(targetPath, path.basename(targetPath), true);
    if (!entry) {
      throw new Error(`Target file appears to be binary or unreadable: ${targetPath}`);
    }
    files.push(entry);
  } else if (st.isDirectory()) {
    const MAX_WALK_FILES = 1500;
    const visit = (dir: string, depth: number): void => {
      if (depth > 12 || files.length >= MAX_WALK_FILES) return;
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
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name)) {
            skippedIgnored++;
            continue;
          }
          visit(full, depth + 1);
        } else if (ent.isFile()) {
          if (SKIP_FILE_REGEX.test(full)) {
            skippedIgnored++;
            continue;
          }
          if (BINARY_EXT_REGEX.test(full)) {
            skippedBinary++;
            continue;
          }
          const rel = path.relative(targetPath, full).replace(/\\/g, '/');
          const analyzed = analyzeFile(full, rel, false);
          if (!analyzed) {
            skippedBinary++;
            continue;
          }
          files.push(analyzed);
        }
      }
    };
    visit(targetPath, 0);
  } else {
    throw new Error(`Target path is neither a file nor a directory: ${targetPath}`);
  }

  const kind: 'directory' | 'file' = st.isDirectory() ? 'directory' : 'file';
  const displayName = path.basename(targetPath.replace(/[/\\]+$/, '')) || targetPath;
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

  // Fit within maxTokens budget gracefully without dropping files unless necessary
  const symbolCaps = kind === 'file' ? [120, 80, 50, 30, 15] : [20, 12, 8, 5, 3, 2, 1, 0];
  let bestMarkdown = '';
  let bestOmitted = 0;

  for (const symCap of symbolCaps) {
    const attempt = renderDigestBody(kind, displayName, targetPath, files, stats, symCap, files.length, lang);
    bestMarkdown = attempt.markdown;
    bestOmitted = attempt.omittedFiles;
    if (estimateTokens(attempt.markdown) <= maxTokens) {
      break;
    }
  }

  // If even file list alone exceeds maxTokens (massive repo), trim file count cleanly
  if (kind === 'directory' && estimateTokens(bestMarkdown) > maxTokens && files.length > 10) {
    let lo = 10;
    let hi = files.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const attempt = renderDigestBody(kind, displayName, targetPath, files, stats, 0, mid, lang);
      if (estimateTokens(attempt.markdown) <= maxTokens) {
        lo = mid;
        bestMarkdown = attempt.markdown;
        bestOmitted = attempt.omittedFiles;
      } else {
        hi = mid - 1;
      }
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
    markdown: finalMarkdown,
  };
}
