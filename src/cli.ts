#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, Lang, ScanOptions } from './types.js';
import { VERSION } from './version.js';
import { getHomeDir } from './utils/paths.js';
import { scanAllAgents } from './parsers/index.js';
import { runForensicAudit } from './auditors/index.js';
import { buildDemoDataset } from './demo/fixture.js';
import { renderFixPlan, renderTerminalReport } from './renderers/terminal.js';
import { exportNutritionCard } from './renderers/card-svg.js';
import { renderHtmlReport } from './renderers/report-html.js';
import { applyDietPrescription } from './prescriptions/diet-plan.js';
import {
  DEFAULT_GUARD_CONFIG,
  installClaudeGuardHook,
  uninstallClaudeGuardHook,
} from './cure/guard-hook.js';
import { archiveZombieSkills, restoreArchivedSkills } from './cure/zombie-archive.js';
import {
  executeCure,
  executeUncure,
  getInstallStatus,
  renderCureReport,
  renderInstallStatus,
} from './cure/index.js';
import { readLiveActiveSavings, recordHistoryAndCompare } from './history.js';
import { startMcpStdioServer } from './mcp/server.js';
import { c } from './utils/format.js';

const ALL_AGENTS: AgentId[] = ['claude', 'antigravity', 'gemini', 'codex', 'opencode', 'cursor'];

interface ParsedCliArgs {
  agents: AgentId[];
  days: number;
  project?: string;
  lang: Lang;
  demo: boolean;
  card?: string;
  html?: string;
  fix: boolean;
  cure: boolean;
  uncure: boolean;
  status: boolean;
  guard: boolean;
  unguard: boolean;
  strict: boolean;
  noShellRewrite: boolean;
  pruneZombies: boolean;
  restoreZombies: boolean;
  mcp: boolean;
  apply: boolean;
  json: boolean;
  redact: boolean;
  help: boolean;
  version: boolean;
  argErrors: string[];
}

function printHelp(): void {
  console.log(`
${c.bold(c.brightCyan('⚡ tokenfat'))} ${c.dim(`v${VERSION}`)} — Diagnose AND Cure AI Coding Context Bloat
100% Local · Zero Network · Zero LLM Cost
Supports: Claude Code, Antigravity, Codex, Claude Desktop, Gemini CLI, OpenCode, Cursor (Lite)

${c.bold('USAGE')}
  npx tokenfat [options]

${c.bold('DIAGNOSE OPTIONS')}
  --demo                  Run with realistic multi-agent demo dataset
  --agent <list>          Agents: all | claude,antigravity,gemini,codex,opencode,cursor (default: all)
  --days <n>              Lookback window in days, 1–365 (default: 30)
  --project <name>        Filter sessions matching project path substring
  --lang <en|zh>          Output language: en (default) or zh (Chinese)
  --zh                    Shortcut for --lang zh
  --card [file]           Export Apple Health "Token Nutrition Facts" PNG/SVG card (default: tokenfat-card.png)
  --html [file]           Export offline single-file interactive HTML report (default: tokenfat-report.html)
  --json                  Output raw AuditReport JSON
  --redact                Mask prompt snippets for extra-safe public screenshots
  --status, --doctor      Check detected clients, active hooks/MCPs, SQLite engine & live savings
  --mcp                   Run as a zero-dependency Stdio MCP Server (Claude Desktop / Antigravity / Codex)

${c.bold('ACTIVE CURE OPTIONS (TREATMENT)')}
  --cure                  Preview full active treatment (Guard + PreToolUse Auto-Diet + /handoff + Hygiene + MCP)
  --cure --apply          Install active treatment for detected clients only (100% reversible via --uncure)
  --strict                With --cure/--guard: block accidental short prompts on expired >150K caches
  --no-shell-rewrite      With --cure --apply: install Read file-shield only (leave Bash commands untouched)
  --guard                 Install only the <5ms Elephant Session & Cache-Miss Claude Code Hook
  --unguard               Remove the tokenfat Claude Code Guard Hook
  --prune-zombies         Archive 0-call zombie skills safely to ~/.tokenfat/archived-skills/
  --restore-zombies       Restore all archived zombie skills back to original folders
  --uncure                Cleanly roll back all hooks, /handoff, MCP entries, hygiene & workspace patches
  --fix [--apply]         Preview or apply workspace deny/ignore prescriptions only

  -v, --version           Print version
  -h, --help              Show this help message

${c.bold('EXAMPLES')}
  npx tokenfat
  npx tokenfat --zh --card my-fat-card.png --redact
  npx tokenfat --cure --apply --strict
  npx tokenfat --status
  npx tokenfat --uncure
`);
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const res: ParsedCliArgs = {
    agents: [...ALL_AGENTS],
    days: 30,
    lang: 'en',
    demo: false,
    fix: false,
    cure: false,
    uncure: false,
    status: false,
    guard: false,
    unguard: false,
    strict: false,
    noShellRewrite: false,
    pruneZombies: false,
    restoreZombies: false,
    mcp: false,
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

    if (arg === '-h' || arg === '--help') {
      res.help = true;
    } else if (arg === '-v' || arg === '--version') {
      res.version = true;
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
    } else if (arg === '--guard') {
      res.guard = true;
    } else if (arg === '--unguard') {
      res.unguard = true;
    } else if (arg === '--strict') {
      res.strict = true;
    } else if (arg === '--no-shell-rewrite') {
      res.noShellRewrite = true;
    } else if (arg === '--prune-zombies') {
      res.pruneZombies = true;
    } else if (arg === '--restore-zombies') {
      res.restoreZombies = true;
    } else if (arg === '--mcp') {
      res.mcp = true;
    } else if (arg === '--apply') {
      res.apply = true;
    } else if (arg === '--json') {
      res.json = true;
    } else if (arg === '--redact') {
      res.redact = true;
    } else if (arg === '--zh') {
      res.lang = 'zh';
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
        res.argErrors.push('Missing value for --days (expected a positive number 1–365)');
      } else {
        const parsed = Number(next);
        if (Number.isFinite(parsed) && parsed > 0) {
          res.days = Math.min(365, Math.round(parsed));
        } else {
          res.argErrors.push(`Invalid --days value "${next}" (expected a positive number 1–365)`);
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const homeDir = getHomeDir();

  if (args.version) {
    console.log(VERSION);
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }
  if (args.argErrors.length > 0) {
    for (const msg of args.argErrors) {
      console.error(c.brightRed(`tokenfat: ${msg}`));
    }
    process.exitCode = 1;
    return;
  }

  if (args.mcp) {
    startMcpStdioServer();
    return;
  }

  if (args.status) {
    const snapshot = await getInstallStatus(homeDir);
    if (args.json) {
      console.log(JSON.stringify(snapshot, null, 2));
    } else {
      console.log(renderInstallStatus(snapshot, args.lang));
    }
    return;
  }

  // Immediate standalone lifecycle commands (no scan needed)
  if (args.uncure) {
    const res = executeUncure(homeDir);
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已无损卸载 tokenfat 全部治疗组件（Guard Hook: ${res.guardRemoved ? '已移除' : '无'}, /handoff: ${res.handoffRemoved.length}, Hygiene 规则: ${res.hygieneRemoved.length}, 工作区还原: ${res.workspaceReverted.length}, 客户端集成: ${res.clientIntegrationsRemoved.length}, 还原 Skill: ${res.skillsRestored.length}）`
          : `✓ Cleanly uninstalled tokenfat cure components (guard=${res.guardRemoved}, handoff=${res.handoffRemoved.length}, hygiene=${res.hygieneRemoved.length}, workspaceReverted=${res.workspaceReverted.length}, clients=${res.clientIntegrationsRemoved.length}, restoredSkills=${res.skillsRestored.length})`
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
      strictCacheBlock: args.strict,
    });
    if (res.skippedReason) {
      console.error(c.yellow(`⚠ ${res.skippedReason}`));
      process.exitCode = 1;
      return;
    }
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已安装防大象会话守卫 Hook${args.strict ? '（STRICT 严格防缓存重建模式）' : ''}:\n  Script: ${res.hookPath}\n  Config: ${res.settingsPath}`
          : `✓ Installed Elephant Session & Cache-Miss Guard Hook${args.strict ? ' (STRICT mode)' : ''}:\n  Script: ${res.hookPath}\n  Config: ${res.settingsPath}`
      )
    );
    return;
  }

  if (args.restoreZombies) {
    const res = restoreArchivedSkills(homeDir);
    console.log(
      c.brightGreen(
        args.lang === 'zh'
          ? `✓ 已还原 ${res.restored.length} 个归档 Skill${res.failed.length ? `（跳过 ${res.failed.length} 个）` : ''}`
          : `✓ Restored ${res.restored.length} archived skill(s)${res.failed.length ? ` (${res.failed.length} skipped)` : ''}`
      )
    );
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
    report.liveSavings = readLiveActiveSavings(homeDir, args.days);
  }

  if (args.json) {
    const { sessions: _sessions, ...summary } = report;
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (args.cure) {
    const cureOpts = {
      homeDir,
      apply: args.apply,
      strict: args.strict,
      pruneZombies: args.pruneZombies,
      noShellRewrite: args.noShellRewrite,
      lang: args.lang,
    };
    const summary = executeCure(report, cureOpts);
    console.log(renderCureReport(report, cureOpts, summary));
  } else if (args.pruneZombies) {
    if (!args.apply) {
      const zSkills = report.zombieAssets.filter((z) => z.kind === 'skill');
      console.log(
        c.yellow(
          args.lang === 'zh'
            ? `发现 ${zSkills.length} 个 0 触发僵尸 Skill：${zSkills.map((z) => z.name).join(', ') || '无'}\n安全预览模式未移动文件；确认隔离请加 --apply（随时可用 --restore-zombies 还原）。`
            : `Found ${zSkills.length} unused zombie skill(s): ${zSkills.map((z) => z.name).join(', ') || 'none'}\nDry-run only. Add --apply to archive safely (reversible with --restore-zombies).`
        )
      );
    } else {
      const res = archiveZombieSkills(homeDir, report.zombieAssets);
      console.log(
        c.brightGreen(
          args.lang === 'zh'
            ? `✓ 已安全归档 ${res.archived.length} 个僵尸 Skill 至 ~/.tokenfat/archived-skills/（随时可用 --restore-zombies 还原）`
            : `✓ Safely archived ${res.archived.length} zombie skill(s) to ~/.tokenfat/archived-skills/ (restore anytime with --restore-zombies)`
        )
      );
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
