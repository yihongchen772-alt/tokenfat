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
  estimateSelfOverhead,
  freezePreInstallBaseline,
  type BaselineSnapshot,
} from '../storage/ledger.js';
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
  type AnchorClientId,
  type AnchorInstallResult,
} from './compact-anchor.js';
import { installHandoffCommands, uninstallHandoffCommands } from './handoff-cmd.js';
import {
  generateDeterministicHandoff,
  collectWorkspaceGitSnapshot,
  type GenerateHandoffOptions,
  type DeterministicHandoffResult,
  type WorkspaceGitSnapshot,
} from './handoff.js';
import { installGlobalHygieneRules, uninstallGlobalHygieneRules } from './hygiene-rules.js';
import {
  archiveZombieMcps,
  archiveZombieSkills,
  archiveZombies,
  getArchivedMcpsPath,
  readArchivedMcps,
  restoreAllArchivedZombies,
  restoreArchivedMcps,
  restoreArchivedSkills,
  type ArchivedMcpEntry,
  type SkippedMcpArchive,
} from './zombie-archive.js';
import {
  detectInstalledClients,
  installCrossClientIntegrations,
  LEGACY_TOKENFAT_MCP_TOKENS,
  resolveMcpLaunchSpec,
  uninstallCrossClientIntegrations,
  type ClientInstallResult,
  type ClientIntegrationOptions,
  type DetectedClients,
} from './clients.js';
import { installToolDietHooks, uninstallToolDietHooks } from './tool-diet-hook.js';
import {
  DEFAULT_MCP_DIET_MIN_TOKENS,
  executeMcpDiet,
  getMcpDietBackupPath,
  hasMcpDietBackup,
  planMcpDiet,
  readMcpDietBackup,
  resolveMcpProxyLaunchSpec,
  restoreMcpDiet,
  type McpDietBackupEntry,
  type McpDietBackupFile,
  type McpDietCandidate,
  type McpDietExecuteOptions,
  type McpDietExecutionResult,
  type McpDietInjectedProxyTarget,
  type McpDietPlan,
  type McpDietPlanOptions,
  type McpDietRestoreResult,
  type McpDietSkipReason,
  type McpDietSkippedItem,
} from './mcp-diet.js';

export interface CureOptions {
  homeDir: string;
  apply: boolean;
  /** @deprecated Kept for CLI backwards compatibility; v0.6.0 never blocks user prompts. */
  strict?: boolean;
  /** Explicit on-switch for shell compression (default on since v0.7; Claude Code rewrites only allow-listed commands). */
  shellDiet?: boolean;
  /** Backwards-compatible alias ensuring shell rewriting stays off. */
  noShellRewrite?: boolean;
  /** Opt-in: register compact single-tool `tokenfat` MCP server (default: false = 0 persistent MCP startup tax). */
  enableMcp?: boolean;
  /** Archive both 0-call zombie Skills AND zombie MCPs (reversible via --restore-zombies). */
  pruneZombies: boolean;
  /** Archive ONLY 0-call zombie MCPs (reversible via --restore-zombies). */
  pruneMcp?: boolean;
  lang: Lang;
  warnTokens?: number;
  critTokens?: number;
}

export interface CureExecutionSummary {
  applied: boolean;
  enableMcp: boolean;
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
  archivedMcps: string[];
  removedLegacyMcps: string[];
  removedLegacyMcpTokensSaved: number;
  baselineSnapshot?: BaselineSnapshot;
  baselineFrozen?: boolean;
  warnings: string[];
  clientIntegrations?: ClientInstallResult;
}

export interface InstallManifest {
  installedAt: string;
  updatedAt: string;
  baselineId?: string;
  shellDietEnabled: boolean;
  enableMcp: boolean;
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
      enableMcp: false,
      workspacePatches: [],
      createdHygieneFiles: [],
    };
  }
  const updatedAt = String(parsed.data.updatedAt ?? '');
  const installedAt = String(parsed.data.installedAt ?? '') || updatedAt;
  const baselineId =
    typeof parsed.data.baselineId === 'string' && parsed.data.baselineId.trim()
      ? parsed.data.baselineId.trim()
      : undefined;
  return {
    installedAt,
    updatedAt,
    baselineId,
    shellDietEnabled: parsed.data.shellDietEnabled === true,
    enableMcp: parsed.data.enableMcp === true,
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
  const enableMcp = opts.enableMcp === true;
  if (!opts.apply) {
    return {
      applied: false,
      enableMcp,
      handoffCommands: [],
      hygieneFiles: [],
      workspacePatches: [],
      archivedSkills: [],
      archivedMcps: [],
      removedLegacyMcps: [],
      removedLegacyMcpTokensSaved: 0,
      warnings: [],
    };
  }

  // Snapshot which clients exist AND freeze pre-install baseline BEFORE installing anything!
  const prevManifest = readInstallManifest(opts.homeDir);
  const preCureSelfOverheadTokens = estimateSelfOverhead(opts.homeDir).tokensPerTurn;
  const baselineRes = freezePreInstallBaseline(opts.homeDir, report, prevManifest.baselineId, {
    installedAt: prevManifest.installedAt || undefined,
    label: 'pre-cure-auto',
    selfOverheadTokensPerTurn: preCureSelfOverheadTokens,
  });

  const detected = detectInstalledClients(opts.homeDir);
  // On by default since v0.7: Claude Code only rewrites commands your own allow rules already permit,
  // so permissions.allow keeps working. `--no-shell-rewrite` turns it off entirely.
  const enableShellRewrite = !opts.noShellRewrite;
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
    lang: opts.lang,
  });
  if (guardInstalled.skippedReason && detected.claudeCode) {
    warnings.push(guardInstalled.skippedReason);
  }

  // 2. Lossless Auto-Compaction Anchor v2 across all 5 detected clients (Claude, Antigravity, Codex, Gemini CLI, Cursor)
  const anyAnchorClientDetected =
    detected.claudeCode ||
    detected.antigravity ||
    detected.codex ||
    detected.geminiCli ||
    detected.cursor;
  const compactAnchorInstalled = anyAnchorClientDetected
    ? installCompactAnchorHooks(opts.homeDir, {
        onlyIfDetected: true,
        detected,
        lang: opts.lang,
      })
    : undefined;
  if (compactAnchorInstalled?.skippedWarnings.length) {
    warnings.push(...compactAnchorInstalled.skippedWarnings);
  }

  // 3. PreToolUse diet (lockfile/bundle guard ONLY by default; real large files & folders ALWAYS pass untouched)
  const toolDietInstalled =
    detected.claudeCode || detected.antigravity
      ? installToolDietHooks(opts.homeDir, { enableShellRewrite, onlyIfClaudeExists: true })
      : undefined;
  if (toolDietInstalled?.skippedReason) {
    warnings.push(toolDietInstalled.skippedReason);
  }

  // 4. Zero-LLM /handoff commands & Context Hygiene rules
  const launchSpec = resolveMcpLaunchSpec();
  const localCliJs =
    launchSpec.args[0] && launchSpec.args[0].endsWith('cli.js') ? launchSpec.args[0] : undefined;
  const handoffCommands = installHandoffCommands(opts.homeDir, {
    claude: detected.claudeCode,
    gemini: detected.geminiCli,
    cursor: detected.cursor,
    cliPath: localCliJs,
    lang: opts.lang,
  });

  const hygieneRes = installGlobalHygieneRules(opts.homeDir, {
    claude: detected.claudeCode,
    gemini: detected.geminiCli,
  });

  // 5. Safe workspace boundaries (lockfiles, dist/, build/, *.log ONLY)
  const patchRes = applyDietPrescription(report.prescription);

  // 6. Cross-client integrations (Antigravity, Codex, Claude Desktop, Skills; 0 default MCP unless --with-mcp)
  const clientIntegrations = installCrossClientIntegrations(opts.homeDir, guardConfig, {
    lang: opts.lang,
    detected,
    enableShellRewrite,
    enableMcp,
  });
  warnings.push(...clientIntegrations.skippedWarnings);

  // Persist manifest with original installedAt & baselineId so --compare and --uncure stay 100% accurate
  const nowIso = new Date().toISOString();
  const nextManifest: InstallManifest = {
    installedAt: prevManifest.installedAt || nowIso,
    updatedAt: nowIso,
    baselineId: baselineRes.snapshot?.id ?? prevManifest.baselineId,
    shellDietEnabled: enableShellRewrite,
    enableMcp,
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
  let archivedMcps: string[] = [];
  if (opts.pruneZombies) {
    const zRes = archiveZombies(
      opts.homeDir,
      report.zombieAssets,
      report.staticAudit.configuredMcpServers,
      { skills: true, mcps: true }
    );
    archivedSkills = zRes.skills.archived.map((e) => `${e.name} (${e.agent})`);
    archivedMcps = zRes.mcps.archived.map((e) => `${e.name} (${e.agent})`);
    for (const sk of zRes.mcps.skipped) {
      warnings.push(`Skipped zombie MCP ${sk.name} (${sk.agent}): ${sk.reason}`);
    }
  } else if (opts.pruneMcp) {
    const mRes = archiveZombieMcps(
      opts.homeDir,
      report.zombieAssets,
      report.staticAudit.configuredMcpServers
    );
    archivedMcps = mRes.archived.map((e) => `${e.name} (${e.agent})`);
    for (const sk of mRes.skipped) {
      warnings.push(`Skipped zombie MCP ${sk.name} (${sk.agent}): ${sk.reason}`);
    }
  }

  return {
    applied: true,
    enableMcp,
    guardInstalled: guardInstalled.updated ? guardInstalled : undefined,
    compactAnchorInstalled,
    toolDietInstalled,
    handoffCommands,
    hygieneFiles: hygieneRes.modified,
    workspacePatches: patchRes.writtenFiles,
    archivedSkills,
    archivedMcps,
    removedLegacyMcps: clientIntegrations.removedLegacyMcps,
    removedLegacyMcpTokensSaved: clientIntegrations.removedLegacyMcpTokensSaved,
    baselineSnapshot: baselineRes.snapshot,
    baselineFrozen: baselineRes.frozen,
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
  const zombieMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');
  const shellDietEnabled = !opts.noShellRewrite;
  const enableMcp = opts.enableMcp === true;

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
        'Whole-Folder / Large-File Digest (CLI, optional MCP) & Lockfile-Only Read Shield',
        '整文件夹/大文件骨架摘要（--digest CLI，可选 MCP）+ 仅挡锁文件的温和读保护'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        shellDietEnabled
          ? 'Real large files & folders pass Read untouched (use `npx tokenfat --digest <path>` for 10x smaller line-indexed maps). Blocks accidental full reads of lockfiles/minified bundles. Shell compression on (Claude Code: only commands your allow rules permit; `--no-shell-rewrite` to disable).'
          : 'Real large files & folders ALWAYS pass Read untouched (use `npx tokenfat --digest <path>` for 10x smaller line-indexed maps). Only blocks lockfiles/minified bundles. Shell compression is off (`--no-shell-rewrite`); Bash commands stay untouched.',
        shellDietEnabled
          ? '所有正经大文件与整目录读取均不截断（可配合 `npx tokenfat --digest <path>` 先拿带精确行号的全量地图，省 80%+ token）；仅拦截锁文件与压缩产物。已默认开启命令压缩（Claude Code 只改写你 allow 规则已放行的命令；`--no-shell-rewrite` 可关闭）。'
          : '所有正经大文件与整目录读取 100% 放行不截断（配合 `npx tokenfat --digest <path>` 先拿带行号的全量目录地图）；仅拦锁文件/压缩产物；已用 `--no-shell-rewrite` 关闭命令压缩，Bash 命令保持原样。'
      )
    )}`
  );
  out.push('');

  // Pillar 4: Painless /handoff, Ultra-Slim Hygiene & Zero Default MCP Tax
  out.push(
    `  ${c.bgGreen(' 4. HANDOFF ')} ${c.bold(
      t(
        lang,
        'Painless `/handoff`, Ultra-Slim Hygiene (<=60 tok) & 0 Default MCP Tax',
        '一键 `/handoff`、极简防复利纪律（<=60 tok）与默认 0 常驻 MCP 税'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        enableMcp
          ? 'Installs `/handoff`, <=60-token hygiene rules, opt-in single-tool `tokenfat` MCP router (--with-mcp, <=120 tok), and lockfile-only workspace ignores ONLY for detected clients. Every change is tracked in ~/.tokenfat/install-manifest.json.'
          : 'Installs `/handoff`, <=60-token hygiene rules, and lockfile-only workspace ignores ONLY for detected clients — registers 0 persistent MCP servers by default (0 startup schema tax; auto-removes legacy v0.6.x tokenfat MCP; pass `--with-mcp` to opt in).',
        enableMcp
          ? '仅为本机已检测客户端安装 `/handoff`、<=60 token 极简纪律、可选单工具 `tokenfat` MCP 路由（--with-mcp，<=120 tok）与锁文件忽略规则，全部登记在 manifest 中可一键无痕还原。'
          : '仅为本机已检测客户端安装 `/handoff`、<=60 token 极简纪律与锁文件忽略规则——默认 0 常驻 MCP（零开局税，自动清理旧版 v0.6.x 遗留 tokenfat MCP；如需 MCP 工具请显式传 `--with-mcp`）。'
      )
    )}`
  );
  out.push('');

  if (zombieSkills.length > 0 || zombieMcps.length > 0) {
    const partsEn = [
      zombieMcps.length > 0 ? `${zombieMcps.length} zombie MCP(s)` : '',
      zombieSkills.length > 0 ? `${zombieSkills.length} zombie skill(s)` : '',
    ]
      .filter(Boolean)
      .join(' & ');
    const partsZh = [
      zombieMcps.length > 0 ? `${zombieMcps.length} 个僵尸 MCP` : '',
      zombieSkills.length > 0 ? `${zombieSkills.length} 个僵尸 Skill` : '',
    ]
      .filter(Boolean)
      .join(' 与 ');
    out.push(
      `  ${c.bgYellow(' 5. PRUNE ')} ${c.bold(
        t(
          lang,
          `Startup Tax Diet: ${partsEn} with 0 calls detected (100% reversible)`,
          `开机税减脂：发现 ${partsZh}（0 调用，100% 可无损恢复）`
        )
      )}`
    );
    out.push(
      `       ${c.dim(
        t(
          lang,
          'Pass `--prune-zombies` to archive zombie Skills + MCPs (or `--prune-mcp` for MCPs only) into ~/.tokenfat/ (restore anytime with `--restore-zombies`).',
          '加 `--prune-zombies` 可一键归档僵尸 Skill + MCP（或 `--prune-mcp` 仅清理僵尸 MCP）至 ~/.tokenfat/，随时 `--restore-zombies` 无损还原。'
        )
      )}`
    );
    out.push('');
  }

  out.push(line);
  if (summary.applied) {
    out.push(c.brightGreen(c.bold(`  ✓ ${t(lang, 'Zero-friction compression suite installed!', '无感自动压缩套件已全部安装生效！')}`)));
    out.push(
      `    • MCP Mode:       ${
        summary.enableMcp
          ? c.cyan(t(lang, 'opt-in single-tool router (--with-mcp, <=120 tok)', '已启用单工具路由 MCP（--with-mcp，<=120 tok）'))
          : c.brightGreen(t(lang, '0 persistent MCP (default, 0 startup tax; pass --with-mcp to opt in)', '0 常驻 MCP（默认零开局税；如需 MCP 请加 --with-mcp）'))
      }`
    );
    if (summary.baselineSnapshot) {
      const b = summary.baselineSnapshot;
      out.push(
        `    • Baseline:       ${
          summary.baselineFrozen
            ? c.brightGreen(
                t(
                  lang,
                  `Frozen permanent pre-cure snapshot (${b.id}, ${b.forensicSessions} sess, avg ${formatTokens(b.avgContextTokensPerTurn)}/turn)`,
                  `已永久冻结安装前基线快照（${b.id}，${b.forensicSessions} 会话，均值 ${formatTokens(b.avgContextTokensPerTurn)}/轮）`
                )
              )
            : c.dim(
                t(
                  lang,
                  `Preserved original pre-cure baseline (${b.id}, ${b.createdAt.slice(0, 10)})`,
                  `保留初始安装前基线未覆盖（${b.id}，${b.createdAt.slice(0, 10)}）`
                )
              )
        }`
      );
    }
    if (summary.removedLegacyMcps.length > 0) {
      out.push(
        `    • ${c.brightGreen(
          t(
            lang,
            `Legacy MCP Cleaned: removed ${summary.removedLegacyMcps.length} legacy tokenfat MCP config(s) (${summary.removedLegacyMcps.join(', ')}) — saved ~${formatTokens(LEGACY_TOKENFAT_MCP_TOKENS)} tok/session per client (~${formatTokens(summary.removedLegacyMcpTokensSaved)} tok total)`,
            `已清理旧版常驻 MCP: 移除 ${summary.removedLegacyMcps.length} 处旧版 tokenfat MCP（${summary.removedLegacyMcps.join(', ')}）— 每客户端省约 ${formatTokens(LEGACY_TOKENFAT_MCP_TOKENS)} tok/会话（合计 ~${formatTokens(summary.removedLegacyMcpTokensSaved)} tok 开局税）`
          )
        )}`
      );
    }
    if (summary.compactAnchorInstalled) {
      const clientsLabel =
        summary.compactAnchorInstalled.installedClients.length > 0
          ? ` (${summary.compactAnchorInstalled.installedClients.join(', ')})`
          : '';
      out.push(
        `    • Compact Anchor: ${c.cyan(summary.compactAnchorInstalled.scriptPath)}${clientsLabel}`
      );
    }
    if (summary.guardInstalled) {
      out.push(`    • Staircase Guard: ${c.cyan(summary.guardInstalled.settingsPath)} (non-blocking)`);
    }
    if (summary.toolDietInstalled) {
      out.push(
        `    • PreToolUse Diet: ${c.cyan(summary.toolDietInstalled.claudeToolHookPath)} (${
          summary.toolDietInstalled.shellDietEnabled ? 'lockfile + allowlist-gated shell diet' : 'lockfile-only, real files & Bash untouched'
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
      out.push(`    • Archived Skills: ${c.yellow(summary.archivedSkills.join(', '))}`);
    }
    if (summary.archivedMcps.length > 0) {
      out.push(`    • Archived MCPs:  ${c.yellow(summary.archivedMcps.join(', '))}`);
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
      `  ${c.dim(t(lang, 'Dry-run preview (0 files modified). Install the zero-friction suite now (0 default MCP):', '当前为安全预览模式（未改动任何文件）。一键安装无感压缩套件（默认 0 常驻 MCP，自动清理旧版遗留 MCP）：'))}`
    );
    out.push(`  ${c.cyan('npx tokenfat --cure --apply')}${opts.lang === 'zh' ? c.dim(' --zh') : ''}`);
    out.push(
      c.dim(
        `  ${t(lang, 'Optional: add `--with-mcp` for the compact single-tool MCP router, `--no-shell-rewrite` to turn shell compression off, `--prune-zombies` for 0-call skills+MCPs, or `--prune-mcp` for zombie MCPs only.', '可选：加 `--with-mcp` 启用极简单工具 MCP 路由，加 `--no-shell-rewrite` 关闭命令压缩，加 `--prune-zombies` 归档僵尸 Skill+MCP，或 `--prune-mcp` 仅清理僵尸 MCP。')}`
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
  mcpsRestored: string[];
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
  const rMcp = restoreArchivedMcps(homeDir);
  const rDiet = hasMcpDietBackup(homeDir) ? restoreMcpDiet(homeDir) : undefined;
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
    mcpsRestored: [
      ...rMcp.restored.map((e) => e.name),
      ...(rDiet ? rDiet.restored.map((e) => e.name) : []),
    ],
    clientIntegrationsRemoved: [
      ...ci.removed,
      ...td,
      ...ca,
      ...(rDiet ? rDiet.proxiesRemoved : []),
    ],
  };
}

export interface InstallStatusSnapshot {
  nodeVersion: string;
  sqliteEngine: SqliteEngineKind;
  installedAt?: string;
  shellDietEnabled: boolean;
  enableMcp: boolean;
  detectedClients: DetectedClients;
  activeComponents: {
    claudeGuardHook: boolean;
    claudeCompactAnchorHook: boolean;
    anchorClients: AnchorClientId[];
    claudeToolDietHook: boolean;
    antigravityHooks: boolean;
    antigravityMcp: boolean;
    codexMcp: boolean;
    claudeDesktopMcp: boolean;
    mcpProxyActive: boolean;
    mcpProxyServerCount: number;
    mcpProxyClientCount: number;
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

  const geminiSettings = safeReadJsonObject(path.join(homeDir, '.gemini', 'settings.json'));
  const geminiHooksStr = geminiSettings.ok ? JSON.stringify(geminiSettings.data.hooks ?? {}) : '';
  const codexHooks = safeReadJsonObject(path.join(homeDir, '.codex', 'hooks.json'));
  const codexHooksStr = codexHooks.ok ? JSON.stringify(codexHooks.data.hooks ?? {}) : '';
  const cursorHooks = safeReadJsonObject(path.join(homeDir, '.cursor', 'hooks.json'));
  const cursorHooksStr = cursorHooks.ok ? JSON.stringify(cursorHooks.data.hooks ?? {}) : '';
  const anchorScriptExists = fs.existsSync(path.join(homeDir, '.tokenfat', 'compact-anchor.mjs'));

  const anchorClients: AnchorClientId[] = [];
  if (ccHooksStr.includes('compact-anchor.mjs')) anchorClients.push('claude');
  if (anchorScriptExists && agyHooks.ok && 'tokenfat-guard' in agyHooks.data) anchorClients.push('antigravity');
  if (codexHooksStr.includes('compact-anchor.mjs')) anchorClients.push('codex');
  if (geminiHooksStr.includes('compact-anchor.mjs')) anchorClients.push('gemini');
  if (cursorHooksStr.includes('compact-anchor.mjs')) anchorClients.push('cursor');

  const handoffFiles = [
    path.join(homeDir, '.claude', 'commands', 'handoff.md'),
    path.join(homeDir, '.gemini', 'commands', 'handoff.toml'),
    path.join(agyCfg, 'skills', 'handoff', 'SKILL.md'),
    path.join(homeDir, '.codex', 'prompts', 'handoff.md'),
    path.join(homeDir, '.cursor', 'commands', 'handoff.md'),
  ].filter((p) => fs.existsSync(p));

  const manifest = readInstallManifest(homeDir);
  const mcpDietBackup = readMcpDietBackup(homeDir);
  const mcpProxyServerCount = mcpDietBackup?.entries.length ?? 0;
  const mcpProxyClientCount = mcpDietBackup?.injectedProxies.length ?? 0;

  return {
    nodeVersion: process.version,
    sqliteEngine,
    installedAt: manifest.installedAt || undefined,
    shellDietEnabled: manifest.shellDietEnabled,
    enableMcp: manifest.enableMcp,
    detectedClients,
    activeComponents: {
      claudeGuardHook: ccHooksStr.includes('guard-hook.mjs'),
      claudeCompactAnchorHook: ccHooksStr.includes('compact-anchor.mjs'),
      anchorClients,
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
      mcpProxyActive: mcpProxyServerCount > 0,
      mcpProxyServerCount,
      mcpProxyClientCount,
      handoffCount: handoffFiles.length,
      workspacePatchesTracked: manifest.workspacePatches.length,
    },
    liveSavings: readLiveActiveSavings(homeDir, 30, {
      dominantModel: beforeAfter?.netGain?.compoundingAssumptions.pricingModelUsed,
    }),
    beforeAfter,
  };
}

export function renderInstallStatus(status: InstallStatusSnapshot, lang: Lang): string {
  const out: string[] = [];
  const line = c.dim('─'.repeat(70));
  const ok = (v: boolean) =>
    v
      ? c.brightGreen(t(lang, '● active', '● 已启用'))
      : c.dim(t(lang, '○ off', '○ 未启用'));
  const det = (v: boolean) =>
    v
      ? c.cyan(t(lang, 'detected', '已检测'))
      : c.dim(t(lang, 'not installed', '未安装'));
  const registeredMcpCount = [
    status.activeComponents.antigravityMcp,
    status.activeComponents.codexMcp,
    status.activeComponents.claudeDesktopMcp,
  ].filter(Boolean).length;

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
    `  ${c.bold(t(lang, 'Runtime:', '运行环境:'))}  Node ${c.cyan(status.nodeVersion)}  ·  SQLite: ${
      status.sqliteEngine === 'unavailable'
        ? c.yellow(
            t(
              lang,
              'unavailable (upgrade to Node >=22.5 or install sqlite3 CLI for OpenCode/Cursor)',
              '不可用（升级至 Node >=22.5 或安装 sqlite3 CLI 以扫描 OpenCode/Cursor）'
            )
          )
        : c.brightGreen(status.sqliteEngine)
    }`
  );
  if (status.installedAt) {
    const shellStatus = status.shellDietEnabled
      ? c.cyan(t(lang, 'on (allowlist-gated)', '已开启（仅改写白名单命令）'))
      : c.dim(t(lang, 'off (Bash untouched)', '关闭（不改写 Bash）'));
    const mcpStatus = status.enableMcp
      ? c.cyan(t(lang, 'opt-in (--with-mcp)', '单工具路由 (--with-mcp)'))
      : registeredMcpCount > 0
        ? c.yellow(
            t(
              lang,
              `${registeredMcpCount} legacy active (run --cure --apply to clean)`,
              `${registeredMcpCount} 处旧版常驻（运行 --cure --apply 清理）`
            )
          )
        : c.dim(t(lang, 'off (0 startup tax)', '关闭（0 常驻开局税）'));
    out.push(
      `  ${c.bold(t(lang, 'Baseline:', '安装基线:'))} ${c.cyan(status.installedAt.slice(0, 10))}  ·  ` +
        `${t(lang, 'Shell trim', '终端压缩')}: ${shellStatus}  ·  MCP: ${mcpStatus}`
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
  out.push(
    `    Lossless Anchor v2:      ${ok(status.activeComponents.anchorClients.length > 0)}  ${c.dim(
      status.activeComponents.anchorClients.length > 0
        ? `(${status.activeComponents.anchorClients.join(', ')})`
        : '(PreCompact / PreCompress / SessionStart)'
    )}`
  );
  out.push(
    `    Staircase Guard Hook:    ${ok(status.activeComponents.claudeGuardHook)}  ${c.dim(
      t(lang, '(180K / 240K / +60K non-blocking)', '（180K / 240K / +60K 阶梯非阻塞提醒）')
    )}`
  );
  out.push(
    `    PreToolUse Read Shield:  ${ok(status.activeComponents.claudeToolDietHook)}  ${c.dim(
      t(lang, '(lockfiles only; large files untouched)', '（仅挡锁文件；正经大文件原样放行）')
    )}`
  );
  out.push(`    Antigravity Hooks:       ${ok(status.activeComponents.antigravityHooks)}`);
  out.push(
    `    Lazy MCP Proxy:          ${ok(status.activeComponents.mcpProxyActive)}  ${c.dim(
      status.activeComponents.mcpProxyActive
        ? t(
            lang,
            `(${status.activeComponents.mcpProxyServerCount} server(s) proxied across ${status.activeComponents.mcpProxyClientCount} config(s))`,
            `（已代理 ${status.activeComponents.mcpProxyServerCount} 个高税服务器，覆盖 ${status.activeComponents.mcpProxyClientCount} 处配置）`
          )
        : t(lang, '(preview via --diet-mcp)', '（可用 --diet-mcp 预览）')
    )}`
  );
  out.push(`    MCP Server Registered:   Antigravity ${ok(status.activeComponents.antigravityMcp)}  ·  Codex ${ok(status.activeComponents.codexMcp)}  ·  Claude App ${ok(status.activeComponents.claudeDesktopMcp)}`);
  out.push(
    `    /handoff Installed:      ${status.activeComponents.handoffCount} ${t(lang, 'client(s)', '个客户端')}   ·   ${t(lang, 'Tracked workspace patches', '已追踪工作区补丁')}: ${status.activeComponents.workspacePatchesTracked}`
  );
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
  generateDeterministicHandoff,
  collectWorkspaceGitSnapshot,
  evaluateGuardTranscript,
  archiveZombieSkills,
  restoreArchivedSkills,
  archiveZombieMcps,
  restoreArchivedMcps,
  archiveZombies,
  restoreAllArchivedZombies,
  readArchivedMcps,
  getArchivedMcpsPath,
  detectInstalledClients,
  installCrossClientIntegrations,
  uninstallCrossClientIntegrations,
  DEFAULT_MCP_DIET_MIN_TOKENS,
  executeMcpDiet,
  getMcpDietBackupPath,
  hasMcpDietBackup,
  planMcpDiet,
  readMcpDietBackup,
  resolveMcpProxyLaunchSpec,
  restoreMcpDiet,
  type ArchivedMcpEntry,
  type SkippedMcpArchive,
  type ClientIntegrationOptions,
  type GenerateHandoffOptions,
  type DeterministicHandoffResult,
  type WorkspaceGitSnapshot,
  type McpDietBackupEntry,
  type McpDietBackupFile,
  type McpDietCandidate,
  type McpDietExecuteOptions,
  type McpDietExecutionResult,
  type McpDietInjectedProxyTarget,
  type McpDietPlan,
  type McpDietPlanOptions,
  type McpDietRestoreResult,
  type McpDietSkipReason,
  type McpDietSkippedItem,
};
