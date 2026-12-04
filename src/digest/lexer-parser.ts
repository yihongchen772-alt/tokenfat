import {
  registerParserEngine,
  type DigestSymbol,
  type ParsedImport,
  type ParseFileOptions,
  type ParseFileResult,
  type ParserEngine,
} from './engine.js';

export type LexTokenKind = 'ident' | 'string' | 'regex' | 'number' | 'punct';

export interface LexToken {
  kind: LexTokenKind;
  value: string;
  stringValue?: string; // unquoted literal text for 'string' tokens (keeps `value` disjoint from punctuators/keywords!)
  line: number; // 1-based start line
  endLine: number; // 1-based end line
  start: number; // 0-based start char offset
  end: number; // 0-based exclusive end char offset
}

export interface CommentSpan {
  startLine: number;
  endLine: number;
  start: number;
  end: number;
  text: string;
  isDoc: boolean;
}

export interface BraceLexResult {
  tokens: LexToken[];
  comments: CommentSpan[];
  preprocessorImports: ParsedImport[];
  totalLines: number;
}

const BRACE_LANGUAGES = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'go',
  'rs',
  'java',
  'cs',
  'kt',
  'swift',
  'cpp',
  'c',
  'h',
]);

const INDENT_LANGUAGES = new Set(['py']);

export const LEXER_SUPPORTED_LANGUAGES = new Set([
  ...BRACE_LANGUAGES,
  ...INDENT_LANGUAGES,
]);

const JS_REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'of',
  'else',
  'do',
  'export',
  'default',
]);

const JS_REGEX_PREV_PUNCTS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '&&=',
  '||=',
  '??=',
  '=>',
  '!',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&',
  '|',
  '^',
  '&&',
  '||',
  '??',
  '<',
  '>',
  '<=',
  '>=',
  '==',
  '!=',
  '===',
  '!==',
  '<<',
  '>>',
  '>>>',
  '...',
]);

const CONTROL_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'foreach',
  'while',
  'do',
  'switch',
  'case',
  'default',
  'try',
  'catch',
  'finally',
  'return',
  'throw',
  'new',
  'delete',
  'typeof',
  'void',
  'sizeof',
  'nameof',
  'lock',
  'using',
  'yield',
  'await',
  'break',
  'continue',
  'goto',
  'with',
]);

function isIdentStart(ch: string, allowDollar: boolean): boolean {
  const c = ch.charCodeAt(0);
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) return true;
  if (allowDollar && c === 36) return true;
  return c >= 128 && /\p{L}/u.test(ch);
}

function isIdentPart(ch: string, allowDollar: boolean): boolean {
  const c = ch.charCodeAt(0);
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) return true;
  if (allowDollar && c === 36) return true;
  return c >= 128 && /[\p{L}\p{N}_]/u.test(ch);
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isJsFamily(lang: string): boolean {
  return lang === 'ts' || lang === 'tsx' || lang === 'js' || lang === 'jsx';
}

function isCppFamily(lang: string): boolean {
  return lang === 'cpp' || lang === 'c' || lang === 'h';
}

function isJvmCsSwift(lang: string): boolean {
  return lang === 'java' || lang === 'cs' || lang === 'kt' || lang === 'swift';
}

function cleanLabelText(s: string, maxLen = 96): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, maxLen - 1).trimEnd() + '…';
}

/**
 * Slices source text between [start, end), stripping any embedded comments inside that span,
 * and collapses multiline declarations into a clean, single-line signature.
 */
function buildCleanSignature(
  source: string,
  start: number,
  end: number,
  comments: CommentSpan[]
): string {
  if (end <= start) return '';
  let raw = '';
  let cursor = start;
  for (const cm of comments) {
    if (cm.end <= start) continue;
    if (cm.start >= end) break;
    if (cm.start > cursor) {
      raw += source.slice(cursor, cm.start);
    }
    raw += ' ';
    cursor = Math.max(cursor, Math.min(cm.end, end));
  }
  if (cursor < end) {
    raw += source.slice(cursor, end);
  }
  return raw
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/,\s*\)/g, ')')
    .replace(/<\s+/g, '<')
    .replace(/\s+>/g, '>')
    .trim();
}

function extractFirstDocLine(rawCommentText: string): string | undefined {
  let text = rawCommentText.trim();
  if (text.startsWith('/**') || text.startsWith('/*!')) {
    text = text.slice(3);
    if (text.endsWith('*/')) text = text.slice(0, -2);
  } else if (text.startsWith('/*')) {
    text = text.slice(2);
    if (text.endsWith('*/')) text = text.slice(0, -2);
  } else if (text.startsWith('"""') || text.startsWith("'''")) {
    text = text.slice(3, text.length >= 6 ? -3 : undefined);
  }

  const lines = text.split('\n');
  let fallback: string | undefined;
  for (const rawLine of lines) {
    const cleaned = rawLine
      .replace(/^\s*(?:\/\/\/|\/\/!|\/\/|\*+|#+)\s?/, '')
      .replace(/\s*\*\/$/, '')
      .trim();
    if (!cleaned) continue;
    if (/^[-=*_~#]{3,}$/.test(cleaned)) continue;
    if (cleaned.startsWith('@') && !fallback) {
      fallback = cleaned;
      continue;
    }
    return cleanLabelText(cleaned, 100);
  }
  return fallback ? cleanLabelText(fallback, 100) : undefined;
}

function findPrecedingDoc(comments: CommentSpan[], startLine: number, declLine?: number): string | undefined {
  if (comments.length === 0) return undefined;
  const targets = declLine && declLine !== startLine ? [startLine, declLine] : [startLine];

  for (const target of targets) {
    // Find last comment ending on line `target - 1`
    let idx = -1;
    for (let i = comments.length - 1; i >= 0; i--) {
      const c = comments[i];
      if (c.endLine === target - 1) {
        idx = i;
        break;
      }
      if (c.endLine < target - 1) break;
    }
    if (idx === -1) continue;

    // Walk back through contiguous single-line comments
    let firstIdx = idx;
    while (firstIdx > 0 && comments[firstIdx - 1].endLine === comments[firstIdx].startLine - 1) {
      firstIdx--;
    }
    // Check block/doc comment first or combined contiguous line comments
    const combined = comments
      .slice(firstIdx, idx + 1)
      .map((c) => c.text)
      .join('\n');
    const doc = extractFirstDocLine(combined);
    if (doc) return doc;
  }
  return undefined;
}

/**
 * Pure TypeScript, zero-dependency lexical scanner for brace-family languages:
 * TS/TSX/JS/JSX, Go, Rust, Java, C#, Kotlin, Swift, C/C++.
 * Properly skips strings (with escapes), JS/TS template literals (with nested `${ ... }`),
 * Rust raw strings (`r#"..."#`), Go backtick raw strings, C++ raw strings (`R"d(...)d"`),
 * triple-quoted text blocks, C# verbatim strings, line & block comments (nested in Rust/Swift/Kotlin),
 * and JS/TS regex literals (`/.../`).
 */
export function lexBraceSource(source: string, language: string): BraceLexResult {
  const lang = language.toLowerCase();
  const jsFam = isJsFamily(lang);
  const cppFam = isCppFamily(lang);
  const isRust = lang === 'rs';
  const isGo = lang === 'go';
  const isCSharp = lang === 'cs';
  const supportsNestedBlockComments = lang === 'rs' || lang === 'swift' || lang === 'kt';
  const supportsTripleQuotes = lang === 'java' || lang === 'kt' || lang === 'swift' || lang === 'cs';
  const allowDollarIdent = jsFam || lang === 'java' || lang === 'kt';

  const tokens: LexToken[] = [];
  const comments: CommentSpan[] = [];
  const preprocessorImports: ParsedImport[] = [];

  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = true;

  const advance = (count = 1): void => {
    for (let k = 0; k < count && i < len; k++) {
      if (source[i] === '\n') {
        line++;
        lineStart = true;
      } else if (source[i] !== ' ' && source[i] !== '\t' && source[i] !== '\r') {
        lineStart = false;
      }
      i++;
    }
  };

  const scanLineComment = (record: boolean): void => {
    const start = i;
    const startLine = line;
    advance(2); // skip //
    while (i < len && source[i] !== '\n') {
      i++;
    }
    if (record) {
      const text = source.slice(start, i);
      comments.push({
        startLine,
        endLine: startLine,
        start,
        end: i,
        text,
        isDoc: text.startsWith('///') || text.startsWith('//!'),
      });
    }
  };

  const scanBlockComment = (record: boolean): void => {
    const start = i;
    const startLine = line;
    advance(2); // skip /*
    let depth = 1;
    while (i < len && depth > 0) {
      if (supportsNestedBlockComments && source[i] === '/' && source[i + 1] === '*') {
        depth++;
        advance(2);
      } else if (source[i] === '*' && source[i + 1] === '/') {
        depth--;
        advance(2);
      } else {
        advance(1);
      }
    }
    if (record) {
      const text = source.slice(start, i);
      comments.push({
        startLine,
        endLine: line,
        start,
        end: i,
        text,
        isDoc: text.startsWith('/**') || text.startsWith('/*!'),
      });
    }
  };

  const scanQuotedString = (quote: string, allowMultiline: boolean): { value: string; startLine: number; endLine: number; start: number; end: number } => {
    const start = i;
    const startLine = line;
    advance(1); // opening quote
    let val = '';
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 < len) {
          const nextCh = source[i + 1];
          val += nextCh;
          advance(2);
          continue;
        }
        advance(1);
        break;
      }
      if (ch === quote) {
        advance(1);
        break;
      }
      if (ch === '\n' && !allowMultiline) {
        // Unterminated single/double quoted string: do not cross newline so JSX text / malformed code never breaks brace tracking
        break;
      }
      val += ch;
      advance(1);
    }
    return { value: val, startLine, endLine: line, start, end: i };
  };

  const scanTripleQuotedString = (rawNoEscape: boolean): { value: string; startLine: number; endLine: number; start: number; end: number } => {
    const start = i;
    const startLine = line;
    advance(3); // """
    const contentStart = i;
    while (i < len) {
      if (!rawNoEscape && source[i] === '\\' && i + 1 < len) {
        advance(2);
        continue;
      }
      if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
        const value = source.slice(contentStart, i);
        advance(3);
        return { value, startLine, endLine: line, start, end: i };
      }
      advance(1);
    }
    return { value: source.slice(contentStart, i), startLine, endLine: line, start, end: i };
  };

  const scanJsRegexAt = (pos: number): number => {
    // Returns end offset (exclusive) if valid JS regex literal on single line, else -1
    let p = pos + 1; // skip opening '/'
    let inCharClass = false;
    while (p < len) {
      const ch = source[p];
      if (ch === '\n' || ch === '\r') return -1;
      if (ch === '\\') {
        if (p + 1 >= len || source[p + 1] === '\n' || source[p + 1] === '\r') return -1;
        p += 2;
        continue;
      }
      if (ch === '[') {
        inCharClass = true;
        p++;
        continue;
      }
      if (ch === ']') {
        inCharClass = false;
        p++;
        continue;
      }
      if (ch === '/' && !inCharClass) {
        p++; // closing '/'
        while (p < len && /[a-zA-Z]/.test(source[p])) p++;
        return p;
      }
      p++;
    }
    return -1;
  };

  const canPrecedeJsRegex = (prev: LexToken | undefined, slashPos: number): boolean => {
    // Avoid TSX/JSX closing tags `</Tag>` or self-closing `/>`
    if (slashPos > 0 && source[slashPos - 1] === '<') return false;
    if (slashPos + 1 < len && source[slashPos + 1] === '>') return false;
    if (!prev) return true;
    if (prev.kind === 'punct') return JS_REGEX_PREV_PUNCTS.has(prev.value);
    if (prev.kind === 'ident') return JS_REGEX_PREV_KEYWORDS.has(prev.value);
    return false;
  };

  // Recursive JS/TS template literal scanner (`... ${ expr } ...`)
  const scanJsTemplateExpression = (): void => {
    // Assumes `${` has just been consumed; consumes everything until matching `}` at depth 0
    let braceDepth = 1;
    let lastInnerKind: 'expr-start' | 'value' = 'expr-start';

    while (i < len && braceDepth > 0) {
      const ch = source[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        advance(1);
        continue;
      }
      if (ch === '/' && source[i + 1] === '/') {
        scanLineComment(false);
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        scanBlockComment(false);
        continue;
      }
      if (ch === '`') {
        scanJsTemplateLiteral();
        lastInnerKind = 'value';
        continue;
      }
      if (ch === '"' || ch === "'") {
        scanQuotedString(ch, false);
        lastInnerKind = 'value';
        continue;
      }
      if (ch === '/' && lastInnerKind === 'expr-start') {
        const reEnd = scanJsRegexAt(i);
        if (reEnd !== -1) {
          advance(reEnd - i);
          lastInnerKind = 'value';
          continue;
        }
      }
      if (ch === '{') {
        braceDepth++;
        advance(1);
        lastInnerKind = 'expr-start';
        continue;
      }
      if (ch === '}') {
        braceDepth--;
        advance(1);
        lastInnerKind = 'value';
        continue;
      }
      if (isIdentStart(ch, true)) {
        const s = i;
        while (i < len && isIdentPart(source[i], true)) i++;
        const word = source.slice(s, i);
        lastInnerKind = JS_REGEX_PREV_KEYWORDS.has(word) ? 'expr-start' : 'value';
        continue;
      }
      if (isDigit(ch)) {
        while (i < len && /[0-9a-zA-Z._]/.test(source[i])) i++;
        lastInnerKind = 'value';
        continue;
      }
      // Punctuators
      const two = source.slice(i, i + 2);
      if (two === '=>' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||' || two === '??') {
        advance(2);
        lastInnerKind = 'expr-start';
      } else {
        advance(1);
        lastInnerKind = ch === ')' || ch === ']' ? 'value' : 'expr-start';
      }
    }
  };

  const scanJsTemplateLiteral = (): { startLine: number; endLine: number; start: number; end: number } => {
    const start = i;
    const startLine = line;
    advance(1); // opening `
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        advance(i + 1 < len ? 2 : 1);
        continue;
      }
      if (ch === '`') {
        advance(1);
        break;
      }
      if (ch === '$' && source[i + 1] === '{') {
        advance(2); // skip ${
        scanJsTemplateExpression();
        continue;
      }
      advance(1);
    }
    return { startLine, endLine: line, start, end: i };
  };

  // Shebang on line 1
  if (source.startsWith('#!')) {
    while (i < len && source[i] !== '\n') i++;
  }

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance(1);
      continue;
    }

    // C/C++ preprocessor directives (`#include`, `#define`, `#ifdef`, ...)
    if (cppFam && ch === '#' && lineStart) {
      const directiveStartLine = line;
      let rawDirective = '';
      while (i < len) {
        if (source[i] === '\\' && (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n'))) {
          const skip = source[i + 1] === '\r' ? 3 : 2;
          rawDirective += ' ';
          advance(skip);
          continue;
        }
        if (source[i] === '\n') break;
        rawDirective += source[i];
        advance(1);
      }
      const incMatch = /^#\s*include\s*(?:"([^"]+)"|<([^>]+)>)/.exec(rawDirective.trim());
      if (incMatch) {
        const spec = incMatch[1] ?? incMatch[2];
        const isRelative = Boolean(incMatch[1]);
        preprocessorImports.push({
          specifier: spec,
          line: directiveStartLine,
          endLine: line,
          isRelative,
        });
      }
      continue;
    }

    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      scanLineComment(true);
      continue;
    }

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      scanBlockComment(true);
      continue;
    }

    // JS/TS template literal
    if (jsFam && ch === '`') {
      const tpl = scanJsTemplateLiteral();
      tokens.push({
        kind: 'string',
        value: '""',
        stringValue: '',
        line: tpl.startLine,
        endLine: tpl.endLine,
        start: tpl.start,
        end: tpl.end,
      });
      continue;
    }

    // Go raw string literal (`...`)
    if (isGo && ch === '`') {
      const start = i;
      const startLine = line;
      advance(1);
      const valStart = i;
      while (i < len && source[i] !== '`') {
        advance(1);
      }
      const val = source.slice(valStart, i);
      if (i < len && source[i] === '`') advance(1);
      tokens.push({
        kind: 'string',
        value: '""',
        stringValue: val,
        line: startLine,
        endLine: line,
        start,
        end: i,
      });
      continue;
    }

    // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."# and byte/c strings b"...", c"..."
    if (isRust && (ch === 'r' || ch === 'b' || ch === 'c')) {
      let p = i;
      if ((ch === 'b' || ch === 'c') && source[p + 1] === 'r') {
        p += 2;
      } else if (ch === 'r') {
        p += 1;
      }
      if (p > i) {
        let hashes = 0;
        while (p < len && source[p] === '#') {
          hashes++;
          p++;
        }
        if (p < len && source[p] === '"') {
          const start = i;
          const startLine = line;
          advance(p - i + 1); // consume r###"
          const valStart = i;
          while (i < len) {
            if (source[i] === '"') {
              let matched = true;
              for (let h = 1; h <= hashes; h++) {
                if (source[i + h] !== '#') {
                  matched = false;
                  break;
                }
              }
              if (matched) {
                const val = source.slice(valStart, i);
                advance(1 + hashes);
                tokens.push({
                  kind: 'string',
                  value: '""',
                  stringValue: val,
                  line: startLine,
                  endLine: line,
                  start,
                  end: i,
                });
                break;
              }
            }
            advance(1);
          }
          if (tokens[tokens.length - 1]?.start !== start) {
            tokens.push({
              kind: 'string',
              value: '""',
              stringValue: source.slice(valStart, i),
              line: startLine,
              endLine: line,
              start,
              end: i,
            });
          }
          continue;
        }
      }
      // Rust byte / C string: b"..." or c"..."
      if ((ch === 'b' || ch === 'c') && source[i + 1] === '"') {
        const start = i;
        const startLine = line;
        advance(1); // prefix
        const str = scanQuotedString('"', true);
        tokens.push({
          kind: 'string',
          value: '""',
          stringValue: str.value,
          line: startLine,
          endLine: str.endLine,
          start,
          end: str.end,
        });
        continue;
      }
    }

    // C++ raw string literals: R"delim(...)delim", u8R"...", uR"...", UR"...", LR"..."
    if (cppFam) {
      let rOffset = -1;
      if (ch === 'R' && source[i + 1] === '"') rOffset = i;
      else if ((ch === 'L' || ch === 'u' || ch === 'U') && source[i + 1] === 'R' && source[i + 2] === '"') rOffset = i + 1;
      else if (ch === 'u' && source[i + 1] === '8' && source[i + 2] === 'R' && source[i + 3] === '"') rOffset = i + 2;

      if (rOffset !== -1) {
        const delimStart = rOffset + 2;
        const openParen = source.indexOf('(', delimStart);
        if (openParen !== -1 && openParen - delimStart <= 16 && !/[\s)\\]/.test(source.slice(delimStart, openParen))) {
          const delim = source.slice(delimStart, openParen);
          const closeSeq = `)${delim}"`;
          const start = i;
          const startLine = line;
          advance(openParen + 1 - i);
          const valStart = i;
          const closePos = source.indexOf(closeSeq, i);
          if (closePos !== -1) {
            const val = source.slice(valStart, closePos);
            advance(closePos + closeSeq.length - i);
            tokens.push({ kind: 'string', value: '""', stringValue: val, line: startLine, endLine: line, start, end: i });
          } else {
            advance(len - i);
            tokens.push({ kind: 'string', value: '""', stringValue: source.slice(valStart, i), line: startLine, endLine: line, start, end: i });
          }
          continue;
        }
      }
    }

    // C# verbatim strings: @"..." / $@"..." / @$"..."
    if (
      isCSharp &&
      ((ch === '@' && source[i + 1] === '"') ||
        (ch === '$' && source[i + 1] === '@' && source[i + 2] === '"') ||
        (ch === '@' && source[i + 1] === '$' && source[i + 2] === '"'))
    ) {
      const start = i;
      const startLine = line;
      const prefixLen = ch === '@' && source[i + 1] === '"' ? 2 : 3;
      advance(prefixLen);
      const valStart = i;
      while (i < len) {
        if (source[i] === '"') {
          if (source[i + 1] === '"') {
            advance(2);
            continue;
          }
          const val = source.slice(valStart, i);
          advance(1);
          tokens.push({ kind: 'string', value: '""', stringValue: val, line: startLine, endLine: line, start, end: i });
          break;
        }
        advance(1);
      }
      if (tokens[tokens.length - 1]?.start !== start) {
        tokens.push({ kind: 'string', value: '""', stringValue: source.slice(valStart, i), line: startLine, endLine: line, start, end: i });
      }
      continue;
    }

    // Triple-quoted strings (Java / Kotlin / Swift / C# raw string literals)
    if (supportsTripleQuotes && ch === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
      const str = scanTripleQuotedString(lang === 'kt' || lang === 'cs');
      tokens.push({
        kind: 'string',
        value: '""',
        stringValue: str.value,
        line: str.startLine,
        endLine: str.endLine,
        start: str.start,
        end: str.end,
      });
      continue;
    }

    // Double-quoted strings
    if (ch === '"') {
      // Rust allows multiline normal "..." strings
      const str = scanQuotedString('"', isRust);
      tokens.push({
        kind: 'string',
        value: '""',
        stringValue: str.value,
        line: str.startLine,
        endLine: str.endLine,
        start: str.start,
        end: str.end,
      });
      continue;
    }

    // Single-quoted strings / char literals
    if (ch === "'") {
      if (isRust) {
        // Distinguish Rust char literal ('a', '\n', '\x7f', '\u{1234}') from lifetime ('a, 'static)
        let isCharLit = false;
        if (source[i + 1] === '\\') {
          const closeQ = source.indexOf("'", i + 2);
          if (closeQ !== -1 && closeQ - i <= 14 && !source.slice(i, closeQ).includes('\n')) {
            isCharLit = true;
          }
        } else if (i + 2 < len && source[i + 1] !== "'" && source[i + 1] !== '\n' && source[i + 2] === "'") {
          isCharLit = true;
        }
        if (!isCharLit) {
          const start = i;
          const startLine = line;
          advance(1);
          tokens.push({ kind: 'punct', value: "'", line: startLine, endLine: startLine, start, end: i });
          continue;
        }
      }
      // Guard JSX/TSX prose contractions like `Don't`
      if ((lang === 'tsx' || lang === 'jsx') && i > 0 && /[A-Za-z0-9_]/.test(source[i - 1])) {
        const start = i;
        const startLine = line;
        advance(1);
        tokens.push({ kind: 'punct', value: "'", line: startLine, endLine: startLine, start, end: i });
        continue;
      }
      const str = scanQuotedString("'", false);
      tokens.push({
        kind: 'string',
        value: '""',
        stringValue: str.value,
        line: str.startLine,
        endLine: str.endLine,
        start: str.start,
        end: str.end,
      });
      continue;
    }

    // JS/TS regex literal
    if (jsFam && ch === '/' && canPrecedeJsRegex(tokens[tokens.length - 1], i)) {
      const reEnd = scanJsRegexAt(i);
      if (reEnd !== -1) {
        const start = i;
        const startLine = line;
        advance(reEnd - i);
        tokens.push({
          kind: 'regex',
          value: '//',
          line: startLine,
          endLine: startLine,
          start,
          end: i,
        });
        continue;
      }
    }

    // Numbers
    if (isDigit(ch)) {
      const start = i;
      const startLine = line;
      advance(1);
      while (i < len) {
        const c = source[i];
        if (/[0-9a-zA-Z_.]/.test(c)) {
          advance(1);
        } else if (cppFam && c === "'" && i + 1 < len && /[0-9a-fA-F]/.test(source[i + 1])) {
          advance(1);
        } else {
          break;
        }
      }
      tokens.push({
        kind: 'number',
        value: source.slice(start, i),
        line: startLine,
        endLine: startLine,
        start,
        end: i,
      });
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(ch, allowDollarIdent)) {
      const start = i;
      const startLine = line;
      advance(1);
      while (i < len && isIdentPart(source[i], allowDollarIdent)) {
        advance(1);
      }
      tokens.push({
        kind: 'ident',
        value: source.slice(start, i),
        line: startLine,
        endLine: startLine,
        start,
        end: i,
      });
      continue;
    }

    // Punctuators (3-char, 2-char, 1-char)
    const start = i;
    const startLine = line;
    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    if (three === '...' || three === '===' || three === '!==' || three === '>>>' || three === '&&=' || three === '||=' || three === '??=') {
      advance(3);
      tokens.push({ kind: 'punct', value: three, line: startLine, endLine: startLine, start, end: i });
    } else if (
      two === '=>' ||
      two === '->' ||
      two === '::' ||
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '+=' ||
      two === '-=' ||
      two === '*=' ||
      two === '/=' ||
      two === '%=' ||
      two === '&=' ||
      two === '|=' ||
      two === '^=' ||
      two === '<<' ||
      two === '>>' ||
      two === '++' ||
      two === '--' ||
      two === '?.' ||
      two === '**'
    ) {
      advance(2);
      tokens.push({ kind: 'punct', value: two, line: startLine, endLine: startLine, start, end: i });
    } else {
      advance(1);
      tokens.push({ kind: 'punct', value: ch, line: startLine, endLine: startLine, start, end: i });
    }
  }

  return { tokens, comments, preprocessorImports, totalLines: line };
}

// ============================================================================
// Brace-family Structural State Machine
// ============================================================================

type ScopeKind =
  | 'class'
  | 'interface'
  | 'struct'
  | 'trait'
  | 'enum'
  | 'impl'
  | 'namespace'
  | 'mod'
  | 'fn'
  | 'method'
  | 'block';

interface BraceFrame {
  openLine: number;
  scopeKind: ScopeKind;
  scopeName?: string;
  exported?: boolean;
  symbol?: DigestSymbol;
}

const CONTAINER_SCOPES = new Set<ScopeKind>(['namespace', 'mod']);
const MEMBER_CONTAINER_SCOPES = new Set<ScopeKind>(['class', 'interface', 'struct', 'trait', 'impl', 'enum']);

function skipBalanced(tokens: LexToken[], startIdx: number, open: string, close: string): number {
  if (startIdx >= tokens.length || tokens[startIdx].value !== open) return startIdx;
  let depth = 0;
  let idx = startIdx;
  while (idx < tokens.length) {
    const v = tokens[idx].value;
    if (v === open) depth++;
    else if (v === close) {
      depth--;
      if (depth === 0) return idx + 1;
    }
    idx++;
  }
  return idx;
}

/**
 * Skips balanced `< ... >` generic parameter lists safely (only consumes if matching `>` is found
 * without crossing `;` or `{` or `}`).
 */
function skipBalancedAngles(tokens: LexToken[], startIdx: number): number {
  if (startIdx >= tokens.length || tokens[startIdx].value !== '<') return startIdx;
  let depth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let idx = startIdx;
  while (idx < tokens.length) {
    const v = tokens[idx].value;
    if (v === '(') parenDepth++;
    else if (v === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (v === '[') bracketDepth++;
    else if (v === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (v === '{') braceDepth++;
    else if (v === '}') {
      if (braceDepth === 0) return startIdx; // unmatched
      braceDepth--;
    } else if (v === ';' && braceDepth === 0) {
      return startIdx; // not a generic list
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (v === '<') depth++;
      else if (v === '>') {
        depth--;
        if (depth === 0) return idx + 1;
      } else if (v === '>>') {
        depth -= 2;
        if (depth <= 0) return idx + 1;
      }
    }
    idx++;
  }
  return startIdx;
}

const TS_TYPE_CONTINUES_BEFORE_BRACE = new Set([
  ':',
  '|',
  '&',
  '=>',
  '<',
  ',',
  '[',
  '(',
  '?',
  'extends',
  'infer',
  'keyof',
  'typeof',
  'readonly',
  'return',
]);

/**
 * Given token index right after `)` of a TS/JS function or method signature,
 * scans any optional `: ReturnType` (including inline object return types `{ a: string; b: number } | null`)
 * and returns the index of the function body `{` (or `;` for overload/declare), or -1.
 */
function scanTsFunctionReturnToBody(tokens: LexToken[], startIdx: number): { bodyIdx: number; sigEndTokenIdx: number; isBlock: boolean } {
  let idx = startIdx;
  if (idx < tokens.length && tokens[idx].value === ':') {
    idx++; // enter return type
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.value === ';') {
        return { bodyIdx: idx, sigEndTokenIdx: idx - 1, isBlock: false };
      }
      if (tok.value === '(') {
        idx = skipBalanced(tokens, idx, '(', ')');
        continue;
      }
      if (tok.value === '[') {
        idx = skipBalanced(tokens, idx, '[', ']');
        continue;
      }
      if (tok.value === '<') {
        const after = skipBalancedAngles(tokens, idx);
        idx = after > idx ? after : idx + 1;
        continue;
      }
      if (tok.value === '{') {
        const prev = tokens[idx - 1];
        if (prev && TS_TYPE_CONTINUES_BEFORE_BRACE.has(prev.value)) {
          // Inline object return type (e.g. `): { ok: boolean } {` or `| { b: string } {`)
          idx = skipBalanced(tokens, idx, '{', '}');
          continue;
        }
        return { bodyIdx: idx, sigEndTokenIdx: idx - 1, isBlock: true };
      }
      // ASI for ambient / interface / overload declarations ending at newline
      if (idx > startIdx + 1 && tok.line > tokens[idx - 1].endLine) {
        const prevVal = tokens[idx - 1].value;
        if (
          !TS_TYPE_CONTINUES_BEFORE_BRACE.has(prevVal) &&
          tok.value !== '|' &&
          tok.value !== '&' &&
          tok.value !== '?' &&
          tok.value !== ':' &&
          tok.value !== '.' &&
          tok.value !== 'extends' &&
          tok.value !== '{'
        ) {
          return { bodyIdx: idx - 1, sigEndTokenIdx: idx - 1, isBlock: false };
        }
      }
      idx++;
    }
    return { bodyIdx: -1, sigEndTokenIdx: Math.max(startIdx - 1, idx - 1), isBlock: false };
  }

  if (idx < tokens.length && tokens[idx].value === '{') {
    return { bodyIdx: idx, sigEndTokenIdx: idx - 1, isBlock: true };
  }
  if (idx < tokens.length && tokens[idx].value === ';') {
    return { bodyIdx: idx, sigEndTokenIdx: idx - 1, isBlock: false };
  }
  return { bodyIdx: -1, sigEndTokenIdx: startIdx - 1, isBlock: false };
}

const JS_PREV_CONT = new Set([
  '=',
  '=>',
  '|',
  '&',
  '?',
  ':',
  '+',
  '-',
  '*',
  '/',
  '%',
  ',',
  '.',
  '?.',
  '&&',
  '||',
  '??',
  'extends',
  'typeof',
  'keyof',
  'infer',
  'readonly',
  'as',
  'satisfies',
  'in',
  'of',
  'return',
]);

const JS_NEXT_CONT = new Set([
  '|',
  '&',
  '?',
  ':',
  '.',
  '?.',
  '=>',
  'as',
  'satisfies',
  '&&',
  '||',
  '??',
  '+',
  '-',
  'extends',
]);

/**
 * Scans to the end of a JS/TS non-block statement (e.g. `export type Foo = ...;`,
 * `export const BAR = { ... };`, `export const add = (a, b) => a + b`), respecting
 * balanced `()`, `[]`, `{}`, `<>` and automatic semicolon insertion (ASI).
 * Returns index of the last token belonging to the statement.
 */
function scanJsStatementEnd(tokens: LexToken[], startIdx: number): number {
  let idx = startIdx;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    const v = tok.value;

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (v === ';') return idx;
      if (idx > startIdx && tok.line > tokens[idx - 1].endLine) {
        const prevVal = tokens[idx - 1].value;
        if (!JS_PREV_CONT.has(prevVal) && !JS_NEXT_CONT.has(v)) {
          return idx - 1;
        }
      }
      if (v === '}') {
        return Math.max(startIdx, idx - 1);
      }
    }

    if (v === '(') parenDepth++;
    else if (v === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (v === '[') bracketDepth++;
    else if (v === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (v === '{') braceDepth++;
    else if (v === '}') braceDepth = Math.max(0, braceDepth - 1);

    idx++;
  }
  return Math.max(startIdx, tokens.length - 1);
}

/**
 * Checks whether a JS/TS expression starting at `rhsStart` is an arrow function or function expression.
 */
function inspectTsJsRhsFunction(
  tokens: LexToken[],
  rhsStart: number
): { isFunction: boolean; blockBraceIdx: number; sigEndIdx: number } {
  let idx = rhsStart;
  if (idx >= tokens.length) return { isFunction: false, blockBraceIdx: -1, sigEndIdx: rhsStart };

  if (tokens[idx].kind === 'ident' && tokens[idx].value === 'async') {
    idx++;
  }
  if (idx >= tokens.length) return { isFunction: false, blockBraceIdx: -1, sigEndIdx: rhsStart };

  // `function [name](...) [: Ret] { ... }`
  if (tokens[idx].kind === 'ident' && tokens[idx].value === 'function') {
    idx++;
    if (idx < tokens.length && tokens[idx].value === '*') idx++;
    if (idx < tokens.length && tokens[idx].kind === 'ident') idx++;
    if (idx < tokens.length && tokens[idx].value === '<') {
      const after = skipBalancedAngles(tokens, idx);
      if (after > idx) idx = after;
    }
    if (idx < tokens.length && tokens[idx].value === '(') {
      const afterParen = skipBalanced(tokens, idx, '(', ')');
      const ret = scanTsFunctionReturnToBody(tokens, afterParen);
      if (ret.isBlock && ret.bodyIdx !== -1) {
        return { isFunction: true, blockBraceIdx: ret.bodyIdx, sigEndIdx: ret.sigEndTokenIdx };
      }
      return { isFunction: true, blockBraceIdx: -1, sigEndIdx: ret.sigEndTokenIdx };
    }
  }

  // Arrow function: `[<T>](...) [: Ret] =>` OR `ident =>`
  if (tokens[idx].value === '<') {
    const afterAngles = skipBalancedAngles(tokens, idx);
    if (afterAngles > idx) idx = afterAngles;
  }

  if (idx < tokens.length && tokens[idx].value === '(') {
    const afterParen = skipBalanced(tokens, idx, '(', ')');
    // Scan optional return type up to `=>`
    let arrowIdx = afterParen;
    if (arrowIdx < tokens.length && tokens[arrowIdx].value === ':') {
      arrowIdx++;
      let pd = 0;
      let bd = 0;
      let brd = 0;
      let ad = 0;
      while (arrowIdx < tokens.length) {
        const v = tokens[arrowIdx].value;
        if (pd === 0 && bd === 0 && brd === 0 && ad === 0) {
          if (v === '=>') break;
          if (v === ';' || v === '=') return { isFunction: false, blockBraceIdx: -1, sigEndIdx: rhsStart };
        }
        if (v === '(') pd++;
        else if (v === ')') pd = Math.max(0, pd - 1);
        else if (v === '[') bd++;
        else if (v === ']') bd = Math.max(0, bd - 1);
        else if (v === '{') brd++;
        else if (v === '}') brd = Math.max(0, brd - 1);
        else if (v === '<') ad++;
        else if (v === '>') ad = Math.max(0, ad - 1);
        arrowIdx++;
      }
    }
    if (arrowIdx < tokens.length && tokens[arrowIdx].value === '=>') {
      const nextIdx = arrowIdx + 1;
      if (nextIdx < tokens.length && tokens[nextIdx].value === '{') {
        return { isFunction: true, blockBraceIdx: nextIdx, sigEndIdx: arrowIdx };
      }
      return { isFunction: true, blockBraceIdx: -1, sigEndIdx: arrowIdx };
    }
  } else if (
    idx < tokens.length &&
    tokens[idx].kind === 'ident' &&
    idx + 1 < tokens.length &&
    tokens[idx + 1].value === '=>'
  ) {
    const arrowIdx = idx + 1;
    const nextIdx = arrowIdx + 1;
    if (nextIdx < tokens.length && tokens[nextIdx].value === '{') {
      return { isFunction: true, blockBraceIdx: nextIdx, sigEndIdx: arrowIdx };
    }
    return { isFunction: true, blockBraceIdx: -1, sigEndIdx: arrowIdx };
  }

  return { isFunction: false, blockBraceIdx: -1, sigEndIdx: rhsStart };
}

function getCurrentParentScope(stack: BraceFrame[]): BraceFrame | undefined {
  for (let i = stack.length - 1; i >= 0; i--) {
    const f = stack[i];
    if (f.scopeName && (MEMBER_CONTAINER_SCOPES.has(f.scopeKind) || CONTAINER_SCOPES.has(f.scopeKind))) {
      return f;
    }
  }
  return undefined;
}

function isInTopLevelOrContainer(stack: BraceFrame[]): boolean {
  return stack.every((f) => CONTAINER_SCOPES.has(f.scopeKind));
}

function isDirectClassMemberPosition(stack: BraceFrame[]): boolean {
  if (stack.length === 0) return false;
  const top = stack[stack.length - 1];
  if (!MEMBER_CONTAINER_SCOPES.has(top.scopeKind)) return false;
  // Ensure no enclosing fn/method/block above this class (only container or member containers)
  return stack.every((f) => CONTAINER_SCOPES.has(f.scopeKind) || MEMBER_CONTAINER_SCOPES.has(f.scopeKind));
}

function parseBraceTokens(
  source: string,
  language: string,
  lex: BraceLexResult,
  opts?: ParseFileOptions
): ParseFileResult {
  const lang = language.toLowerCase();
  const includeMethods = opts?.includeMethods !== false;
  const { tokens, comments, preprocessorImports } = lex;

  const symbols: DigestSymbol[] = [];
  const imports: ParsedImport[] = [...preprocessorImports];
  const stack: BraceFrame[] = [];

  let pendingDecoratorLine: number | undefined;
  let pendingDecoratorOffset: number | undefined;

  const clearDecorator = (): void => {
    pendingDecoratorLine = undefined;
    pendingDecoratorOffset = undefined;
  };

  const pushSymbol = (
    sym: DigestSymbol,
    declLine: number,
    braceTokenIdx?: number,
    scopeKind?: ScopeKind,
    scopeName?: string
  ): void => {
    if (!sym.doc) {
      sym.doc = findPrecedingDoc(comments, sym.line, declLine);
    }
    symbols.push(sym);
    if (braceTokenIdx !== undefined && braceTokenIdx >= 0 && braceTokenIdx < tokens.length && tokens[braceTokenIdx].value === '{') {
      stack.push({
        openLine: tokens[braceTokenIdx].line,
        scopeKind: scopeKind ?? 'block',
        scopeName: scopeName ?? sym.name,
        exported: sym.exported,
        symbol: sym,
      });
    }
  };

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];

    // Brace stack maintenance when encountering stray `{` or `}`
    if (tok.value === '{') {
      clearDecorator();
      stack.push({ openLine: tok.line, scopeKind: 'block' });
      i++;
      continue;
    }
    if (tok.value === '}') {
      clearDecorator();
      const frame = stack.pop();
      if (frame?.symbol && frame.symbol.endLine === undefined) {
        frame.symbol.endLine = tok.line;
      }
      i++;
      continue;
    }
    if (tok.value === ';') {
      clearDecorator();
      i++;
      continue;
    }

    const atTopLevel = isInTopLevelOrContainer(stack);
    const atMemberLevel = isDirectClassMemberPosition(stack);

    // Inside a function / method / block body: skip quickly while tracking `{` / `}` only
    if (!atTopLevel && !atMemberLevel) {
      i++;
      continue;
    }

    // ------------------------------------------------------------------------
    // Language-specific parsing at top-level or member-level
    // ------------------------------------------------------------------------

    if (isJsFamily(lang)) {
      // Decorators `@Foo` / `@Foo.Bar(...)`
      if (tok.value === '@') {
        if (pendingDecoratorLine === undefined) {
          pendingDecoratorLine = tok.line;
          pendingDecoratorOffset = tok.start;
        }
        i++;
        if (i < tokens.length && tokens[i].kind === 'ident') {
          i++;
          while (i + 1 < tokens.length && tokens[i].value === '.' && tokens[i + 1].kind === 'ident') {
            i += 2;
          }
        }
        if (i < tokens.length && tokens[i].value === '(') {
          i = skipBalanced(tokens, i, '(', ')');
        }
        continue;
      }

      // Imports & re-exports at top-level
      if (atTopLevel && tok.kind === 'ident' && tok.value === 'import') {
        clearDecorator();
        const next = tokens[i + 1];
        if (next && next.value !== '(' && next.value !== '.') {
          const impStartLine = tok.line;
          if (next.kind === 'string') {
            let endIdx = i + 1;
            if (tokens[endIdx + 1]?.value === ';') endIdx++;
            const spec = next.stringValue ?? '';
            if (spec) {
              imports.push({
                specifier: spec,
                line: impStartLine,
                endLine: tokens[endIdx].endLine,
                isRelative: spec.startsWith('.'),
              });
            }
            i = endIdx + 1;
            continue;
          }
          // Scan for `from 'spec'` or `= require('spec')`
          let j = i + 1;
          let foundSpec: string | undefined;
          let endIdx = j;
          let braceD = 0;
          let parenD = 0;
          while (j < tokens.length) {
            const t = tokens[j];
            if (t.value === '{') braceD++;
            else if (t.value === '}') braceD = Math.max(0, braceD - 1);
            else if (t.value === '(') parenD++;
            else if (t.value === ')') parenD = Math.max(0, parenD - 1);
            else if (braceD === 0 && parenD === 0) {
              if (t.kind === 'ident' && t.value === 'from' && tokens[j + 1]?.kind === 'string') {
                foundSpec = tokens[j + 1].stringValue ?? '';
                endIdx = j + 1;
                if (tokens[endIdx + 1]?.value === ';') endIdx++;
                break;
              }
              if (
                t.kind === 'ident' &&
                t.value === 'require' &&
                tokens[j + 1]?.value === '(' &&
                tokens[j + 2]?.kind === 'string'
              ) {
                foundSpec = tokens[j + 2].stringValue ?? '';
                endIdx = j + 3;
                if (tokens[endIdx + 1]?.value === ';') endIdx++;
                break;
              }
              if (t.value === ';') {
                endIdx = j;
                break;
              }
              if (j > i + 1 && t.line > tokens[j - 1].endLine && braceD === 0 && parenD === 0) {
                if (t.kind === 'ident' && (t.value === 'import' || t.value === 'export' || t.value === 'const' || t.value === 'function' || t.value === 'class')) {
                  endIdx = j - 1;
                  break;
                }
              }
            }
            j++;
          }
          if (foundSpec) {
            imports.push({
              specifier: foundSpec,
              line: impStartLine,
              endLine: tokens[Math.min(endIdx, tokens.length - 1)].endLine,
              isRelative: foundSpec.startsWith('.'),
            });
            i = endIdx + 1;
            continue;
          }
        }
      }

      // Top-level declarations (and namespace members)
      if (atTopLevel) {
        const declStartIdx = i;
        const declStartTok = tok;
        let j = i;
        let exported = false;
        let isDefault = false;
        let isConstMod = false;

        // Check `export * from '...'` or `export { ... } from '...'`
        if (tokens[j].kind === 'ident' && tokens[j].value === 'export') {
          const afterExp = tokens[j + 1];
          const reExportStart =
            afterExp &&
            (afterExp.value === '*' ||
              afterExp.value === '{' ||
              (afterExp.kind === 'ident' &&
                afterExp.value === 'type' &&
                (tokens[j + 2]?.value === '*' || tokens[j + 2]?.value === '{')));
          if (reExportStart) {
            let k = j + 1;
            let bd = 0;
            let foundFrom: string | undefined;
            let endK = k;
            while (k < tokens.length) {
              const t = tokens[k];
              if (t.value === '{') bd++;
              else if (t.value === '}') bd = Math.max(0, bd - 1);
              else if (bd === 0) {
                if (t.kind === 'ident' && t.value === 'from' && tokens[k + 1]?.kind === 'string') {
                  foundFrom = tokens[k + 1].stringValue ?? '';
                  endK = k + 1;
                  if (tokens[endK + 1]?.value === ';') endK++;
                  break;
                }
                if (t.value === ';') {
                  endK = k;
                  break;
                }
                if (k > j + 1 && t.line > tokens[k - 1].endLine && tokens[k - 1].value === '}') {
                  endK = k - 1;
                  break;
                }
              }
              k++;
            }
            if (foundFrom) {
              imports.push({
                specifier: foundFrom,
                line: declStartTok.line,
                endLine: tokens[Math.min(endK, tokens.length - 1)].endLine,
                isRelative: foundFrom.startsWith('.'),
              });
            }
            clearDecorator();
            i = endK + 1;
            continue;
          }
        }

        // Consume leading modifiers
        while (j < tokens.length && tokens[j].kind === 'ident') {
          const w = tokens[j].value;
          if (w === 'export') {
            exported = true;
            j++;
          } else if (w === 'default' && exported) {
            isDefault = true;
            j++;
          } else if (w === 'declare' || w === 'abstract' || w === 'async') {
            j++;
          } else if (w === 'const' && tokens[j + 1]?.kind === 'ident' && tokens[j + 1]?.value === 'enum') {
            isConstMod = true;
            j++;
          } else {
            break;
          }
        }

        const kw = tokens[j]?.kind === 'ident' ? tokens[j].value : '';
        const parentScope = getCurrentParentScope(stack);
        const startLine = pendingDecoratorLine ?? declStartTok.line;

        // function / function*
        if (kw === 'function') {
          let k = j + 1;
          if (tokens[k]?.value === '*') k++;
          let name = isDefault ? 'default' : '';
          if (tokens[k]?.kind === 'ident') {
            name = tokens[k].value;
            k++;
          }
          if (tokens[k]?.value === '<') {
            const after = skipBalancedAngles(tokens, k);
            if (after > k) k = after;
          }
          if (name && tokens[k]?.value === '(') {
            const afterParen = skipBalanced(tokens, k, '(', ')');
            const ret = scanTsFunctionReturnToBody(tokens, afterParen);
            const sigEndOffset =
              ret.sigEndTokenIdx >= declStartIdx && ret.sigEndTokenIdx < tokens.length
                ? tokens[ret.sigEndTokenIdx].end
                : tokens[Math.min(afterParen - 1, tokens.length - 1)].end;
            const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
            const sym: DigestSymbol = {
              line: startLine,
              endLine: ret.isBlock ? undefined : tokens[Math.min(Math.max(ret.bodyIdx, ret.sigEndTokenIdx), tokens.length - 1)].endLine,
              kind: 'fn',
              name,
              parent: parentScope?.scopeName,
              exported,
              signature,
              label: cleanLabelText(signature),
            };
            clearDecorator();
            if (ret.isBlock && ret.bodyIdx !== -1) {
              pushSymbol(sym, declStartTok.line, ret.bodyIdx, 'fn', name);
              i = ret.bodyIdx + 1;
              continue;
            } else {
              pushSymbol(sym, declStartTok.line);
              i = (ret.bodyIdx !== -1 ? ret.bodyIdx : ret.sigEndTokenIdx) + 1;
              continue;
            }
          }
        }

        // class / interface / enum / namespace / module
        if (
          kw === 'class' ||
          kw === 'interface' ||
          kw === 'enum' ||
          kw === 'namespace' ||
          (kw === 'module' && (tokens[j + 1]?.kind === 'ident' || tokens[j + 1]?.kind === 'string'))
        ) {
          let k = j + 1;
          let name = isDefault ? 'default' : '';
          if (tokens[k]?.kind === 'ident' || (kw === 'module' && tokens[k]?.kind === 'string')) {
            name = tokens[k].kind === 'string' ? (tokens[k].stringValue ?? '') : tokens[k].value;
            k++;
          }
          if (name) {
            // Scan until `{` (skipping `<...>`, `(...)`, `[...]`)
            let braceIdx = -1;
            let scan = k;
            while (scan < tokens.length) {
              const v = tokens[scan].value;
              if (v === '{') {
                braceIdx = scan;
                break;
              }
              if (v === ';') break;
              if (v === '<') {
                const after = skipBalancedAngles(tokens, scan);
                scan = after > scan ? after : scan + 1;
                continue;
              }
              if (v === '(') {
                scan = skipBalanced(tokens, scan, '(', ')');
                continue;
              }
              if (v === '[') {
                scan = skipBalanced(tokens, scan, '[', ']');
                continue;
              }
              scan++;
            }
            if (braceIdx !== -1) {
              const sigEndOffset = tokens[braceIdx - 1].end;
              const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
              const scopeKind: ScopeKind =
                kw === 'class'
                  ? 'class'
                  : kw === 'interface'
                    ? 'interface'
                    : kw === 'enum'
                      ? 'enum'
                      : 'namespace';
              const sym: DigestSymbol = {
                line: startLine,
                kind: kw === 'module' ? 'namespace' : kw,
                name,
                parent: parentScope?.scopeName,
                exported,
                signature,
                label: cleanLabelText(signature),
              };
              clearDecorator();
              pushSymbol(sym, declStartTok.line, braceIdx, scopeKind, name);
              i = braceIdx + 1;
              continue;
            }
          }
        }

        // type Alias = ...
        if (kw === 'type' && tokens[j + 1]?.kind === 'ident') {
          let k = j + 2;
          if (tokens[k]?.value === '<') {
            const after = skipBalancedAngles(tokens, k);
            if (after > k) k = after;
          }
          if (tokens[k]?.value === '=') {
            const name = tokens[j + 1].value;
            const stmtEnd = scanJsStatementEnd(tokens, k + 1);
            const sigEndOffset = tokens[k - 1].end;
            const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
            const sym: DigestSymbol = {
              line: startLine,
              endLine: tokens[stmtEnd].endLine,
              kind: 'type',
              name,
              parent: parentScope?.scopeName,
              exported,
              signature,
              label: cleanLabelText(signature),
            };
            clearDecorator();
            pushSymbol(sym, declStartTok.line);
            i = stmtEnd + 1;
            continue;
          }
        }

        // const / let / var (CommonJS require + arrow/function decls + exported values)
        if (!isConstMod && (kw === 'const' || kw === 'let' || kw === 'var')) {
          const stmtEnd = scanJsStatementEnd(tokens, j + 1);
          // Check for CommonJS `require('...')` inside this top-level declaration
          for (let r = j + 1; r + 2 <= stmtEnd; r++) {
            if (
              tokens[r].kind === 'ident' &&
              tokens[r].value === 'require' &&
              tokens[r + 1]?.value === '(' &&
              tokens[r + 2]?.kind === 'string'
            ) {
              const spec = tokens[r + 2].stringValue ?? '';
              if (spec) {
                imports.push({
                  specifier: spec,
                  line: declStartTok.line,
                  endLine: tokens[stmtEnd].endLine,
                  isRelative: spec.startsWith('.'),
                });
              }
            }
          }

          if (tokens[j + 1]?.kind === 'ident') {
            const name = tokens[j + 1].value;
            // Find top-level `=` (skipping optional `: TypeAnnotation`)
            let eqIdx = -1;
            let s = j + 2;
            let pd = 0;
            let bd = 0;
            let brd = 0;
            let ad = 0;
            while (s <= stmtEnd) {
              const v = tokens[s].value;
              if (pd === 0 && bd === 0 && brd === 0 && ad === 0 && v === '=') {
                eqIdx = s;
                break;
              }
              if (v === '(') pd++;
              else if (v === ')') pd = Math.max(0, pd - 1);
              else if (v === '[') bd++;
              else if (v === ']') bd = Math.max(0, bd - 1);
              else if (v === '{') brd++;
              else if (v === '}') brd = Math.max(0, brd - 1);
              else if (v === '<') ad++;
              else if (v === '>') ad = Math.max(0, ad - 1);
              s++;
            }

            if (eqIdx !== -1 && eqIdx + 1 < tokens.length) {
              const fnInfo = inspectTsJsRhsFunction(tokens, eqIdx + 1);
              if (fnInfo.isFunction) {
                const sigEndOffset = tokens[Math.min(fnInfo.sigEndIdx, tokens.length - 1)].end;
                const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
                const sym: DigestSymbol = {
                  line: startLine,
                  endLine: fnInfo.blockBraceIdx !== -1 ? undefined : tokens[stmtEnd].endLine,
                  kind: 'fn',
                  name,
                  parent: parentScope?.scopeName,
                  exported,
                  signature,
                  label: cleanLabelText(signature),
                };
                clearDecorator();
                if (fnInfo.blockBraceIdx !== -1) {
                  pushSymbol(sym, declStartTok.line, fnInfo.blockBraceIdx, 'fn', name);
                  i = fnInfo.blockBraceIdx + 1;
                  continue;
                } else {
                  pushSymbol(sym, declStartTok.line);
                  i = stmtEnd + 1;
                  continue;
                }
              } else if (exported) {
                const sigEndOffset = tokens[eqIdx - 1].end;
                const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
                const sym: DigestSymbol = {
                  line: startLine,
                  endLine: tokens[stmtEnd].endLine,
                  kind: 'const',
                  name,
                  parent: parentScope?.scopeName,
                  exported: true,
                  signature,
                  label: cleanLabelText(signature),
                };
                clearDecorator();
                pushSymbol(sym, declStartTok.line);
                i = stmtEnd + 1;
                continue;
              }
            }
          }
          clearDecorator();
          i = stmtEnd + 1;
          continue;
        }

        // `export default <expr>`
        if (exported && isDefault) {
          const stmtEnd = scanJsStatementEnd(tokens, j);
          const firstLineEnd = Math.min(stmtEnd, j + 4);
          const signature = buildCleanSignature(source, declStartTok.start, tokens[firstLineEnd].end, comments);
          const sym: DigestSymbol = {
            line: startLine,
            endLine: tokens[stmtEnd].endLine,
            kind: 'export',
            name: 'default',
            parent: parentScope?.scopeName,
            exported: true,
            signature,
            label: cleanLabelText(signature),
          };
          clearDecorator();
          pushSymbol(sym, declStartTok.line);
          i = stmtEnd + 1;
          continue;
        }
      }

      // Class member parsing (methods & arrow-function properties)
      if (atMemberLevel && includeMethods && stack[stack.length - 1].scopeKind === 'class') {
        const classFrame = stack[stack.length - 1];
        const declStartIdx = i;
        const declStartTok = tok;
        let j = i;
        let isPrivate = false;
        let isAbstractOrDeclare = false;

        // Modifiers
        while (j < tokens.length) {
          const w = tokens[j].value;
          if (
            tokens[j].kind === 'ident' &&
            (w === 'public' ||
              w === 'private' ||
              w === 'protected' ||
              w === 'static' ||
              w === 'readonly' ||
              w === 'abstract' ||
              w === 'override' ||
              w === 'declare' ||
              w === 'async' ||
              w === 'get' ||
              w === 'set' ||
              w === 'accessor')
          ) {
            // Make sure `get`/`set`/`async` isn't itself the method name (e.g. `get(key: string) {`)
            if ((w === 'get' || w === 'set' || w === 'async') && (tokens[j + 1]?.value === '(' || tokens[j + 1]?.value === '<')) {
              break;
            }
            if (w === 'private' || w === 'protected') isPrivate = true;
            if (w === 'abstract' || w === 'declare') isAbstractOrDeclare = true;
            j++;
          } else if (w === '*') {
            j++;
          } else {
            break;
          }
        }

        // Private `#method`
        let methodName = '';
        if (tokens[j]?.value === '#' && tokens[j + 1]?.kind === 'ident') {
          isPrivate = true;
          methodName = '#' + tokens[j + 1].value;
          j += 2;
        } else if (tokens[j]?.kind === 'ident' && !CONTROL_KEYWORDS.has(tokens[j].value)) {
          methodName = tokens[j].value;
          j++;
        }

        if (methodName) {
          const startLine = pendingDecoratorLine ?? declStartTok.line;
          // Standard method: `name<T>(...) [: Ret] {`
          let k = j;
          if (tokens[k]?.value === '<') {
            const after = skipBalancedAngles(tokens, k);
            if (after > k) k = after;
          }
          if (tokens[k]?.value === '(') {
            const afterParen = skipBalanced(tokens, k, '(', ')');
            const ret = scanTsFunctionReturnToBody(tokens, afterParen);
            if (ret.isBlock && ret.bodyIdx !== -1) {
              const sigEndOffset = tokens[Math.max(declStartIdx, ret.sigEndTokenIdx)].end;
              const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
              const sym: DigestSymbol = {
                line: startLine,
                kind: 'method',
                name: methodName,
                parent: classFrame.scopeName,
                exported: Boolean(classFrame.exported && !isPrivate),
                signature,
                label: cleanLabelText(signature),
              };
              clearDecorator();
              pushSymbol(sym, declStartTok.line, ret.bodyIdx, 'method', methodName);
              i = ret.bodyIdx + 1;
              continue;
            }
            if (isAbstractOrDeclare && ret.bodyIdx !== -1 && tokens[ret.bodyIdx]?.value === ';') {
              const sigEndOffset = tokens[Math.max(declStartIdx, ret.sigEndTokenIdx)].end;
              const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
              const sym: DigestSymbol = {
                line: startLine,
                endLine: tokens[ret.bodyIdx].endLine,
                kind: 'method',
                name: methodName,
                parent: classFrame.scopeName,
                exported: Boolean(classFrame.exported && !isPrivate),
                signature,
                label: cleanLabelText(signature),
              };
              clearDecorator();
              pushSymbol(sym, declStartTok.line);
              i = ret.bodyIdx + 1;
              continue;
            }
          }

          // Arrow-function class field: `login = async (u: string) => { ... }` or regular class field to skip cleanly
          let eqScan = j;
          if (tokens[eqScan]?.value === '?' || tokens[eqScan]?.value === '!') eqScan++;
          const hasFieldType = tokens[eqScan]?.value === ':';
          if (hasFieldType) {
            eqScan++;
            let pd = 0;
            let bd = 0;
            let brd = 0;
            let ad = 0;
            while (eqScan < tokens.length) {
              const v = tokens[eqScan].value;
              if (pd === 0 && bd === 0 && brd === 0 && ad === 0 && (v === '=' || v === ';' || v === '}')) break;
              if (v === '(') pd++;
              else if (v === ')') pd = Math.max(0, pd - 1);
              else if (v === '[') bd++;
              else if (v === ']') bd = Math.max(0, bd - 1);
              else if (v === '{') brd++;
              else if (v === '}') brd = Math.max(0, brd - 1);
              else if (v === '<') ad++;
              else if (v === '>') ad = Math.max(0, ad - 1);
              eqScan++;
            }
          }
          if (tokens[eqScan]?.value === '=') {
            const fnInfo = inspectTsJsRhsFunction(tokens, eqScan + 1);
            if (fnInfo.isFunction) {
              const sigEndOffset = tokens[Math.min(fnInfo.sigEndIdx, tokens.length - 1)].end;
              const signature = buildCleanSignature(source, declStartTok.start, sigEndOffset, comments);
              if (fnInfo.blockBraceIdx !== -1) {
                const sym: DigestSymbol = {
                  line: startLine,
                  kind: 'method',
                  name: methodName,
                  parent: classFrame.scopeName,
                  exported: Boolean(classFrame.exported && !isPrivate),
                  signature,
                  label: cleanLabelText(signature),
                };
                clearDecorator();
                pushSymbol(sym, declStartTok.line, fnInfo.blockBraceIdx, 'method', methodName);
                i = fnInfo.blockBraceIdx + 1;
                continue;
              } else {
                const stmtEnd = scanJsStatementEnd(tokens, eqScan + 1);
                const sym: DigestSymbol = {
                  line: startLine,
                  endLine: tokens[stmtEnd].endLine,
                  kind: 'method',
                  name: methodName,
                  parent: classFrame.scopeName,
                  exported: Boolean(classFrame.exported && !isPrivate),
                  signature,
                  label: cleanLabelText(signature),
                };
                clearDecorator();
                pushSymbol(sym, declStartTok.line);
                i = stmtEnd + 1;
                continue;
              }
            }
            // Non-function class field initializer (e.g. `private items = list.map(...);`): skip entire initializer cleanly!
            const stmtEnd = scanJsStatementEnd(tokens, eqScan + 1);
            clearDecorator();
            i = stmtEnd + 1;
            continue;
          } else if (hasFieldType || tokens[eqScan]?.value === ';') {
            // Typed field without initializer (e.g. `private token?: string;`): skip cleanly!
            const stmtEnd = scanJsStatementEnd(tokens, j);
            clearDecorator();
            i = stmtEnd + 1;
            continue;
          }
        }
      }

      i++;
      continue;
    }

    // ------------------------------------------------------------------------
    // Go
    // ------------------------------------------------------------------------
    if (lang === 'go') {
      if (atTopLevel && tok.kind === 'ident' && tok.value === 'import') {
        const impStartLine = tok.line;
        if (tokens[i + 1]?.value === '(') {
          const afterGroup = skipBalanced(tokens, i + 1, '(', ')');
          const groupEndLine = tokens[Math.min(afterGroup - 1, tokens.length - 1)].endLine;
          for (let k = i + 2; k < afterGroup - 1; k++) {
            if (tokens[k].kind === 'string') {
              const spec = tokens[k].stringValue ?? '';
              if (spec) {
                imports.push({
                  specifier: spec,
                  line: impStartLine,
                  endLine: groupEndLine,
                  isRelative: spec.startsWith('.'),
                });
              }
            }
          }
          i = afterGroup;
          continue;
        } else if (tokens[i + 1]?.kind === 'string') {
          const spec = tokens[i + 1].stringValue ?? '';
          if (spec) {
            imports.push({
              specifier: spec,
              line: impStartLine,
              endLine: tokens[i + 1].endLine,
              isRelative: spec.startsWith('.'),
            });
          }
          i += 2;
          continue;
        } else if (tokens[i + 2]?.kind === 'string') {
          // Aliased import: `import alias "pkg"`
          const spec = tokens[i + 2].stringValue ?? '';
          if (spec) {
            imports.push({
              specifier: spec,
              line: impStartLine,
              endLine: tokens[i + 2].endLine,
              isRelative: spec.startsWith('.'),
            });
          }
          i += 3;
          continue;
        }
      }

      if (atTopLevel && tok.kind === 'ident' && tok.value === 'func') {
        const declStartTok = tok;
        let k = i + 1;
        let receiverType: string | undefined;

        // Method receiver: `func (s *Server) Handle(...)` or `func (s *Store[T]) Get(...)`
        if (tokens[k]?.value === '(') {
          const afterRecv = skipBalanced(tokens, k, '(', ')');
          // Find receiver type identifier (last ident before any `[` inside receiver)
          let lastIdent = '';
          for (let r = k + 1; r < afterRecv - 1; r++) {
            if (tokens[r].value === '[') break;
            if (tokens[r].kind === 'ident') lastIdent = tokens[r].value;
          }
          if (lastIdent) receiverType = lastIdent;
          k = afterRecv;
        }

        if (tokens[k]?.kind === 'ident') {
          const name = tokens[k].value;
          k++;
          if (tokens[k]?.value === '[') {
            k = skipBalanced(tokens, k, '[', ']');
          }
          if (tokens[k]?.value === '(') {
            const afterParams = skipBalanced(tokens, k, '(', ')');
            // Scan return types up to `{`
            let braceIdx = -1;
            let scan = afterParams;
            while (scan < tokens.length) {
              const v = tokens[scan].value;
              if (v === '{') {
                const prev = tokens[scan - 1]?.value;
                if (prev === 'struct' || prev === 'interface') {
                  scan = skipBalanced(tokens, scan, '{', '}');
                  continue;
                }
                braceIdx = scan;
                break;
              }
              if (v === '(') {
                scan = skipBalanced(tokens, scan, '(', ')');
                continue;
              }
              if (v === '[') {
                scan = skipBalanced(tokens, scan, '[', ']');
                continue;
              }
              if (scan > afterParams && tokens[scan].line > tokens[scan - 1].endLine && tokens[scan].kind === 'ident' && (v === 'func' || v === 'type' || v === 'var' || v === 'const')) {
                break;
              }
              scan++;
            }

            if (braceIdx !== -1) {
              const signature = buildCleanSignature(source, declStartTok.start, tokens[braceIdx - 1].end, comments);
              const exported = /^[A-Z]/.test(name);
              const sym: DigestSymbol = {
                line: declStartTok.line,
                kind: receiverType ? 'method' : 'fn',
                name,
                parent: receiverType,
                exported,
                signature,
                label: cleanLabelText(signature),
              };
              pushSymbol(sym, declStartTok.line, braceIdx, receiverType ? 'method' : 'fn', name);
              i = braceIdx + 1;
              continue;
            }
          }
        }
      }

      if (atTopLevel && tok.kind === 'ident' && tok.value === 'type') {
        const declStartTok = tok;
        if (tokens[i + 1]?.kind === 'ident') {
          const name = tokens[i + 1].value;
          let k = i + 2;
          if (tokens[k]?.value === '[') k = skipBalanced(tokens, k, '[', ']');
          const kindWord = tokens[k]?.kind === 'ident' ? tokens[k].value : '';
          if ((kindWord === 'struct' || kindWord === 'interface') && tokens[k + 1]?.value === '{') {
            const braceIdx = k + 1;
            const signature = buildCleanSignature(source, declStartTok.start, tokens[braceIdx - 1].end, comments);
            const sym: DigestSymbol = {
              line: declStartTok.line,
              kind: kindWord,
              name,
              exported: /^[A-Z]/.test(name),
              signature,
              label: cleanLabelText(signature),
            };
            pushSymbol(sym, declStartTok.line, braceIdx, kindWord as ScopeKind, name);
            i = braceIdx + 1;
            continue;
          } else {
            // Type alias / definition on single line
            let endIdx = k;
            while (endIdx + 1 < tokens.length && tokens[endIdx + 1].line === tokens[k]?.line) {
              endIdx++;
            }
            const signature = buildCleanSignature(source, declStartTok.start, tokens[Math.min(endIdx, tokens.length - 1)].end, comments);
            const sym: DigestSymbol = {
              line: declStartTok.line,
              endLine: tokens[Math.min(endIdx, tokens.length - 1)].endLine,
              kind: 'type',
              name,
              exported: /^[A-Z]/.test(name),
              signature,
              label: cleanLabelText(signature),
            };
            pushSymbol(sym, declStartTok.line);
            i = endIdx + 1;
            continue;
          }
        }
      }

      i++;
      continue;
    }

    // ------------------------------------------------------------------------
    // Rust
    // ------------------------------------------------------------------------
    if (lang === 'rs') {
      // Attributes: `#[...]` (outer attribute attaches to next item; `#![...]` is inner)
      if (tok.value === '#') {
        if (tokens[i + 1]?.value === '[') {
          if (pendingDecoratorLine === undefined) {
            pendingDecoratorLine = tok.line;
            pendingDecoratorOffset = tok.start;
          }
          i = skipBalanced(tokens, i + 1, '[', ']');
          continue;
        }
        if (tokens[i + 1]?.value === '!' && tokens[i + 2]?.value === '[') {
          i = skipBalanced(tokens, i + 2, '[', ']');
          continue;
        }
      }

      const declStartTok = tok;
      let j = i;
      let isPub = false;

      while (j < tokens.length && tokens[j].kind === 'ident') {
        const w = tokens[j].value;
        if (w === 'pub') {
          isPub = true;
          j++;
          if (tokens[j]?.value === '(') j = skipBalanced(tokens, j, '(', ')');
        } else if (w === 'default' || w === 'async' || w === 'unsafe' || w === 'const') {
          j++;
        } else if (w === 'extern') {
          j++;
          if (tokens[j]?.kind === 'string') j++;
        } else {
          break;
        }
      }

      const kw = tokens[j]?.kind === 'ident' ? tokens[j].value : '';
      const parentScope = getCurrentParentScope(stack);
      const startLine = pendingDecoratorLine ?? declStartTok.line;

      // `use ...;`
      if (kw === 'use' && atTopLevel) {
        let semi = j + 1;
        while (semi < tokens.length && tokens[semi].value !== ';') semi++;
        const specText = buildCleanSignature(source, tokens[j + 1]?.start ?? tok.start, tokens[Math.min(semi - 1, tokens.length - 1)]?.end ?? tok.end, comments);
        if (specText) {
          imports.push({
            specifier: specText,
            line: declStartTok.line,
            endLine: tokens[Math.min(semi, tokens.length - 1)].endLine,
            isRelative: specText.startsWith('crate::') || specText.startsWith('super::') || specText.startsWith('self::'),
          });
        }
        clearDecorator();
        i = semi + 1;
        continue;
      }

      // `mod foo;` (external module dependency) or `mod foo { ... }`
      if (kw === 'mod' && tokens[j + 1]?.kind === 'ident') {
        const modName = tokens[j + 1].value;
        if (tokens[j + 2]?.value === ';') {
          imports.push({
            specifier: `./${modName}`,
            line: declStartTok.line,
            endLine: tokens[j + 2].endLine,
            isRelative: true,
          });
          const signature = buildCleanSignature(source, declStartTok.start, tokens[j + 1].end, comments);
          pushSymbol(
            {
              line: startLine,
              endLine: tokens[j + 2].endLine,
              kind: 'mod',
              name: modName,
              parent: parentScope?.scopeName,
              exported: isPub,
              signature,
              label: cleanLabelText(signature),
            },
            declStartTok.line
          );
          clearDecorator();
          i = j + 3;
          continue;
        }
        if (tokens[j + 2]?.value === '{') {
          const signature = buildCleanSignature(source, declStartTok.start, tokens[j + 1].end, comments);
          clearDecorator();
          pushSymbol(
            {
              line: startLine,
              kind: 'mod',
              name: modName,
              parent: parentScope?.scopeName,
              exported: isPub,
              signature,
              label: cleanLabelText(signature),
            },
            declStartTok.line,
            j + 2,
            'mod',
            modName
          );
          i = j + 3;
          continue;
        }
      }

      // `fn name<...>(...) [-> ...] [where ...] { ... }` or `;`
      if (kw === 'fn' && tokens[j + 1]?.kind === 'ident') {
        const fnName = tokens[j + 1].value;
        let scan = j + 2;
        if (tokens[scan]?.value === '<') {
          const after = skipBalancedAngles(tokens, scan);
          if (after > scan) scan = after;
        }
        if (tokens[scan]?.value === '(') {
          scan = skipBalanced(tokens, scan, '(', ')');
          let bodyIdx = -1;
          let isBlock = false;
          let whereIdx = -1;
          while (scan < tokens.length) {
            const v = tokens[scan].value;
            if (v === '{') {
              bodyIdx = scan;
              isBlock = true;
              break;
            }
            if (v === ';') {
              bodyIdx = scan;
              isBlock = false;
              break;
            }
            if (v === 'where' && whereIdx === -1) whereIdx = scan;
            if (v === '(') {
              scan = skipBalanced(tokens, scan, '(', ')');
              continue;
            }
            if (v === '[') {
              scan = skipBalanced(tokens, scan, '[', ']');
              continue;
            }
            if (v === '<') {
              const after = skipBalancedAngles(tokens, scan);
              scan = after > scan ? after : scan + 1;
              continue;
            }
            scan++;
          }
          if (bodyIdx !== -1) {
            const sigLimit = whereIdx !== -1 ? whereIdx - 1 : bodyIdx - 1;
            const signature = buildCleanSignature(source, declStartTok.start, tokens[Math.max(j, sigLimit)].end, comments);
            const inMemberScope =
              stack.length > 0 &&
              (stack[stack.length - 1].scopeKind === 'impl' || stack[stack.length - 1].scopeKind === 'trait');
            const sym: DigestSymbol = {
              line: startLine,
              endLine: isBlock ? undefined : tokens[bodyIdx].endLine,
              kind: inMemberScope ? 'method' : 'fn',
              name: fnName,
              parent: parentScope?.scopeName,
              exported: isPub || (inMemberScope && stack[stack.length - 1].scopeKind === 'trait'),
              signature,
              label: cleanLabelText(signature),
            };
            clearDecorator();
            if (isBlock) {
              pushSymbol(sym, declStartTok.line, bodyIdx, inMemberScope ? 'method' : 'fn', fnName);
            } else {
              pushSymbol(sym, declStartTok.line);
            }
            i = bodyIdx + 1;
            continue;
          }
        }
      }

      // `struct`, `enum`, `trait`
      if ((kw === 'struct' || kw === 'enum' || kw === 'trait') && tokens[j + 1]?.kind === 'ident') {
        const name = tokens[j + 1].value;
        let scan = j + 2;
        let bodyIdx = -1;
        let isBlock = false;
        let whereIdx = -1;
        while (scan < tokens.length) {
          const v = tokens[scan].value;
          if (v === '{') {
            bodyIdx = scan;
            isBlock = true;
            break;
          }
          if (v === ';') {
            bodyIdx = scan;
            isBlock = false;
            break;
          }
          if (v === 'where' && whereIdx === -1) whereIdx = scan;
          if (v === '(') {
            scan = skipBalanced(tokens, scan, '(', ')');
            continue;
          }
          if (v === '[') {
            scan = skipBalanced(tokens, scan, '[', ']');
            continue;
          }
          if (v === '<') {
            const after = skipBalancedAngles(tokens, scan);
            scan = after > scan ? after : scan + 1;
            continue;
          }
          scan++;
        }
        if (bodyIdx !== -1) {
          const sigLimit = whereIdx !== -1 ? whereIdx - 1 : bodyIdx - 1;
          const signature = buildCleanSignature(source, declStartTok.start, tokens[Math.max(j + 1, sigLimit)].end, comments);
          const sym: DigestSymbol = {
            line: startLine,
            endLine: isBlock ? undefined : tokens[bodyIdx].endLine,
            kind: kw,
            name,
            parent: parentScope?.scopeName,
            exported: isPub,
            signature,
            label: cleanLabelText(signature),
          };
          clearDecorator();
          if (isBlock) {
            pushSymbol(sym, declStartTok.line, bodyIdx, kw as ScopeKind, name);
          } else {
            pushSymbol(sym, declStartTok.line);
          }
          i = bodyIdx + 1;
          continue;
        }
      }

      // `impl<T> [Trait for] TargetType<T> [where ...] { ... }`
      if (kw === 'impl') {
        let scan = j + 1;
        if (tokens[scan]?.value === '<') {
          const after = skipBalancedAngles(tokens, scan);
          if (after > scan) scan = after;
        }
        const headerStart = scan;
        let forIdx = -1;
        let whereIdx = -1;
        let braceIdx = -1;
        while (scan < tokens.length) {
          const v = tokens[scan].value;
          if (v === '{') {
            braceIdx = scan;
            break;
          }
          if (v === ';') break;
          if (v === 'for' && forIdx === -1) forIdx = scan;
          if (v === 'where' && whereIdx === -1) whereIdx = scan;
          if (v === '<') {
            const after = skipBalancedAngles(tokens, scan);
            scan = after > scan ? after : scan + 1;
            continue;
          }
          if (v === '(') {
            scan = skipBalanced(tokens, scan, '(', ')');
            continue;
          }
          scan++;
        }
        if (braceIdx !== -1) {
          const targetStart = forIdx !== -1 ? forIdx + 1 : headerStart;
          const targetLimit = whereIdx !== -1 ? whereIdx : braceIdx;
          // Extract target type identifier (strip path prefixes `a::b::Type<...>`, `&`, `mut`)
          let targetType = '';
          for (let t = targetStart; t < targetLimit; t++) {
            if (tokens[t].value === '<') break;
            if (tokens[t].kind === 'ident' && tokens[t].value !== 'mut' && tokens[t].value !== 'dyn') {
              targetType = tokens[t].value;
            }
          }
          const sigLimit = whereIdx !== -1 ? whereIdx - 1 : braceIdx - 1;
          const signature = buildCleanSignature(source, declStartTok.start, tokens[Math.max(j, sigLimit)].end, comments);
          const symName = forIdx !== -1 && targetType
            ? buildCleanSignature(source, tokens[headerStart].start, tokens[targetLimit - 1].end, comments)
            : targetType || 'impl';
          const sym: DigestSymbol = {
            line: startLine,
            kind: 'impl',
            name: symName,
            parent: parentScope?.scopeName,
            exported: false,
            signature,
            label: cleanLabelText(signature),
          };
          clearDecorator();
          pushSymbol(sym, declStartTok.line, braceIdx, 'impl', targetType || symName);
          i = braceIdx + 1;
          continue;
        }
      }

      // `type Alias = ...;`
      if (kw === 'type' && tokens[j + 1]?.kind === 'ident') {
        const name = tokens[j + 1].value;
        let semi = j + 2;
        while (semi < tokens.length && tokens[semi].value !== ';' && tokens[semi].value !== '}') semi++;
        if (tokens[semi]?.value === ';') {
          const signature = buildCleanSignature(source, declStartTok.start, tokens[semi - 1].end, comments);
          clearDecorator();
          pushSymbol(
            {
              line: startLine,
              endLine: tokens[semi].endLine,
              kind: 'type',
              name,
              parent: parentScope?.scopeName,
              exported: isPub,
              signature,
              label: cleanLabelText(signature),
            },
            declStartTok.line
          );
          i = semi + 1;
          continue;
        }
      }

      i++;
      continue;
    }

    // ------------------------------------------------------------------------
    // Java / C# / Kotlin / Swift
    // ------------------------------------------------------------------------
    if (isJvmCsSwift(lang)) {
      // Decorators / Annotations: `@Ann(...)` in Java/Kotlin/Swift, `[Attr(...)]` in C#
      if (tok.value === '@' && lang !== 'cs') {
        if (pendingDecoratorLine === undefined) {
          pendingDecoratorLine = tok.line;
          pendingDecoratorOffset = tok.start;
        }
        i++;
        if (i < tokens.length && tokens[i].kind === 'ident') {
          i++;
          while (i + 1 < tokens.length && tokens[i].value === '.' && tokens[i + 1].kind === 'ident') {
            i += 2;
          }
        }
        if (i < tokens.length && tokens[i].value === '(') {
          i = skipBalanced(tokens, i, '(', ')');
        }
        continue;
      }
      if (lang === 'cs' && tok.value === '[') {
        if (pendingDecoratorLine === undefined) {
          pendingDecoratorLine = tok.line;
          pendingDecoratorOffset = tok.start;
        }
        i = skipBalanced(tokens, i, '[', ']');
        continue;
      }

      // Imports: `import a.b.C;` (Java/Kotlin/Swift) or `using A.B.C;` (C# top-level)
      if (
        atTopLevel &&
        tok.kind === 'ident' &&
        ((tok.value === 'import' && lang !== 'cs') || (tok.value === 'using' && lang === 'cs' && tokens[i + 1]?.value !== '('))
      ) {
        let k = i + 1;
        if (tokens[k]?.kind === 'ident' && tokens[k].value === 'static') k++;
        const specStart = k;
        while (k < tokens.length && tokens[k].value !== ';' && tokens[k].line === tok.line) k++;
        const endTokIdx = tokens[k]?.value === ';' ? k : Math.max(specStart, k - 1);
        const specEndIdx = tokens[k]?.value === ';' ? k - 1 : endTokIdx;
        if (specEndIdx >= specStart) {
          const spec = buildCleanSignature(source, tokens[specStart].start, tokens[specEndIdx].end, comments);
          if (spec) {
            imports.push({
              specifier: spec,
              line: tok.line,
              endLine: tokens[endTokIdx].endLine,
              isRelative: false,
            });
          }
        }
        clearDecorator();
        i = endTokIdx + 1;
        continue;
      }

      const declStartTok = tok;
      let j = i;
      let isPublic = lang === 'kt' || lang === 'swift'; // Kotlin & Swift default to public/internal
      let visibilitySet = false;

      const JVM_MODIFIERS = new Set([
        'public',
        'private',
        'protected',
        'internal',
        'fileprivate',
        'open',
        'abstract',
        'final',
        'sealed',
        'static',
        'partial',
        'data',
        'value',
        'actor',
        'annotation',
        'companion',
        'override',
        'suspend',
        'async',
        'virtual',
        'synchronized',
        'native',
        'strictfp',
        'inline',
        'extern',
        'unsafe',
        'readonly',
        'new',
        'mutating',
        'nonmutating',
        'required',
        'convenience',
        'indirect',
      ]);

      while (j < tokens.length && tokens[j].kind === 'ident' && JVM_MODIFIERS.has(tokens[j].value)) {
        const w = tokens[j].value;
        if (w === 'public' || w === 'open') {
          isPublic = true;
          visibilitySet = true;
        } else if (w === 'private' || w === 'protected' || w === 'fileprivate') {
          isPublic = false;
          visibilitySet = true;
        }
        // Special case: `actor Foo` in Swift is a type keyword!
        if (w === 'actor' && tokens[j + 1]?.kind === 'ident' && !JVM_MODIFIERS.has(tokens[j + 1].value)) {
          break;
        }
        j++;
      }

      const kw = tokens[j]?.kind === 'ident' ? tokens[j].value : '';
      const parentScope = getCurrentParentScope(stack);
      const startLine = pendingDecoratorLine ?? declStartTok.line;

      // Type containers: class, interface, enum, record, struct, protocol, object, actor, extension, namespace
      if (
        (kw === 'class' ||
          kw === 'interface' ||
          kw === 'enum' ||
          kw === 'record' ||
          kw === 'struct' ||
          kw === 'protocol' ||
          kw === 'object' ||
          kw === 'actor' ||
          kw === 'extension' ||
          kw === 'namespace') &&
        tokens[j + 1]?.kind === 'ident'
      ) {
        const name = tokens[j + 1].value;
        let scan = j + 2;
        let braceIdx = -1;
        while (scan < tokens.length) {
          const v = tokens[scan].value;
          if (v === '{') {
            braceIdx = scan;
            break;
          }
          if (v === ';') break;
          if (v === '(') {
            scan = skipBalanced(tokens, scan, '(', ')');
            continue;
          }
          if (v === '<') {
            const after = skipBalancedAngles(tokens, scan);
            scan = after > scan ? after : scan + 1;
            continue;
          }
          if (v === '[') {
            scan = skipBalanced(tokens, scan, '[', ']');
            continue;
          }
          // Kotlin `data class User(val id: Int)` without body `{}`
          if (lang === 'kt' && scan > j + 2 && tokens[scan].line > tokens[scan - 1].endLine) {
            break;
          }
          scan++;
        }

        const scopeKind: ScopeKind =
          kw === 'namespace'
            ? 'namespace'
            : kw === 'interface' || kw === 'protocol'
              ? 'interface'
              : kw === 'struct'
                ? 'struct'
                : kw === 'enum'
                  ? 'enum'
                  : 'class';
        const symKind =
          kw === 'namespace'
            ? 'namespace'
            : kw === 'interface' || kw === 'protocol'
              ? 'interface'
              : kw === 'struct'
                ? 'struct'
                : kw === 'enum'
                  ? 'enum'
                  : 'class';

        if (braceIdx !== -1) {
          const signature = buildCleanSignature(source, declStartTok.start, tokens[braceIdx - 1].end, comments);
          clearDecorator();
          pushSymbol(
            {
              line: startLine,
              kind: symKind,
              name,
              parent: parentScope?.scopeName,
              exported: isPublic,
              signature,
              label: cleanLabelText(signature),
            },
            declStartTok.line,
            braceIdx,
            scopeKind,
            name
          );
          i = braceIdx + 1;
          continue;
        } else if (scan > j + 2) {
          const endIdx = scan - 1;
          const signature = buildCleanSignature(source, declStartTok.start, tokens[endIdx].end, comments);
          clearDecorator();
          pushSymbol(
            {
              line: startLine,
              endLine: tokens[endIdx].endLine,
              kind: symKind,
              name,
              parent: parentScope?.scopeName,
              exported: isPublic,
              signature,
              label: cleanLabelText(signature),
            },
            declStartTok.line
          );
          i = scan;
          continue;
        }
      }

      // Kotlin `fun` / Swift `func` / Swift `init`
      if (
        (lang === 'kt' && kw === 'fun') ||
        (lang === 'swift' && (kw === 'func' || kw === 'init'))
      ) {
        let k = j + 1;
        if (tokens[k]?.value === '<') {
          const after = skipBalancedAngles(tokens, k);
          if (after > k) k = after;
        }
        let fnName = kw === 'init' ? 'init' : '';
        if (kw !== 'init') {
          // Handle Kotlin extension functions `Receiver.methodName`
          while (k < tokens.length && (tokens[k].kind === 'ident' || tokens[k].value === '.' || tokens[k].value === '<')) {
            if (tokens[k].value === '<') {
              const after = skipBalancedAngles(tokens, k);
              k = after > k ? after : k + 1;
              continue;
            }
            if (tokens[k].kind === 'ident') fnName = tokens[k].value;
            k++;
          }
        }
        if (fnName && tokens[k]?.value === '(') {
          const afterParen = skipBalanced(tokens, k, '(', ')');
          let scan = afterParen;
          let braceIdx = -1;
          while (scan < tokens.length) {
            const v = tokens[scan].value;
            if (v === '{') {
              braceIdx = scan;
              break;
            }
            if (v === '=' || v === ';') break;
            if (v === '<') {
              const after = skipBalancedAngles(tokens, scan);
              scan = after > scan ? after : scan + 1;
              continue;
            }
            if (v === '(') {
              scan = skipBalanced(tokens, scan, '(', ')');
              continue;
            }
            scan++;
          }
          if (braceIdx !== -1) {
            const signature = buildCleanSignature(source, declStartTok.start, tokens[braceIdx - 1].end, comments);
            const isMethod = atMemberLevel;
            clearDecorator();
            pushSymbol(
              {
                line: startLine,
                kind: isMethod ? 'method' : 'fn',
                name: fnName,
                parent: parentScope?.scopeName,
                exported: isPublic,
                signature,
                label: cleanLabelText(signature),
              },
              declStartTok.line,
              braceIdx,
              isMethod ? 'method' : 'fn',
              fnName
            );
            i = braceIdx + 1;
            continue;
          }
        }
      }

      // Java / C# methods & constructors inside class/interface/struct/record
      if ((lang === 'java' || lang === 'cs') && atMemberLevel && includeMethods) {
        let k = j;
        // Optional Java method generic `<T>`
        if (tokens[k]?.value === '<') {
          const after = skipBalancedAngles(tokens, k);
          if (after > k) k = after;
        }
        // Scan for `ident (` before hitting `=`, `;`, `{`, `}`
        let nameIdx = -1;
        let parenIdx = -1;
        let scan = k;
        let hitFieldAssign = false;
        let aborted = false;
        while (scan < tokens.length) {
          const v = tokens[scan].value;
          if (v === '=') {
            hitFieldAssign = true;
            aborted = true;
            break;
          }
          if (v === ';' || v === '{' || v === '}') {
            aborted = true;
            break;
          }
          if (v === '<') {
            const after = skipBalancedAngles(tokens, scan);
            scan = after > scan ? after : scan + 1;
            continue;
          }
          if (v === '[') {
            scan = skipBalanced(tokens, scan, '[', ']');
            continue;
          }
          if (v === '(') {
            // Token right before `(` (or before `<T>(` in C#) should be the method name
            let cand = scan - 1;
            if (cand >= k && tokens[cand].value === '>') {
              // Backtrack over generic `<...>` on C# method name
              let d = 0;
              while (cand >= k) {
                if (tokens[cand].value === '>') d++;
                else if (tokens[cand].value === '<') {
                  d--;
                  if (d === 0) {
                    cand--;
                    break;
                  }
                }
                cand--;
              }
            }
            if (cand >= k && tokens[cand].kind === 'ident' && !CONTROL_KEYWORDS.has(tokens[cand].value)) {
              nameIdx = cand;
              parenIdx = scan;
            }
            break;
          }
          scan++;
        }

        if (hitFieldAssign) {
          // Skip full field initializer up to `;` (tracking balanced brackets) so method calls in field init are never misparsed!
          let s = scan + 1;
          let pd = 0;
          let bd = 0;
          let brd = 0;
          while (s < tokens.length) {
            const v = tokens[s].value;
            if (pd === 0 && bd === 0 && brd === 0 && v === ';') break;
            if (v === '(') pd++;
            else if (v === ')') pd = Math.max(0, pd - 1);
            else if (v === '[') bd++;
            else if (v === ']') bd = Math.max(0, bd - 1);
            else if (v === '{') brd++;
            else if (v === '}') {
              if (brd === 0) break;
              brd--;
            }
            s++;
          }
          clearDecorator();
          i = tokens[s]?.value === ';' ? s + 1 : s;
          continue;
        }

        if (!aborted && nameIdx !== -1 && parenIdx !== -1) {
          const methodName = tokens[nameIdx].value;
          const afterParen = skipBalanced(tokens, parenIdx, '(', ')');
          let tail = afterParen;
          let bodyIdx = -1;
          let isBlock = false;
          let isExprBody = false;

          while (tail < tokens.length) {
            const v = tokens[tail].value;
            if (v === '{') {
              bodyIdx = tail;
              isBlock = true;
              break;
            }
            if (v === ';') {
              bodyIdx = tail;
              isBlock = false;
              break;
            }
            if (lang === 'cs' && v === '=>') {
              isExprBody = true;
              // Scan expression body to `;`
              let s = tail + 1;
              while (s < tokens.length && tokens[s].value !== ';') s++;
              bodyIdx = s;
              break;
            }
            if (v === '(') {
              tail = skipBalanced(tokens, tail, '(', ')');
              continue;
            }
            if (v === '<') {
              const after = skipBalancedAngles(tokens, tail);
              tail = after > tail ? after : tail + 1;
              continue;
            }
            tail++;
          }

          const allowSemicolonMethod =
            stack[stack.length - 1].scopeKind === 'interface' ||
            tokens.slice(i, j).some((t) => t.value === 'abstract' || t.value === 'native' || t.value === 'extern' || t.value === 'partial');

          if (bodyIdx !== -1 && bodyIdx < tokens.length && (isBlock || isExprBody || allowSemicolonMethod)) {
            const sigLimit = isExprBody ? tail - 1 : bodyIdx - 1;
            const signature = buildCleanSignature(source, declStartTok.start, tokens[Math.max(parenIdx, sigLimit)].end, comments);
            const exported = visibilitySet ? isPublic : stack[stack.length - 1].scopeKind === 'interface';
            clearDecorator();
            const sym: DigestSymbol = {
              line: startLine,
              endLine: isBlock ? undefined : tokens[bodyIdx].endLine,
              kind: 'method',
              name: methodName,
              parent: parentScope?.scopeName,
              exported,
              signature,
              label: cleanLabelText(signature),
            };
            if (isBlock) {
              pushSymbol(sym, declStartTok.line, bodyIdx, 'method', methodName);
            } else {
              pushSymbol(sym, declStartTok.line);
            }
            i = bodyIdx + 1;
            continue;
          }
        }
      }

      i++;
      continue;
    }

    // ------------------------------------------------------------------------
    // C / C++
    // ------------------------------------------------------------------------
    if (isCppFamily(lang)) {
      // `template <...>` attaches to next class/struct/function
      if (tok.kind === 'ident' && tok.value === 'template' && tokens[i + 1]?.value === '<') {
        if (pendingDecoratorLine === undefined) {
          pendingDecoratorLine = tok.line;
          pendingDecoratorOffset = tok.start;
        }
        const after = skipBalancedAngles(tokens, i + 1);
        i = after > i + 1 ? after : i + 1;
        continue;
      }

      // Skip C++ access specifiers `public:`, `private:`, `protected:` inside class/struct
      if (
        atMemberLevel &&
        tok.kind === 'ident' &&
        (tok.value === 'public' || tok.value === 'private' || tok.value === 'protected') &&
        tokens[i + 1]?.value === ':'
      ) {
        clearDecorator();
        i += 2;
        continue;
      }

      const declStartTok = tok;
      const parentScope = getCurrentParentScope(stack);
      const startLine = pendingDecoratorLine ?? declStartTok.line;

      // `namespace [name] { ... }`
      if (tok.kind === 'ident' && tok.value === 'namespace') {
        let k = i + 1;
        let nsName = '';
        while (k < tokens.length && (tokens[k].kind === 'ident' || tokens[k].value === '::')) {
          nsName += tokens[k].value;
          k++;
        }
        if (tokens[k]?.value === '{') {
          const signature = buildCleanSignature(source, declStartTok.start, tokens[k - 1].end, comments);
          clearDecorator();
          pushSymbol(
            {
              line: startLine,
              kind: 'namespace',
              name: nsName || 'anonymous',
              parent: parentScope?.scopeName,
              signature,
              label: cleanLabelText(signature),
            },
            declStartTok.line,
            k,
            'namespace',
            nsName || undefined
          );
          i = k + 1;
          continue;
        }
      }

      // `class Name ... {` / `struct Name ... {` / `enum [class] Name ... {`
      if (tok.kind === 'ident' && (tok.value === 'class' || tok.value === 'struct' || tok.value === 'enum')) {
        const kw = tok.value;
        let k = i + 1;
        if (kw === 'enum' && tokens[k]?.kind === 'ident' && (tokens[k].value === 'class' || tokens[k].value === 'struct')) {
          k++;
        }
        // Scan until `{` or `;`
        let name = '';
        let braceIdx = -1;
        let scan = k;
        while (scan < tokens.length) {
          const v = tokens[scan].value;
          if (v === '{') {
            braceIdx = scan;
            break;
          }
          if (v === ';' || v === '(') break;
          if (v === ':' && !name && scan > k) {
            // already grabbed name
          }
          if (tokens[scan].kind === 'ident' && !name && v !== 'final' && v !== 'alignas') {
            name = v;
          } else if (tokens[scan].kind === 'ident' && tokens[scan + 1]?.value === '{' && v !== 'final') {
            // Handle export macros like `class API_EXPORT MyClass {`
            if (tokens[scan - 1]?.kind === 'ident' && tokens[scan - 1]?.value !== ':' && tokens[scan - 1]?.value !== 'public' && tokens[scan - 1]?.value !== 'private' && tokens[scan - 1]?.value !== 'protected') {
              name = v;
            }
          }
          if (v === '<') {
            const after = skipBalancedAngles(tokens, scan);
            scan = after > scan ? after : scan + 1;
            continue;
          }
          if (v === ':') {
            // After `:`, skip inheritance list until `{`
            scan++;
            while (scan < tokens.length && tokens[scan].value !== '{' && tokens[scan].value !== ';') {
              if (tokens[scan].value === '<') {
                const after = skipBalancedAngles(tokens, scan);
                scan = after > scan ? after : scan + 1;
                continue;
              }
              scan++;
            }
            if (tokens[scan]?.value === '{') braceIdx = scan;
            break;
          }
          scan++;
        }

        if (braceIdx !== -1 && name) {
          const sigStart = pendingDecoratorOffset ?? declStartTok.start;
          const signature = buildCleanSignature(source, sigStart, tokens[braceIdx - 1].end, comments);
          clearDecorator();
          pushSymbol(
            {
              line: startLine,
              kind: kw,
              name,
              parent: parentScope?.scopeName,
              signature,
              label: cleanLabelText(signature),
            },
            declStartTok.line,
            braceIdx,
            kw as ScopeKind,
            name
          );
          i = braceIdx + 1;
          continue;
        }
      }

      // C / C++ function or method definition: `[ret] [Class::][~]name(...) [const] [noexcept] [: inits] {`
      if (tok.kind === 'ident' && !CONTROL_KEYWORDS.has(tok.value) && tok.value !== 'typedef' && tok.value !== 'using' && tok.value !== 'friend') {
        let scan = i;
        let parenIdx = -1;
        let aborted = false;
        while (scan < tokens.length) {
          const v = tokens[scan].value;
          if (v === ';' || v === '{' || v === '}' || (v === '=' && tokens[scan - 1]?.value !== 'operator')) {
            aborted = true;
            break;
          }
          if (v === '<') {
            const after = skipBalancedAngles(tokens, scan);
            scan = after > scan ? after : scan + 1;
            continue;
          }
          if (v === '(') {
            parenIdx = scan;
            break;
          }
          scan++;
        }

        if (!aborted && parenIdx > i) {
          // Extract function name (and optional `Class::` prefix)
          let nameIdx = parenIdx - 1;
          if (tokens[nameIdx]?.value === '>') {
            let d = 0;
            while (nameIdx >= i) {
              if (tokens[nameIdx].value === '>') d++;
              else if (tokens[nameIdx].value === '<') {
                d--;
                if (d === 0) {
                  nameIdx--;
                  break;
                }
              }
              nameIdx--;
            }
          }
          if (nameIdx >= i && tokens[nameIdx].kind === 'ident' && !CONTROL_KEYWORDS.has(tokens[nameIdx].value)) {
            let fnName = tokens[nameIdx].value;
            let qualifiedParent: string | undefined = parentScope?.scopeName;
            let prefixIdx = nameIdx - 1;
            if (prefixIdx >= i && tokens[prefixIdx].value === '~') {
              fnName = '~' + fnName;
              prefixIdx--;
            }
            if (prefixIdx >= i + 1 && tokens[prefixIdx].value === '::') {
              let clsIdx = prefixIdx - 1;
              if (tokens[clsIdx]?.value === '>') {
                let d = 0;
                while (clsIdx >= i) {
                  if (tokens[clsIdx].value === '>') d++;
                  else if (tokens[clsIdx].value === '<') {
                    d--;
                    if (d === 0) {
                      clsIdx--;
                      break;
                    }
                  }
                  clsIdx--;
                }
              }
              if (clsIdx >= i && tokens[clsIdx].kind === 'ident') {
                qualifiedParent = tokens[clsIdx].value;
              }
            }

            const afterParen = skipBalanced(tokens, parenIdx, '(', ')');
            let tail = afterParen;
            let braceIdx = -1;
            let inInitList = false;

            while (tail < tokens.length) {
              const v = tokens[tail].value;
              if (v === ';') break;
              if (v === ':' && !inInitList) {
                inInitList = true;
                tail++;
                continue;
              }
              if (v === '(') {
                tail = skipBalanced(tokens, tail, '(', ')');
                continue;
              }
              if (v === '<') {
                const after = skipBalancedAngles(tokens, tail);
                tail = after > tail ? after : tail + 1;
                continue;
              }
              if (v === '{') {
                // In constructor initializer list `: m_x{0}, m_y(1) {`, brace right after ident is member init!
                if (inInitList && tokens[tail - 1]?.kind === 'ident') {
                  tail = skipBalanced(tokens, tail, '{', '}');
                  continue;
                }
                braceIdx = tail;
                break;
              }
              tail++;
            }

            if (braceIdx !== -1) {
              const sigStart = pendingDecoratorOffset ?? declStartTok.start;
              const sigEndIdx = inInitList
                ? Math.max(afterParen - 1, parenIdx)
                : braceIdx - 1;
              const signature = buildCleanSignature(source, sigStart, tokens[sigEndIdx].end, comments);
              const isMethod = atMemberLevel || Boolean(qualifiedParent && qualifiedParent !== parentScope?.scopeName);
              clearDecorator();
              pushSymbol(
                {
                  line: startLine,
                  kind: isMethod ? 'method' : 'fn',
                  name: fnName,
                  parent: qualifiedParent,
                  signature,
                  label: cleanLabelText(signature),
                },
                declStartTok.line,
                braceIdx,
                isMethod ? 'method' : 'fn',
                fnName
              );
              i = braceIdx + 1;
              continue;
            }
          }
        }
      }

      i++;
      continue;
    }

    i++;
  }

  // Close any unclosed symbols gracefully at EOF
  for (const frame of stack) {
    if (frame.symbol && frame.symbol.endLine === undefined) {
      frame.symbol.endLine = lex.totalLines;
    }
  }

  return {
    symbols,
    imports,
    engine: 'lexer',
  };
}

// ============================================================================
// Python Tier-0 Lexical + Indentation State Machine
// ============================================================================

interface PyLogicalStmt {
  indent: number;
  startLine: number; // 1-based physical start line
  endLine: number; // 1-based physical end line (includes multiline strings/brackets)
  startOffset: number;
  endOffset: number;
  code: string; // comments stripped; strings preserved or normalized
  stringLiteralValue?: string; // if entire statement is a standalone string literal (docstring)
}

interface PyScopeFrame {
  indent: number;
  kind: 'class' | 'fn' | 'method';
  name: string;
  symbol: DigestSymbol;
  lastBodyLine: number;
  expectingDocstring: boolean;
}

function measureIndent(lineText: string): number {
  let indent = 0;
  for (let k = 0; k < lineText.length; k++) {
    if (lineText[k] === ' ') indent++;
    else if (lineText[k] === '\t') indent += 4;
    else break;
  }
  return indent;
}

/**
 * Splits Python source into logical statements while properly skipping:
 * - triple-quoted strings `"""..."""` and `'''...'''` (including r/f/b/u prefixes)
 * - single/double quoted strings `'...'`, `"..."` (with escapes)
 * - `# ...` comments
 * - multiline expressions inside `()`, `[]`, `{}` and trailing `\` line continuations.
 */
function lexPythonStatements(source: string): { stmts: PyLogicalStmt[]; comments: CommentSpan[]; totalLines: number } {
  const stmts: PyLogicalStmt[] = [];
  const comments: CommentSpan[] = [];
  const len = source.length;

  let i = 0;
  let line = 1;
  let bracketDepth = 0;

  let curActive = false;
  let curIndent = 0;
  let curStartLine = 1;
  let curStartOffset = 0;
  let curCode = '';
  let curOnlyString: string | undefined;
  let curHasNonStringCode = false;
  let atPhysicalLineStart = true;
  let currentLineIndent = 0;

  const flushStmt = (endLine: number, endOffset: number): void => {
    if (!curActive) return;
    const trimmed = curCode.trim();
    if (trimmed.length > 0) {
      stmts.push({
        indent: curIndent,
        startLine: curStartLine,
        endLine,
        startOffset: curStartOffset,
        endOffset,
        code: trimmed,
        stringLiteralValue: !curHasNonStringCode ? curOnlyString : undefined,
      });
    }
    curActive = false;
    curCode = '';
    curOnlyString = undefined;
    curHasNonStringCode = false;
  };

  const beginStmtIfNeeded = (): void => {
    if (!curActive) {
      curActive = true;
      curIndent = currentLineIndent;
      curStartLine = line;
      curStartOffset = i;
      curCode = '';
      curOnlyString = undefined;
      curHasNonStringCode = false;
    }
  };

  while (i < len) {
    if (atPhysicalLineStart) {
      // Measure leading indentation on this physical line
      const lineBegin = i;
      while (i < len && (source[i] === ' ' || source[i] === '\t')) i++;
      currentLineIndent = measureIndent(source.slice(lineBegin, i));
      atPhysicalLineStart = false;
      continue;
    }

    const ch = source[i];

    // Newline handling
    if (ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      if (bracketDepth === 0) {
        flushStmt(line, i);
      } else if (curActive) {
        curCode += ' ';
      }
      i++;
      line++;
      atPhysicalLineStart = true;
      continue;
    }

    // Explicit line continuation `\<newline>`
    if (ch === '\\' && (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n'))) {
      i += source[i + 1] === '\r' ? 3 : 2;
      line++;
      atPhysicalLineStart = true;
      if (curActive) curCode += ' ';
      continue;
    }

    // `#` comment
    if (ch === '#') {
      const start = i;
      const startLine = line;
      while (i < len && source[i] !== '\n') i++;
      comments.push({
        startLine,
        endLine: startLine,
        start,
        end: i,
        text: source.slice(start, i),
        isDoc: true,
      });
      continue;
    }

    // Whitespace inside line
    if (ch === ' ' || ch === '\t') {
      if (curActive) curCode += ' ';
      i++;
      continue;
    }

    // Check for string prefix (r, u, b, f, rb, br, rf, fr, case-insensitive) followed by quote
    let quoteIdx = -1;
    if (ch === '"' || ch === "'") {
      quoteIdx = i;
    } else if (/[rRuUbBfF]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))) {
      if (source[i + 1] === '"' || source[i + 1] === "'") {
        quoteIdx = i + 1;
      } else if (
        /[rRuUbBfF]/.test(source[i + 1] || '') &&
        (source[i + 2] === '"' || source[i + 2] === "'")
      ) {
        quoteIdx = i + 2;
      }
    }

    if (quoteIdx !== -1) {
      beginStmtIfNeeded();
      const q = source[quoteIdx];
      const isTriple = source[quoteIdx + 1] === q && source[quoteIdx + 2] === q;
      if (isTriple) {
        i = quoteIdx + 3;
        const valStart = i;
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            if (source[i + 1] === '\n') line++;
            i += 2;
            continue;
          }
          if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
            const val = source.slice(valStart, i);
            i += 3;
            if (!curHasNonStringCode && curOnlyString === undefined) {
              curOnlyString = val;
            } else {
              curHasNonStringCode = true;
            }
            curCode += '""';
            break;
          }
          if (source[i] === '\n') line++;
          i++;
        }
        continue;
      } else {
        i = quoteIdx + 1;
        const valStart = i;
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            if (source[i + 1] === '\n') line++;
            i += 2;
            continue;
          }
          if (source[i] === q) {
            const val = source.slice(valStart, i);
            i++;
            if (!curHasNonStringCode && curOnlyString === undefined) {
              curOnlyString = val;
            } else {
              curHasNonStringCode = true;
            }
            curCode += JSON.stringify(val);
            break;
          }
          if (source[i] === '\n') break;
          i++;
        }
        continue;
      }
    }

    // Normal code characters
    beginStmtIfNeeded();
    curHasNonStringCode = true;
    if (ch === '(' || ch === '[' || ch === '{') bracketDepth++;
    else if (ch === ')' || ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1);
    curCode += ch;
    i++;
  }

  flushStmt(line, len);
  return { stmts, comments, totalLines: line };
}

/**
 * Finds the top-level colon `:` terminating a Python `def`/`class` header (skipping nested `()`, `[]`, `{}`, strings).
 */
function findPythonHeaderColon(code: string): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ':' && depth === 0) return i;
  }
  return -1;
}

export function parsePythonSource(source: string, opts?: ParseFileOptions): ParseFileResult {
  const includeMethods = opts?.includeMethods !== false;
  const { stmts, comments } = lexPythonStatements(source);

  const symbols: DigestSymbol[] = [];
  const imports: ParsedImport[] = [];
  const scopeStack: PyScopeFrame[] = [];

  let pendingDecorator: { startLine: number; indent: number } | undefined;

  const popScopesAtOrAboveIndent = (indent: number): void => {
    while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1].indent >= indent) {
      const closed = scopeStack.pop()!;
      closed.symbol.endLine = closed.lastBodyLine;
    }
  };

  for (const stmt of stmts) {
    // Pop scopes closed by dedent (note: decorators at indent <= scope.indent also close previous scopes!)
    popScopesAtOrAboveIndent(stmt.indent);

    // Update lastBodyLine for all still-open enclosing scopes
    for (const frame of scopeStack) {
      if (stmt.indent > frame.indent) {
        if (frame.expectingDocstring) {
          frame.expectingDocstring = false;
          if (stmt.stringLiteralValue !== undefined && !frame.symbol.doc) {
            const docLine = extractFirstDocLine(stmt.stringLiteralValue);
            if (docLine) frame.symbol.doc = docLine;
          }
        }
        frame.lastBodyLine = Math.max(frame.lastBodyLine, stmt.endLine);
      }
    }

    const code = stmt.code;

    // Decorator `@...`
    if (code.startsWith('@')) {
      if (!pendingDecorator || pendingDecorator.indent !== stmt.indent) {
        pendingDecorator = { startLine: stmt.startLine, indent: stmt.indent };
      }
      continue;
    }

    // Python imports (`import a, b` or `from .pkg import x`)
    if (scopeStack.length === 0) {
      const impMatch = /^import\s+(.+)$/.exec(code);
      if (impMatch) {
        pendingDecorator = undefined;
        const parts = impMatch[1].split(',');
        for (const p of parts) {
          const mod = p.trim().split(/\s+as\s+/)[0]?.trim();
          if (mod) {
            imports.push({
              specifier: mod,
              line: stmt.startLine,
              endLine: stmt.endLine,
              isRelative: mod.startsWith('.'),
            });
          }
        }
        continue;
      }

      const fromMatch = /^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/.exec(code);
      if (fromMatch) {
        pendingDecorator = undefined;
        const mod = fromMatch[1].trim();
        // Handle `from . import foo, bar` by expanding `.foo`, `.bar` for accurate relative module resolution
        if (/^\.+$/.test(mod)) {
          const imported = fromMatch[2]
            .replace(/^\(/, '')
            .replace(/\)$/, '')
            .split(',')
            .map((p) => p.trim().split(/\s+as\s+/)[0]?.trim())
            .filter((p): p is string => Boolean(p && p !== '*'));
          if (imported.length > 0) {
            for (const item of imported) {
              imports.push({
                specifier: `${mod}${item}`,
                line: stmt.startLine,
                endLine: stmt.endLine,
                isRelative: true,
              });
            }
          } else {
            imports.push({
              specifier: mod,
              line: stmt.startLine,
              endLine: stmt.endLine,
              isRelative: true,
            });
          }
        } else {
          imports.push({
            specifier: mod,
            line: stmt.startLine,
            endLine: stmt.endLine,
            isRelative: mod.startsWith('.'),
          });
        }
        continue;
      }
    }

    // Class / Function definitions (`class`, `def`, `async def`)
    const headerMatch = /^(async\s+def|def|class)\s+([A-Za-z_]\w*)/.exec(code);
    if (headerMatch) {
      const kw = headerMatch[1].replace(/\s+/g, ' ');
      const name = headerMatch[2];
      const colonIdx = findPythonHeaderColon(code);

      if (colonIdx !== -1) {
        // Only record top-level defs/classes OR direct class methods (skip inner local nested functions inside methods)
        const enclosing = scopeStack[scopeStack.length - 1];
        const inFunction = scopeStack.some((f) => f.kind === 'fn' || f.kind === 'method');
        const isClassMethod = !inFunction && enclosing?.kind === 'class';
        const isTopLevel = scopeStack.length === 0;

        if (isTopLevel || (isClassMethod && includeMethods)) {
          const startLine =
            pendingDecorator && pendingDecorator.indent === stmt.indent
              ? pendingDecorator.startLine
              : stmt.startLine;
          pendingDecorator = undefined;

          const headerWithoutColon = code
            .slice(0, colonIdx)
            .replace(/\s+/g, ' ')
            .replace(/\(\s+/g, '(')
            .replace(/\s+\)/g, ')')
            .replace(/,\s*\)/g, ')')
            .trim();
          const inlineBody = code.slice(colonIdx + 1).trim();
          const kind: 'class' | 'fn' | 'method' =
            kw === 'class' ? 'class' : isClassMethod ? 'method' : 'fn';

          const sym: DigestSymbol = {
            line: startLine,
            endLine: inlineBody ? stmt.endLine : undefined,
            kind,
            name,
            parent: isClassMethod ? enclosing.name : undefined,
            exported: !name.startsWith('_'),
            signature: headerWithoutColon,
            label: cleanLabelText(headerWithoutColon),
            doc: findPrecedingDoc(comments, startLine, stmt.startLine),
          };
          symbols.push(sym);

          if (!inlineBody) {
            scopeStack.push({
              indent: stmt.indent,
              kind,
              name,
              symbol: sym,
              lastBodyLine: stmt.endLine,
              expectingDocstring: true,
            });
          }
          continue;
        }
      }
    }

    pendingDecorator = undefined;
  }

  // Close remaining open scopes at EOF
  popScopesAtOrAboveIndent(-1);

  return {
    symbols,
    imports,
    engine: 'lexer',
  };
}

// ============================================================================
// Tier-0 Built-in Lexer Parser Engine
// ============================================================================

export function parseSourceWithLexer(
  source: string,
  language: string,
  opts?: ParseFileOptions
): ParseFileResult {
  const lang = language.toLowerCase();
  if (INDENT_LANGUAGES.has(lang)) {
    return parsePythonSource(source, opts);
  }
  if (BRACE_LANGUAGES.has(lang)) {
    const lex = lexBraceSource(source, lang);
    return parseBraceTokens(source, lang, lex, opts);
  }
  return { symbols: [], imports: [], engine: 'lexer' };
}

export const lexerParserEngine: ParserEngine = {
  id: 'lexer',
  tier: 0,
  displayName: 'Tier-0 Zero-Dep Lexical & Brace/Indent State Machine',
  supportsLanguage(language: string): boolean {
    return LEXER_SUPPORTED_LANGUAGES.has(language.toLowerCase());
  },
  isAvailable(): boolean {
    return true;
  },
  parse(source: string, language: string, opts?: ParseFileOptions): ParseFileResult {
    return parseSourceWithLexer(source, language, opts);
  },
};

// Auto-register Tier-0 engine in global registry
registerParserEngine(lexerParserEngine);
