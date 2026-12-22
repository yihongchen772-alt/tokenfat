#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, Lang, ScanOptions } from './types.js';
import { VERSION } from './version.js';
import { getHomeDir } from './utils/paths.js';
import { scanAllAgents } from './parsers/index.js';
import { runForensicAudit } from './auditors/index.js';
import { discoverMissedSavings, type DiscoverStatus } from './auditors/discover.js';
import {
  computeBeforeAfterComparison,
  computeBeforeAfterProof,
  renderBeforeAfterReport,
} from './auditors/before-after.js';
import { buildDemoDataset } from './demo/fixture.js';
import {
  renderFixPlan,
  renderGainReport,
  renderMcpDietReport,
  renderMcpUndietReport,
  renderSnapshotConfirmation,
  renderTerminalReport,
} from './renderers/terminal.js';
import {
  buildBaselineSnapshot,
  buildDemoNetGainReport,
  computeNetGainReport,
  getActiveBaseline,
  resolveDominantModelFromSessions,
  saveBaselineSnapshot,
} from './storage/ledger.js';
import { exportNutritionCard } from './renderers/card-svg.js';
import { renderHtmlReport } from './renderers/report-html.js';
import { applyDietPrescription } from './prescriptions/diet-plan.js';
import {
  DEFAULT_GUARD_CONFIG,
  installClaudeGuardHook,
  uninstallClaudeGuardHook,
} from './cure/guard-hook.js';
import {
  extractAnchorFromTranscriptFile,
  findAndBuildWorkspaceAnchor,
} from './cure/compact-anchor.js';
import { generateDeterministicHandoff, HANDOFF_FILENAME } from './cure/handoff.js';
import { digestTarget, type DigestEngineMode } from './digest/index.js';
import { readTarget } from './digest/read.js';
import {
  archiveZombieMcps,
  archiveZombies,
  restoreAllArchivedZombies,
} from './cure/zombie-archive.js';
import {
  executeCure,
  executeUncure,
  getInstallStatus,
  readInstallManifest,
  renderCureReport,
  renderInstallStatus,
} from './cure/index.js';
import { readLiveActiveSavings, recordHistoryAndCompare } from './history.js';
import { startMcpStdioServer } from './mcp/server.js';
import {
  DEFAULT_PROXY_CALL_TIMEOUT_MS,
  DEFAULT_PROXY_IDLE_TIMEOUT_MS,
  DEFAULT_PROXY_INIT_TIMEOUT_MS,
  startMcpProxyServer,
} from './mcp/proxy.js';
import {
  DEFAULT_MCP_DIET_MIN_TOKENS,
  collectConfiguredMcpServers,
  executeMcpDiet,
  restoreMcpDiet,
} from './cure/mcp-diet.js';
import { ALL_COMPRESSOR_IDS } from './diet/compressors/index.js';
import { runWithDiet } from './diet/exec.js';
import { getSpillDir, listSpills, recallSpill } from './diet/spill.js';
import { c, formatBytes, formatDateShort, truncate } from './utils/format.js';

const ALL_AGENTS: AgentId[] = ['claude', 'antigravity', 'gemini', 'codex', 'opencode', 'cursor'];

/**
 * First-class positional subcommands (extensible for future mcp-proxy commands).
 */
type CliSubcommand = 'gain' | 'run' | 'recall' | 'read' | 'mcp-proxy' | 'handoff' | 'discover';
const KNOWN_SUBCOMMANDS = new Set<string>(['gain', 'run', 'recall', 'read', 'mcp-proxy', 'handoff', 'discover']);

interface ParsedCliArgs {
  subcommand?: CliSubcommand;
  subcommandArgs: string[];
  agents: AgentId[];
  days: number;
  daysAll: boolean;
  project?: string;
  lang: Lang;
  demo: boolean;
  card?: string;
  html?: string;
  digest?: string;
  digestEngine?: DigestEngineMode;
  maxTokens: number;
  maxTokensExplicit: boolean;
  anchor: boolean;
  anchorPath?: string;
  handoff: boolean;
  handoffOut?: string;
  handoffStdout: boolean;
  handoffNext?: string;
  handoffCwd?: string;
  compare: boolean;
  since?: string;
  snapshot: boolean;
  snapshotLabel?: string;
  fix: boolean;
  cure: boolean;
  uncure: boolean;
  status: boolean;
  guard: boolean;
  unguard: boolean;
  strict: boolean;
  shellDiet: boolean;
  noShellRewrite: boolean;
  withMcp: boolean;
  probeMcp: boolean;
  pruneZombies: boolean;
  pruneMcp: boolean;
  restoreZombies: boolean;
  mcp: boolean;
  mcpLegacyTools: boolean;
  dietMcp: boolean;
  undietMcp: boolean;
  minTokens?: number;
  servers?: string[];
  apply: boolean;
  json: boolean;
  redact: boolean;
  help: boolean;
  version: boolean;
  argErrors: string[];
}

function printHelp(lang: Lang = 'en'): void {
  if (lang === 'zh') {
    console.log(`
${c.bold(c.brightCyan('⚡ tokenfat'))} ${c.dim(`v${VERSION}`)} — 零摩擦上下文语义压缩 & Token 浪费法医诊断
100% 本地 · 零联网 · 零模型成本 · 永不拦截发消息
支持：Claude Code、Antigravity、Codex、Claude Desktop、Gemini CLI、OpenCode、Cursor (Lite)

${c.bold('用法')}
  npx tokenfat [子命令] [选项]

${c.bold('一等子命令')}
  read <spec> [--symbol <name>] [--context <n>] [--with-imports] [--max-tokens <n>] [--json]
                          符号级/精确行区间直读（支持 file#Symbol、file --symbol Name、file#Class.method、file:10-45）
  run [--compressor <name>] [--raw] [--threshold <chars>] [--] <cmd...>
                          运行命令并对冗长输出执行 20+ 语义压缩（严格透传退出码 + 无损落盘 Shadow Spill）
  recall <id> [--grep <pat>] [--lines <a-b>] [-C <n>] [--head <n>] [--tail <n>]
                          按短 ID（或 latest / 路径）精准无损召回 Shadow Spill 原文切片
  recall --list [--json]  列出近期 Shadow Spill 记录（~/.tokenfat/spill/，24h TTL + 20MB 环形上限）
  gain [--compare]        实时净省收益账本（真实模型单价 − 自身开销；加 --compare 同时附带前后对比；别名：--gain）
  mcp-proxy [--config <f>] [--index <f>] [--idle-ms <n>]
                          启动 Lazy MCP 聚合代理（仅 2 个元工具 \`mcp_search\`/\`mcp_call\` ≤160 tok；上游按需懒启动，空闲 120s 自动回收）
  handoff [--out <f>] [--stdout] [--next <文本>] [--redact] [--json]
                          零 LLM 成本毫秒级生成 <=35 行 \`.tokenfat-handoff.md\`（汇总 git 分支/diffstat/近期提交 + Anchor v2；别名：--handoff）
  discover [--days 30] [--limit 20] [--min-tokens 300] [--json]
                          扫描真实会话，按 token 排出未被压缩的命令输出（找漏省、定下一个压缩器）

${c.bold('诊断与压缩选项')}
  --demo                  使用内置多客户端演示数据集运行
  --agent <list>          指定客户端：all | claude,antigravity,gemini,codex,opencode,cursor
  --days <n|all>          回溯天数，1–365 或 "all"（默认：30）
  --project <name>        按项目路径子串过滤会话
  --lang <en|zh> / --zh   输出语言：en 或 zh（中文）
  --digest <path>         生成整目录/大文件 10x 精简带精确区间与依赖拓扑骨架地图
  --engine <lexer|auto>   --digest / read 解析引擎（默认：auto，内置 0 依赖 Tier-0 词法状态机）
  --max-tokens <n>        --digest 输出预算（400–50000，默认 4000）
  --anchor [file]         提取 <=35 行 Anchor v2 零失忆压缩锚点（支持 Claude/Antigravity/Codex/Gemini/Cursor）
  --handoff               \`tokenfat handoff\` 别名（零模型成本生成 <=35 行 \`.tokenfat-handoff.md\`）
  --gain                  \`tokenfat gain\` 别名
  --snapshot [label]      永久冻结当前指标基线至 ~/.tokenfat/baselines.json
  --compare, --proof      安装前后实测对比（支持冻结基线，不受 30 天日志滚动影响）
  --since <YYYY-MM-DD>    自定义 --compare 对比切分日期
  --card [file]           导出营养成分表 PNG/SVG 卡片
  --html [file]           导出离线单文件交互式 HTML 报告
  --json                  输出机器可读 JSON
  --redact                脱敏提示词片段便于公开分享
  --status, --doctor      检查本机客户端、Hook/MCP、SQLite 引擎与实时节省
  --probe-mcp             主动探测本地 stdio MCP 真实工具 schema（3s 超时，24h 缓存）
  --mcp                   启动 Stdio MCP Server（默认单工具路由，<=120 tok）
  --mcp-legacy-tools      启用旧版 6 工具 MCP 兼容模式

${c.bold('无感压缩套件 (--cure)')}
  --cure                  安全预览套件（默认 0 常驻 MCP，自动清理旧版 tokenfat MCP）
  --cure --apply          仅为已检测客户端安装（100% 可用 --uncure 无痕还原）
  --with-mcp              配合 --cure --apply 显式注册极简单工具 MCP（~106 tok）
  --shell-diet            终端命令语义压缩（v0.7 起默认开启；Claude Code 仅改写你 allow 规则已放行的命令）
  --no-shell-rewrite      完全关闭命令压缩，Bash 命令一律不改写
  --guard                 仅安装永不拦截的阶梯预警 Hook（180K / 240K / +60K）
  --unguard               移除 tokenfat Claude Code Guard Hook
  --prune-zombies         安全归档 0 调用僵尸 Skill + MCP（加 --apply，可 --restore-zombies 还原）
  --prune-mcp             仅安全归档 0 调用僵尸 MCP（加 --apply）
  --restore-zombies       无损还原全部已归档僵尸 Skill 与 MCP
  --uncure                无痕卸载全部 tokenfat Hook、/handoff、规则与工作区补丁
  --fix [--apply]         仅预览或应用 lockfile/构建产物工作区忽略规则

${c.bold('Lazy MCP Proxy 一键瘦身')}
  --diet-mcp              预览：把高税 stdio MCP 托管到单个 tokenfat-proxy（不写任何文件）
  --diet-mcp --apply      执行迁移（原子备份至 ~/.tokenfat/mcp-diet-backup.json，幂等）
  --min-tokens <n>        托管阈值（默认 ${DEFAULT_MCP_DIET_MIN_TOKENS} tok/turn）
  --servers <a,b>         仅托管指定服务器（忽略阈值）
  --undiet-mcp            移除 tokenfat-proxy 并无损还原全部原始 MCP 条目

  -v, --version           显示版本号
  -h, --help              显示此帮助信息

${c.bold('示例')}
  npx tokenfat read src/mcp/server.ts#handleMcpRequest --with-imports
  npx tokenfat read src/auth.ts#AuthService.login,verifyToken
  npx tokenfat run -- npx vitest run
  npx tokenfat run git diff HEAD~1
  npx tokenfat recall --list
  npx tokenfat recall latest --grep FAIL -C 2
  npx tokenfat gain --days 30 --zh
  npx tokenfat --digest ./src
  npx tokenfat --cure --apply --zh
  npx tokenfat handoff --zh
  npx tokenfat --diet-mcp --zh
`);
    return;
  }

  console.log(`
${c.bold(c.brightCyan('⚡ tokenfat'))} ${c.dim(`v${VERSION}`)} — Zero-Friction Context Compression & Token Waste Forensics
100% Local · Zero Network · Zero LLM Cost · Zero Prompt Blocking
Supports: Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode, Cursor (Lite)

${c.bold('USAGE')}
  npx tokenfat [subcommand] [options]

${c.bold('SUBCOMMANDS')}
  read <spec> [--symbol <name>] [--context <n>] [--with-imports] [--max-tokens <n>] [--json]
                          Symbol-level / exact line-range direct reader (file#Symbol, file --symbol Name, file#Class.method, file:10-45)
  run [--compressor <name>] [--raw] [--threshold <chars>] [--] <command...>
                          Execute command through 20+ deterministic semantic compressors (exact exit code + Shadow Spill)
  recall <id> [--grep <pat>] [--lines <start-end>] [-C|--context <n>] [--head <n>] [--tail <n>]
                          Losslessly retrieve slices from Shadow Spill by short ID, \`latest\`, or legacy file path
  recall --list [--json]  List recent Shadow Spill logs (~/.tokenfat/spill/, 24h TTL + 20MB ring cap)
  gain [--compare]        Live Net Verified Savings ledger (real model pricing − self-overhead; add --compare for Before/After; alias: --gain)
  mcp-proxy [--config <file>] [--index <file>] [--idle-ms <n>]
                          Run the Lazy MCP aggregator proxy (only 2 meta-tools \`mcp_search\`/\`mcp_call\`, <=160 tok;
                          upstream servers spawn lazily on first call and are reclaimed after 120s idle)
  handoff [--out <file>] [--stdout] [--next <text>] [--redact] [--json]
                          Generate a <=35-line \`.tokenfat-handoff.md\` locally in milliseconds at $0 LLM cost
                          (combines git branch/diffstat/recent commits + Anchor v2 state; alias: --handoff)
  discover [--days 30] [--limit 20] [--min-tokens 300] [--json]
                          Rank uncompressed shell output from real sessions by tokens (missed savings, next compressors)

${c.bold('DIAGNOSE & DIGEST OPTIONS')}
  --demo                  Run with realistic multi-agent demo dataset
  --agent <list>          Agents: all | claude,antigravity,gemini,codex,opencode,cursor (default: all)
  --days <n|all>          Lookback window in days, 1–365 or "all" (default: 30)
  --project <name>        Filter sessions matching project path substring
  --lang <en|zh>          Output language: en (default) or zh (Chinese)
  --zh                    Shortcut for --lang zh
  --digest <path>         Build a 10x smaller line-indexed skeleton map + dependency graph of a folder or file
  --engine <lexer|auto>   Parser engine for --digest / read (default: auto; built-in 0-dep Tier-0 lexer)
  --max-tokens <n>        Token budget for --digest output, 400–50000 (default: 4000)
  --anchor [file]         Extract a <=35-line Anchor v2 lossless session anchor (Claude/Antigravity/Codex/Gemini/Cursor)
  --handoff               Alias for \`tokenfat handoff\` (zero-LLM <=35-line \`.tokenfat-handoff.md\` generator)
  --gain                  Alias for \`tokenfat gain\` (Net Verified Savings ledger)
  --snapshot [label]      Freeze current audit metrics permanently into ~/.tokenfat/baselines.json
  --compare, --proof      Verified Before-vs-After report (auto-uses frozen baseline if >30d logs rotated)
  --since <YYYY-MM-DD>    Custom cutoff date for --compare (defaults to install date / frozen baseline)
  --card [file]           Export Apple Health "Token Nutrition Facts" PNG/SVG card (default: tokenfat-card.png)
  --html [file]           Export offline single-file interactive HTML report (default: tokenfat-report.html)
  --json                  Output machine-readable JSON
  --redact                Mask prompt snippets for extra-safe public screenshots
  --status, --doctor      Check detected clients, active hooks/MCPs, SQLite engine & live savings
  --probe-mcp             Opt-in L2 stdio MCP probe (initialize + tools/list, 3s timeout, 24h cache)
  --mcp                   Run Stdio MCP Server (single-tool \`tokenfat\` router, <=120 tokens)
  --mcp-legacy-tools      Expose legacy 6 separate MCP tools (also via TOKENFAT_MCP_LEGACY=1)

${c.bold('ZERO-FRICTION COMPRESSION SUITE (--cure)')}
  --cure                  Preview full compression suite (0 persistent MCP by default; auto-cleans legacy tokenfat MCP)
  --cure --apply          Install for detected clients only (0 default MCP startup tax; 100% reversible via --uncure)
  --with-mcp              Opt-in with --cure --apply: register compact single-tool \`tokenfat\` MCP server (~106 tok)
  --shell-diet            Semantic shell compression (on by default since v0.7; Claude Code only rewrites commands your allow rules already permit)
  --no-shell-rewrite      Turn shell compression off entirely (Bash commands untouched)
  --guard                 Install only the non-blocking staircase guard hook (180K / 240K / +60K)
  --unguard               Remove the tokenfat Claude Code Guard Hook
  --prune-zombies         Archive 0-call zombie Skills + zombie MCPs safely to ~/.tokenfat/ (use --apply)
  --prune-mcp             Archive ONLY 0-call zombie MCPs to ~/.tokenfat/archived-mcps.json (use --apply)
  --restore-zombies       Restore all archived zombie Skills and MCPs back to original locations
  --uncure                Cleanly roll back all hooks (including PreCompact/SessionStart), /handoff, MCP & workspace patches
  --fix [--apply]         Preview or apply lockfile/build-artifact workspace ignore rules only

${c.bold('LAZY MCP PROXY DIET')}
  --diet-mcp              Preview moving high-tax stdio MCPs behind one \`tokenfat-proxy\` (writes nothing)
  --diet-mcp --apply      Migrate (atomic backup to ~/.tokenfat/mcp-diet-backup.json; idempotent)
  --min-tokens <n>        Schema-tax threshold for --diet-mcp (default: ${DEFAULT_MCP_DIET_MIN_TOKENS} tok/turn)
  --servers <a,b>         Only proxy the named servers (threshold ignored)
  --undiet-mcp            Remove \`tokenfat-proxy\` and losslessly restore every original MCP entry

  -v, --version           Print version
  -h, --help              Show this help message

${c.bold('EXAMPLES')}
  npx tokenfat
  npx tokenfat read src/mcp/server.ts#handleMcpRequest --with-imports
  npx tokenfat read src/auth.ts#AuthService.login,verifyToken
  npx tokenfat run -- npx vitest run
  npx tokenfat run git diff HEAD~1
  npx tokenfat recall --list
  npx tokenfat recall latest --grep FAIL -C 2
  npx tokenfat gain --days 30
  npx tokenfat --digest ./src
  npx tokenfat --cure --apply
  npx tokenfat --compare
  npx tokenfat --snapshot pre-refactor
  npx tokenfat --anchor
  npx tokenfat handoff
  npx tokenfat --status
  npx tokenfat --uncure
  npx tokenfat --diet-mcp
  npx tokenfat mcp-proxy --idle-ms 60000
`);
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const res: ParsedCliArgs = {
    subcommandArgs: [],
    agents: [...ALL_AGENTS],
    days: 30,
    daysAll: false,
    lang: 'en',
    demo: false,
    maxTokens: 4000,
    maxTokensExplicit: false,
    anchor: false,
    handoff: false,
    handoffStdout: false,
    compare: false,
    snapshot: false,
    fix: false,
    cure: false,
    uncure: false,
    status: false,
    guard: false,
    unguard: false,
    strict: false,
    shellDiet: false,
    noShellRewrite: false,
    withMcp: false,
    probeMcp: false,
    pruneZombies: false,
    pruneMcp: false,
    restoreZombies: false,
    mcp: false,
    mcpLegacyTools: false,
    dietMcp: false,
    undietMcp: false,
    apply: false,
    json: false,
    redact: false,
    help: false,
    version: false,
    argErrors: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (!arg.startsWith('-') && !res.subcommand && KNOWN_SUBCOMMANDS.has(arg.toLowerCase())) {
      res.subcommand = arg.toLowerCase() as CliSubcommand;
      if (
        res.subcommand === 'run' ||
        res.subcommand === 'recall' ||
        res.subcommand === 'read' ||
        res.subcommand === 'mcp-proxy' ||
        res.subcommand === 'handoff' ||
        res.subcommand === 'discover'
      ) {
        res.subcommandArgs = argv.slice(i + 1);
        break;
      }
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      res.help = true;
    } else if (arg === '-v' || arg === '--version') {
      res.version = true;
    } else if (arg === '--gain') {
      res.subcommand = 'gain';
    } else if (arg === '--snapshot') {
      res.snapshot = true;
      if (next && !next.startsWith('-')) {
        res.snapshotLabel = next;
        i++;
      }
    } else if (arg === '--demo') {
      res.demo = true;
    } else if (arg === '--fix') {
      res.fix = true;
    } else if (arg === '--cure') {
      res.cure = true;
    } else if (arg === '--uncure') {
      res.uncure = true;
    } else if (arg === '--status' || arg === '--doctor') {
      res.status = true;
    } else if (arg === '--compare' || arg === '--proof') {
      res.compare = true;
    } else if (arg === '--guard') {
      res.guard = true;
    } else if (arg === '--unguard') {
      res.unguard = true;
    } else if (arg === '--strict') {
      res.strict = true;
    } else if (arg === '--shell-diet' || arg === '--shell-trim') {
      res.shellDiet = true;
    } else if (arg === '--no-shell-rewrite') {
      res.noShellRewrite = true;
    } else if (arg === '--with-mcp') {
      res.withMcp = true;
    } else if (arg === '--probe-mcp') {
      res.probeMcp = true;
    } else if (arg === '--prune-zombies') {
      res.pruneZombies = true;
    } else if (arg === '--prune-mcp') {
      res.pruneMcp = true;
    } else if (arg === '--restore-zombies') {
      res.restoreZombies = true;
    } else if (arg === '--mcp') {
      res.mcp = true;
    } else if (arg === '--mcp-legacy-tools') {
      res.mcpLegacyTools = true;
    } else if (arg === '--diet-mcp') {
      res.dietMcp = true;
    } else if (arg === '--undiet-mcp') {
      res.undietMcp = true;
    } else if (arg === '--min-tokens') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing value for --min-tokens (expected a non-negative number)');
      } else {
        const parsed = Number(next);
        if (Number.isFinite(parsed) && parsed >= 0) {
          res.minTokens = Math.round(parsed);
        } else {
          res.argErrors.push(`Invalid --min-tokens value "${next}" (expected a non-negative number)`);
        }
        i++;
      }
    } else if (arg === '--servers') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing value for --servers (e.g. --servers github,linear)');
      } else {
        const list = next.split(',').map((x) => x.trim()).filter(Boolean);
        if (list.length === 0) {
          res.argErrors.push(`Invalid --servers value "${next}"`);
        } else {
          res.servers = list;
        }
        i++;
      }
    } else if (arg === '--apply') {
      res.apply = true;
    } else if (arg === '--json') {
      res.json = true;
    } else if (arg === '--redact') {
      res.redact = true;
    } else if (arg === '--zh') {
      res.lang = 'zh';
    } else if (arg === '--digest') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing target path for --digest (e.g. `npx tokenfat --digest ./src`)');
      } else {
        res.digest = next;
        i++;
      }
    } else if (arg === '--engine') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing value for --engine (expected: lexer or auto)');
      } else {
        const lower = next.toLowerCase();
        if (lower === 'lexer' || lower === 'auto') {
          res.digestEngine = lower;
        } else {
          res.argErrors.push(`Invalid --engine value "${next}" (expected: lexer or auto)`);
        }
        i++;
      }
    } else if (arg === '--max-tokens') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing value for --max-tokens (expected 400–50000)');
      } else {
        const parsed = Number(next);
        if (Number.isFinite(parsed) && parsed >= 100) {
          res.maxTokens = Math.max(120, Math.min(50_000, Math.round(parsed)));
          res.maxTokensExplicit = true;
        } else {
          res.argErrors.push(`Invalid --max-tokens value "${next}" (expected 400–50000)`);
        }
        i++;
      }
    } else if (arg === '--anchor') {
      res.anchor = true;
      if (next && !next.startsWith('-')) {
        res.anchorPath = next;
        i++;
      }
    } else if (arg === '--handoff') {
      res.handoff = true;
      if (next && !next.startsWith('-')) {
        res.handoffOut = next;
        i++;
      }
    } else if (arg === '--out' || arg === '-o') {
      if (!next || (next.startsWith('-') && next !== '-')) {
        res.argErrors.push(`Missing output path for ${arg}`);
      } else {
        if (next === '-') res.handoffStdout = true;
        else res.handoffOut = next;
        i++;
      }
    } else if (arg === '--stdout' || arg === '--dry-run') {
      res.handoffStdout = true;
    } else if (arg === '--next' || arg === '--note') {
      if (next === undefined) {
        res.argErrors.push(`Missing text value for ${arg}`);
      } else {
        res.handoffNext = next;
        i++;
      }
    } else if (arg === '--cwd') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing directory path for --cwd');
      } else {
        res.handoffCwd = next;
        i++;
      }
    } else if (arg === '--since') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing date for --since (expected YYYY-MM-DD)');
      } else if (!Number.isFinite(Date.parse(next))) {
        res.argErrors.push(`Invalid --since date "${next}" (expected ISO date like 2026-12-01)`);
        i++;
      } else {
        res.since = next;
        i++;
      }
    } else if (arg === '--lang') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing value for --lang (expected: en or zh)');
      } else {
        const lower = next.toLowerCase();
        if (lower === 'en' || lower.startsWith('en-') || lower === 'zh' || lower.startsWith('zh-')) {
          res.lang = lower.startsWith('zh') ? 'zh' : 'en';
        } else {
          res.argErrors.push(`Invalid --lang value "${next}" (expected: en or zh)`);
        }
        i++;
      }
    } else if (arg === '--days') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing value for --days (expected a positive number 1–365 or "all")');
      } else if (next.toLowerCase() === 'all') {
        res.daysAll = true;
        res.days = 365;
        i++;
      } else {
        const parsed = Number(next);
        if (Number.isFinite(parsed) && parsed > 0) {
          res.daysAll = false;
          res.days = Math.min(365, Math.round(parsed));
        } else {
          res.argErrors.push(`Invalid --days value "${next}" (expected a positive number 1–365 or "all")`);
        }
        i++;
      }
    } else if (arg === '--project') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push('Missing value for --project');
      } else {
        res.project = next;
        i++;
      }
    } else if (arg === '--agent') {
      if (!next || next.startsWith('-')) {
        res.argErrors.push(`Missing value for --agent (valid: all, ${ALL_AGENTS.join(',')})`);
      } else {
        if (next.toLowerCase() === 'all') {
          res.agents = [...ALL_AGENTS];
        } else {
          const rawTokens = next.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
          const invalid = rawTokens.filter((s) => !(ALL_AGENTS as string[]).includes(s));
          const list = rawTokens.filter((s): s is AgentId => (ALL_AGENTS as string[]).includes(s));
          if (invalid.length > 0 || list.length === 0) {
            res.argErrors.push(`Unknown --agent value(s): ${invalid.join(', ') || next} (valid: ${ALL_AGENTS.join(', ')})`);
          } else {
            res.agents = list;
          }
        }
        i++;
      }
    } else if (arg === '--card') {
      if (next && !next.startsWith('-')) {
        res.card = next;
        i++;
      } else {
        res.card = 'tokenfat-card.png';
      }
    } else if (arg === '--html') {
      if (next && !next.startsWith('-')) {
        res.html = next;
        i++;
      } else {
        res.html = 'tokenfat-report.html';
      }
    } else {
      res.argErrors.push(`Unknown option "${arg}". Run \`npx tokenfat --help\` for usage.`);
    }
  }

  return res;
}

function emitHandoffResult(
  res: ReturnType<typeof generateDeterministicHandoff>,
  opts: { json: boolean; stdoutOnly: boolean; lang: Lang }
): void {
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (opts.stdoutOnly) {
    process.stdout.write(res.markdown);
    return;
  }
  const relOut = path.relative(res.cwd, res.outputPath) || HANDOFF_FILENAME;
  console.log(
    c.brightGreen(
      opts.lang === 'zh'
        ? `✓ 已生成零模型成本交接快照：${relOut}（${res.lines} 行 · ~${res.estimatedTokens} tok · ${res.durationMs}ms · $0 LLM）`
        : `✓ Generated zero-LLM handoff: ${relOut} (${res.lines} lines · ~${res.estimatedTokens} tok · ${res.durationMs}ms · $0 LLM)`
    )
  );
  console.log(
    c.dim(
      opts.lang === 'zh'
        ? '  下一步：执行 `/clear` 或新开对话，然后发送：`读取 .tokenfat-handoff.md，从下一步继续。`'
        : '  Next: run `/clear` or start a fresh chat, then send: `Read .tokenfat-handoff.md and continue from Exact Next Step.`'
    )
  );
}

async function handleDiscoverSubcommand(subArgs: string[], homeDir: string, defaultLang: Lang): Promise<void> {
  let lang: Lang = defaultLang;
  let days = 30;
  let limit = 20;
  let minTokens = 300;
  let json = false;
  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    const next = subArgs[i + 1];
    if (arg === '-h' || arg === '--help') {
      console.log(
        lang === 'zh'
          ? '用法: tokenfat discover [--days 30] [--limit 20] [--min-tokens 300] [--json] [--zh]\n扫描真实会话历史，按 token 排出原样进入上下文、未被压缩的命令输出。'
          : 'Usage: tokenfat discover [--days 30] [--limit 20] [--min-tokens 300] [--json] [--zh]\nScan real session history for shell output that entered context uncompressed, ranked by tokens.'
      );
      return;
    } else if (arg === '--json') json = true;
    else if (arg === '--zh') lang = 'zh';
    else if (arg === '--en') lang = 'en';
    else if ((arg === '--days' || arg === '--limit' || arg === '--min-tokens') && next && /^\d+$/.test(next)) {
      const n = Number(next);
      if (arg === '--days') days = Math.max(1, n);
      else if (arg === '--limit') limit = Math.max(1, n);
      else minTokens = n;
      i++;
    } else {
      console.error(c.brightRed(`tokenfat discover: unknown option ${arg}`));
      process.exitCode = 1;
      return;
    }
  }

  const bundle = await scanAllAgents({
    agents: [...ALL_AGENTS],
    days,
    cwd: process.cwd(),
    homeDir,
    demo: false,
    lang,
    redactPrompts: true,
  });
  const report = discoverMissedSavings(bundle.sessions, { minTokens, limit });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const zh = lang === 'zh';
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
  const label: Record<DiscoverStatus, string> = zh
    ? { missed: '有压缩器·漏压', 'generic-only': '仅通用兜底', uncovered: '未覆盖', 'content-read': '内容读取', compact: '已紧凑' }
    : { missed: 'missed', 'generic-only': 'generic only', uncovered: 'uncovered', 'content-read': 'content read', compact: 'compact' };
  const line = c.dim('─'.repeat(78));
  console.log('');
  console.log(
    c.bold(zh ? `🔎 tokenfat discover · 近 ${days} 天未压缩的命令输出` : `🔎 tokenfat discover · uncompressed shell output, last ${days} days`)
  );
  console.log(line);
  console.log(
    zh
      ? `  ${report.sessionsScanned} 个会话 · ${report.shellCalls} 次命令 · 已压缩 ${report.alreadyCompressed} · 已手动截断 ${report.selfTrimmed}`
      : `  ${report.sessionsScanned} sessions · ${report.shellCalls} shell calls · compressed ${report.alreadyCompressed} · hand-trimmed ${report.selfTrimmed}`
  );
  console.log(
    zh
      ? `  原样进上下文：漏压 ${c.yellow(k(report.missedTokens))} · 仅通用兜底 ${k(report.genericOnlyTokens)} · 未覆盖 ${k(report.uncoveredTokens)} tok（另有内容读取 ${k(report.contentReadTokens)}、已用紧凑参数 ${k(report.compactTokens)}，都不压）`
      : `  Raw into context: missed ${c.yellow(k(report.missedTokens))} · generic-only ${k(report.genericOnlyTokens)} · uncovered ${k(report.uncoveredTokens)} tok (+${k(report.contentReadTokens)} content reads, ${k(report.compactTokens)} already-compact flags; never compressed)`
  );
  console.log(line);
  if (report.rows.length === 0) {
    console.log(zh ? '  没有发现超过阈值的未压缩命令输出。' : '  No uncompressed shell output above the threshold.');
  }
  for (const r of report.rows) {
    const status = r.status === 'missed' ? c.yellow(label[r.status]) : r.status === 'uncovered' ? c.brightRed(label[r.status]) : c.cyan(label[r.status]);
    console.log(
      `  ${truncate(r.signature, 22).padEnd(22)} ${k(r.rawTokens).padStart(7)} tok  ×${String(r.calls).padEnd(4)} ${status}${r.compressor !== '-' && r.compressor !== 'generic' ? c.dim(` (${r.compressor})`) : ''}`
    );
  }
  console.log(line);
  console.log(
    c.dim(
      zh
        ? '  漏压：已有压缩器但没生效（shell-diet 关闭，或 Claude Code 里该命令不在 allow 规则内）。\n  仅通用兜底 / 未覆盖：值得新增专用压缩器的候选；python -c / node -e / inline script 是 AI 临时写的脚本，输出即答案，不在此列。'
        : '  missed: a compressor exists but did not run (shell diet off, or not in your Claude Code allow rules).\n  generic-only / uncovered: candidates for a dedicated compressor, except python -c / node -e / inline script\n  (one-off scripts the agent wrote: their output is the answer).'
    )
  );
}

function handleHandoffSubcommand(subArgs: string[], homeDir: string, defaultLang: Lang): void {
  let lang: Lang = defaultLang;
  let outPath: string | undefined;
  let stdoutOnly = false;
  let cwdOverride: string | undefined;
  let project: string | undefined;
  let nextStep: string | undefined;
  let redact = false;
  let maxTokens: number | undefined;
  let json = false;
  let help = false;
  const errors: string[] = [];

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    const next = subArgs[i + 1];

    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--stdout' || arg === '--dry-run') {
      stdoutOnly = true;
    } else if (arg === '--redact') {
      redact = true;
    } else if (arg === '--zh') {
      lang = 'zh';
    } else if (arg === '--lang') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing value for --lang (expected: en or zh)');
      } else {
        lang = next.toLowerCase().startsWith('zh') ? 'zh' : 'en';
        i++;
      }
    } else if (arg === '--out' || arg === '-o') {
      if (!next || (next.startsWith('-') && next !== '-')) {
        errors.push(`Missing file path for ${arg}`);
      } else {
        if (next === '-') stdoutOnly = true;
        else outPath = next;
        i++;
      }
    } else if (arg === '--cwd') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing directory path for --cwd');
      } else {
        cwdOverride = next;
        i++;
      }
    } else if (arg === '--project') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing value for --project');
      } else {
        project = next;
        i++;
      }
    } else if (arg === '--next' || arg === '--note') {
      if (next === undefined) {
        errors.push(`Missing text value for ${arg}`);
      } else {
        nextStep = next;
        i++;
      }
    } else if (arg === '--max-tokens') {
      const n = Number(next);
      if (!next || !Number.isFinite(n) || n < 150) {
        errors.push(`Invalid --max-tokens value "${next ?? ''}" (expected >= 150)`);
      } else {
        maxTokens = Math.round(n);
      }
      i++;
    } else if (!arg.startsWith('-') && !outPath) {
      outPath = arg;
    } else {
      errors.push(`Unknown option "${arg}"`);
    }
  }

  if (help) {
    console.log(
      lang === 'zh'
        ? `
用法：tokenfat handoff [--out <file>] [--stdout|--dry-run] [--cwd <dir>] [--project <name>] [--next <文本>] [--redact] [--lang <en|zh>|--zh] [--json]

零联网、零 LLM 成本，毫秒级汇总当前工作区 git 分支/diffstat/最近提交、活跃变更文件与 Anchor v2 状态，生成严格 <=35 行的 \`.tokenfat-handoff.md\`。

选项：
  --out, -o <file>     输出路径（默认：.tokenfat-handoff.md；传 \`-\` 仅输出到标准输出）
  --stdout, --dry-run  仅打印到标准输出，不写入磁盘
  --cwd <dir>          指定工作区目录（默认当前目录）
  --project <name>     按项目名子串匹配本地会话锚点
  --next, --note <t>   手动指定 Exact Next Step 内容
  --redact             脱敏家目录路径、邮箱、IP、JWT 与密钥
  --max-tokens <n>     限制 Token 预算（默认 500）
  --zh / --lang <l>    输出语言（en | zh）
  --json               输出机器可读 JSON

示例：
  tokenfat handoff
  tokenfat handoff --zh --next "继续修复 auth 单测"
  tokenfat handoff --redact --stdout
`
        : `
Usage: tokenfat handoff [--out <file>] [--stdout|--dry-run] [--cwd <dir>] [--project <name>] [--next <text>] [--redact] [--lang <en|zh>|--zh] [--json]

Pure local, zero-network, $0 LLM handoff generator. Collects git branch, diffstat, dirty files, recent commits, and Anchor v2 session state to produce a strictly <=35-line \`.tokenfat-handoff.md\` in milliseconds.

Options:
  --out, -o <file>     Target file path (default: .tokenfat-handoff.md; pass \`-\` for stdout only)
  --stdout, --dry-run  Print handoff markdown to stdout without writing a file
  --cwd <dir>          Workspace directory (default: current working directory)
  --project <name>     Optional project filter when matching local transcripts/anchors
  --next, --note <t>   Explicit Exact Next Step note to embed
  --redact             Mask home paths, emails, IPs, JWTs, and secrets
  --max-tokens <n>     Token budget cap (default: 500)
  --zh / --lang <l>    Output language (en | zh)
  --json               Output machine-readable JSON

Examples:
  tokenfat handoff
  tokenfat handoff --next "Finish OAuth refresh token tests"
  tokenfat handoff --redact --stdout
`
    );
    return;
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(c.brightRed(`tokenfat handoff: ${err}`));
    process.exitCode = 1;
    return;
  }

  const res = generateDeterministicHandoff({
    homeDir,
    cwd: cwdOverride ? path.resolve(cwdOverride) : process.cwd(),
    outPath,
    write: !stdoutOnly,
    project,
    nextStep,
    redact,
    lang,
    maxTokens,
  });

  emitHandoffResult(res, { json, stdoutOnly, lang });
}

function handleMcpProxySubcommand(subArgs: string[], homeDir: string, defaultLang: Lang): void {
  let configPath: string | undefined;
  let indexPath: string | undefined;
  let idleTimeoutMs: number = DEFAULT_PROXY_IDLE_TIMEOUT_MS;
  let initTimeoutMs: number = DEFAULT_PROXY_INIT_TIMEOUT_MS;
  let callTimeoutMs: number = DEFAULT_PROXY_CALL_TIMEOUT_MS;
  let lang: Lang = defaultLang;
  let help = false;

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    const next = subArgs[i + 1];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--zh') {
      lang = 'zh';
    } else if (arg === '--lang') {
      if (!next || next.startsWith('-')) {
        console.error(c.brightRed('tokenfat mcp-proxy: Missing value for --lang (expected: en or zh)'));
        process.exitCode = 1;
        return;
      }
      lang = next.toLowerCase().startsWith('zh') ? 'zh' : 'en';
      i++;
    } else if (arg === '--config' || arg === '--index') {
      if (!next || next.startsWith('-')) {
        console.error(c.brightRed(`tokenfat mcp-proxy: Missing file path for ${arg}`));
        process.exitCode = 1;
        return;
      }
      if (arg === '--config') configPath = path.resolve(next);
      else indexPath = path.resolve(next);
      i++;
    } else if (arg === '--idle-ms') {
      const parsed = Number(next);
      if (!next || !Number.isFinite(parsed) || parsed < 50) {
        console.error(c.brightRed(`tokenfat mcp-proxy: Invalid --idle-ms value "${next ?? ''}" (expected >= 50)`));
        process.exitCode = 1;
        return;
      }
      idleTimeoutMs = Math.round(parsed);
      i++;
    } else if (arg === '--init-timeout-ms') {
      const parsed = Number(next);
      if (!next || !Number.isFinite(parsed) || parsed < 200) {
        console.error(
          c.brightRed(`tokenfat mcp-proxy: Invalid --init-timeout-ms value "${next ?? ''}" (expected >= 200)`)
        );
        process.exitCode = 1;
        return;
      }
      initTimeoutMs = Math.round(parsed);
      i++;
    } else if (arg === '--call-timeout-ms') {
      const parsed = Number(next);
      if (!next || !Number.isFinite(parsed) || parsed < 500) {
        console.error(
          c.brightRed(`tokenfat mcp-proxy: Invalid --call-timeout-ms value "${next ?? ''}" (expected >= 500)`)
        );
        process.exitCode = 1;
        return;
      }
      callTimeoutMs = Math.round(parsed);
      i++;
    } else {
      console.error(c.brightRed(`tokenfat mcp-proxy: Unknown option "${arg}"`));
      process.exitCode = 1;
      return;
    }
  }

  if (help) {
    console.log(
      lang === 'zh'
        ? `用法: tokenfat mcp-proxy [--config <mcp-proxy.json>] [--index <mcp-proxy-index.json>] [--idle-ms <n>] [--init-timeout-ms <n>] [--call-timeout-ms <n>]\n  Stdio Lazy MCP 聚合代理：仅暴露 mcp_search / mcp_call 两个元工具（<=160 tok），上游 MCP 首次调用才懒启动，空闲 ${DEFAULT_PROXY_IDLE_TIMEOUT_MS}ms（默认）后自动回收。\n  通常由 \`tokenfat --diet-mcp --apply\` 自动注册，无需手动运行。`
        : `Usage: tokenfat mcp-proxy [--config <mcp-proxy.json>] [--index <mcp-proxy-index.json>] [--idle-ms <n>] [--init-timeout-ms <n>] [--call-timeout-ms <n>]\n  Stdio Lazy MCP aggregator: exposes only mcp_search / mcp_call (<=160 tok); upstream MCP servers spawn lazily on first call\n  and are reclaimed after ${DEFAULT_PROXY_IDLE_TIMEOUT_MS}ms idle (default). Normally registered automatically by \`tokenfat --diet-mcp --apply\`.`
    );
    return;
  }

  startMcpProxyServer({ homeDir, configPath, indexPath, idleTimeoutMs, initTimeoutMs, callTimeoutMs });
}

function handleRunSubcommand(subArgs: string[], homeDir: string, defaultLang: Lang): void {
  let lang: Lang = defaultLang;
  let compressor: string | undefined;
  let raw = false;
  let thresholdChars: number | undefined;
  let client: string | undefined;
  let help = false;
  let cmdArgs: string[] = [];

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    const next = subArgs[i + 1];

    if (arg === '--') {
      cmdArgs = subArgs.slice(i + 1);
      break;
    }
    if (!arg.startsWith('-')) {
      cmdArgs = subArgs.slice(i);
      break;
    }

    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--raw') {
      raw = true;
    } else if (arg === '--zh') {
      lang = 'zh';
    } else if (arg === '--lang') {
      if (!next || next.startsWith('-')) {
        console.error(c.brightRed('tokenfat run: Missing value for --lang (expected: en or zh)'));
        process.exitCode = 1;
        return;
      }
      lang = next.toLowerCase().startsWith('zh') ? 'zh' : 'en';
      i++;
    } else if (arg === '--compressor' || arg === '-c') {
      if (!next || next.startsWith('-')) {
        console.error(c.brightRed(`tokenfat run: Missing value for ${arg}`));
        process.exitCode = 1;
        return;
      }
      compressor = next;
      i++;
    } else if (arg === '--threshold' || arg === '--max-chars') {
      if (!next || next.startsWith('-')) {
        console.error(c.brightRed(`tokenfat run: Missing numeric value for ${arg}`));
        process.exitCode = 1;
        return;
      }
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed < 0) {
        console.error(c.brightRed(`tokenfat run: Invalid ${arg} value "${next}" (expected non-negative number)`));
        process.exitCode = 1;
        return;
      }
      thresholdChars = Math.round(parsed);
      i++;
    } else if (arg === '--client') {
      if (!next || next.startsWith('-')) {
        console.error(c.brightRed('tokenfat run: Missing value for --client'));
        process.exitCode = 1;
        return;
      }
      client = next;
      i++;
    } else {
      console.error(
        c.brightRed(`tokenfat run: Unknown option "${arg}". Put command flags after \`--\` (e.g. \`tokenfat run -- <cmd>\`).`)
      );
      process.exitCode = 1;
      return;
    }
  }

  if (help) {
    console.log(
      lang === 'zh'
        ? `
用法：tokenfat run [--compressor <name>] [--raw] [--threshold <chars>] [--] <command...>

选项：
  --compressor, -c <name>   强制指定压缩器（默认自动识别）：${ALL_COMPRESSOR_IDS.join(', ')}
  --raw                     原样透传输出（跳过压缩与 Shadow Spill）
  --threshold <chars>       触发压缩的字符阈值（默认 3000）
  --                        分隔 tokenfat 选项与被执行命令

示例：
  tokenfat run -- npx vitest run
  tokenfat run git diff HEAD~1
  tokenfat run --compressor tsc -- npx tsc --noEmit
`
        : `
Usage: tokenfat run [--compressor <name>] [--raw] [--threshold <chars>] [--] <command...>

Options:
  --compressor, -c <name>   Force a specific compressor (auto-detected by default):
                            ${ALL_COMPRESSOR_IDS.join(', ')}
  --raw                     Pass through raw output untouched (skip compression & spill)
  --threshold <chars>       Minimum char threshold to trigger compression (default: 3000)
  --                        Separate tokenfat options from target command arguments

Examples:
  tokenfat run -- npx vitest run
  tokenfat run git diff HEAD~1
  tokenfat run --compressor tsc -- npx tsc --noEmit
`
    );
    return;
  }

  if (cmdArgs.length === 0) {
    console.error(
      c.brightRed(
        lang === 'zh'
          ? 'tokenfat run: 请提供要执行的命令（例：tokenfat run -- npx vitest run）'
          : 'tokenfat run: Missing command to execute (e.g. `tokenfat run -- npx vitest run`).'
      )
    );
    process.exitCode = 1;
    return;
  }

  const SHELL_OPERATOR_TOKENS = new Set(['|', '||', '&&', ';', '>', '>>', '<', '2>&1']);
  const useShell = cmdArgs.length === 1 || cmdArgs.some((tok) => SHELL_OPERATOR_TOKENS.has(tok));
  const displayCommand = useShell
    ? cmdArgs.join(' ')
    : cmdArgs
        .map((a, idx) => {
          const val = idx === 0 && path.isAbsolute(a) ? path.basename(a) : a;
          return /\s/.test(val) ? JSON.stringify(val) : val;
        })
        .join(' ');

  const res = runWithDiet(displayCommand, {
    argv: useShell ? undefined : cmdArgs,
    homeDir,
    compressor,
    raw,
    thresholdChars,
    client: client || 'cli',
  });

  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
}

function handleRecallSubcommand(subArgs: string[], homeDir: string, defaultLang: Lang): void {
  let lang: Lang = defaultLang;
  let listMode = false;
  let limit = 20;
  let json = false;
  let help = false;
  let targetId = '';
  let grep: string | undefined;
  let lines: string | undefined;
  let context: number | undefined;
  let head: number | undefined;
  let tail: number | undefined;
  let all = false;
  const errors: string[] = [];

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    const next = subArgs[i + 1];

    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--list' || arg === '-l') {
      listMode = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--all') {
      all = true;
    } else if (arg === '--zh') {
      lang = 'zh';
    } else if (arg === '--lang') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing value for --lang (expected: en or zh)');
      } else {
        lang = next.toLowerCase().startsWith('zh') ? 'zh' : 'en';
        i++;
      }
    } else if (arg === '--limit') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing numeric value for --limit');
      } else {
        const n = Number(next);
        if (Number.isFinite(n) && n > 0) limit = Math.min(500, Math.round(n));
        else errors.push(`Invalid --limit value "${next}"`);
        i++;
      }
    } else if (arg === '--grep' || arg === '-g') {
      if (next === undefined) {
        errors.push(`Missing pattern for ${arg}`);
      } else {
        grep = next;
        i++;
      }
    } else if (arg === '--lines' || arg === '-L') {
      if (!next) {
        errors.push(`Missing line range for ${arg} (e.g. 1-80)`);
      } else {
        lines = next;
        i++;
      }
    } else if (arg === '-C' || arg === '--context') {
      if (next === undefined) {
        errors.push(`Missing integer value for ${arg}`);
      } else {
        const n = Number(next);
        if (Number.isFinite(n) && n >= 0) context = Math.round(n);
        else errors.push(`Invalid ${arg} value "${next}"`);
        i++;
      }
    } else if (arg === '--head') {
      if (next === undefined) {
        errors.push('Missing integer value for --head');
      } else {
        const n = Number(next);
        if (Number.isFinite(n) && n >= 0) head = Math.round(n);
        else errors.push(`Invalid --head value "${next}"`);
        i++;
      }
    } else if (arg === '--tail') {
      if (next === undefined) {
        errors.push('Missing integer value for --tail');
      } else {
        const n = Number(next);
        if (Number.isFinite(n) && n >= 0) tail = Math.round(n);
        else errors.push(`Invalid --tail value "${next}"`);
        i++;
      }
    } else if (!arg.startsWith('-') && !targetId) {
      targetId = arg;
    } else {
      errors.push(`Unknown option or unexpected argument "${arg}"`);
    }
  }

  if (help) {
    console.log(
      lang === 'zh'
        ? `
用法：
  tokenfat recall <id|latest|path> [--grep <pattern>] [--lines <start-end>] [-C|--context <n>] [--head <n>] [--tail <n>] [--all] [--json]
  tokenfat recall --list [--limit <n>] [--json]

示例：
  tokenfat recall --list
  tokenfat recall a1b2c3d4 --grep "AssertionError" -C 3
  tokenfat recall latest --lines 1-80
`
        : `
Usage:
  tokenfat recall <id|latest|path> [--grep <pattern>] [--lines <start-end>] [-C|--context <n>] [--head <n>] [--tail <n>] [--all] [--json]
  tokenfat recall --list [--limit <n>] [--json]

Examples:
  tokenfat recall --list
  tokenfat recall a1b2c3d4 --grep "AssertionError" -C 3
  tokenfat recall latest --lines 1-80
`
    );
    return;
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(c.brightRed(`tokenfat recall: ${err}`));
    process.exitCode = 1;
    return;
  }

  if (listMode) {
    const spills = listSpills(homeDir, { limit });
    if (json) {
      console.log(
        JSON.stringify(
          {
            spillDir: getSpillDir(homeDir),
            count: spills.length,
            spills,
          },
          null,
          2
        )
      );
      return;
    }
    if (spills.length === 0) {
      console.log(
        c.dim(
          lang === 'zh'
            ? `暂无 Shadow Spill 记录（目录：${getSpillDir(homeDir)}）。运行 \`tokenfat run -- <cmd>\` 后会自动生成。`
            : `No Shadow Spill logs found in ${getSpillDir(homeDir)}. Run \`tokenfat run -- <cmd>\` to capture verbose outputs.`
        )
      );
      return;
    }
    console.log(
      c.bold(
        lang === 'zh'
          ? `Shadow Spill 列表（${spills.length} 条，目录：${getSpillDir(homeDir)}）:`
          : `Recent Shadow Spills (${spills.length}, dir: ${getSpillDir(homeDir)}):`
      )
    );
    for (const s of spills) {
      const pct =
        s.rawTokens > 0 ? Math.max(0, Math.round(((s.rawTokens - s.keptTokens) / s.rawTokens) * 100)) : 0;
      const exitBadge = s.exitCode === 0 ? c.green('0') : c.brightRed(String(s.exitCode));
      console.log(
        `  ${c.brightCyan(s.id)}  ${s.compressor.padEnd(11)}  ${s.rawTokens.toLocaleString('en-US')}t→${s.keptTokens.toLocaleString('en-US')}t (-${pct}%)  exit=${exitBadge}  ${formatBytes(s.sizeBytes).padStart(7)}  ${formatDateShort(s.mtimeMs)}  ${truncate(s.cmd || '(unknown)', 48)}`
      );
    }
    return;
  }

  if (!targetId) {
    console.error(
      c.brightRed(
        lang === 'zh'
          ? 'tokenfat recall: 请指定 spill ID（或 latest），或传 --list 查看列表'
          : 'tokenfat recall: Missing spill <id> (or pass --list to view recent spills).'
      )
    );
    process.exitCode = 1;
    return;
  }

  const res = recallSpill(targetId, {
    homeDir,
    grep,
    lines,
    context,
    head,
    tail,
    all,
  });

  if (json) {
    console.log(JSON.stringify(res, null, 2));
    if (!res.found || res.error) process.exitCode = 1;
    return;
  }

  if (!res.found || res.error) {
    console.error(c.brightRed(`tokenfat recall: ${res.error || 'Spill not found.'}`));
    process.exitCode = 1;
    return;
  }

  if (res.content) {
    process.stdout.write(res.content + '\n');
  } else if (grep !== undefined) {
    console.log(
      c.yellow(
        lang === 'zh'
          ? `在 spill ${res.id}（共 ${res.totalLines} 行）中未匹配到 "${grep}"。`
          : `No lines matched "${grep}" in spill ${res.id} (${res.totalLines} total lines).`
      )
    );
  }

  if (res.truncated) {
    console.log(
      c.dim(
        `[tokenfat recall ${res.id}: showing ${res.returnedLines}/${res.totalLines} lines · pass --lines <start-end>, --grep <pat>, or --all]`
      )
    );
  }
}

function handleReadSubcommand(subArgs: string[], defaultLang: Lang): void {
  let lang: Lang = defaultLang;
  let spec = '';
  const symbols: string[] = [];
  let context = 0;
  let withImports = false;
  let maxTokens: number | undefined;
  let engine: DigestEngineMode | undefined;
  let json = false;
  let help = false;
  const errors: string[] = [];

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    const next = subArgs[i + 1];

    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--with-imports' || arg === '-i') {
      withImports = true;
    } else if (arg === '--zh') {
      lang = 'zh';
    } else if (arg === '--lang') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing value for --lang (expected: en or zh)');
      } else {
        lang = next.toLowerCase().startsWith('zh') ? 'zh' : 'en';
        i++;
      }
    } else if (arg === '--symbol' || arg === '-s') {
      if (!next || next.startsWith('-')) {
        errors.push(`Missing symbol name for ${arg}`);
      } else {
        symbols.push(
          ...next
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        );
        i++;
      }
    } else if (arg === '--context' || arg === '-C') {
      if (next === undefined || next.startsWith('-')) {
        errors.push(`Missing integer value for ${arg}`);
      } else {
        const n = Number(next);
        if (Number.isFinite(n) && n >= 0) context = Math.round(n);
        else errors.push(`Invalid ${arg} value "${next}" (expected non-negative integer)`);
        i++;
      }
    } else if (arg === '--max-tokens') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing numeric value for --max-tokens');
      } else {
        const n = Number(next);
        if (Number.isFinite(n) && n >= 50) maxTokens = Math.round(n);
        else errors.push(`Invalid --max-tokens value "${next}" (expected >= 50)`);
        i++;
      }
    } else if (arg === '--engine') {
      if (!next || next.startsWith('-')) {
        errors.push('Missing value for --engine (expected: lexer or auto)');
      } else {
        const lower = next.toLowerCase();
        if (lower === 'lexer' || lower === 'auto') engine = lower;
        else errors.push(`Invalid --engine value "${next}" (expected: lexer or auto)`);
        i++;
      }
    } else if (!arg.startsWith('-') && !spec) {
      spec = arg;
    } else {
      errors.push(`Unknown option or unexpected argument "${arg}"`);
    }
  }

  if (help) {
    console.log(
      lang === 'zh'
        ? `
用法：tokenfat read <spec> [--symbol <name>] [--context <n>] [--with-imports] [--max-tokens <n>] [--engine <lexer|auto>] [--json]

<spec> 格式：
  file.ts#SymbolName                 精确直读顶级函数/类/接口/类型/导出变量
  file.ts#ClassName.methodName       精确直读类/结构体/impl 内方法
  file.ts#foo,AuthService.login      逗号分隔一次直读多个符号
  file.ts --symbol SymbolName        等价写法（无需在 shell 中转义 #）
  file.ts:10-45                      精确直读 1-based 行区间

选项：
  --symbol, -s <name>    指定符号名（可逗号分隔或重复传入，等价于 file#name）
  --context, -C <n>      每个片段前后额外附带 n 行上下文（默认 0）
  --with-imports, -i     自动附带该文件顶部 import/use/include 语句
  --max-tokens <n>       限制输出 Token 上限（超预算干净截断并提示剩余行）
  --engine <lexer|auto>  指定解析引擎（默认 auto，内置 0 依赖 Tier-0 状态机）
  --json                 输出机器可读 JSON

示例：
  tokenfat read src/mcp/server.ts#handleMcpRequest --with-imports
  tokenfat read src/cure/handoff.ts --symbol generateDeterministicHandoff
  tokenfat read src/auth.ts#AuthService.login,verifyToken -C 2
  tokenfat read src/cli.ts:1-60
`
        : `
Usage: tokenfat read <spec> [--symbol <name>] [--context <n>] [--with-imports] [--max-tokens <n>] [--engine <lexer|auto>] [--json]

<spec> forms:
  file.ts#SymbolName                 Exact top-level function / class / interface / type / const
  file.ts#ClassName.methodName       Exact method inside a class / struct / impl / trait
  file.ts#foo,AuthService.login      Comma-separated multi-symbol read in one call
  file.ts --symbol SymbolName        Equivalent flag form (avoids shell # escaping)
  file.ts:10-45                      Exact 1-based line range

Options:
  --symbol, -s <name>    Symbol selector (repeatable or comma-separated; equivalent to file#name)
  --context, -C <n>      Include n extra lines before/after each slice (default: 0)
  --with-imports, -i     Prepend top-level import/use/include statements from the file
  --max-tokens <n>       Cap output within a token budget (truncates cleanly with remaining line range)
  --engine <lexer|auto>  Parser engine (default: auto; built-in 0-dep Tier-0 lexer)
  --json                 Output machine-readable JSON

Examples:
  tokenfat read src/mcp/server.ts#handleMcpRequest --with-imports
  tokenfat read src/cure/handoff.ts --symbol generateDeterministicHandoff
  tokenfat read src/auth.ts#AuthService.login,verifyToken -C 2
  tokenfat read src/cli.ts:1-60
`
    );
    return;
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(c.brightRed(`tokenfat read: ${err}`));
    process.exitCode = 1;
    return;
  }

  if (!spec) {
    console.error(
      c.brightRed(
        lang === 'zh'
          ? 'tokenfat read: 请提供读取目标（例：tokenfat read src/file.ts#MyFunc 或 src/file.ts --symbol MyFunc）'
          : 'tokenfat read: Missing <spec> (e.g. `tokenfat read src/file.ts#MyFunc` or `src/file.ts --symbol MyFunc`).'
      )
    );
    process.exitCode = 1;
    return;
  }

  const resolvedSpec =
    symbols.length > 0
      ? spec.includes('#')
        ? `${spec},${symbols.join(',')}`
        : `${spec}#${symbols.join(',')}`
      : spec;

  const res = readTarget(resolvedSpec, {
    context,
    withImports,
    maxTokens,
    engine,
    lang,
  });

  if (json) {
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (res.slices.length === 0 && !res.ok) {
    console.error(res.output.trimEnd());
    process.exitCode = 1;
    return;
  }

  process.stdout.write(res.output);
  if (!res.ok) {
    process.exitCode = 1;
  }
}

function printGainHelp(lang: Lang = 'en'): void {
  console.log(
    lang === 'zh'
      ? `
用法：tokenfat gain [--days <n|all>] [--compare] [--since <YYYY-MM-DD>] [--agent <list>] [--project <name>] [--demo] [--zh|--lang <l>] [--json]

查看实时净省 Token 账本：按真实模型单价计算毛节省，扣除 tokenfat 自身消耗（Hook/MCP/锚点），并可附加安装前后实测对比。

选项：
  --days <n|all>        统计回溯窗口天数，1–365 或 "all"（默认：30）
  --compare, --proof    同时附带安装前后 Before/After 实测对比（自动复用冻结基线）
  --since <YYYY-MM-DD>  配合 --compare 指定自定义切分日期
  --agent <list>        按客户端过滤：all | claude,antigravity,gemini,codex,opencode,cursor
  --project <name>      按项目路径子串过滤
  --demo                使用演示账本数据预览
  --zh / --lang <l>     输出语言（en | zh）
  --json                输出机器可读 JSON

示例：
  tokenfat gain --days 30 --zh
  tokenfat gain --compare --since 2026-12-01
  tokenfat gain --days all --json
`
      : `
Usage: tokenfat gain [--days <n|all>] [--compare] [--since <YYYY-MM-DD>] [--agent <list>] [--project <name>] [--demo] [--zh|--lang <l>] [--json]

Show the verified Net Token Savings ledger (real model pricing minus tokenfat self-overhead), optionally paired with a Before-vs-After comparison.

Options:
  --days <n|all>        Lookback window in days, 1–365 or "all" (default: 30)
  --compare, --proof    Include Before-vs-After comparison (auto-uses frozen baseline)
  --since <YYYY-MM-DD>  Custom cutoff date for --compare
  --agent <list>        Filter agents: all | claude,antigravity,gemini,codex,opencode,cursor
  --project <name>      Filter sessions matching project path substring
  --demo                Preview with realistic demo dataset
  --zh / --lang <l>     Output language (en | zh)
  --json                Output machine-readable JSON

Examples:
  tokenfat gain --days 30
  tokenfat gain --compare --since 2026-12-01
  tokenfat gain --days all --json
`
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const homeDir = getHomeDir();

  if (args.subcommand === 'run') {
    handleRunSubcommand(args.subcommandArgs, homeDir, args.lang);
    return;
  }
  if (args.subcommand === 'recall') {
    handleRecallSubcommand(args.subcommandArgs, homeDir, args.lang);
    return;
  }
  if (args.subcommand === 'read') {
    handleReadSubcommand(args.subcommandArgs, args.lang);
    return;
  }
  if (args.subcommand === 'mcp-proxy') {
    handleMcpProxySubcommand(args.subcommandArgs, homeDir, args.lang);
    return;
  }
  if (args.subcommand === 'handoff') {
    handleHandoffSubcommand(args.subcommandArgs, homeDir, args.lang);
    return;
  }
  if (args.subcommand === 'discover') {
    await handleDiscoverSubcommand(args.subcommandArgs, homeDir, args.lang);
    return;
  }

  if (args.version) {
    console.log(VERSION);
    return;
  }
  if (args.help) {
    if (args.subcommand === 'gain') {
      printGainHelp(args.lang);
      return;
    }
    printHelp(args.lang);
    return;
  }
  if (args.argErrors.length > 0) {
    for (const msg of args.argErrors) {
      console.error(c.brightRed(`tokenfat: ${msg}`));
    }
    process.exitCode = 1;
    return;
  }

  if (args.strict && !args.json) {
    console.error(
      c.yellow(
        args.lang === 'zh'
          ? 'ℹ --strict 发消息硬拦截已于 v0.6.0 移除；tokenfat 现专注于无感压缩与零失忆自动锚点，永不拦你发消息。'
          : 'ℹ --strict prompt blocking was removed in v0.6.0; tokenfat now focuses on zero-friction compression & lossless compaction anchors.'
      )
    );
  }

  if (args.mcp || args.mcpLegacyTools) {
    startMcpStdioServer(args.mcpLegacyTools ? { legacyTools: true } : undefined);
    return;
  }

  // Whole-folder or large-file line-indexed structural digest
  if (args.digest) {
    const result = digestTarget(args.digest, {
      maxTokens: args.maxTokens,
      lang: args.lang,
      engine: args.digestEngine,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.markdown);
    }
    return;
  }

  // Zero-LLM deterministic handoff (`--handoff` flag alias for `tokenfat handoff`)
  if (args.handoff) {
    const res = generateDeterministicHandoff({
      homeDir,
      cwd: args.handoffCwd ? path.resolve(args.handoffCwd) : process.cwd(),
      outPath: args.handoffOut,
      write: !args.handoffStdout,
      project: args.project,
      nextStep: args.handoffNext,
      redact: args.redact,
      lang: args.lang,
      ...(args.maxTokensExplicit ? { maxTokens: args.maxTokens } : {}),
    });
    emitHandoffResult(res, { json: args.json, stdoutOnly: args.handoffStdout, lang: args.lang });
    return;
  }

  // Deterministic <=35-line lossless session anchor v2
  if (args.anchor) {
    if (args.anchorPath) {
      const anchor = extractAnchorFromTranscriptFile(path.resolve(args.anchorPath), {
        lang: args.lang,
        ...(args.maxTokensExplicit ? { maxTokens: args.maxTokens } : {}),
      });
      if (!anchor) {
        console.error(c.brightRed(`tokenfat: Could not read or parse transcript: ${args.anchorPath}`));
        process.exitCode = 1;
        return;
      }
      if (args.json) {
        console.log(JSON.stringify(anchor, null, 2));
      } else {
        console.log(anchor.markdown);
      }
      return;
    }

    const lookup = findAndBuildWorkspaceAnchor(homeDir, process.cwd(), args.project, {
      lang: args.lang,
      ...(args.maxTokensExplicit ? { maxTokens: args.maxTokens } : {}),
    });
    if (!lookup.found || !lookup.anchor) {
      if (args.json) {
        console.log(JSON.stringify({ found: false }, null, 2));
      } else {
        console.log(
          c.yellow(
            args.lang === 'zh'
              ? '当前工作区暂未找到近期本地会话日志或压缩锚点。'
              : 'No recent local session transcript or saved anchor found for this workspace.'
          )
        );
      }
      return;
    }

    if (args.json) {
      console.log(JSON.stringify(lookup, null, 2));
    } else {
      console.log(lookup.anchor.markdown);
    }
    return;
  }

  // First-class subcommand dispatch (extensible for future recall / run / read / mcp-proxy)
  if (args.subcommand === 'gain') {
    const windowDays: number | 'all' = args.daysAll ? 'all' : args.days;
    if (args.demo) {
      const demoGain = buildDemoNetGainReport(windowDays);
      if (args.json) {
        console.log(JSON.stringify(demoGain, null, 2));
      } else {
        console.log(renderGainReport(demoGain, args.lang));
      }
      return;
    }

    // Strictly READ-ONLY: scan sessions to compute exact window turns & dominant model pricing
    const scanDays = args.daysAll ? 365 : args.compare ? Math.max(args.days, 30) : args.days;
    const scanOpts: ScanOptions = {
      agents: args.agents,
      days: scanDays,
      projectPath: args.project,
      cwd: process.cwd(),
      homeDir,
      demo: false,
      lang: args.lang,
      redactPrompts: args.compare ? args.redact : true,
    };
    const bundle = await scanAllAgents(scanOpts);
    const gainReport = computeNetGainReport(homeDir, {
      days: windowDays,
      sessions: bundle.sessions,
    });

    if (args.compare) {
      const manifest = readInstallManifest(homeDir);
      const frozenBaseline = args.since ? undefined : getActiveBaseline(homeDir, manifest.baselineId);
      const cutoffIso = args.since
        ? new Date(Date.parse(args.since)).toISOString()
        : manifest.installedAt || frozenBaseline?.createdAt;
      const cutoffSource: 'install-manifest' | 'since-flag' | 'frozen-baseline' = args.since
        ? 'since-flag'
        : manifest.installedAt
          ? 'install-manifest'
          : 'frozen-baseline';

      if (!cutoffIso) {
        const msg =
          args.lang === 'zh'
            ? '未检测到安装基线时间或冻结快照。请先运行 `npx tokenfat --cure --apply --zh`、`npx tokenfat --snapshot`，或用 `--since YYYY-MM-DD` 指定任意日期对比。'
            : 'No install baseline or frozen snapshot recorded yet. Run `npx tokenfat --cure --apply`, `npx tokenfat --snapshot`, or pass `--since YYYY-MM-DD` to compare any date.';
        if (args.json) {
          console.log(JSON.stringify({ ...gainReport, compareError: msg }, null, 2));
        } else {
          console.log(renderGainReport(gainReport, args.lang));
          console.log(c.yellow(msg));
        }
        return;
      }

      const comparison = computeBeforeAfterProof(bundle.sessions, homeDir, cutoffIso, cutoffSource, {
        frozenBaseline,
      });
      if (args.json) {
        console.log(JSON.stringify({ ...gainReport, compare: comparison }, null, 2));
      } else {
        console.log(renderGainReport(gainReport, args.lang));
        console.log(renderBeforeAfterReport(comparison, args.lang));
      }
      return;
    }

    if (args.json) {
      console.log(JSON.stringify(gainReport, null, 2));
    } else {
      console.log(renderGainReport(gainReport, args.lang));
    }
    return;
  }

  if (args.status) {
    const manifest = readInstallManifest(homeDir);
    const frozenBaseline = getActiveBaseline(homeDir, manifest.baselineId);
    let beforeAfter;
    if (manifest.installedAt || frozenBaseline) {
      const cutoffIso = manifest.installedAt || frozenBaseline!.createdAt;
      const cutoffSource = manifest.installedAt ? 'install-manifest' : 'frozen-baseline';
      const scanOpts: ScanOptions = {
        agents: args.agents,
        days: Math.max(args.days, 30),
        cwd: process.cwd(),
        homeDir,
        demo: false,
        lang: args.lang,
        redactPrompts: true,
      };
      const bundle = await scanAllAgents(scanOpts);
      beforeAfter = computeBeforeAfterComparison(bundle.sessions, homeDir, cutoffIso, cutoffSource, {
        frozenBaseline,
      });
    }
    const snapshot = await getInstallStatus(homeDir, beforeAfter);
    if (args.json) {
      console.log(JSON.stringify(snapshot, null, 2));
    } else {
      console.log(renderInstallStatus(snapshot, args.lang));
    }
    return;
  }

  // Verified Before-vs-After savings report (READ-ONLY; immune to 30-day log rotation via frozen baseline)
  if (args.compare) {
    const manifest = readInstallManifest(homeDir);
    const frozenBaseline = args.since ? undefined : getActiveBaseline(homeDir, manifest.baselineId);
    const cutoffIso = args.since
      ? new Date(Date.parse(args.since)).toISOString()
      : manifest.installedAt || frozenBaseline?.createdAt;
    const cutoffSource: 'install-manifest' | 'since-flag' | 'frozen-baseline' = args.since
      ? 'since-flag'
      : manifest.installedAt
        ? 'install-manifest'
        : 'frozen-baseline';

    if (!cutoffIso) {
      const msg =
        args.lang === 'zh'
          ? '未检测到安装基线时间或冻结快照。请先运行 `npx tokenfat --cure --apply --zh`、`npx tokenfat --snapshot`，或用 `--since YYYY-MM-DD` 指定任意日期对比。'
          : 'No install baseline or frozen snapshot recorded yet. Run `npx tokenfat --cure --apply`, `npx tokenfat --snapshot`, or pass `--since YYYY-MM-DD` to compare any date.';
      if (args.json) {
        console.log(JSON.stringify({ error: msg }, null, 2));
      } else {
        console.log(c.yellow(msg));
      }
      return;
    }

    const scanOpts: ScanOptions = {
      agents: args.agents,
      days: Math.max(args.days, 30),
      projectPath: args.project,
      cwd: process.cwd(),
      homeDir,
      demo: false,
      lang: args.lang,
      redactPrompts: args.redact,
    };
    const bundle = await scanAllAgents(scanOpts);
    const comparison = computeBeforeAfterProof(bundle.sessions, homeDir, cutoffIso, cutoffSource, {
      frozenBaseline,
    });
    if (args.json) {
      console.log(JSON.stringify(comparison, null, 2));
    } else {
      console.log(renderBeforeAfterReport(comparison, args.lang));
    }
    return;
  }

  // Lazy MCP Proxy diet (static MCP config scan only; preview never writes)
  if (args.undietMcp) {
    const res = restoreMcpDiet(homeDir);
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(renderMcpUndietReport(res, args.lang));
    }
    if (res.failed.length > 0) process.exitCode = 1;
    return;
  }

  if (args.dietMcp) {
    const servers = await collectConfiguredMcpServers({
      homeDir,
      cwd: process.cwd(),
      agents: args.agents,
      // L2 stdio probe only when explicitly applying (or opted in) so that preview stays 100% read-only
      probe: args.apply || args.probeMcp,
    });
    const result = await executeMcpDiet(servers, {
      homeDir,
      apply: args.apply,
      minTokens: args.minTokens,
      servers: args.servers,
    });
    if (args.json) {
      const { plan, ...rest } = result;
      const strip = <T extends { rawEntry?: unknown; rawTomlBlock?: string; env?: unknown }>(x: T) => {
        const { rawEntry: _r, rawTomlBlock: _t, env: _e, ...safe } = x;
        return safe;
      };
      console.log(
        JSON.stringify(
          {
            ...rest,
            migrated: rest.migrated.map(strip),
            plan: { ...plan, candidates: plan.candidates.map(strip) },
          },
          null,
          2
        )
      );
    } else {
      console.log(renderMcpDietReport(result, args.lang));
    }
    return;
  }

  // Immediate standalone lifecycle commands (no scan needed)
  if (args.uncure) {
    const res = executeUncure(homeDir);
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已无损卸载 tokenfat 全部组件（Guard/Anchor Hook: ${res.guardRemoved ? '已移除' : '无'}, /handoff: ${res.handoffRemoved.length}, Hygiene 规则: ${res.hygieneRemoved.length}, 工作区还原: ${res.workspaceReverted.length}, 客户端集成: ${res.clientIntegrationsRemoved.length}, 还原 Skill: ${res.skillsRestored.length}, 还原 MCP: ${res.mcpsRestored.length}）`
          : `✓ Cleanly uninstalled tokenfat components (hooks=${res.guardRemoved}, anchors=${res.compactAnchorsRemoved.length}, handoff=${res.handoffRemoved.length}, hygiene=${res.hygieneRemoved.length}, workspaceReverted=${res.workspaceReverted.length}, clients=${res.clientIntegrationsRemoved.length}, restoredSkills=${res.skillsRestored.length}, restoredMcps=${res.mcpsRestored.length})`
      )
    );
    return;
  }

  if (args.unguard) {
    const res = uninstallClaudeGuardHook(homeDir);
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ ${res.removed ? '已移除 tokenfat Guard Hook' : '未检测到已安装的 Guard Hook'} (${res.settingsPath})`
          : `✓ ${res.removed ? 'Removed tokenfat Guard Hook' : 'No installed Guard Hook found'} (${res.settingsPath})`
      )
    );
    return;
  }

  if (args.guard && !args.cure) {
    const res = installClaudeGuardHook(homeDir, {
      ...DEFAULT_GUARD_CONFIG,
      strictCacheBlock: false,
    });
    if (res.skippedReason) {
      console.error(c.yellow(`⚠ ${res.skippedReason}`));
      process.exitCode = 1;
      return;
    }
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已安装非阻塞阶梯守卫 Hook（180K/240K/+60K 轻提醒，永不拦人）:\n  Script: ${res.hookPath}\n  Config: ${res.settingsPath}`
          : `✓ Installed non-blocking staircase Guard Hook (180K / 240K / +60K, zero prompt blocking):\n  Script: ${res.hookPath}\n  Config: ${res.settingsPath}`
      )
    );
    return;
  }

  if (args.restoreZombies) {
    const res = restoreAllArchivedZombies(homeDir);
    const skillSkipped = res.skills.failed.length;
    const mcpSkipped = res.mcps.skipped.length + res.mcps.failed.length;
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已还原 ${res.skills.restored.length} 个归档 Skill 与 ${res.mcps.restored.length} 个归档 MCP${skillSkipped + mcpSkipped > 0 ? `（跳过/保留 ${skillSkipped + mcpSkipped} 个）` : ''}`
          : `✓ Restored ${res.skills.restored.length} archived skill(s) and ${res.mcps.restored.length} archived MCP server(s)${skillSkipped + mcpSkipped > 0 ? ` (${skillSkipped + mcpSkipped} skipped/preserved)` : ''}`
      )
    );
    for (const sk of res.mcps.skipped) {
      console.log(c.yellow(`  ⚠ ${sk.name} (${sk.agent}): ${sk.reason}`));
    }
    for (const f of [...res.skills.failed, ...res.mcps.failed]) {
      console.log(c.yellow(`  ⚠ ${f}`));
    }
    return;
  }

  const startMs = Date.now();
  const options: ScanOptions = {
    agents: args.agents,
    days: args.days,
    projectPath: args.project,
    cwd: args.demo ? '/Users/dev/saas-billing' : process.cwd(),
    homeDir: args.demo ? '/Users/dev' : homeDir,
    demo: args.demo,
    lang: args.lang,
    redactPrompts: args.redact,
    probeMcp: args.probeMcp,
  };

  let sessions;
  let staticAudit;
  let scannedAgents = args.agents;
  let scanWarnings: string[] = [];

  if (args.demo) {
    const demo = buildDemoDataset();
    sessions = demo.sessions.filter((s) => args.agents.includes(s.agent));
    staticAudit = demo.staticAudit;
  } else {
    const bundle = await scanAllAgents(options);
    sessions = bundle.sessions;
    staticAudit = bundle.staticAudit;
    scannedAgents = bundle.scannedAgents;
    scanWarnings = bundle.warnings;
  }

  const durationMs = Math.max(1, Date.now() - startMs);
  const report = runForensicAudit(sessions, staticAudit, options, scannedAgents, durationMs, scanWarnings);

  // Standalone permanent baseline freeze (`--snapshot [label]`)
  if (args.snapshot) {
    const snap = buildBaselineSnapshot(report, {
      homeDir: args.demo ? undefined : homeDir,
      label: args.snapshotLabel || 'manual-snapshot',
    });
    if (!args.demo) {
      const existingManifest = readInstallManifest(homeDir);
      saveBaselineSnapshot(homeDir, snap, { setAsActive: !existingManifest.baselineId });
    }
    if (args.json) {
      console.log(JSON.stringify(snap, null, 2));
    } else {
      console.log(renderSnapshotConfirmation(snap, args.lang));
    }
    return;
  }

  // Record & compare diet progress on real runs
  const progress = recordHistoryAndCompare(homeDir, report);
  if (progress) {
    report.dietProgress = {
      previousFatPct: progress.previous.fatPct,
      fatPctDelta: progress.fatPctDelta,
      wasteUsdDelta: progress.wasteUsdDelta,
      daysSincePrevious: progress.daysSincePrevious,
    };
  }
  if (!args.demo) {
    report.liveSavings = readLiveActiveSavings(homeDir, args.days, {
      dominantModel: resolveDominantModelFromSessions(report.sessions) || undefined,
    });
  }

  if (args.json) {
    const { sessions: _sessions, ...summary } = report;
    const outputSummary = args.redact
      ? {
          ...summary,
          staticAudit: {
            ...summary.staticAudit,
            configuredMcpServers: summary.staticAudit.configuredMcpServers.map(
              ({ env: _env, rawEntry: _rawEntry, rawTomlBlock: _rawTomlBlock, ...safe }) => safe
            ),
          },
        }
      : summary;
    console.log(JSON.stringify(outputSummary, null, 2));
    return;
  }

  if (args.cure) {
    const cureOpts = {
      homeDir,
      apply: args.apply,
      strict: false,
      shellDiet: args.shellDiet,
      noShellRewrite: args.noShellRewrite,
      enableMcp: args.withMcp,
      pruneZombies: args.pruneZombies,
      pruneMcp: args.pruneMcp,
      lang: args.lang,
    };
    const summary = executeCure(report, cureOpts);
    console.log(renderCureReport(report, cureOpts, summary));
  } else if (args.pruneZombies || args.pruneMcp) {
    const includeSkills = args.pruneZombies;
    const zSkills = includeSkills ? report.zombieAssets.filter((z) => z.kind === 'skill') : [];
    const zMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');

    if (!args.apply) {
      const mcpSummary = zMcps
        .map((z) => {
          const tag =
            z.measurementSource === 'disk-cache' || z.measurementSource === 'stdio-probe'
              ? args.lang === 'zh'
                ? '[实测]'
                : '[measured]'
              : args.lang === 'zh'
                ? '[估算]'
                : '[est]';
          const tools = typeof z.toolCount === 'number' ? `${z.toolCount} tools, ` : '';
          return `${z.name}(${z.agent}: ${tools}${z.estimatedTokensPerSession}t ${tag})`;
        })
        .join(', ');

      if (includeSkills) {
        console.log(
          c.yellow(
            args.lang === 'zh'
              ? `发现 ${zMcps.length} 个僵尸 MCP：${mcpSummary || '无'}\n发现 ${zSkills.length} 个 0 触发僵尸 Skill：${zSkills.map((z) => z.name).join(', ') || '无'}\n安全预览模式未修改任何文件；确认可逆归档请加 --apply（随时可用 --restore-zombies 无损还原）。`
              : `Found ${zMcps.length} unused zombie MCP(s): ${mcpSummary || 'none'}\nFound ${zSkills.length} unused zombie skill(s): ${zSkills.map((z) => z.name).join(', ') || 'none'}\nDry-run only. Add --apply to archive safely (100% reversible with --restore-zombies).`
          )
        );
      } else {
        console.log(
          c.yellow(
            args.lang === 'zh'
              ? `发现 ${zMcps.length} 个僵尸 MCP：${mcpSummary || '无'}\n安全预览模式未修改任何文件；确认可逆归档请加 --apply（随时可用 --restore-zombies 无损还原）。`
              : `Found ${zMcps.length} unused zombie MCP(s): ${mcpSummary || 'none'}\nDry-run only. Add --apply to archive safely (100% reversible with --restore-zombies).`
          )
        );
      }
    } else if (includeSkills) {
      const res = archiveZombies(homeDir, report.zombieAssets, report.staticAudit.configuredMcpServers, {
        skills: true,
        mcps: true,
      });
      console.log(
        c.brightGreen(
          args.lang === 'zh'
            ? `✓ 已安全归档 ${res.mcps.archived.length} 个僵尸 MCP（~/.tokenfat/archived-mcps.json）与 ${res.skills.archived.length} 个僵尸 Skill（~/.tokenfat/archived-skills/），随时可用 --restore-zombies 无损还原`
            : `✓ Safely archived ${res.mcps.archived.length} zombie MCP(s) (~/.tokenfat/archived-mcps.json) and ${res.skills.archived.length} zombie skill(s) (~/.tokenfat/archived-skills/); restore anytime with --restore-zombies`
        )
      );
      for (const sk of res.mcps.skipped) {
        console.log(c.yellow(`  ⚠ ${sk.name} (${sk.agent}): ${sk.reason}`));
      }
    } else {
      const res = archiveZombieMcps(homeDir, report.zombieAssets, report.staticAudit.configuredMcpServers);
      console.log(
        c.brightGreen(
          args.lang === 'zh'
            ? `✓ 已安全归档 ${res.archived.length} 个僵尸 MCP 至 ~/.tokenfat/archived-mcps.json（随时可用 --restore-zombies 无损还原）`
            : `✓ Safely archived ${res.archived.length} zombie MCP(s) to ~/.tokenfat/archived-mcps.json (restore anytime with --restore-zombies)`
        )
      );
      for (const sk of res.skipped) {
        console.log(c.yellow(`  ⚠ ${sk.name} (${sk.agent}): ${sk.reason}`));
      }
    }
  } else if (args.fix) {
    const applied = args.apply ? applyDietPrescription(report.prescription) : undefined;
    console.log(renderFixPlan(report, args.lang, applied));
  } else {
    console.log(renderTerminalReport(report, args.lang));
  }

  if (args.card) {
    const outPath = path.resolve(process.cwd(), args.card);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const exported = await exportNutritionCard(report, args.lang, outPath);
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已生成营养成分表分享卡片 (${exported.format.toUpperCase()}): ${exported.path}`
          : `✓ Exported Token Nutrition Facts card (${exported.format.toUpperCase()}): ${exported.path}`
      )
    );
  }

  if (args.html) {
    const outPath = path.resolve(process.cwd(), args.html);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, renderHtmlReport(report, args.lang), 'utf8');
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已生成离线交互式报告 (HTML): ${outPath}`
          : `✓ Exported offline interactive report (HTML): ${outPath}`
      )
    );
  }
}

main().catch((err) => {
  console.error(c.brightRed(`tokenfat error: ${err instanceof Error ? err.message : String(err)}`));
  process.exitCode = 1;
});
