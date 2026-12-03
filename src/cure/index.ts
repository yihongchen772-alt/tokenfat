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
  renderBeforeAfterCompactLines,
  type BeforeAfterComparison,
} from '../auditors/before-after.js';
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
import {
  installCompactAnchorHooks,
  uninstallCompactAnchorHooks,
  type AnchorInstallResult,
} from './compact-anchor.js';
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
  /** @deprecated Kept for CLI backwards compatibility; v0.6.0 never blocks user prompts. */
  strict?: boolean;
  /** Opt-in live shell output trimming with Error Line Indexing (default: false to preserve permissions.allow). */
  shellDiet?: boolean;
  /** Backwards-compatible alias ensuring shell rewriting stays off. */
  noShellRewrite?: boolean;
  pruneZombies: boolean;
  lang: Lang;
  warnTokens?: number;
  critTokens?: number;
}

export interface CureExecutionSummary {
  applied: boolean;
  guardInstalled?: { hookPath: string; settingsPath: string; updated: boolean; skippedReason?: string };
  compactAnchorInstalled?: AnchorInstallResult;
  toolDietInstalled?: {
    trimExecPath: string;
    claudeToolHookPath: string;
    agyToolHookPath: string;
    claudeSettingsUpdated: boolean;
    shellDietEnabled: boolean;
    skippedReason?: string;
  };
  handoffCommands: string[];
  hygieneFiles: string[];
  workspacePatches: string[];
  archivedSkills: string[];
  warnings: string[];
  clientIntegrations?: ClientInstallResult;
}

export interface InstallManifest {
  installedAt: string;
  updatedAt: string;
  shellDietEnabled: boolean;
  workspacePatches: WorkspacePatchRecord[];
  createdHygieneFiles: string[];
}

export function getInstallManifestPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'install-manifest.json');
}

export function readInstallManifest(homeDir: string): InstallManifest {
  const p = getInstallManifestPath(homeDir);
  const parsed = safeReadJsonObject(p);
  if (!parsed.ok || !parsed.exists) {
    return {
      installedAt: '',
      updatedAt: '',
      shellDietEnabled: false,
      workspacePatches: [],
      createdHygieneFiles: [],
    };
  }
  const updatedAt = String(parsed.data.updatedAt ?? '');
  const installedAt = String(parsed.data.installedAt ?? '') || updatedAt;
  return {
    installedAt,
    updatedAt,
    shellDietEnabled: parsed.data.shellDietEnabled === true,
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
  // Gentle by default: preserve Bash permissions.allow unless user explicitly opts in via --shell-diet
  const enableShellRewrite = Boolean(opts.shellDiet && !opts.noShellRewrite);
  const warnings: string[] = [];

  const guardConfig: GuardConfig = {
    ...DEFAULT_GUARD_CONFIG,
    warnTokens: opts.warnTokens ?? DEFAULT_GUARD_CONFIG.warnTokens,
    critTokens: opts.critTokens ?? DEFAULT_GUARD_CONFIG.critTokens,
    strictCacheBlock: false, // v0.6.0 NEVER blocks user prompts
  };

  // 1. Non-blocking staircase guard hook (180K / 240K / +60K)
  const guardInstalled = installClaudeGuardHook(opts.homeDir, guardConfig, {
    onlyIfClaudeExists: true,
  });
  if (guardInstalled.skippedReason && detected.claudeCode) {
    warnings.push(guardInstalled.skippedReason);
  }

  // 2. Lossless Auto-Compaction Anchor (PreCompact + SessionStart(compact) for Claude Code, script shared with Antigravity)
  const compactAnchorInstalled =
    detected.claudeCode || detected.antigravity
      ? installCompactAnchorHooks(opts.homeDir, { onlyIfClaudeExists: true })
      : undefined;
  if (compactAnchorInstalled?.skippedReason && detected.claudeCode) {
    warnings.push(compactAnchorInstalled.skippedReason);
  }

  // 3. PreToolUse diet (lockfile/bundle guard ONLY by default; real large files & folders ALWAYS pass untouched)
  const toolDietInstalled =
    detected.claudeCode || detected.antigravity
      ? installToolDietHooks(opts.homeDir, { enableShellRewrite, onlyIfClaudeExists: true })
      : undefined;
  if (toolDietInstalled?.skippedReason) {
    warnings.push(toolDietInstalled.skippedReason);
  }

  // 4. /handoff command & Context Hygiene rules
  const handoffCommands = installHandoffCommands(opts.homeDir, {
    claude: detected.claudeCode,
    gemini: detected.geminiCli,
  });

  const hygieneRes = installGlobalHygieneRules(opts.homeDir, {
    claude: detected.claudeCode,
    gemini: detected.geminiCli,
  });

  // 5. Safe workspace boundaries (lockfiles, dist/, build/, *.log ONLY)
  const patchRes = applyDietPrescription(report.prescription);

  // 6. Cross-client integrations (Antigravity, Codex, Claude Desktop, Skills, MCP)
  const clientIntegrations = installCrossClientIntegrations(opts.homeDir, guardConfig, {
    lang: opts.lang,
    detected,
    enableShellRewrite,
  });
  warnings.push(...clientIntegrations.skippedWarnings);

  // Persist manifest with original installedAt so --compare and --uncure stay 100% accurate
  const prevManifest = readInstallManifest(opts.homeDir);
  const nowIso = new Date().toISOString();
  const nextManifest: InstallManifest = {
    installedAt: prevManifest.installedAt || nowIso,
    updatedAt: nowIso,
    shellDietEnabled: enableShellRewrite,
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
    compactAnchorInstalled,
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
  const shellDietEnabled = Boolean(opts.shellDiet && !opts.noShellRewrite);

  out.push('');
  out.push(
    `${c.bold(c.brightGreen('💊 tokenfat --cure'))}  ${c.dim('•')}  ${t(
      lang,
      'Zero-Friction Context Compression & Lossless Long-Session Suite',
      '无感自动压缩与零失忆长对话套件（永不拦截发消息，绝不截断正经大文件）'
    )}`
  );
  out.push(
    `  ${t(lang, 'Estimated monthly savings:', '预计每月可省:')} ${c.brightGreen(
      c.bold(formatUsd(report.prescription.estimatedMonthlySavingsUsd) + '/mo')
    )}   ${c.dim(`(${formatUsd(report.prescription.beforeMonthlyUsd)} → ${formatUsd(report.prescription.afterMonthlyUsd)}/mo)`)}`
  );
  out.push(line);

  // Pillar 1: Lossless Compaction Anchor
  out.push(
    `  ${c.bgGreen(' 1. ANCHOR ')} ${c.bold(
      t(
        lang,
        'Lossless Auto-Compaction Anchor (PreCompact + SessionStart, $0 LLM cost)',
        '长对话「零失忆自动压缩」闭环（PreCompact + SessionStart，0 额外模型费用）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Snapshots edited files, recent failures, and explicit constraints to ~/.tokenfat/anchors/ right before /compact or auto-compact, then re-injects them post-compact so the model never loses memory or re-reads 15 files.',
        '压缩触发前毫秒级提取改过的文件、报错记录和用户约束存入 ~/.tokenfat/anchors/（不弄脏 git status），压缩完成后自动注回上下文，压完不失忆、不再重读文件。'
      )
    )}`
  );
  out.push('');

  // Pillar 2: Non-blocking Staircase Guard
  out.push(
    `  ${c.bgGreen(' 2. GUARD ')} ${c.bold(
      t(
        lang,
        'Non-Blocking Staircase Assistant (180K / 240K / +60K, zero prompt blocking)',
        '阶梯去重轻提醒（180K / 240K / 每涨 60K 提醒一次，永不拦截你发消息）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Never blocks your messages and never spams every turn. Silently refreshes your session anchor in the background when sessions grow heavy.',
        '彻底移除发消息拦截与每轮刷屏；长对话跨台阶时后台静默刷新检查点，随时可无损 /compact 或 /handoff。'
      )
    )}`
  );
  out.push('');

  // Pillar 3: Folder & Large-File Smart Digest + Safe Read Guard
  out.push(
    `  ${c.bgGreen(' 3. DIGEST ')} ${c.bold(
      t(
        lang,
        'Whole-Folder / Large-File Digest (MCP + CLI) & Lockfile-Only Read Shield',
        '整文件夹/大文件骨架摘要（tokenfat_digest）+ 仅挡锁文件的温和读保护'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        shellDietEnabled
          ? 'Real large files & folders pass Read untouched (use `tokenfat_digest` for 10x smaller line-indexed maps). Blocks accidental full reads of lockfiles/minified bundles. Opt-in `--shell-diet` active with Error Line Indexing.'
          : 'Real large files & folders ALWAYS pass Read untouched (use `tokenfat_digest` for 10x smaller line-indexed maps). Only blocks lockfiles/minified bundles. Bash commands stay untouched so permissions.allow never breaks (add `--shell-diet` to opt in).',
        shellDietEnabled
          ? '所有正经大文件与整目录读取均不截断（可配合 `tokenfat_digest` 先拿带精确行号的全量地图，省 80%+ token）；仅拦截锁文件与压缩产物。已开启可选 `--shell-diet`（带报错行号索引）。'
          : '所有正经大文件与整目录读取 100% 放行不截断（配合 `tokenfat_digest` 先拿带行号的全量目录地图）；仅拦锁文件/压缩产物；默认不改写 Bash 命令，不破坏权限白名单（需要可加 `--shell-diet`）。'
      )
    )}`
  );
  out.push('');

  // Pillar 4: Painless /handoff & Hygiene
  out.push(
    `  ${c.bgGreen(' 4. HANDOFF ')} ${c.bold(
      t(
        lang,
        'Painless `/handoff`, Hygiene Rules & Safe Workspace Boundaries',
        '一键 `/handoff`、防复利纪律与安全工作区边界（支持 100% 清单回滚）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Installs `/handoff`, hygiene rules, MCP server (`tokenfat_digest`, `tokenfat_anchor`, `tokenfat_audit`), and lockfile-only workspace ignores ONLY for detected clients. Every change is tracked in ~/.tokenfat/install-manifest.json.',
        '仅为本机已检测客户端安装 `/handoff`、防复利纪律、MCP 工具（含 `tokenfat_digest`、`tokenfat_anchor`）与锁文件忽略规则，全部登记在 manifest 中可一键无痕还原。'
      )
    )}`
  );
  out.push('');

  if (zombieSkills.length > 0) {
    out.push(
      `  ${c.bgYellow(' 5. PRUNE ')} ${c.bold(
        t(
          lang,
          `Startup Tax Diet: ${zombieSkills.length} unused (0-call) skill(s) detected`,
          `开机税减脂：发现 ${zombieSkills.length} 个 0 调用僵尸 Skill（100% 可恢复）`
        )
      )}`
    );
    out.push(
      `       ${c.dim(
        t(
          lang,
          'Pass `--prune-zombies` to archive unused skills to ~/.tokenfat/archived-skills/ (restore anytime with `--restore-zombies`).',
          '加 `--prune-zombies` 可将长期未用 Skill 移入 ~/.tokenfat/archived-skills/（随时 `--restore-zombies` 还原）。'
        )
      )}`
    );
    out.push('');
  }

  out.push(line);
  if (summary.applied) {
    out.push(c.brightGreen(c.bold(`  ✓ ${t(lang, 'Zero-friction compression suite installed!', '无感自动压缩套件已全部安装生效！')}`)));
    if (summary.compactAnchorInstalled) {
      out.push(
        `    • Compact Anchor: ${c.cyan(summary.compactAnchorInstalled.scriptPath)}${
          summary.compactAnchorInstalled.claudeSettingsUpdated ? ' (+ PreCompact & SessionStart)' : ''
        }`
      );
    }
    if (summary.guardInstalled) {
      out.push(`    • Staircase Guard: ${c.cyan(summary.guardInstalled.settingsPath)} (non-blocking)`);
    }
    if (summary.toolDietInstalled) {
      out.push(
        `    • PreToolUse Diet: ${c.cyan(summary.toolDietInstalled.claudeToolHookPath)} (${
          summary.toolDietInstalled.shellDietEnabled ? 'lockfile + opt-in --shell-diet' : 'lockfile-only, real files & Bash untouched'
        })`
      );
    }
    if (summary.clientIntegrations) {
      const ci = summary.clientIntegrations;
      if (ci.antigravity.length) out.push(`    • Antigravity:    ${c.cyan(ci.antigravity.join(', '))}`);
      if (ci.codex.length) out.push(`    • Codex:          ${c.cyan(ci.codex.join(', '))}`);
      if (ci.claudeDesktop.length) out.push(`    • Claude App:     ${c.cyan(ci.claudeDesktop.join(', '))}`);
      if (ci.claudeCode.length) out.push(`    • Claude Skill:   ${c.cyan(ci.claudeCode.join(', '))}`);
      if (ci.geminiCli.length) out.push(`    • Gemini Skill:   ${c.cyan(ci.geminiCli.join(', '))}`);
    }
    for (const p of summary.handoffCommands) {
      out.push(`    • /handoff:       ${c.cyan(p)}`);
    }
    for (const p of summary.hygieneFiles) {
      out.push(`    • Hygiene MD:     ${c.cyan(p)}`);
    }
    for (const p of summary.workspacePatches) {
      out.push(`    • Deny/Ignore:    ${c.cyan(p)}`);
    }
    if (summary.archivedSkills.length > 0) {
      out.push(`    • Archived:       ${c.yellow(summary.archivedSkills.join(', '))}`);
    }
    for (const w of summary.warnings) {
      out.push(`    ${c.yellow('⚠')} ${c.yellow(w)}`);
    }
    out.push('');
    out.push(
      c.dim(
        `  ${t(lang, 'Verify anytime:', '随时体检：')} ${c.cyan('npx tokenfat --status')}  ·  ${t(lang, 'Before/After:', '前后对比：')} ${c.cyan('npx tokenfat --compare')}  ·  ${t(lang, 'Roll back:', '一键还原：')} ${c.cyan('npx tokenfat --uncure')}`
      )
    );
  } else {
    out.push(
      `  ${c.dim(t(lang, 'Dry-run preview (0 files modified). Install the zero-friction suite now:', '当前为安全预览模式（未改动任何文件）。一键安装无感压缩套件：'))}`
    );
    out.push(`  ${c.cyan('npx tokenfat --cure --apply')}${opts.lang === 'zh' ? c.dim(' --zh') : ''}`);
    out.push(
      c.dim(
        `  ${t(lang, 'Optional: add `--shell-diet` for live error-indexed shell log trimming, or `--prune-zombies` for 0-call skills.', '可选：加 `--shell-diet` 开启带行号索引的命令日志压缩，加 `--prune-zombies` 归档 0 调用 Skill。')}`
      )
    );
  }
  out.push('');
  return out.join('\n');
}

export function executeUncure(homeDir: string): {
  guardRemoved: boolean;
  compactAnchorsRemoved: string[];
  handoffRemoved: string[];
  hygieneRemoved: string[];
  workspaceReverted: string[];
  skillsRestored: string[];
  clientIntegrationsRemoved: string[];
} {
  const manifest = readInstallManifest(homeDir);
  const createdHygieneSet = new Set(manifest.createdHygieneFiles);

  const g = uninstallClaudeGuardHook(homeDir);
  const ca = uninstallCompactAnchorHooks(homeDir);
  const td = uninstallToolDietHooks(homeDir);
  const h = uninstallHandoffCommands(homeDir);
  const hy = uninstallGlobalHygieneRules(homeDir, createdHygieneSet);
  const ws = revertWorkspacePatches(manifest.workspacePatches);
  const r = restoreArchivedSkills(homeDir);
  const ci = uninstallCrossClientIntegrations(homeDir, createdHygieneSet);

  for (const extra of [
    getInstallManifestPath(homeDir),
    path.join(homeDir, '.tokenfat', 'guard-state.json'),
  ]) {
    if (fs.existsSync(extra)) {
      try {
        fs.unlinkSync(extra);
      } catch {
        // ignore
      }
    }
  }

  return {
    guardRemoved: g.removed || td.length > 0 || ca.length > 0,
    compactAnchorsRemoved: ca,
    handoffRemoved: h,
    hygieneRemoved: hy,
    workspaceReverted: ws,
    skillsRestored: r.restored.map((e) => e.name),
    clientIntegrationsRemoved: [...ci.removed, ...td, ...ca],
  };
}

export interface InstallStatusSnapshot {
  nodeVersion: string;
  sqliteEngine: SqliteEngineKind;
  installedAt?: string;
  shellDietEnabled: boolean;
  detectedClients: DetectedClients;
  activeComponents: {
    claudeGuardHook: boolean;
    claudeCompactAnchorHook: boolean;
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
  beforeAfter?: BeforeAfterComparison;
}

export async function getInstallStatus(
  homeDir: string,
  beforeAfter?: BeforeAfterComparison
): Promise<InstallStatusSnapshot> {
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
    installedAt: manifest.installedAt || undefined,
    shellDietEnabled: manifest.shellDietEnabled,
    detectedClients,
    activeComponents: {
      claudeGuardHook: ccHooksStr.includes('guard-hook.mjs'),
      claudeCompactAnchorHook: ccHooksStr.includes('compact-anchor.mjs'),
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
    beforeAfter,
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
      'Local Environment & Zero-Friction Compression Doctor',
      '本地环境与无感压缩套件健康体检'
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
  if (status.installedAt) {
    out.push(
      `  ${c.bold(t(lang, 'Baseline:', '安装基线:'))} ${c.cyan(status.installedAt.slice(0, 10))}  ·  ` +
        `Shell trim: ${status.shellDietEnabled ? c.cyan('opt-in (--shell-diet)') : c.dim('off (Bash untouched)')}`
    );
  }
  out.push('');
  out.push(c.bold(t(lang, '  Detected AI Clients:', '  已检测到的 AI 客户端：')));
  out.push(`    Claude Code:    ${det(status.detectedClients.claudeCode)}   |   Antigravity:   ${det(status.detectedClients.antigravity)}`);
  out.push(`    Codex:          ${det(status.detectedClients.codex)}   |   Gemini CLI:    ${det(status.detectedClients.geminiCli)}`);
  out.push(`    Claude Desktop: ${det(status.detectedClients.claudeDesktop)}   |   OpenCode:      ${det(status.detectedClients.opencode)}`);
  out.push(`    Cursor:         ${det(status.detectedClients.cursor)}`);
  out.push('');
  out.push(c.bold(t(lang, '  Active Components (Zero Prompt Blocking):', '  已激活组件（永不拦截发消息）：')));
  out.push(`    Lossless Compact Anchor: ${ok(status.activeComponents.claudeCompactAnchorHook)}  ${c.dim('(PreCompact + SessionStart)')}`);
  out.push(`    Staircase Guard Hook:    ${ok(status.activeComponents.claudeGuardHook)}  ${c.dim('(180K / 240K / +60K non-blocking)')}`);
  out.push(`    PreToolUse Read Shield:  ${ok(status.activeComponents.claudeToolDietHook)}  ${c.dim('(lockfiles only; large files untouched)')}`);
  out.push(`    Antigravity Hooks:       ${ok(status.activeComponents.antigravityHooks)}`);
  out.push(`    MCP Server Registered:   Antigravity ${ok(status.activeComponents.antigravityMcp)}  ·  Codex ${ok(status.activeComponents.codexMcp)}  ·  Claude App ${ok(status.activeComponents.claudeDesktopMcp)}`);
  out.push(`    /handoff Installed:      ${status.activeComponents.handoffCount} client(s)   ·   Tracked workspace patches: ${status.activeComponents.workspacePatchesTracked}`);
  if (status.beforeAfter) {
    out.push('');
    out.push(...renderBeforeAfterCompactLines(status.beforeAfter, lang));
  }
  if (status.liveSavings && status.liveSavings.eventsCount > 0) {
    out.push('');
    out.push(
      `  ${c.brightGreen(c.bold('🛡️ ' + t(lang, '30d Live Active Savings:', '近 30 天本地守卫实测省下：')))} ` +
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
  installCompactAnchorHooks,
  uninstallCompactAnchorHooks,
  evaluateGuardTranscript,
  archiveZombieSkills,
  restoreArchivedSkills,
  detectInstalledClients,
  installCrossClientIntegrations,
  uninstallCrossClientIntegrations,
};
