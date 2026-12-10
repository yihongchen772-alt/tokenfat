import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  ROUTER_TOOL_DEFINITIONS,
  digestTarget,
  estimateTokens,
  handleMcpRequest,
  isPathIgnoredByGitignore,
  parseGitignoreContent,
  parseReadSpec,
  parseSourceWithLexer,
  readTarget,
  registerParserEngine,
  resolveParserEngine,
  unregisterParserEngine,
  type ParserEngine,
} from '../src/index.js';

const REPO_ROOT = process.cwd();
const CLI_DIST = path.resolve(REPO_ROOT, 'dist', 'cli.js');

describe('M5 — Tier-0 Multi-Language Lexer/State-Machine Digest + Symbol Direct Read (`tokenfat read`)', () => {
  it('1. Dogfood: parses tokenfat high-risk files (compact-anchor.ts, clients.ts & guard-hook.ts) with 0 template-string false positives and exact closed line spans', () => {
    // Verify 0 runtime npm dependencies in package.json
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toHaveLength(0);

    // Dogfood 1: src/cure/compact-anchor.ts (single-source-of-truth Anchor v2 module with inline object return types & nested regexes)
    const compactPath = path.join(REPO_ROOT, 'src', 'cure', 'compact-anchor.ts');
    const compactLines = fs.readFileSync(compactPath, 'utf8').split('\n');
    const compactDigest = digestTarget(compactPath, { maxTokens: 4000, engine: 'lexer' });
    expect(compactDigest.kind).toBe('file');
    expect(compactDigest.engine).toBe('lexer');
    const compactEntry = compactDigest.files[0];

    // Real outer TS symbols MUST have exact closed [line..endLine] ranges matching actual source lines
    const byName = new Map(compactEntry.symbols.map((s) => [s.name, s]));
    for (const fnName of [
      'findGitRepoInfo',
      'extractAnchorFromTranscriptContent',
      'parseAnchorMarkdown',
      'buildCompactAnchorScript',
      'installCompactAnchorHooks',
      'uninstallCompactAnchorHooks',
    ]) {
      const sym = byName.get(fnName);
      expect(sym).toBeDefined();
      expect(sym!.kind).toBe('fn');
      expect(sym!.exported).toBe(true);
      expect(sym!.endLine).toBeGreaterThan(sym!.line);
      expect(compactLines[sym!.line - 1]).toContain(`export function ${fnName}`);
      expect(compactLines[sym!.endLine! - 1].trim()).toBe('}');
    }
    expect(byName.get('extractAnchorFromTranscriptContent')?.doc).toContain('Anchor v2');
    expect(compactEntry.imports).toContain('../utils/paths.js');
    expect(compactEntry.imports).toContain('./guard-hook.js');

    // Dogfood 2: src/cure/clients.ts (contains 180-line embedded Antigravity hook script inside template literal!)
    const clientsPath = path.join(REPO_ROOT, 'src', 'cure', 'clients.ts');
    const clientsDigest = digestTarget(clientsPath, { maxTokens: 4000, engine: 'lexer' });
    const clientsNames = clientsDigest.files[0].symbols.map((s) => s.name);
    for (const embeddedFake of ['readTail', 'scanPlanner', 'computeReminderMilestone', 'readState', 'writeState']) {
      expect(clientsNames).not.toContain(embeddedFake);
    }

    // Dogfood 3: src/cure/guard-hook.ts (contains 170-line embedded hook script + string literal `'{'`!)
    const guardPath = path.join(REPO_ROOT, 'src', 'cure', 'guard-hook.ts');
    const guardDigest = digestTarget(guardPath, { maxTokens: 4000, engine: 'lexer' });
    const guardEntry = guardDigest.files[0];
    const guardNames = guardEntry.symbols.map((s) => s.name);

    for (const embeddedFake of [
      'readTail',
      'scanLastUsage',
      'computeReminderMilestone',
      'readState',
      'writeState',
    ]) {
      expect(guardNames).not.toContain(embeddedFake);
    }

    const guardByName = new Map(guardEntry.symbols.map((s) => [s.name, s]));
    // Derive expected declaration lines from the live source so edits to guard-hook.ts never break this test.
    const guardLines = fs.readFileSync(guardPath, 'utf8').split('\n');
    const declLine = (re: RegExp) => guardLines.findIndex((l) => re.test(l)) + 1;
    const expectedDecls: Array<[string, RegExp, string]> = [
      ['GuardConfig', /^export interface GuardConfig\b/, 'interface'],
      ['DEFAULT_GUARD_CONFIG', /^export const DEFAULT_GUARD_CONFIG\b/, 'const'],
      ['evaluateGuardTranscript', /^export function evaluateGuardTranscript\b/, 'fn'],
      ['buildGuardHookScript', /^export function buildGuardHookScript\b/, 'fn'],
      ['installClaudeGuardHook', /^export function installClaudeGuardHook\b/, 'fn'],
      ['uninstallClaudeGuardHook', /^export function uninstallClaudeGuardHook\b/, 'fn'],
    ];
    let prevEnd = 0;
    for (const [name, re, kind] of expectedDecls) {
      const line = declLine(re);
      expect(line).toBeGreaterThan(0);
      const sym = guardByName.get(name);
      expect(sym).toMatchObject({ line, kind, exported: true });
      // endLine must land on the declaration's closing brace and spans must not overlap
      expect(sym!.endLine).toBeGreaterThan(line);
      expect(guardLines[sym!.endLine - 1]).toMatch(/^\}/);
      expect(line).toBeGreaterThan(prevEnd);
      prevEnd = sym!.endLine;
    }
  });

  it('2. Multi-language Tier-0 lexer & state machine handles TS/JS, Python, Go, Rust, Java, and C++ with multiline signatures, decorators, strings/comments, and full class spans', () => {
    // --- (a) TypeScript: nested templates `${...}`, regex with braces, multiline generics, class + methods + arrow fields ---
    const tsSource = [
      `import {`,
      `  hashToken,`,
      `  verifySig,`,
      `} from './crypto.js';`,
      `const legacy = require('./legacy-auth');`,
      ``,
      `const FAKE_CODE = \`outer \${true ? \`nested \${ { k: 1 } } export function fakeInner() {}\` : 'x'}`,
      `export class FakeClassInTemplate {`,
      `  bad() {}`,
      `}`,
      `\`;`,
      `const BRACE_REGEX = /\\{['"\\/\\*]+\\}/g;`,
      ``,
      `/**`,
      ` * Transforms a batch with multiline generics & object return type.`,
      ` */`,
      `export async function transformBatch<`,
      `  T extends Record<string, unknown>,`,
      `  U = T`,
      `>(`,
      `  items: T[],`,
      `  mapper: (item: T) => U,`,
      `): Promise<{ count: number; data: U[] }> {`,
      `  const data = items.map(mapper);`,
      `  return { count: data.length, data };`,
      `}`,
      ``,
      `/** Manages user auth sessions. */`,
      `@Injectable('auth')`,
      `export class AuthService {`,
      `  private cached = [1, 2].map((n) => {`,
      `    return n * 2;`,
      `  });`,
      ``,
      `  constructor(private readonly secret: string) {`,
      `    this.secret = secret;`,
      `  }`,
      ``,
      `  @Audit('login')`,
      `  async login(`,
      `    user: string,`,
      `    pass: string,`,
      `  ): Promise<boolean> {`,
      `    return Boolean(user && pass && this.secret);`,
      `  }`,
      ``,
      `  refresh = async (token: string): Promise<string> => {`,
      `    return hashToken(token);`,
      `  };`,
      `}`,
      ``,
      `export const computeScore = async (`,
      `  base: number,`,
      `  bonus: number,`,
      `): Promise<number> => {`,
      `  return base + bonus;`,
      `};`,
      `export const doubleVal = (x: number): number => x * 2;`,
    ].join('\n');

    const tsParsed = parseSourceWithLexer(tsSource, 'ts', { includeMethods: true });
    expect(tsParsed.imports.map((i) => i.specifier)).toEqual(['./crypto.js', './legacy-auth']);
    expect(tsParsed.imports[0]).toMatchObject({ line: 1, endLine: 4, isRelative: true });

    const tsNames = tsParsed.symbols.map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
    expect(tsNames).not.toContain('fakeInner');
    expect(tsNames).not.toContain('FakeClassInTemplate');
    expect(tsNames).not.toContain('AuthService.map');
    expect(tsNames).toEqual([
      'transformBatch',
      'AuthService',
      'AuthService.constructor',
      'AuthService.login',
      'AuthService.refresh',
      'computeScore',
      'doubleVal',
    ]);

    const authClass = tsParsed.symbols.find((s) => s.name === 'AuthService')!;
    const authLogin = tsParsed.symbols.find((s) => s.parent === 'AuthService' && s.name === 'login')!;
    const authRefresh = tsParsed.symbols.find((s) => s.parent === 'AuthService' && s.name === 'refresh')!;
    const transformFn = tsParsed.symbols.find((s) => s.name === 'transformBatch')!;
    const arrowFn = tsParsed.symbols.find((s) => s.name === 'computeScore')!;

    // Class span MUST cover decorator through final closing brace (enclosing ALL methods!)
    expect(authClass.line).toBe(29);
    expect(authClass.endLine).toBe(50);
    expect(authClass.doc).toContain('Manages user auth sessions');
    expect(authLogin.line).toBe(39);
    expect(authLogin.endLine).toBe(45);
    expect(authLogin.signature).toContain('async login(user: string, pass: string): Promise<boolean>');
    expect(authRefresh.line).toBe(47);
    expect(authRefresh.endLine).toBe(49);
    expect(authClass.endLine!).toBeGreaterThan(authRefresh.endLine!);
    expect(transformFn.line).toBe(17);
    expect(transformFn.endLine).toBe(26);
    expect(transformFn.doc).toContain('Transforms a batch');
    expect(arrowFn.line).toBe(52);
    expect(arrowFn.endLine).toBe(57);

    // --- (b) Python: triple-quoted strings, multiline def, decorators, class + method indent spans ---
    const pySource = [
      `import os, sys`,
      `from .utils import helper`,
      `from ..core.auth import (`,
      `    verify_token,`,
      `    issue_token,`,
      `)`,
      ``,
      `DOC_SAMPLE = """`,
      `def fake_top_func():`,
      `    pass`,
      `class FakeTopClass:`,
      `    pass`,
      `"""`,
      ``,
      `@app.route("/items")`,
      `@require_auth`,
      `async def create_item(`,
      `    name: str,`,
      `    limit: int = 10,`,
      `) -> dict[str, int]:`,
      `    """Creates a tracked item."""`,
      `    prompt = '''`,
      `def fake_inside_body():`,
      `    return 0`,
      `'''`,
      `    return {name: limit}`,
      ``,
      `class PolicyEngine:`,
      `    """Evaluates security policies."""`,
      `    @staticmethod`,
      `    def check(`,
      `        subject: str,`,
      `        action: str,`,
      `    ) -> bool:`,
      `        return bool(subject and action)`,
      ``,
      `    async def enforce(self, req: str) -> str:`,
      `        return req`,
      ``,
      `def tail_helper() -> int:`,
      `    return 42`,
    ].join('\n');

    const pyParsed = parseSourceWithLexer(pySource, 'py', { includeMethods: true });
    expect(pyParsed.imports.map((i) => i.specifier)).toEqual(['os', 'sys', '.utils', '..core.auth']);
    expect(pyParsed.imports[3]).toMatchObject({ line: 3, endLine: 6, isRelative: true });

    const pyNames = pyParsed.symbols.map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
    expect(pyNames).not.toContain('fake_top_func');
    expect(pyNames).not.toContain('FakeTopClass');
    expect(pyNames).not.toContain('fake_inside_body');
    expect(pyNames).toEqual([
      'create_item',
      'PolicyEngine',
      'PolicyEngine.check',
      'PolicyEngine.enforce',
      'tail_helper',
    ]);

    const createItem = pyParsed.symbols[0];
    expect(createItem.line).toBe(15); // starts at @app.route decorator
    expect(createItem.endLine).toBe(26);
    expect(createItem.signature).toBe('async def create_item(name: str, limit: int = 10) -> dict[str, int]');
    expect(createItem.doc).toBe('Creates a tracked item.');

    const policyClass = pyParsed.symbols[1];
    const policyCheck = pyParsed.symbols[2];
    const policyEnforce = pyParsed.symbols[3];
    expect(policyClass.line).toBe(28);
    expect(policyClass.endLine).toBe(38); // encloses BOTH methods!
    expect(policyClass.doc).toBe('Evaluates security policies.');
    expect(policyCheck).toMatchObject({ line: 30, endLine: 35, parent: 'PolicyEngine', kind: 'method' });
    expect(policyEnforce).toMatchObject({ line: 37, endLine: 38, parent: 'PolicyEngine', kind: 'method' });

    // --- (c) Go: receiver methods with multiline params + raw backtick strings ---
    const goSource = [
      `package server`,
      ``,
      `import (`,
      `    "context"`,
      `    "github.com/org/app/internal/auth"`,
      `)`,
      ``,
      `const rawDoc = \``,
      `func FakeGoFunc() {}`,
      `type FakeGoStruct struct {}`,
      `\``,
      ``,
      `// Srv handles API requests.`,
      `type Srv struct {`,
      `    Port int`,
      `}`,
      ``,
      `func (s *Srv) Handle(`,
      `    ctx context.Context,`,
      `    path string,`,
      `) (int, error) {`,
      `    return 200, nil`,
      `}`,
      ``,
      `func helper() {}`,
    ].join('\n');

    const goParsed = parseSourceWithLexer(goSource, 'go', { includeMethods: true });
    expect(goParsed.imports.map((i) => i.specifier)).toEqual(['context', 'github.com/org/app/internal/auth']);
    const goNames = goParsed.symbols.map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
    expect(goNames).toEqual(['Srv', 'Srv.Handle', 'helper']);
    expect(goParsed.symbols[0]).toMatchObject({ line: 14, endLine: 16, kind: 'struct', exported: true, doc: 'Srv handles API requests.' });
    expect(goParsed.symbols[1]).toMatchObject({ line: 18, endLine: 23, kind: 'method', parent: 'Srv', name: 'Handle', exported: true });

    // --- (d) Rust: impl + pub async fn + r#"..."# + nested /* /* */ */ + lifetimes ---
    const rsSource = [
      `use crate::auth::verify;`,
      `mod config;`,
      ``,
      `/* outer comment`,
      `   /* nested comment pub fn fake_nested() {} */`,
      `   still inside outer comment: struct FakeCommented {}`,
      `*/`,
      `const RAW_SQL: &str = r#"`,
      `pub fn fake_in_raw() {}`,
      `struct FakeInRaw {}`,
      `"#;`,
      ``,
      `/// Core runtime engine.`,
      `#[derive(Debug, Clone)]`,
      `pub struct Engine {`,
      `    pub port: u16,`,
      `}`,
      ``,
      `impl Engine {`,
      `    pub async fn start(`,
      `        &self,`,
      `        addr: &str,`,
      `    ) -> Result<(), String> {`,
      `        Ok(())`,
      `    }`,
      `}`,
      ``,
      `pub fn borrow_label<'a>(input: &'a str) -> &'a str {`,
      `    input`,
      `}`,
    ].join('\n');

    const rsParsed = parseSourceWithLexer(rsSource, 'rs', { includeMethods: true });
    expect(rsParsed.imports.map((i) => i.specifier)).toEqual(['crate::auth::verify', './config']);
    const rsNames = rsParsed.symbols.map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
    expect(rsNames).not.toContain('fake_nested');
    expect(rsNames).not.toContain('FakeCommented');
    expect(rsNames).not.toContain('fake_in_raw');
    expect(rsNames).toEqual(['config', 'Engine', 'Engine', 'Engine.start', 'borrow_label']);

    const rsStruct = rsParsed.symbols.find((s) => s.kind === 'struct')!;
    const rsImpl = rsParsed.symbols.find((s) => s.kind === 'impl')!;
    const rsStart = rsParsed.symbols.find((s) => s.name === 'start')!;
    const rsBorrow = rsParsed.symbols.find((s) => s.name === 'borrow_label')!;
    expect(rsStruct).toMatchObject({ line: 14, endLine: 17, doc: 'Core runtime engine.', exported: true });
    expect(rsImpl).toMatchObject({ line: 19, endLine: 26 });
    expect(rsStart).toMatchObject({ line: 20, endLine: 25, parent: 'Engine', kind: 'method', exported: true });
    expect(rsBorrow).toMatchObject({ line: 28, endLine: 30, kind: 'fn', exported: true });

    // --- (e) Java: annotations, text blocks, field initializers, multiline methods ---
    const javaSource = [
      `import java.util.List;`,
      ``,
      `@RestController`,
      `public class OrderController {`,
      `    private final List<String> cache = createCache();`,
      `    private static final String SAMPLE = """`,
      `        public class FakeJavaClass {}`,
      `    """;`,
      ``,
      `    @GetMapping("/orders")`,
      `    public String getOrder(`,
      `        String id,`,
      `        boolean expand`,
      `    ) throws Exception {`,
      `        return id;`,
      `    }`,
      `}`,
    ].join('\n');

    const javaParsed = parseSourceWithLexer(javaSource, 'java', { includeMethods: true });
    expect(javaParsed.imports.map((i) => i.specifier)).toEqual(['java.util.List']);
    const javaNames = javaParsed.symbols.map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
    expect(javaNames).toEqual(['OrderController', 'OrderController.getOrder']);
    expect(javaParsed.symbols[0]).toMatchObject({ line: 3, endLine: 17, kind: 'class', exported: true });
    expect(javaParsed.symbols[1]).toMatchObject({ line: 10, endLine: 16, kind: 'method', parent: 'OrderController' });

    // --- (f) C++: #include, template class, out-of-line method, raw string ---
    const cppSource = [
      `#include "matrix.hpp"`,
      `#include <vector>`,
      ``,
      `const char* RAW = R"SQL(class FakeCpp {};)SQL";`,
      ``,
      `template <typename T>`,
      `class Matrix {`,
      `public:`,
      `    int size() const {`,
      `        return 4;`,
      `    }`,
      `};`,
      ``,
      `int Matrix::compute(`,
      `    int x`,
      `) const {`,
      `    return x * 2;`,
      `}`,
    ].join('\n');

    const cppParsed = parseSourceWithLexer(cppSource, 'cpp', { includeMethods: true });
    expect(cppParsed.imports.map((i) => ({ s: i.specifier, rel: i.isRelative }))).toEqual([
      { s: 'matrix.hpp', rel: true },
      { s: 'vector', rel: false },
    ]);
    const cppNames = cppParsed.symbols.map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
    expect(cppNames).not.toContain('FakeCpp');
    expect(cppNames).toEqual(['Matrix', 'Matrix.size', 'Matrix.compute']);
    expect(cppParsed.symbols[0]).toMatchObject({ line: 6, endLine: 12, kind: 'class' });
    expect(cppParsed.symbols[1]).toMatchObject({ line: 9, endLine: 11, parent: 'Matrix', kind: 'method' });
    expect(cppParsed.symbols[2]).toMatchObject({ line: 14, endLine: 18, parent: 'Matrix', kind: 'method' });
  });

  it('3. Tier-1 ParserEngine slot supports external plugin registration with --engine auto vs lexer', () => {
    const mockEngine: ParserEngine = {
      id: 'mock-tier1-ts',
      tier: 1,
      displayName: 'Mock Tier-1 WASM Plugin',
      supportsLanguage: (lang) => lang === 'ts',
      isAvailable: () => true,
      parse: () => ({
        symbols: [{ line: 1, endLine: 1, kind: 'fn', name: 'mockedByTier1', label: 'mockedByTier1()' }],
        imports: [],
        engine: 'mock-tier1-ts',
      }),
    };

    registerParserEngine(mockEngine);
    try {
      expect(resolveParserEngine('auto', 'ts')?.id).toBe('mock-tier1-ts');
      expect(resolveParserEngine('lexer', 'ts')?.id).toBe('lexer');
      expect(resolveParserEngine('auto', 'py')?.id).toBe('lexer');
    } finally {
      unregisterParserEngine('mock-tier1-ts');
    }
    expect(resolveParserEngine('auto', 'ts')?.id).toBe('lexer');
  });

  it('4. Directory digest honors nested .gitignore rules, preserves entrypoints & hotspots under tight maxTokens, and outputs Module Dependencies', () => {
    // Unit-check gitignore rules directly
    const rules = parseGitignoreContent(
      [
        '# Ignore build & logs',
        'generated/',
        '*.log',
        '!important.log',
        '/root-only.txt',
        '**/snap/**/*.out',
      ].join('\n'),
      ''
    );
    expect(isPathIgnoredByGitignore('generated', true, rules)).toBe(true);
    expect(isPathIgnoredByGitignore('debug.log', false, rules)).toBe(true);
    expect(isPathIgnoredByGitignore('important.log', false, rules)).toBe(false);
    expect(isPathIgnoredByGitignore('root-only.txt', false, rules)).toBe(true);
    expect(isPathIgnoredByGitignore('sub/root-only.txt', false, rules)).toBe(false);
    expect(isPathIgnoredByGitignore('a/snap/b/c.out', false, rules)).toBe(true);

    // End-to-end directory digest with .gitignore + hotspot ranking + tight budget truncation
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m5-dir-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, '.gitignore'),
        'generated/\n*.log\n!important.log\n/root-only.txt\n',
        'utf8'
      );
      fs.mkdirSync(path.join(tmpDir, 'generated'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'generated', 'huge.ts'), 'export const junk = 1;\n'.repeat(100));
      fs.writeFileSync(path.join(tmpDir, 'debug.log'), 'noise log\n'.repeat(50));
      fs.writeFileSync(path.join(tmpDir, 'important.log'), 'ERROR: keep this log\n');
      fs.writeFileSync(path.join(tmpDir, 'root-only.txt'), 'ignored at root\n');

      fs.mkdirSync(path.join(tmpDir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'sub', '.gitignore'), 'secret.txt\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'sub', 'secret.txt'), 'secret\n');
      fs.writeFileSync(path.join(tmpDir, 'sub', 'root-only.txt'), 'kept in subdir\n');

      // Core files: manifests, entrypoint, shared hotspot imported by many leaves
      fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2));
      fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Demo Project\n\n## Overview\nHello.\n');
      fs.mkdirSync(path.join(tmpDir, 'src', 'core'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'src', 'leaves'), { recursive: true });

      fs.writeFileSync(
        path.join(tmpDir, 'src', 'core', 'shared.ts'),
        'export function coreHelper(x: number): number {\n  return x + 1;\n}\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'index.ts'),
        "import { coreHelper } from './core/shared.js';\nexport function boot(): number {\n  return coreHelper(1);\n}\n",
        'utf8'
      );

      // Create 24 alphabetically-early peripheral leaf files so naive alphabetical sorting would drop `src/index.ts` & `src/core/shared.ts`!
      for (let k = 1; k <= 24; k++) {
        const pad = String(k).padStart(2, '0');
        const importsShared = k <= 8 ? "import { coreHelper } from '../core/shared.js';\n" : '';
        const body = k <= 8 ? 'return coreHelper(v);' : 'return v;';
        fs.writeFileSync(
          path.join(tmpDir, 'src', 'leaves', `aaa_leaf_${pad}.ts`),
          `${importsShared}export function leafFn${pad}(v: number): number {\n  ${body}\n}\n`,
          'utf8'
        );
      }

      // Full budget check: gitignore filtering + dependency graph + hotspots
      const fullDigest = digestTarget(tmpDir, { maxTokens: 4000 });
      const paths = fullDigest.files.map((f) => f.relativePath);
      expect(paths.some((p) => p.includes('generated/'))).toBe(false);
      expect(paths).not.toContain('debug.log');
      expect(paths).not.toContain('root-only.txt');
      expect(paths).not.toContain('sub/secret.txt');
      expect(paths).toContain('important.log');
      expect(paths).toContain('sub/root-only.txt');

      expect(fullDigest.hotspots?.[0]).toEqual({ path: 'src/core/shared.ts', importedBy: 9 });
      expect(fullDigest.dependencies?.some((e) => e.from === 'src/index.ts' && e.to === 'src/core/shared.ts')).toBe(true);
      expect(fullDigest.markdown).toContain('## Module Dependencies');
      expect(fullDigest.markdown).toContain('`src/core/shared.ts` (←9)');
      expect(fullDigest.markdown).toContain('L2-4');

      // Tight budget check (500 tokens forces omitting peripheral leaves while keeping entrypoints & hotspots!)
      const tightDigest = digestTarget(tmpDir, { maxTokens: 500 });
      expect(tightDigest.omittedFiles).toBeGreaterThan(0);
      expect(tightDigest.markdown).toContain('package.json');
      expect(tightDigest.markdown).toContain('README.md');
      expect(tightDigest.markdown).toContain('src/index.ts');
      expect(tightDigest.markdown).toContain('src/core/shared.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. `tokenfat read` (API, CLI E2E, and MCP router `action: "read"` within <=120t M1 budget) reads symbols, methods, multi-symbols, line ranges, imports, and suggests candidates on miss', async () => {
    // Verify M1 <= 120t redline (and M2 >= 95t check) after adding `read` action!
    const routerTokens = estimateTokens(JSON.stringify(ROUTER_TOOL_DEFINITIONS));
    expect(routerTokens).toBeGreaterThanOrEqual(95);
    expect(routerTokens).toBeLessThanOrEqual(120);
    expect(ROUTER_TOOL_DEFINITIONS[0].inputSchema.properties.action.enum).toContain('read');

    // Spec parser unit checks (including Windows path safety)
    expect(parseReadSpec('src/auth.ts#foo,AuthService.login')).toEqual({
      mode: 'symbols',
      rawSpec: 'src/auth.ts#foo,AuthService.login',
      filePath: 'src/auth.ts',
      selectors: ['foo', 'AuthService.login'],
    });
    expect(parseReadSpec('C:\\repo\\src\\auth.ts:10-45')).toEqual({
      mode: 'lines',
      rawSpec: 'C:\\repo\\src\\auth.ts:10-45',
      filePath: 'C:\\repo\\src\\auth.ts',
      ranges: [{ startLine: 10, endLine: 45 }],
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-m5-read-'));
    try {
      const sampleFile = path.join(tmpDir, 'service.ts');
      const lines = [
        `import crypto from 'node:crypto';`,
        `import {`,
        `  formatUser,`,
        `} from './fmt.js';`,
        ``,
        `export function foo(x: number): number {`,
        `  return x * 3;`,
        `}`,
        ``,
        ...Array.from({ length: 20 }, (_, i) => `// spacer line ${i + 1}`),
        `export class AuthService {`,
        `  async login(user: string): Promise<string> {`,
        `    const hash = crypto.createHash('sha1').update(user).digest('hex');`,
        `    return formatUser(hash);`,
        `  }`,
        ``,
        `  logout(user: string): boolean {`,
        `    return Boolean(user);`,
        `  }`,
        `}`,
      ];
      fs.writeFileSync(sampleFile, lines.join('\n') + '\n', 'utf8');

      // 1. Direct API: file#Class.method + --with-imports
      const methodRes = readTarget(`${sampleFile}#AuthService.login`, { withImports: true });
      expect(methodRes.ok).toBe(true);
      expect(methodRes.slices).toHaveLength(2);
      expect(methodRes.slices[0]).toMatchObject({ kind: 'imports', startLine: 1, endLine: 4 });
      expect(methodRes.slices[1]).toMatchObject({ kind: 'symbol', name: 'login', parent: 'AuthService', startLine: 31, endLine: 34 });
      expect(methodRes.output).toContain('31 |   async login(user: string): Promise<string> {');
      expect(methodRes.output).toContain('import crypto from');
      expect(methodRes.savedPct).toBeGreaterThan(0);

      // 2. Direct API: multi-symbol read `file#foo,AuthService.login` with --context 1
      const multiRes = readTarget(`${sampleFile}#foo,AuthService.login`, { context: 1 });
      expect(multiRes.ok).toBe(true);
      expect(multiRes.slices).toHaveLength(2);
      expect(multiRes.slices[0]).toMatchObject({ name: 'foo', startLine: 5, endLine: 9 });
      expect(multiRes.slices[1]).toMatchObject({ name: 'login', parent: 'AuthService', startLine: 30, endLine: 35 });

      // 3. Direct API: exact line range `file:6-8`
      const lineRes = readTarget(`${sampleFile}:6-8`);
      expect(lineRes.ok).toBe(true);
      expect(lineRes.slices).toHaveLength(1);
      expect(lineRes.slices[0]).toMatchObject({ kind: 'lines', startLine: 6, endLine: 8 });
      expect(lineRes.output).toContain(' 6 | export function foo');

      // 4. Direct API: missing symbol returns closest candidates
      const missRes = readTarget(`${sampleFile}#AuthService.logon`);
      expect(missRes.ok).toBe(false);
      expect(missRes.missing).toHaveLength(1);
      expect(missRes.missing[0].candidates[0].qualifiedName).toBe('AuthService.login');
      expect(missRes.output).toContain('Symbol not found');
      expect(missRes.output).toContain('AuthService.login');

      // 5. Direct API: --max-tokens budget truncation
      const truncRes = readTarget(`${sampleFile}:1-39`, { maxTokens: 80 });
      expect(truncRes.ok).toBe(true);
      expect(truncRes.truncated).toBe(true);
      expect(truncRes.output).toContain('truncated at 80 tok budget');

      // 6. CLI E2E: `dist/cli.js read <spec> --json` & missing symbol candidate suggestion on real `src/mcp/server.ts`
      const cliJson = spawnSync(
        process.execPath,
        [CLI_DIST, 'read', `${sampleFile}#foo,AuthService.login`, '--with-imports', '--json'],
        { encoding: 'utf8', timeout: 8000 }
      );
      expect(cliJson.status).toBe(0);
      const parsedCli = JSON.parse(cliJson.stdout);
      expect(parsedCli.ok).toBe(true);
      expect(parsedCli.slices).toHaveLength(3); // imports + foo + AuthService.login

      const cliMiss = spawnSync(
        process.execPath,
        [CLI_DIST, 'read', 'src/mcp/server.ts#createMcpServer'],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 8000 }
      );
      expect(cliMiss.status).toBe(1);
      expect(cliMiss.stderr).toContain('Symbol not found: `createMcpServer`');
      expect(cliMiss.stderr).toContain('startMcpStdioServer');

      const cliHit = spawnSync(
        process.execPath,
        [CLI_DIST, 'read', 'src/mcp/server.ts#startMcpStdioServer', '--with-imports'],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 8000 }
      );
      expect(cliHit.status).toBe(0);
      expect(cliHit.stdout).toContain('export function startMcpStdioServer');
      expect(cliHit.stdout).toContain('## Imports');

      // 7. MCP Single-Tool Router `action: "read"` (both hit and miss)
      const mcpReadHit = await handleMcpRequest({
        id: 50,
        method: 'tools/call',
        params: {
          name: 'tokenfat',
          arguments: {
            action: 'read',
            args: { spec: `${sampleFile}#AuthService.login`, withImports: true },
          },
        },
      });
      const hitText = (((mcpReadHit?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect((mcpReadHit?.result as Record<string, unknown>)?.isError).toBeUndefined();
      expect(hitText).toContain('async login(user: string)');
      expect(hitText).toContain('import crypto');

      const mcpReadMiss = await handleMcpRequest({
        id: 51,
        method: 'tools/call',
        params: {
          name: 'tokenfat',
          arguments: {
            action: 'read',
            args: { spec: `${sampleFile}#AuthService.nonexistent` },
          },
        },
      });
      const missText = (((mcpReadMiss?.result as Record<string, unknown>)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '';
      expect((mcpReadMiss?.result as Record<string, unknown>)?.isError).toBe(true);
      expect(missText).toContain('AuthService.login');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
