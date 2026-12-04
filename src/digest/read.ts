import fs from 'node:fs';
import path from 'node:path';
import type { Lang } from '../types.js';
import { estimateTokens } from '../utils/tokens.js';
import { formatTokens } from '../utils/format.js';
import { t } from '../i18n.js';
import type { DigestEngineMode, DigestSymbol, ParsedImport } from './engine.js';
import {
  detectLanguage,
  isLikelyBinaryBuffer,
  parseFileWithEngine,
  resolveTargetPath,
} from './index.js';

export interface ParsedLineRange {
  startLine: number;
  endLine: number;
}

export type ParsedReadSpec =
  | {
      mode: 'symbols';
      rawSpec: string;
      filePath: string;
      selectors: string[];
    }
  | {
      mode: 'lines';
      rawSpec: string;
      filePath: string;
      ranges: ParsedLineRange[];
    }
  | {
      mode: 'file';
      rawSpec: string;
      filePath: string;
    };

export interface ReadSlice {
  label: string;
  kind: 'imports' | 'symbol' | 'lines' | 'file';
  name?: string;
  parent?: string;
  startLine: number; // 1-based inclusive
  endLine: number; // 1-based inclusive
  lines: number;
  content: string; // raw slice lines without line-number prefixes
  formatted: string; // with 1-based line-number prefixes
}

export interface SymbolCandidate {
  qualifiedName: string;
  name: string;
  parent?: string;
  kind: string;
  line: number;
  endLine?: number;
  signature?: string;
}

export interface ReadMissingSymbol {
  query: string;
  candidates: SymbolCandidate[];
}

export interface ReadTargetOptions {
  context?: number;
  withImports?: boolean;
  maxTokens?: number;
  engine?: DigestEngineMode;
  lang?: Lang;
}

export interface ReadTargetResult {
  ok: boolean;
  spec: string;
  filePath: string;
  displayPath: string;
  language: string;
  engine: string;
  totalFileLines: number;
  rawFileTokens: number;
  returnedLines: number;
  returnedTokens: number;
  savedPct: number;
  truncated: boolean;
  slices: ReadSlice[];
  missing: ReadMissingSymbol[];
  error?: string;
  output: string;
}

/**
 * Parses a `tokenfat read <spec>` specifier:
 * - `file.ts#SymbolName`
 * - `file.ts#ClassName.methodName`
 * - `file.ts#foo,AuthService.login`
 * - `file.ts:10-45` (or `file.ts:10`, or `file.ts:10-20,50-65`)
 * - `file.ts` (whole file capped by --max-tokens)
 */
export function parseReadSpec(rawSpec: string): ParsedReadSpec {
  const trimmed = rawSpec.trim();

  // 1. Check `#Symbol[,Symbol2...]` syntax
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx > 0) {
    const filePart = trimmed.slice(0, hashIdx).trim();
    const symPart = trimmed.slice(hashIdx + 1).trim();
    const selectors = symPart
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (selectors.length > 0) {
      return {
        mode: 'symbols',
        rawSpec: trimmed,
        filePath: filePart,
        selectors,
      };
    }
  }

  // 2. Check trailing `:10-45` or `:10` or `:10-20,50-65` (safe with Windows `C:\path`)
  const lineRangeMatch = /^(.+):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/.exec(trimmed);
  if (lineRangeMatch) {
    const filePart = lineRangeMatch[1].trim();
    const rangeTokens = lineRangeMatch[2].split(',');
    const ranges: ParsedLineRange[] = [];
    for (const tok of rangeTokens) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(tok);
      if (!m) continue;
      const a = Math.max(1, Number(m[1]));
      const b = m[2] ? Math.max(1, Number(m[2])) : a;
      ranges.push({
        startLine: Math.min(a, b),
        endLine: Math.max(a, b),
      });
    }
    if (ranges.length > 0) {
      return {
        mode: 'lines',
        rawSpec: trimmed,
        filePath: filePart,
        ranges,
      };
    }
  }

  // 3. Bare file path
  return {
    mode: 'file',
    rawSpec: trimmed,
    filePath: trimmed,
  };
}

function splitIdentifierWords(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function toSymbolCandidate(sym: DigestSymbol): SymbolCandidate | null {
  const name = sym.name?.trim();
  if (!name) return null;
  const qualifiedName = sym.parent ? `${sym.parent}.${name}` : name;
  return {
    qualifiedName,
    name,
    parent: sym.parent,
    kind: sym.kind,
    line: sym.line,
    endLine: sym.endLine,
    signature: sym.signature,
  };
}

/**
 * Ranks available symbols in the file by similarity to a missed symbol query
 * (camelCase/snake_case word overlap + substring/prefix + edit distance).
 */
export function rankSymbolCandidates(
  query: string,
  symbols: DigestSymbol[],
  limit = 8
): SymbolCandidate[] {
  const qNorm = query.trim().toLowerCase();
  const dotIdx = qNorm.lastIndexOf('.');
  const hasQualifiedParent = dotIdx > 0 && dotIdx < qNorm.length - 1;
  const qParent = hasQualifiedParent ? qNorm.slice(0, dotIdx).trim() : '';
  const qMember = hasQualifiedParent ? qNorm.slice(dotIdx + 1).trim() : qNorm;
  const qWords = new Set(splitIdentifierWords(query));

  const seen = new Set<string>();
  const scored: Array<{ cand: SymbolCandidate; score: number }> = [];

  for (const sym of symbols) {
    const cand = toSymbolCandidate(sym);
    if (!cand) continue;
    const key = `${cand.qualifiedName}@${cand.line}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const fullLower = cand.qualifiedName.toLowerCase();
    const nameLower = cand.name.toLowerCase();
    const parentLower = cand.parent?.toLowerCase() ?? '';
    const candWords = splitIdentifierWords(cand.qualifiedName);

    let score = 0;
    if (fullLower === qNorm || (!hasQualifiedParent && nameLower === qNorm)) score += 100;
    if (fullLower.startsWith(qNorm)) score += 45;
    if (!hasQualifiedParent && nameLower.startsWith(qNorm)) score += 40;
    if (fullLower.includes(qNorm) || (!hasQualifiedParent && qNorm.includes(nameLower))) score += 30;

    // Qualified `Parent.member` queries strongly favor siblings under the same Parent!
    if (hasQualifiedParent) {
      if (parentLower === qParent) {
        score += 45;
        const memberDist = levenshtein(qMember, nameLower);
        const memberSim = 1 - memberDist / Math.max(qMember.length, nameLower.length, 1);
        score += Math.round(memberSim * 40);
        if (nameLower.startsWith(qMember) || qMember.startsWith(nameLower)) score += 20;
      } else if (nameLower === qMember) {
        score += 25;
      }
    }

    // Word overlap (e.g. `createMcpServer` <-> `startMcpStdioServer` shares `mcp` + `server`!)
    let overlap = 0;
    for (const w of candWords) {
      if (qWords.has(w)) {
        overlap++;
        score += 18;
      } else {
        for (const qw of qWords) {
          if (qw.length >= 3 && w.length >= 3 && (w.startsWith(qw) || qw.startsWith(w))) {
            score += 8;
          }
        }
      }
    }
    if (qWords.size > 0 && overlap > 0) {
      score += Math.round((overlap / Math.max(qWords.size, candWords.length)) * 20);
    }

    // Normalized Levenshtein similarity against both qualifiedName and short name
    const distFull = levenshtein(qNorm, fullLower);
    const distShort = levenshtein(qMember, nameLower);
    const simFull = 1 - distFull / Math.max(qNorm.length, fullLower.length, 1);
    const simShort = 1 - distShort / Math.max(qMember.length, nameLower.length, 1);
    score += Math.round(Math.max(simFull, hasQualifiedParent ? simFull : simShort) * 35);

    scored.push({ cand, score });
  }

  scored.sort((a, b) => b.score - a.score || a.cand.line - b.cand.line);
  return scored.slice(0, limit).map((s) => s.cand);
}

function matchSymbolSelector(selector: string, symbols: DigestSymbol[]): DigestSymbol[] {
  const trimmed = selector.trim();
  if (!trimmed) return [];

  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < trimmed.length - 1) {
    const reqParent = trimmed.slice(0, dotIdx).trim();
    const reqMember = trimmed.slice(dotIdx + 1).trim();
    const exact = symbols.filter((s) => s.parent === reqParent && s.name === reqMember);
    if (exact.length > 0) return exact;
    return [];
  }

  // Unqualified selector: prefer top-level exact match first
  const topLevel = symbols.filter((s) => !s.parent && s.name === trimmed);
  if (topLevel.length > 0) return topLevel;

  // Fallback: exact match on member name (e.g. Go receiver method or unique class method)
  const anyMatch = symbols.filter((s) => s.name === trimmed);
  return anyMatch;
}

function mergeLineRanges(ranges: ParsedLineRange[]): ParsedLineRange[] {
  if (ranges.length <= 1) return ranges.map((r) => ({ ...r }));
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: ParsedLineRange[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, cur.endLine);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function formatNumberedLines(
  allLines: string[],
  startLine: number,
  endLine: number,
  width: number
): { content: string; formatted: string } {
  const sliceLines = allLines.slice(startLine - 1, endLine);
  const formattedLines = sliceLines.map(
    (text, idx) => `${String(startLine + idx).padStart(width, ' ')} | ${text}`
  );
  return {
    content: sliceLines.join('\n'),
    formatted: formattedLines.join('\n'),
  };
}

function formatRangeTag(startLine: number, endLine: number): string {
  return endLine > startLine ? `L${startLine}-${endLine}` : `L${startLine}`;
}

function formatCandidateList(missing: ReadMissingSymbol[], lang: Lang): string {
  const out: string[] = [];
  for (const m of missing) {
    out.push(
      t(
        lang,
        `Symbol not found: \`${m.query}\``,
        `未找到符号：\`${m.query}\``
      )
    );
    if (m.candidates.length > 0) {
      out.push(
        t(
          lang,
          'Closest symbols in this file:',
          '该文件中最接近的候选符号：'
        )
      );
      for (const c of m.candidates) {
        const range = c.endLine && c.endLine > c.line ? `L${c.line}-${c.endLine}` : `L${c.line}`;
        out.push(`  - \`${c.qualifiedName}\` (${c.kind}, ${range})`);
      }
    } else {
      out.push(
        t(
          lang,
          'No named symbols were detected in this file; try reading by line range (`file:1-80`).',
          '该文件未检测到具名符号；可改用精确行区间直读（`file:1-80`）。'
        )
      );
    }
  }
  return out.join('\n');
}

function buildImportSlices(
  imports: ParsedImport[],
  coveredLines: Set<number>,
  allLines: string[],
  width: number
): ReadSlice[] {
  if (imports.length === 0) return [];
  const rawRanges: ParsedLineRange[] = imports
    .map((imp) => ({
      startLine: Math.max(1, imp.line),
      endLine: Math.min(allLines.length, Math.max(imp.line, imp.endLine)),
    }))
    .filter((r) => {
      for (let ln = r.startLine; ln <= r.endLine; ln++) {
        if (!coveredLines.has(ln)) return true;
      }
      return false;
    });

  if (rawRanges.length === 0) return [];
  const merged = mergeLineRanges(rawRanges);
  const slices: ReadSlice[] = [];
  for (const r of merged) {
    // Trim any tail/head overlap with already-covered lines
    let s = r.startLine;
    let e = r.endLine;
    while (s <= e && coveredLines.has(s)) s++;
    while (e >= s && coveredLines.has(e)) e--;
    if (s > e) continue;
    const { content, formatted } = formatNumberedLines(allLines, s, e, width);
    slices.push({
      label: 'imports',
      kind: 'imports',
      startLine: s,
      endLine: e,
      lines: e - s + 1,
      content,
      formatted,
    });
  }
  return slices;
}

/**
 * Symbol-level & exact-line-range direct code reader (`tokenfat read`).
 */
export function readTarget(rawSpec: string, opts?: ReadTargetOptions): ReadTargetResult {
  const lang: Lang = opts?.lang ?? 'en';
  const contextLines = Math.max(0, Math.min(200, Math.round(opts?.context ?? 0)));
  const withImports = Boolean(opts?.withImports);
  const maxTokens =
    typeof opts?.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
      ? Math.max(50, Math.round(opts.maxTokens))
      : undefined;
  const engineMode: DigestEngineMode = opts?.engine ?? 'auto';

  const parsedSpec = parseReadSpec(rawSpec);
  const absolutePath = resolveTargetPath(parsedSpec.filePath);
  const relCandidate = path.relative(process.cwd(), absolutePath).replace(/\\/g, '/');
  const displayPath =
    relCandidate && !relCandidate.startsWith('..') && !path.isAbsolute(relCandidate)
      ? relCandidate
      : parsedSpec.filePath;

  const fail = (error: string): ReadTargetResult => ({
    ok: false,
    spec: rawSpec,
    filePath: absolutePath,
    displayPath,
    language: detectLanguage(absolutePath),
    engine: engineMode,
    totalFileLines: 0,
    rawFileTokens: 0,
    returnedLines: 0,
    returnedTokens: estimateTokens(error),
    savedPct: 0,
    truncated: false,
    slices: [],
    missing: [],
    error,
    output: error,
  });

  if (!parsedSpec.filePath || !fs.existsSync(absolutePath)) {
    return fail(
      t(
        lang,
        `File does not exist: ${parsedSpec.filePath}`,
        `目标文件不存在：${parsedSpec.filePath}`
      )
    );
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(absolutePath);
    if (!st.isFile()) {
      return fail(
        t(
          lang,
          `Target is not a file: ${parsedSpec.filePath} (use \`tokenfat --digest\` for directories)`,
          `目标不是文件：${parsedSpec.filePath}（目录请使用 \`tokenfat --digest\`）`
        )
      );
    }
  } catch (err) {
    return fail(`Failed to stat file: ${err instanceof Error ? err.message : String(err)}`);
  }

  const buf = fs.readFileSync(absolutePath);
  if (isLikelyBinaryBuffer(buf)) {
    return fail(`Target file appears to be binary: ${parsedSpec.filePath}`);
  }

  const text = buf.toString('utf8');
  const allLines = text.split('\n');
  const totalFileLines = allLines.length;
  const rawFileTokens = estimateTokens(text);
  const language = detectLanguage(absolutePath);

  const parsed = parseFileWithEngine(text, language, {
    filePath: absolutePath,
    includeMethods: true,
    engine: engineMode,
  });

  const width = Math.max(3, String(totalFileLines).length);
  const primarySlices: ReadSlice[] = [];
  const missing: ReadMissingSymbol[] = [];
  const coveredLines = new Set<number>();

  const markCovered = (startLine: number, endLine: number): void => {
    for (let ln = startLine; ln <= endLine; ln++) coveredLines.add(ln);
  };

  if (parsedSpec.mode === 'symbols') {
    for (const selector of parsedSpec.selectors) {
      const matched = matchSymbolSelector(selector, parsed.symbols);
      if (matched.length === 0) {
        missing.push({
          query: selector,
          candidates: rankSymbolCandidates(selector, parsed.symbols, 8),
        });
        continue;
      }

      // Merge contiguous overloads/matches for the same selector cleanly
      const rawSpans = matched.map((m) => ({
        sym: m,
        startLine: Math.max(1, m.line - contextLines),
        endLine: Math.min(totalFileLines, (m.endLine ?? m.line) + contextLines),
      }));

      // Deduplicate/merge overlapping spans within the same selector
      rawSpans.sort((a, b) => a.startLine - b.startLine);
      const grouped: typeof rawSpans = [];
      for (const sp of rawSpans) {
        const last = grouped[grouped.length - 1];
        if (last && sp.startLine <= last.endLine + 1) {
          last.endLine = Math.max(last.endLine, sp.endLine);
        } else {
          grouped.push({ ...sp });
        }
      }

      for (const sp of grouped) {
        const { content, formatted } = formatNumberedLines(allLines, sp.startLine, sp.endLine, width);
        const qualified = sp.sym.parent ? `${sp.sym.parent}.${sp.sym.name}` : (sp.sym.name || selector);
        primarySlices.push({
          label: qualified,
          kind: 'symbol',
          name: sp.sym.name,
          parent: sp.sym.parent,
          startLine: sp.startLine,
          endLine: sp.endLine,
          lines: sp.endLine - sp.startLine + 1,
          content,
          formatted,
        });
        markCovered(sp.startLine, sp.endLine);
      }
    }
  } else if (parsedSpec.mode === 'lines') {
    const expanded = parsedSpec.ranges.map((r) => ({
      startLine: Math.max(1, Math.min(totalFileLines, r.startLine - contextLines)),
      endLine: Math.max(1, Math.min(totalFileLines, r.endLine + contextLines)),
    }));
    const merged = mergeLineRanges(expanded);
    for (const r of merged) {
      const { content, formatted } = formatNumberedLines(allLines, r.startLine, r.endLine, width);
      primarySlices.push({
        label: formatRangeTag(r.startLine, r.endLine),
        kind: 'lines',
        startLine: r.startLine,
        endLine: r.endLine,
        lines: r.endLine - r.startLine + 1,
        content,
        formatted,
      });
      markCovered(r.startLine, r.endLine);
    }
  } else {
    // Bare file path
    const { content, formatted } = formatNumberedLines(allLines, 1, totalFileLines, width);
    primarySlices.push({
      label: displayPath,
      kind: 'file',
      startLine: 1,
      endLine: totalFileLines,
      lines: totalFileLines,
      content,
      formatted,
    });
    markCovered(1, totalFileLines);
  }

  // Optional `--with-imports`: prepend file's top-level import blocks not already in slices
  const importSlices =
    withImports && primarySlices.length > 0
      ? buildImportSlices(parsed.imports, coveredLines, allLines, width)
      : [];

  let allSlices: ReadSlice[] = [...importSlices, ...primarySlices];
  let truncated = false;
  let truncationNotice = '';

  // Apply `--max-tokens` budget cleanly if requested
  if (maxTokens !== undefined && allSlices.length > 0) {
    const headerReserve = 36;
    const footerReserve = 28;
    let remainingBudget = Math.max(20, maxTokens - headerReserve - footerReserve);
    const keptSlices: ReadSlice[] = [];

    for (let sIdx = 0; sIdx < allSlices.length; sIdx++) {
      const sl = allSlices[sIdx];
      const sliceTokens = estimateTokens(sl.formatted) + 8;
      if (sliceTokens <= remainingBudget) {
        keptSlices.push(sl);
        remainingBudget -= sliceTokens;
        continue;
      }

      // Partially keep lines from this slice if budget remains
      const fmtLines = sl.formatted.split('\n');
      const rawSliceLines = sl.content.split('\n');
      const keptFmt: string[] = [];
      const keptRaw: string[] = [];
      let used = 8;
      for (let li = 0; li < fmtLines.length; li++) {
        const lineTok = estimateTokens(fmtLines[li] + '\n');
        if (used + lineTok > remainingBudget && keptFmt.length > 0) {
          break;
        }
        keptFmt.push(fmtLines[li]);
        keptRaw.push(rawSliceLines[li]);
        used += lineTok;
      }

      const tailRanges = allSlices
        .slice(sIdx + 1)
        .map((r) => `${displayPath}:${r.startLine}-${r.endLine}`);

      if (keptFmt.length > 0) {
        const newEnd = sl.startLine + keptFmt.length - 1;
        keptSlices.push({
          ...sl,
          endLine: newEnd,
          lines: keptFmt.length,
          content: keptRaw.join('\n'),
          formatted: keptFmt.join('\n'),
        });
        const nextRemainingStart = newEnd + 1;
        const remainingList = [
          ...(nextRemainingStart <= sl.endLine ? [`${displayPath}:${nextRemainingStart}-${sl.endLine}`] : []),
          ...tailRanges,
        ].join(', ');
        truncated = true;
        truncationNotice = t(
          lang,
          `[truncated at ${maxTokens} tok budget; remaining: ${remainingList} — raise --max-tokens or read exact line range]`,
          `[已按 ${maxTokens} tok 预算截断；剩余行：${remainingList} — 可提高 --max-tokens 或按行区间继续读取]`
        );
      } else {
        const remainingList = [`${displayPath}:${sl.startLine}-${sl.endLine}`, ...tailRanges].join(', ');
        truncated = true;
        truncationNotice = t(
          lang,
          `[truncated at ${maxTokens} tok budget; remaining: ${remainingList}]`,
          `[已按 ${maxTokens} tok 预算截断；剩余片段：${remainingList}]`
        );
      }
      break;
    }

    allSlices = keptSlices;
  }

  const returnedLines = allSlices.reduce((sum, s) => sum + s.lines, 0);

  // Build formatted output
  const out: string[] = [];

  if (allSlices.length === 0 && missing.length > 0) {
    const header = `# tokenfat read: ${displayPath} (${totalFileLines} lines · ~${formatTokens(rawFileTokens)} tok)`;
    out.push(header);
    out.push(formatCandidateList(missing, lang));
    const output = out.join('\n') + '\n';
    const returnedTokens = estimateTokens(output);
    const savedPct =
      rawFileTokens > 0 ? Math.max(0, Math.round((1 - returnedTokens / rawFileTokens) * 1000) / 10) : 0;
    return {
      ok: false,
      spec: rawSpec,
      filePath: absolutePath,
      displayPath,
      language,
      engine: parsed.engine,
      totalFileLines,
      rawFileTokens,
      returnedLines: 0,
      returnedTokens,
      savedPct,
      truncated: false,
      slices: [],
      missing,
      error: `Symbol(s) not found: ${missing.map((m) => m.query).join(', ')}`,
      output,
    };
  }

  // Render slices body first so we can report accurate returnedTokens & savedPct in header
  const bodyParts: string[] = [];
  for (const sl of allSlices) {
    const rangeTag = formatRangeTag(sl.startLine, sl.endLine);
    if (allSlices.length > 1 || sl.kind === 'imports') {
      const title = sl.kind === 'imports' ? `Imports (${rangeTag})` : `${sl.label} (${rangeTag})`;
      bodyParts.push(`## ${title}\n${sl.formatted}`);
    } else {
      bodyParts.push(sl.formatted);
    }
  }
  if (truncationNotice) {
    bodyParts.push(truncationNotice);
  }
  if (missing.length > 0) {
    bodyParts.push('---\n' + formatCandidateList(missing, lang));
  }

  const bodyText = bodyParts.join('\n\n');
  const rangeSummary =
    allSlices.length === 1
      ? formatRangeTag(allSlices[0].startLine, allSlices[0].endLine)
      : allSlices.map((s) => formatRangeTag(s.startLine, s.endLine)).join(', ');

  const approxOutputTokens = estimateTokens(bodyText) + 22;
  const approxSavedPct =
    rawFileTokens > 0
      ? Math.max(0, Math.round((1 - approxOutputTokens / rawFileTokens) * 1000) / 10)
      : 0;

  const headerLine =
    `# tokenfat read: ${rawSpec} (${rangeSummary}, ${returnedLines}/${totalFileLines} lines · ~${formatTokens(approxOutputTokens)} tok / ${formatTokens(rawFileTokens)} file` +
    (approxSavedPct > 0 ? `, ${approxSavedPct.toFixed(1)}% saved` : '') +
    ')';

  const output = `${headerLine}\n\n${bodyText}\n`;
  const returnedTokens = estimateTokens(output);
  const savedPct =
    rawFileTokens > 0 ? Math.max(0, Math.round((1 - returnedTokens / rawFileTokens) * 1000) / 10) : 0;

  return {
    ok: missing.length === 0,
    spec: rawSpec,
    filePath: absolutePath,
    displayPath,
    language,
    engine: parsed.engine,
    totalFileLines,
    rawFileTokens,
    returnedLines,
    returnedTokens,
    savedPct,
    truncated,
    slices: allSlices,
    missing,
    ...(missing.length > 0
      ? { error: `Symbol(s) not found: ${missing.map((m) => m.query).join(', ')}` }
      : {}),
    output,
  };
}
