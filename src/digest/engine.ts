export type DigestEngineMode = 'lexer' | 'auto';

export interface DigestSymbol {
  line: number; // 1-based inclusive start line (includes attached decorators/attributes when present)
  endLine?: number; // 1-based inclusive end line
  kind: string; // 'fn' | 'method' | 'class' | 'interface' | 'type' | 'enum' | 'struct' | 'trait' | 'impl' | 'mod' | 'namespace' | 'const' | 'export' | 'heading' | 'key' | 'error' | 'sql' | 'section'
  label: string; // compact human-readable line for digest output (backwards compatible)
  name?: string; // exact symbol identifier (e.g. 'verifySession', 'login', 'UserSession')
  parent?: string; // enclosing class/struct/trait/impl/namespace/mod name (e.g. 'AuthService')
  exported?: boolean; // true when exported / pub / public
  signature?: string; // collapsed single-line declaration signature (without body)
  doc?: string; // first meaningful line of preceding doc comment / docstring
}

export interface ParsedImport {
  specifier: string; // raw module/path specifier (e.g. './engine.js', '../utils/tokens.js', 'fastapi')
  line: number; // 1-based start line of the import statement
  endLine: number; // 1-based inclusive end line of the import statement
  isRelative?: boolean; // true for local/relative imports (./, ../, Python .x, Rust crate::/super::/mod, C++ "...")
}

export interface ParseFileOptions {
  filePath?: string;
  includeMethods?: boolean;
}

export interface ParseFileResult {
  symbols: DigestSymbol[];
  imports: ParsedImport[];
  engine: string;
}

/**
 * Pluggable parser engine interface:
 * - Tier-0: built-in zero-dependency pure-TS lexical + brace/indent state machine (`id: 'lexer'`, `tier: 0`).
 * - Tier-1: optional external plugin slot (e.g. future Tree-sitter WASM adapter, `tier: 1`) without adding core runtime deps.
 */
export interface ParserEngine {
  readonly id: string;
  readonly tier: 0 | 1;
  readonly displayName: string;
  supportsLanguage(language: string): boolean;
  isAvailable(): boolean;
  parse(source: string, language: string, opts?: ParseFileOptions): ParseFileResult;
}

const registeredEngines = new Map<string, ParserEngine>();

export function registerParserEngine(engine: ParserEngine): void {
  registeredEngines.set(engine.id, engine);
}

export function unregisterParserEngine(id: string): boolean {
  return registeredEngines.delete(id);
}

export function listParserEngines(): ParserEngine[] {
  return [...registeredEngines.values()].sort((a, b) => b.tier - a.tier || a.id.localeCompare(b.id));
}

export function resolveParserEngine(
  mode: DigestEngineMode,
  language: string,
  fallbackLexer?: ParserEngine
): ParserEngine | null {
  const normalizedLang = language.toLowerCase();

  if (mode === 'lexer') {
    const lexer = registeredEngines.get('lexer') ?? fallbackLexer ?? null;
    if (lexer && lexer.isAvailable() && lexer.supportsLanguage(normalizedLang)) {
      return lexer;
    }
    return null;
  }

  // `auto`: prefer highest-tier available registered engine supporting this language (Tier-1 before Tier-0)
  const candidates = listParserEngines();
  for (const engine of candidates) {
    if (engine.isAvailable() && engine.supportsLanguage(normalizedLang)) {
      return engine;
    }
  }

  if (fallbackLexer && fallbackLexer.isAvailable() && fallbackLexer.supportsLanguage(normalizedLang)) {
    return fallbackLexer;
  }
  return null;
}
