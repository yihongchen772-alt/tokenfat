import type { AuditReport, Lang } from '../types.js';
import { t } from '../i18n.js';
import { c, formatUsd } from '../utils/format.js';
import { applyDietPrescription } from '../prescriptions/diet-plan.js';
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
  installCrossClientIntegrations,
  uninstallCrossClientIntegrations,
  type ClientInstallResult,
} from './clients.js';
import { installToolDietHooks, uninstallToolDietHooks } from './tool-diet-hook.js';

export interface CureOptions {
  homeDir: string;
  apply: boolean;
  strict: boolean;
  pruneZombies: boolean;
  lang: Lang;
  warnTokens?: number;
  critTokens?: number;
}

export interface CureExecutionSummary {
  applied: boolean;
  guardInstalled?: { hookPath: string; settingsPath: string };
  toolDietInstalled?: { trimExecPath: string; claudeToolHookPath: string; agyToolHookPath: string };
  handoffCommands: string[];
  hygieneFiles: string[];
  workspacePatches: string[];
  archivedSkills: string[];
  clientIntegrations?: ClientInstallResult;
}

export function executeCure(report: AuditReport, opts: CureOptions): CureExecutionSummary {
  if (!opts.apply) {
    return {
      applied: false,
      handoffCommands: [],
      hygieneFiles: [],
      workspacePatches: [],
      archivedSkills: [],
    };
  }

  const guardConfig: GuardConfig = {
    ...DEFAULT_GUARD_CONFIG,
    warnTokens: opts.warnTokens ?? DEFAULT_GUARD_CONFIG.warnTokens,
    critTokens: opts.critTokens ?? DEFAULT_GUARD_CONFIG.critTokens,
    strictCacheBlock: opts.strict,
  };

  const guardInstalled = installClaudeGuardHook(opts.homeDir, guardConfig);
  const toolDietInstalled = installToolDietHooks(opts.homeDir);
  const handoffCommands = installHandoffCommands(opts.homeDir);
  const hygieneFiles = installGlobalHygieneRules(opts.homeDir);
  const patchRes = applyDietPrescription(report.prescription);
  const clientIntegrations = installCrossClientIntegrations(opts.homeDir, guardConfig);

  let archivedSkills: string[] = [];
  if (opts.pruneZombies) {
    const zRes = archiveZombieSkills(opts.homeDir, report.zombieAssets);
    archivedSkills = zRes.archived.map((e) => `${e.name} (${e.agent})`);
  }

  return {
    applied: true,
    guardInstalled,
    toolDietInstalled,
    handoffCommands,
    hygieneFiles,
    workspacePatches: patchRes.writtenFiles,
    archivedSkills,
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
        `Installs ~/.tokenfat/guard-hook.mjs into Claude Code UserPromptSubmit hook. Warns at 150K & 220K tokens${opts.strict ? ' + STRICT mode blocks accidental short prompts on expired caches!' : ' (add --strict to block accidental short prompts on expired caches).'}` ,
        `将轻量本地脚本装进 Claude Code UserPromptSubmit 钩子：上下文超 150K / 220K 自动提醒换场${opts.strict ? ' + 已开启 STRICT 严格拦截（防止离开超时回来打“继续”白烧几美金）！' : '（加 --strict 可在缓存过期时直接拦截误发短消息）。'}`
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
        'Auto-trims giant test/build/diff logs (>80 lines) while preserving exact exit codes & saving full logs to /tmp/tokenfat-logs/. Caps unread >250KB files to 200 lines & blocks lockfiles.',
        'AI 跑测试/构建/diff 吐超 80 行时自动浓缩（保住报错行与精确退出码，完整日志存 /tmp/tokenfat-logs/）；直接拦死锁文件、超大文件自动限读 200 行，并实时累计省下的 Token！'
      )
    )}`
  );
  out.push('');

  // Pillar 3: Painless /handoff command
  out.push(
    `  ${c.bgGreen(' 3. HANDOFF ')} ${c.bold(
      t(
        lang,
        'Painless `/handoff` Slash Command (Claude Code + Gemini CLI)',
        '一键“无痛换场”斜杠命令 `/handoff`（同时装进 Claude Code + Gemini CLI）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Installs ~/.claude/commands/handoff.md & ~/.gemini/commands/handoff.toml. Run /handoff -> writes 35-line .tokenfat-handoff.md -> /clear -> resume at 2K tokens instead of 220K!',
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
        'Idempotent Context Hygiene Rules (CLAUDE.md + GEMINI.md)',
        '防复利纪律自动植入（全局 CLAUDE.md + GEMINI.md，可无损卸载）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Injects a 4-bullet managed block teaching agents to pipe noisy logs (`| tail -n 60`), isolate browsing/large reads to subagents, and skip lockfiles.',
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
        'Hard File Boundaries (.claude/settings.json permissions.deny + .geminiignore + .cursorignore)',
        '工作区强边界拦截（.claude/settings.json permissions.deny + .geminiignore + .cursorignore）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Blocks lockfiles, dist/, build/, and *.log at the permission layer (unlike .claudeignore which Read can bypass).',
        '从权限层彻底封死锁文件、编译产物与巨型日志，避免 Read 绕过 .claudeignore。'
      )
    )}`
  );
  out.push('');

  // Pillar 6: Universal Cross-Client Chat Integration (Antigravity + Codex + Claude Desktop)
  out.push(
    `  ${c.bgGreen(' 6. CLIENTS ')} ${c.bold(
      t(
        lang,
        'Native Chat Integration: Antigravity + Codex + Claude Desktop (MCP + Skills + Hooks)',
        '全客户端原生集成：Antigravity + Codex + Claude 桌面端（MCP + Skill + 零 Token 守卫）'
      )
    )}`
  );
  out.push(
    `       ${c.dim(
      t(
        lang,
        'Installs tokenfat MCP server, global skills, /handoff & Antigravity zero-token PreInvocation guard hook across ~/.gemini/config, ~/.codex, and Claude Desktop.',
        '自动接入 Antigravity（Skill + 0 Token 提示守卫 + MCP）、Codex（Skill + AGENTS.md + /handoff + MCP）和 Claude 桌面端（MCP），直接在对话框里就能体检和瘦身！'
      )
    )}`
  );
  out.push('');

  // Pillar 7: Optional reversible zombie skill archive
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
      out.push(`    • Auto-Diet:    ${c.cyan(summary.toolDietInstalled.trimExecPath)} (+ Claude & Antigravity PreToolUse)`);
    }
    if (summary.clientIntegrations) {
      const ci = summary.clientIntegrations;
      if (ci.antigravity.length) out.push(`    • Antigravity:  ${c.cyan(ci.antigravity.join(', '))}`);
      if (ci.codex.length) out.push(`    • Codex:        ${c.cyan(ci.codex.join(', '))}`);
      if (ci.claudeDesktop.length) out.push(`    • Claude App:   ${c.cyan(ci.claudeDesktop.join(', '))}`);
      if (ci.claudeCode.length) out.push(`    • Claude Skill: ${c.cyan(ci.claudeCode.join(', '))}`);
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
    out.push('');
    out.push(
      c.dim(
        `  ${t(lang, 'Need to roll back anytime? Run:', '随时想无损卸载全部改动，只需运行：')} ${c.cyan('npx tokenfat --uncure')}`
      )
    );
  } else {
    out.push(
      `  ${c.dim(t(lang, 'Dry-run preview (0 files modified). To install the full active cure now:', '当前为安全预览模式（未改动任何文件）。一键安装整套治疗方案请运行：'))}`
    );
    out.push(`  ${c.cyan('npx tokenfat --cure --apply')}${opts.lang === 'zh' ? c.dim(' --zh') : ''}`);
    out.push(
      c.dim(
        `  ${t(lang, 'Want strict cache-miss protection + zombie skill archiving too?', '需要严格拦截超时短消息 + 自动隔离僵尸 Skill？')}`
      )
    );
    out.push(`  ${c.cyan('npx tokenfat --cure --apply --strict --prune-zombies')}`);
  }
  out.push('');
  return out.join('\n');
}

export function executeUncure(homeDir: string): {
  guardRemoved: boolean;
  handoffRemoved: string[];
  hygieneRemoved: string[];
  skillsRestored: string[];
  clientIntegrationsRemoved: string[];
} {
  const g = uninstallClaudeGuardHook(homeDir);
  const td = uninstallToolDietHooks(homeDir);
  const h = uninstallHandoffCommands(homeDir);
  const hy = uninstallGlobalHygieneRules(homeDir);
  const r = restoreArchivedSkills(homeDir);
  const ci = uninstallCrossClientIntegrations(homeDir);
  return {
    guardRemoved: g.removed || td.length > 0,
    handoffRemoved: h,
    hygieneRemoved: hy,
    skillsRestored: r.restored.map((e) => e.name),
    clientIntegrationsRemoved: [...ci.removed, ...td],
  };
}

export {
  installClaudeGuardHook,
  uninstallClaudeGuardHook,
  evaluateGuardTranscript,
  archiveZombieSkills,
  restoreArchivedSkills,
  installCrossClientIntegrations,
  uninstallCrossClientIntegrations,
};
