import fs from 'node:fs';
import path from 'node:path';
import type { AuditReport, Lang } from '../types.js';
import { t } from '../i18n.js';
import { c, formatTokens, formatUsd } from '../utils/format.js';
import {
  getAntigravityConfigDir,
  getClaudeDesktopConfigPath,
  safeReadJsonObject,
} from '../utils/paths.js';
import { getSqliteEngineStatus, type SqliteEngineKind } from '../utils/sqlite.js';
import { readLiveActiveSavings } from '../history.js';
import {
  applyDietPrescription,
  revertWorkspacePatches,
  type WorkspacePatchRecord,
} from '../prescriptions/diet-plan.js';
import {
  DEFAULT_GUARD_CONFIG,
  evaluateGuardTranscript,
  installClaudeGuardHook,
  uninstallClaudeGuardHook,
  type GuardConfig,
} from './guard-hook.js';
import { installHandoffCommands, uninstallHandoffCommands } from './handoff-cmd.js';
import { installGlobalHygieneRules, uninstallGlobalHygieneRules } from './hygiene-rules.js';
import { archiveZombieSkills, restoreArchivedSkills } from './zombie-archive.js';
import {
  detectInstalledClients,
  installCrossClientIntegrations,
  uninstallCrossClientIntegrations,
  type ClientInstallResult,
  type DetectedClients,
} from './clients.js';
import { installToolDietHooks, uninstallToolDietHooks } from './tool-diet-hook.js';

export interface CureOptions {
  homeDir: string;
  apply: boolean;
  strict: boolean;
  pruneZombies: boolean;
  noShellRewrite?: boolean;
  lang: Lang;
  warnTokens?: number;
  critTokens?: number;
}

export interface CureExecutionSummary {
  applied: boolean;
  guardInstalled?: { hookPath: string; settingsPath: string; updated: boolean; skippedReason?: string };
  toolDietInstalled?: {
    trimExecPath: string;
    claudeToolHookPath: string;
    agyToolHookPath: string;
    claudeSettingsUpdated: boolean;
    skippedReason?: string;
  };
  handoffCommands: string[];
  hygieneFiles: string[];
  workspacePatches: string[];
  archivedSkills: string[];
  warnings: string[];
  clientIntegrations?: ClientInstallResult;
}

interface InstallManifest {
  updatedAt: string;
  workspacePatches: WorkspacePatchRecord[];
  createdHygieneFiles: string[];
}

function getInstallManifestPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'install-manifest.json');
}

function readInstallManifest(homeDir: string): InstallManifest {
  const p = getInstallManifestPath(homeDir);
  const parsed = safeReadJsonObject(p);
  if (!parsed.ok || !parsed.exists) {
    return { updatedAt: '', workspacePatches: [], createdHygieneFiles: [] };
  }
  return {
    updatedAt: String(parsed.data.updatedAt ?? ''),
    workspacePatches: Array.isArray(parsed.data.workspacePatches)
      ? (parsed.data.workspacePatches as WorkspacePatchRecord[])
      : [],
    createdHygieneFiles: Array.isArray(parsed.data.createdHygieneFiles)
      ? (parsed.data.createdHygieneFiles as string[])
      : [],
  };
}

function writeInstallManifest(homeDir: string, manifest: InstallManifest): void {
  const p = getInstallManifestPath(homeDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

function mergeWorkspacePatchRecords(
  prev: WorkspacePatchRecord[],
  next: WorkspacePatchRecord[]
): WorkspacePatchRecord[] {
  const byKey = new Map<string, WorkspacePatchRecord>();
  for (const r of prev) byKey.set(`${r.kind}:${r.path}`, { ...r, addedEntries: [...r.addedEntries] });
  for (const r of next) {
    const k = `${r.kind}:${r.path}`;
    const existing = byKey.get(k);
    if (existing) {
      existing.addedEntries = [...new Set([...existing.addedEntries, ...r.addedEntries])];
    } else {
      byKey.set(k, { ...r, addedEntries: [...r.addedEntries] });
    }
  }
  return [...byKey.values()];
}

export function executeCure(report: AuditReport, opts: CureOptions): CureExecutionSummary {
  if (!opts.apply) {
    return {
      applied: false,
      handoffCommands: [],
      hygieneFiles: [],
      workspacePatches: [],
      archivedSkills: [],
      warnings: [],
    };
  }

  // Snapshot which clients exist BEFORE installing anything so we never pollute uninstalled tools!
  const detected = detectInstalledClients(opts.homeDir);
  const enableShellRewrite = !opts.noShellRewrite;
  const warnings: string[] = [];

  const guardConfig: GuardConfig = {
    ...DEFAULT_GUARD_CONFIG,
    warnTokens: opts.warnTokens ?? DEFAULT_GUARD_CONFIG.warnTokens,
    critTokens: opts.critTokens ?? DEFAULT_GUARD_CONFIG.critTokens,
    strictCacheBlock: opts.strict,
  };

  const guardInstalled = installClaudeGuardHook(opts.homeDir, guardConfig, {
    onlyIfClaudeExists: true,
  });
  if (guardInstalled.skippedReason && detected.claudeCode) {
    warnings.push(guardInstalled.skippedReason);
  }

  const toolDietInstalled =
    detected.claudeCode || detected.antigravity
      ? installToolDietHooks(opts.homeDir, { enableShellRewrite, onlyIfClaudeExists: true })
      : undefined;
  if (toolDietInstalled?.skippedReason) {
    warnings.push(toolDietInstalled.skippedReason);
  }

  const handoffCommands = installHandoffCommands(opts.homeDir, {
    claude: detected.claudeCode,
    gemini: detected.geminiCli,
  });

  const hygieneRes = installGlobalHygieneRules(opts.homeDir, {
    claude: detected.claudeCode,
    gemini: detected.geminiCli,
  });

  const patchRes = applyDietPrescription(report.prescription);

  const clientIntegrations = installCrossClientIntegrations(opts.homeDir, guardConfig, {
    lang: opts.lang,
    detected,
    enableShellRewrite,
  });
  warnings.push(...clientIntegrations.skippedWarnings);

  // Persist manifest so `--uncure` reverts 100% of workspace patches and created files cleanly!
  const prevManifest = readInstallManifest(opts.homeDir);
  const nextManifest: InstallManifest = {
    updatedAt: new Date().toISOString(),
    workspacePatches: mergeWorkspacePatchRecords(prevManifest.workspacePatches, patchRes.patchRecords),
    createdHygieneFiles: [
      ...new Set([
        ...prevManifest.createdHygieneFiles,
        ...hygieneRes.created,
        ...clientIntegrations.createdHygieneFiles,
      ]),
    ],
  };
  writeInstallManifest(opts.homeDir, nextManifest);

  let archivedSkills: string[] = [];
  if (opts.pruneZombies) {
    const zRes = archiveZombieSkills(opts.homeDir, report.zombieAssets);
    archivedSkills = zRes.archived.map((e) => `${e.name} (${e.agent})`);
  }

  return {
    applied: true,
    guardInstalled: guardInstalled.updated ? guardInstalled : undefined,
    toolDietInstalled,
    handoffCommands,
    hygieneFiles: hygieneRes.modified,
    workspacePatches: patchRes.writtenFiles,
    archivedSkills,
    warnings,
    clientIntegrations,
  };
}

export function renderCureReport(
  report: AuditReport,
  opts: CureOptions,
  summary: CureExecutionSummary
): string {
  const { lang } = opts;
  const out: string[] = [];
  const line = c.dim('─'.repeat(74));
  const zombieSkills = report.zombieAssets.filter((z) => z.kind === 'skill');

  out.push('');
  out.push(
    `${c.bold(c.brightGreen('💊 tokenfat --cure'))}  ${c.dim('•')}  ${t(
      lang,
      'Active Context Diet & Anti-Bloat Treatment Suite',
      '主动治疗套件（防大象会话 + 无痛换场 + 防复利纪律）'
    )}`
  );
  out.push(
    `  ${t(lang, 'Estimated monthly savings:', '预计每月可省:')} ${c.brightGreen(
      c.bold(formatUsd(report.prescription.estimatedMonthlySavingsUsd) + '/mo')
    )}   ${c.dim(`(${formatUsd(report.prescription.beforeMonthlyUsd)} → ${formatUsd(report.prescription.afterMonthlyUsd)}/mo)`)}`
  );
  out.push(line);

  // Pillar 1: Real-time Elephant & Cache-Miss Guard Hook
  out.push(
    `  ${c.bgGreen(' 1. GUARD ')} ${c.bold(
      t(
        lang,
        'Real-Time Elephant Session & Cache-Miss Hook (<5ms, zero proxy)',
        '实时防“大象会话”与 Cache Miss 守卫 Hook（<5ms，无需挂代理）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        `Installs guard hooks for detected Claude Code & Antigravity setups. Warns at 150K & 220K tokens${opts.strict ? ' + STRICT mode blocks accidental short prompts on expired caches!' : ' (add --strict to block accidental short prompts on expired caches).'}` ,
        `为检测到的 Claude Code / Antigravity 装入轻量本地守卫：上下文超 150K / 220K 自动提醒换场${opts.strict ? ' + 已开启 STRICT 严格拦截（防止离开超时回来打“继续”白烧几美金）！' : '（加 --strict 可在缓存过期时直接拦截误发短消息）。'}`
      )
    )}`
  );
  out.push('');

  // Pillar 2: Live PreToolUse Auto-Diet (Shell Log Trimmer + Giant File Cap)
  out.push(
    `  ${c.bgGreen(' 2. AUTO-DIET ')} ${c.bold(
      t(
        lang,
        'Live PreToolUse Output Trimmer & Huge-File Shield (Claude Code + Antigravity)',
        '对话中全自动「日志瘦身 + 大文件防爆」PreToolUse 钩子（Claude Code + Antigravity）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        opts.noShellRewrite
          ? 'File-shield only (--no-shell-rewrite): blocks lockfiles & caps unread >250KB text files to 200 lines (leaves Bash permissions.allow untouched).'
          : 'Auto-trims giant test/build/log outputs (>80 lines, preserves exact exit codes, skips git diff & follow logs, saves raw logs to /tmp/tokenfat-logs/). Caps unread >250KB text files to 200 lines & blocks lockfiles. Pass --no-shell-rewrite to keep Bash commands untouched.',
        opts.noShellRewrite
          ? '已开启仅文件防护（--no-shell-rewrite）：仅拦锁文件与超大文件，不改写任何 Bash 命令（不影响现有权限白名单）。'
          : '测试/构建日志超 80 行自动浓缩（保留报错与退出码，跳过 git diff 与流式 logs -f，完整日志存 /tmp/tokenfat-logs/）；拦死锁文件、>250KB 非媒体文本文件自动先读前 200 行。加 --no-shell-rewrite 可仅开文件防护不改写命令。'
      )
    )}`
  );
  out.push('');

  // Pillar 3: Painless /handoff command
  out.push(
    `  ${c.bgGreen(' 3. HANDOFF ')} ${c.bold(
      t(
        lang,
        'Painless `/handoff` Command & Skill (detected clients only)',
        '一键“无痛换场” `/handoff`（仅安装至本机已检测客户端）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Run /handoff -> writes 35-line .tokenfat-handoff.md -> /clear -> resume at 2K tokens instead of 220K!',
        '遇到提醒只需敲 `/handoff`，自动把进度浓缩成 35 行交接文档 `.tokenfat-handoff.md`，`/clear` 开新场从 220K 秒降回 2K 且完全不丢记忆！'
      )
    )}`
  );
  out.push('');

  // Pillar 4: Context Hygiene Discipline
  out.push(
    `  ${c.bgGreen(' 4. HYGIENE ')} ${c.bold(
      t(
        lang,
        'Idempotent Context Hygiene Rules (CLAUDE.md / GEMINI.md / AGENTS.md)',
        '防复利纪律自动植入（CLAUDE.md / GEMINI.md / AGENTS.md，可无损卸载）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Injects a 4-bullet managed block teaching agents to pipe noisy logs (`| tail -n 60`), isolate heavy exploration, and skip lockfiles.',
        '植入 4 条硬纪律：长日志必须截断、刷网页/读大文件必须派子代理隔离、禁止直接吞锁文件和构建产物。'
      )
    )}`
  );
  out.push('');

  // Pillar 5: Workspace hard blocks
  out.push(
    `  ${c.bgGreen(' 5. BLOCK ')} ${c.bold(
      t(
        lang,
        'Safe Workspace Boundaries (lockfiles, dist/, build/, *.log ONLY)',
        '工作区安全边界（仅拦截锁文件、dist/build 与 *.log，绝不碰源码/package.json）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Recorded in ~/.tokenfat/install-manifest.json so `npx tokenfat --uncure` reverts every workspace edit cleanly.',
        '所有改动均登记在 ~/.tokenfat/install-manifest.json，`npx tokenfat --uncure` 可 100% 干净撤回。'
      )
    )}`
  );
  out.push('');

  // Pillar 6: Universal Cross-Client Chat Integration
  out.push(
    `  ${c.bgGreen(' 6. CLIENTS ')} ${c.bold(
      t(
        lang,
        'Native Chat Integration: Antigravity + Codex + Claude Desktop (MCP + Skills + 0-Token Guard)',
        '全客户端原生集成：Antigravity + Codex + Claude 桌面端（MCP + Skill + 零 Token 守卫）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Registers tokenfat MCP server, skills & Antigravity zero-token PreInvocation guard ONLY for clients detected on your machine.',
        '仅针对本机已安装的客户端自动接入 MCP Server、Skill 与 Antigravity 零 Token 守卫，绝不污染未安装的工具目录。'
      )
    )}`
  );
  out.push('');

  if (zombieSkills.length > 0) {
    out.push(
      `  ${c.bgYellow(' 7. PRUNE ')} ${c.bold(
        t(
          lang,
          `Reversible Zombie Skill Archiving (${zombieSkills.length} unused skills found)`,
          `僵尸 Skill 安全隔离归档（发现 ${zombieSkills.length} 个 0 触发 Skill，100% 可恢复）`
        )
      )}`
    );
    out.push(
      `       ${c.dim(
        t(
          lang,
          'Pass `--prune-zombies` to move unused skills to ~/.tokenfat/archived-skills/ (restore anytime with `--restore-zombies`).',
          '加上 `--prune-zombies` 可将长期未用 Skill 移入 ~/.tokenfat/archived-skills/（随时可用 `--restore-zombies` 无损还原）。'
        )
      )}`
    );
    out.push('');
  }

  out.push(line);
  if (summary.applied) {
    out.push(c.brightGreen(c.bold(`  ✓ ${t(lang, 'Treatment installed successfully!', '主动治疗套件已全部安装生效！')}`)));
    if (summary.guardInstalled) {
      out.push(`    • Claude Guard: ${c.cyan(summary.guardInstalled.settingsPath)}`);
    }
    if (summary.toolDietInstalled) {
      out.push(`    • Auto-Diet:    ${c.cyan(summary.toolDietInstalled.trimExecPath)} (+ PreToolUse hooks)`);
    }
    if (summary.clientIntegrations) {
      const ci = summary.clientIntegrations;
      if (ci.antigravity.length) out.push(`    • Antigravity:  ${c.cyan(ci.antigravity.join(', '))}`);
      if (ci.codex.length) out.push(`    • Codex:        ${c.cyan(ci.codex.join(', '))}`);
      if (ci.claudeDesktop.length) out.push(`    • Claude App:   ${c.cyan(ci.claudeDesktop.join(', '))}`);
      if (ci.claudeCode.length) out.push(`    • Claude Skill: ${c.cyan(ci.claudeCode.join(', '))}`);
      if (ci.geminiCli.length) out.push(`    • Gemini Skill: ${c.cyan(ci.geminiCli.join(', '))}`);
    }
    for (const p of summary.handoffCommands) {
      out.push(`    • /handoff:     ${c.cyan(p)}`);
    }
    for (const p of summary.hygieneFiles) {
      out.push(`    • Hygiene MD:   ${c.cyan(p)}`);
    }
    for (const p of summary.workspacePatches) {
      out.push(`    • Deny/Ignore:  ${c.cyan(p)}`);
    }
    if (summary.archivedSkills.length > 0) {
      out.push(`    • Archived:     ${c.yellow(summary.archivedSkills.join(', '))}`);
    }
    for (const w of summary.warnings) {
      out.push(`    ${c.yellow('⚠')} ${c.yellow(w)}`);
    }
    out.push('');
    out.push(
      c.dim(
        `  ${t(lang, 'Check health anytime:', '随时检查安装状态：')} ${c.cyan('npx tokenfat --status')}   ${t(lang, 'Roll back 100%:', '随时 100% 还原：')} ${c.cyan('npx tokenfat --uncure')}`
      )
    );
  } else {
    out.push(
      `  ${c.dim(t(lang, 'Dry-run preview (0 files modified). To install the full active cure now:', '当前为安全预览模式（未改动任何文件）。一键安装整套治疗方案请运行：'))}`
    );
    out.push(`  ${c.cyan('npx tokenfat --cure --apply')}${opts.lang === 'zh' ? c.dim(' --zh') : ''}`);
    out.push(
      c.dim(
        `  ${t(lang, 'Want strict cache-miss protection? Add --strict (or --no-shell-rewrite to keep Bash commands untouched):', '需要严格拦截超时短消息可加 --strict（不想改写 Bash 命令可加 --no-shell-rewrite）：')}`
      )
    );
    out.push(`  ${c.cyan('npx tokenfat --cure --apply --strict')}`);
  }
  out.push('');
  return out.join('\n');
}

export function executeUncure(homeDir: string): {
  guardRemoved: boolean;
  handoffRemoved: string[];
  hygieneRemoved: string[];
  workspaceReverted: string[];
  skillsRestored: string[];
  clientIntegrationsRemoved: string[];
} {
  const manifest = readInstallManifest(homeDir);
  const createdHygieneSet = new Set(manifest.createdHygieneFiles);

  const g = uninstallClaudeGuardHook(homeDir);
  const td = uninstallToolDietHooks(homeDir);
  const h = uninstallHandoffCommands(homeDir);
  const hy = uninstallGlobalHygieneRules(homeDir, createdHygieneSet);
  const ws = revertWorkspacePatches(manifest.workspacePatches);
  const r = restoreArchivedSkills(homeDir);
  const ci = uninstallCrossClientIntegrations(homeDir, createdHygieneSet);

  const manifestPath = getInstallManifestPath(homeDir);
  if (fs.existsSync(manifestPath)) {
    try {
      fs.unlinkSync(manifestPath);
    } catch {
      // ignore
    }
  }

  return {
    guardRemoved: g.removed || td.length > 0,
    handoffRemoved: h,
    hygieneRemoved: hy,
    workspaceReverted: ws,
    skillsRestored: r.restored.map((e) => e.name),
    clientIntegrationsRemoved: [...ci.removed, ...td],
  };
}

export interface InstallStatusSnapshot {
  nodeVersion: string;
  sqliteEngine: SqliteEngineKind;
  detectedClients: DetectedClients;
  activeComponents: {
    claudeGuardHook: boolean;
    claudeToolDietHook: boolean;
    antigravityHooks: boolean;
    antigravityMcp: boolean;
    codexMcp: boolean;
    claudeDesktopMcp: boolean;
    handoffCount: number;
    workspacePatchesTracked: number;
  };
  liveSavings?: {
    eventsCount: number;
    rawTokensSaved: number;
    compoundedTokensSaved: number;
    estimatedUsdSaved: number;
  };
}

export async function getInstallStatus(homeDir: string): Promise<InstallStatusSnapshot> {
  const detectedClients = detectInstalledClients(homeDir);
  const sqliteEngine = await getSqliteEngineStatus();

  const claudeSettings = safeReadJsonObject(path.join(homeDir, '.claude', 'settings.json'));
  const ccHooksStr = claudeSettings.ok ? JSON.stringify(claudeSettings.data.hooks ?? {}) : '';

  const agyCfg = getAntigravityConfigDir(homeDir);
  const agyHooks = safeReadJsonObject(path.join(agyCfg, 'hooks.json'));
  const agyMcp = safeReadJsonObject(path.join(agyCfg, 'mcp_config.json'));
  const claudeDesk = safeReadJsonObject(getClaudeDesktopConfigPath(homeDir));

  const codexTomlPath = path.join(homeDir, '.codex', 'config.toml');
  const codexHasMcp =
    fs.existsSync(codexTomlPath) &&
    /^\s*\[mcp_servers\.tokenfat\]/m.test(fs.readFileSync(codexTomlPath, 'utf8'));

  const handoffFiles = [
    path.join(homeDir, '.claude', 'commands', 'handoff.md'),
    path.join(homeDir, '.gemini', 'commands', 'handoff.toml'),
    path.join(agyCfg, 'skills', 'handoff', 'SKILL.md'),
    path.join(homeDir, '.codex', 'prompts', 'handoff.md'),
  ].filter((p) => fs.existsSync(p));

  const manifest = readInstallManifest(homeDir);

  return {
    nodeVersion: process.version,
    sqliteEngine,
    detectedClients,
    activeComponents: {
      claudeGuardHook: ccHooksStr.includes('guard-hook.mjs'),
      claudeToolDietHook: ccHooksStr.includes('claude-tool-diet.mjs'),
      antigravityHooks: agyHooks.ok && 'tokenfat-guard' in agyHooks.data,
      antigravityMcp:
        agyMcp.ok &&
        typeof agyMcp.data.mcpServers === 'object' &&
        agyMcp.data.mcpServers !== null &&
        'tokenfat' in (agyMcp.data.mcpServers as Record<string, unknown>),
      codexMcp: codexHasMcp,
      claudeDesktopMcp:
        claudeDesk.ok &&
        typeof claudeDesk.data.mcpServers === 'object' &&
        claudeDesk.data.mcpServers !== null &&
        'tokenfat' in (claudeDesk.data.mcpServers as Record<string, unknown>),
      handoffCount: handoffFiles.length,
      workspacePatchesTracked: manifest.workspacePatches.length,
    },
    liveSavings: readLiveActiveSavings(homeDir, 30),
  };
}

export function renderInstallStatus(status: InstallStatusSnapshot, lang: Lang): string {
  const out: string[] = [];
  const line = c.dim('─'.repeat(70));
  const ok = (v: boolean) => (v ? c.brightGreen('● active') : c.dim('○ off'));
  const det = (v: boolean) => (v ? c.cyan('detected') : c.dim('not installed'));

  out.push('');
  out.push(
    `${c.bold(c.brightCyan('🩺 tokenfat --status'))}  ${c.dim('•')}  ${t(
      lang,
      'Local Environment & Active Cure Doctor',
      '本地环境与主动治疗健康体检'
    )}`
  );
  out.push(line);
  out.push(
    `  ${c.bold('Runtime:')}  Node ${c.cyan(status.nodeVersion)}  ·  SQLite engine: ${
      status.sqliteEngine === 'unavailable'
        ? c.yellow('unavailable (upgrade to Node >=22.5 or install sqlite3 CLI for OpenCode/Cursor)')
        : c.brightGreen(status.sqliteEngine)
    }`
  );
  out.push('');
  out.push(c.bold(t(lang, '  Detected AI Clients:', '  已检测到的 AI 客户端：')));
  out.push(`    Claude Code:    ${det(status.detectedClients.claudeCode)}   |   Antigravity:   ${det(status.detectedClients.antigravity)}`);
  out.push(`    Codex:          ${det(status.detectedClients.codex)}   |   Gemini CLI:    ${det(status.detectedClients.geminiCli)}`);
  out.push(`    Claude Desktop: ${det(status.detectedClients.claudeDesktop)}   |   OpenCode:      ${det(status.detectedClients.opencode)}`);
  out.push(`    Cursor:         ${det(status.detectedClients.cursor)}`);
  out.push('');
  out.push(c.bold(t(lang, '  Active Cure Components:', '  已激活的主动治疗组件：')));
  out.push(`    Claude Guard Hook:      ${ok(status.activeComponents.claudeGuardHook)}`);
  out.push(`    Claude PreToolUse Diet: ${ok(status.activeComponents.claudeToolDietHook)}`);
  out.push(`    Antigravity Hooks:      ${ok(status.activeComponents.antigravityHooks)}`);
  out.push(`    MCP Server Registered:  Antigravity ${ok(status.activeComponents.antigravityMcp)}  ·  Codex ${ok(status.activeComponents.codexMcp)}  ·  Claude App ${ok(status.activeComponents.claudeDesktopMcp)}`);
  out.push(`    /handoff Installed:     ${status.activeComponents.handoffCount} client(s)   ·   Tracked workspace patches: ${status.activeComponents.workspacePatchesTracked}`);
  if (status.liveSavings && status.liveSavings.eventsCount > 0) {
    out.push('');
    out.push(
      `  ${c.brightGreen(c.bold('🛡️ ' + t(lang, '30d Live Active-Cure Savings:', '近 30 天自动守卫实测省下：')))} ` +
        `${c.brightGreen(c.bold(formatTokens(status.liveSavings.compoundedTokensSaved) + ' tok'))} ` +
        `(~${formatUsd(status.liveSavings.estimatedUsdSaved)}, ${status.liveSavings.eventsCount}x)`
    );
  }
  out.push(line);
  out.push('');
  return out.join('\n');
}

export {
  installClaudeGuardHook,
  uninstallClaudeGuardHook,
  evaluateGuardTranscript,
  archiveZombieSkills,
  restoreArchivedSkills,
  detectInstalledClients,
  installCrossClientIntegrations,
  uninstallCrossClientIntegrations,
};
