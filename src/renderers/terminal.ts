import type { AuditReport, Lang, McpMeasurementSource } from '../types.js';
import type { BaselineSnapshot, NetGainReport } from '../storage/ledger.js';
import type { McpDietExecutionResult, McpDietRestoreResult, McpDietSkipReason } from '../cure/mcp-diet.js';
import { VERSION } from '../version.js';
import { gainKindLabel, gradeLabel, t } from '../i18n.js';
import {
  bar,
  c,
  formatBytes,
  formatDateShort,
  formatPct,
  formatTokens,
  formatUsd,
  padDisplayEnd,
  truncate,
} from '../utils/format.js';

function formatMcpMeasurement(
  tokens: number,
  toolCount: number | undefined,
  source: McpMeasurementSource | undefined,
  lang: Lang,
  unit: 'tok/sess' | 'tok/turn' = 'tok/sess'
): string {
  const isMeasured = source === 'disk-cache' || source === 'stdio-probe';
  const toolPart =
    typeof toolCount === 'number'
      ? `${toolCount} ${t(lang, toolCount === 1 ? 'tool' : 'tools', '个工具')} · `
      : '';
  const tokPart = `${isMeasured ? '' : '~'}${formatTokens(tokens)} ${unit}`;
  const tag = isMeasured
    ? c.brightGreen(t(lang, '[measured]', '[实测]'))
    : c.dim(t(lang, '[est]', '[估算]'));
  return `${toolPart}${tokPart} ${tag}`;
}

function colorGrade(grade: AuditReport['grade'], text: string): string {
  switch (grade) {
    case 'A':
      return c.bgGreen(` ${text} `);
    case 'B':
      return c.brightGreen(c.bold(text));
    case 'C':
      return c.bgYellow(` ${text} `);
    case 'D':
    case 'F':
      return c.bgRed(` ${text} `);
  }
}

export function renderTerminalReport(report: AuditReport, lang: Lang): string {
  const out: string[] = [];
  const line = c.dim('─'.repeat(74));

  // Header
  out.push('');
  out.push(
    `${c.bold(c.brightCyan('⚡ tokenfat'))} ${c.dim(`v${VERSION}`)}  ${c.dim('•')}  ${t(
      lang,
      'AI Coding Context Fat Autopsy',
      'AI 编程上下文「含脂率」法医体检仪'
    )}${report.isDemo ? '  ' + c.bgYellow(' DEMO ') : ''}`
  );
  out.push(
    c.dim(
      t(
        lang,
        `100% Local • Zero Network • Zero LLM Cost • Window: ${report.windowDays}d • Scanned in ${report.scanDurationMs}ms`,
        `100% 纯本地 • 零联网 • 0 API 费用 • 周期: 近 ${report.windowDays} 天 • 耗时 ${report.scanDurationMs}ms`
      )
    )
  );
  out.push(line);

  if (report.warnings && report.warnings.length > 0) {
    for (const w of report.warnings) {
      out.push(`  ${c.yellow('⚠')} ${c.yellow(w)}`);
    }
    out.push(line);
  }

  if (report.totalSessions === 0 && !report.staticAudit.cursorDisk) {
    out.push('');
    out.push(
      c.yellow(
        t(
          lang,
          'No local AI coding agent sessions found in the last ' +
            report.windowDays +
            ' days.',
          `过去 ${report.windowDays} 天未扫描到本地 AI 编程 Agent 会话日志。`
        )
      )
    );
    out.push(
      c.dim(
        t(
          lang,
          'Checked: Claude Code (~/.claude), Antigravity (~/.gemini/antigravity), Gemini CLI (~/.gemini/tmp), Codex (~/.codex), OpenCode, Cursor.',
          '已检查路径：Claude Code (~/.claude)、Antigravity (~/.gemini/antigravity)、Gemini CLI (~/.gemini/tmp)、Codex (~/.codex)、OpenCode、Cursor。'
        )
      )
    );
    out.push(
      t(
        lang,
        `Tip: Run ${c.cyan('npx tokenfat --demo')} to preview a full multi-agent autopsy report!`,
        `提示：运行 ${c.cyan('npx tokenfat --demo --zh')} 可 1 秒体验完整多端法医体检演示！`
      )
    );
    out.push('');
    return out.join('\n');
  }

  // Hero Scorecard
  const gradeBadge = colorGrade(report.grade, `${t(lang, 'GRADE', '等级')} ${report.grade} · ${gradeLabel(report.grade, lang)}`);
  const fatStr =
    report.fatPct >= 35
      ? c.brightRed(c.bold(formatPct(report.fatPct)))
      : report.fatPct >= 20
        ? c.brightYellow(c.bold(formatPct(report.fatPct)))
        : c.brightGreen(c.bold(formatPct(report.fatPct)));

  out.push(
    `  ${gradeBadge}   ${c.bold(t(lang, 'Context Fat:', '上下文含脂率:'))} ${fatStr}   ${c.dim('|')}   ${c.bold(
      t(lang, 'Cache Hit:', '缓存命中率:')
    )} ${c.cyan(formatPct(report.cacheHitRatePct))}`
  );
  out.push(
    `  ${c.bold(t(lang, 'Total Spend:', '总账单:'))} ${c.white(c.bold(formatUsd(report.totalCostUsd)))}   ` +
      `${c.bold(t(lang, 'Pure Waste (Fat):', '纯冤枉钱:'))} ${c.brightRed(c.bold(formatUsd(report.totalWastedCostUsd)))}   ` +
      `${c.dim(`(${formatTokens(report.totalTokens)} tok / ${report.totalSessions} ${t(lang, 'sessions', '会话')})`)}`
  );
  out.push(
    `  ${c.magenta(c.bold(`[${report.persona.badge}] ${lang === 'zh' ? report.persona.titleZh : report.persona.titleEn}`))} — ${c.italic(
      lang === 'zh' ? report.persona.roastZh : report.persona.roastEn
    )}`
  );
  if (report.dietProgress) {
    const dp = report.dietProgress;
    const improved = dp.fatPctDelta <= 0;
    const arrowColor = improved ? c.brightGreen : c.brightRed;
    const sign = dp.fatPctDelta > 0 ? '+' : '';
    out.push(
      `  ${arrowColor(c.bold(improved ? '📉 ' + t(lang, 'DIET PROGRESS:', '减肥进度:') : '📈 ' + t(lang, 'FAT GAIN:', '含脂反弹:')))} ` +
        `${formatPct(dp.previousFatPct)} → ${arrowColor(c.bold(formatPct(report.fatPct)))} ` +
        c.dim(`(${sign}${dp.fatPctDelta} pts · ${dp.daysSincePrevious}d)`)
    );
  }
  if (report.liveSavings && report.liveSavings.eventsCount > 0) {
    const ls = report.liveSavings;
    out.push(
      `  ${c.brightGreen(c.bold('🛡️ ' + t(lang, 'ACTIVE CURE SAVED:', '自动守卫已为你省下:')))} ` +
        `${c.brightGreen(c.bold(formatTokens(ls.compoundedTokensSaved) + ' tok'))} ` +
        `${c.green(`(~${formatUsd(ls.estimatedUsdSaved)})`)} ` +
        c.dim(
          t(
            lang,
            `auto-trimmed across ${ls.eventsCount} live tool call(s)`,
            `（已在对话中自动拦截/瘦身 ${ls.eventsCount} 次工具输出）`
          )
        )
    );
  }
  out.push(line);

  // 1. Waste Breakdown
  if (report.categories.length > 0) {
    out.push(c.bold(t(lang, '1. WHERE THE FAT CAME FROM (WASTE AUTOPSY)', '1. 冤枉钱到底烧在了哪儿（法医归因）')));
    const maxCost = Math.max(...report.categories.map((x) => x.wastedCostUsd), 0.01);
    for (const cat of report.categories) {
      const label = padDisplayEnd(lang === 'zh' ? cat.labelZh : cat.labelEn, 28);
      const barStr = cat.wastedCostUsd / maxCost > 0.6 ? c.red(bar(cat.wastedCostUsd / maxCost, 16)) : c.yellow(bar(cat.wastedCostUsd / maxCost, 16));
      out.push(
        `  ${label} ${barStr} ${c.bold(formatUsd(cat.wastedCostUsd).padStart(8))}  ${c.dim(
          `${formatPct(cat.shareOfWastePct).padStart(5)}  (${cat.incidentCount}x · ${formatTokens(cat.wastedTokens)} tok)`
        )}`
      );
    }
    out.push('');
  }

  // 2. Agent Breakdown
  if (report.agentSummaries.length > 0) {
    out.push(c.bold(t(lang, '2. BY AI CODING AGENT', '2. 各 AI 编程工具分账')));
    for (const a of report.agentSummaries) {
      if (a.mode === 'lite') {
        const disk = report.staticAudit.cursorDisk;
        const sizeStr = disk ? formatBytes(disk.sizeBytes) : '—';
        const statusColor = disk?.status === 'critical' ? c.brightRed : disk?.status === 'bloated' ? c.yellow : c.green;
        out.push(
          `  ${c.cyan(padDisplayEnd(a.label, 16))} ${c.dim('Lite')}   ` +
            `state.vscdb: ${statusColor(c.bold(sizeStr))}  ${c.dim(
              `(${a.sessions} chats · ${disk?.mcpCount ?? 0} MCPs · ${formatTokens(disk?.rulesTokens ?? 0)} rules tok)`
            )}`
        );
      } else {
        const estTag = a.isEstimatedCost ? c.dim(t(lang, ' (est. API equiv)', ' (等效API价)')) : '';
        out.push(
          `  ${c.cyan(padDisplayEnd(a.label, 16))} ` +
            `${formatUsd(a.totalCostUsd).padStart(8)}  ` +
            `${c.red(t(lang, 'fat ', '浪费 ') + formatUsd(a.wastedCostUsd).padStart(7))}  ` +
            `${c.dim(`${a.sessions} sess · ${a.turns} turns · cache ${formatPct(a.cacheHitRatePct)}`)}${estTag}`
        );
      }
    }
    out.push('');
  }

  // 3. Most Expensive Single Prompt ("最贵一句废话")
  if (report.mostExpensivePrompt) {
    const p = report.mostExpensivePrompt;
    out.push(
      c.bold(
        t(lang, '3. MOST EXPENSIVE SINGLE MESSAGE', '3. 本期最离谱「最贵一句废话」')
      )
    );
    out.push(
      `  ${c.bgRed(' ' + formatUsd(p.turnCostUsd) + ' ')}  ` +
        `${c.bold(`"${p.promptText}"`)}  ` +
        c.dim(`[${p.agent} · ${p.projectName} · ${formatDateShort(p.timestamp)} · ctx ${formatTokens(p.contextTokens)}]`)
    );
    if (p.extraCacheCostUsd > 0.02) {
      out.push(
        c.dim(
          t(
            lang,
            `     ↳ Triggered a Cache Miss penalty of ${formatUsd(p.extraCacheCostUsd)} on a single message!`,
            `     ↳ 这一句话直接触发了 ${formatUsd(p.extraCacheCostUsd)} 的缓存重建暴击！`
          )
        )
      );
    }
    out.push('');
  }

  // 4. Top Tool Output Compounding Bombs
  if (report.topToolBombs.length > 0) {
    out.push(
      c.bold(
        t(
          lang,
          '4. TOP TOOL OUTPUT COMPOUNDING BOMBS (output × remaining turns)',
          '4. 工具输出「复利核弹」Top 罪魁祸首（大输出 × 后续轮次）'
        )
      )
    );
    for (const bomb of report.topToolBombs.slice(0, 4)) {
      out.push(
        `  ${c.red(formatUsd(bomb.wastedCostUsd).padStart(7))}  ` +
          `${c.bold(bomb.toolName)} ${c.cyan(truncate(bomb.target, 34))}  ` +
          c.dim(`${formatTokens(bomb.outputTokens)} × ${bomb.remainingTurns} turns = ${formatTokens(bomb.compoundedTokens)} tok`)
      );
    }
    out.push('');
  }

  // 4b. Top Fattest Sessions
  if (report.topFattestSessions.length > 0) {
    out.push(
      c.bold(
        t(
          lang,
          '5. TOP FATTEST SESSIONS (peak context × turns × waste)',
          '5. 最胖会话排行榜 Top 5（峰值上下文 × 轮次 × 浪费）'
        )
      )
    );
    for (const s of report.topFattestSessions.slice(0, 5)) {
      const peakStr =
        s.peakContextTokens >= 180_000
          ? c.brightRed(formatTokens(s.peakContextTokens))
          : s.peakContextTokens >= 120_000
            ? c.yellow(formatTokens(s.peakContextTokens))
            : c.cyan(formatTokens(s.peakContextTokens));
      out.push(
        `  ${c.red(formatUsd(s.wastedCostUsd).padStart(7))}${c.dim('/' + formatUsd(s.totalCostUsd))}  ` +
          `${c.bold(padDisplayEnd(`${s.agent} · ${truncate(s.projectName, 16)}`, 26))} ` +
          `peak ${peakStr}  ` +
          c.dim(`${s.turns} turns · ${formatDateShort(s.startedAt)} · ${s.sessionId.slice(0, 10)}`)
      );
    }
    out.push('');
  }

  // 6. Zombie MCPs / Skills, MCP Startup Tax & Security Alerts
  const zombieMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');
  const zombieSkills = report.zombieAssets.filter((z) => z.kind === 'skill');
  const zombieMcpKeys = new Set(zombieMcps.map((z) => `${z.agent}\0${z.name}\0${z.sourcePath}`));
  const activeMcps = report.staticAudit.configuredMcpServers.filter(
    (m) => !m.disabled && !zombieMcpKeys.has(`${m.agent}\0${m.name}\0${m.sourcePath}`)
  );
  const allMcpsCount = zombieMcps.length + activeMcps.length;
  const hasEstimatedMcps =
    zombieMcps.some((z) => z.measurementSource !== 'disk-cache' && z.measurementSource !== 'stdio-probe') ||
    activeMcps.some((m) => m.measurementSource !== 'disk-cache' && m.measurementSource !== 'stdio-probe');

  if (
    zombieMcps.length > 0 ||
    activeMcps.length > 0 ||
    zombieSkills.length > 0 ||
    report.staticAudit.secretLeaks.length > 0
  ) {
    out.push(
      c.bold(
        t(
          lang,
          '6. ZOMBIE CONFIGS, MCP TAX & SECURITY CHECK (STATIC × LOG CROSS-AUDIT)',
          '6. 僵尸配置捉鬼、MCP 开局税 & 安全红灯（静态配置 × 历史日志交叉审计）'
        )
      )
    );
    if (zombieMcps.length > 0) {
      out.push(
        `  ${c.yellow('⚠')} ${c.bold(
          t(
            lang,
            `${zombieMcps.length} Zombie MCP(s) with 0 calls in ${report.windowDays}d:`,
            `发现 ${zombieMcps.length} 个僵尸 MCP（近 ${report.windowDays} 天 0 次调用）：`
          )
        )}`
      );
      for (const z of zombieMcps.slice(0, 6)) {
        out.push(
          `     • ${c.bold(z.name)} ${c.dim(`(${z.agent})`)}  ` +
            `${formatMcpMeasurement(z.estimatedTokensPerSession, z.toolCount, z.measurementSource, lang)}  ` +
            `${c.dim(`(${formatUsd(z.estimatedWastedCostUsd)})`)}`
        );
      }
      if (zombieMcps.length > 6) {
        out.push(c.dim(`     … +${zombieMcps.length - 6} ${t(lang, 'more zombie MCP(s)', '个更多僵尸 MCP')}`));
      }
    }
    if (activeMcps.length > 0) {
      out.push(
        `  ${c.cyan('ℹ')} ${c.bold(
          t(
            lang,
            `${activeMcps.length} Active / Configured MCP(s) startup schema tax:`,
            `${activeMcps.length} 个已配置 MCP 开局 Schema 税：`
          )
        )}`
      );
      for (const m of activeMcps.slice(0, 6)) {
        out.push(
          `     • ${c.bold(m.name)} ${c.dim(`(${m.agent})`)}  ` +
            `${formatMcpMeasurement(m.estimatedSchemaTokens, m.toolCount, m.measurementSource, lang)}`
        );
      }
      if (activeMcps.length > 6) {
        out.push(c.dim(`     … +${activeMcps.length - 6} ${t(lang, 'more MCP(s)', '个更多 MCP')}`));
      }
    }
    if (allMcpsCount > 0 && (hasEstimatedMcps || zombieMcps.length > 0)) {
      const tips: string[] = [];
      if (hasEstimatedMcps) {
        tips.push(
          t(
            lang,
            `${c.cyan('--probe-mcp')} for exact stdio tool counts`,
            `加 ${c.cyan('--probe-mcp')} 可实测未缓存 stdio MCP 工具数`
          )
        );
      }
      if (zombieMcps.length > 0) {
        tips.push(
          t(
            lang,
            `${c.cyan('--prune-mcp --apply')} to safely archive zombies (reversible via ${c.cyan('--restore-zombies')})`,
            `${c.cyan('--prune-mcp --apply')} 一键可逆清理僵尸 MCP（${c.cyan('--restore-zombies')} 还原）`
          )
        );
      }
      out.push(`     ${c.dim(t(lang, 'Tip: ', '提示：') + tips.join(' · '))}`);
    }
    if (zombieSkills.length > 0) {
      const names = zombieSkills.slice(0, 4).map((z) => z.name).join(', ');
      out.push(
        `  ${c.yellow('⚠')} ${t(
          lang,
          `${zombieSkills.length} Unused Skill(s):`,
          `${zombieSkills.length} 个未触发 Skill：`
        )} ${c.dim(names)}`
      );
    }
    for (const leak of report.staticAudit.secretLeaks.slice(0, 3)) {
      out.push(
        `  ${c.bgRed(' SECRET ')} ${c.brightRed(leak.kind)} in ${c.bold(leak.filePath)}:${leak.lineNumber}  ${c.dim(leak.redactedPreview)}`
      );
    }
    out.push('');
  }

  // Diet Savings Summary & CTA
  out.push(line);
  const rx = report.prescription;
  out.push(
    `  ${c.brightGreen(c.bold(t(lang, 'DIET PROJECTION:', '瘦身预计效果:')))} ` +
      `${formatUsd(rx.beforeMonthlyUsd)}/mo  →  ${c.brightGreen(c.bold(formatUsd(rx.afterMonthlyUsd) + '/mo'))}  ` +
      `${c.green(t(lang, `(save ~${formatUsd(rx.estimatedMonthlySavingsUsd)}/mo, -${formatPct(rx.estimatedSavingsPct)})`, `（月省约 ${formatUsd(rx.estimatedMonthlySavingsUsd)}，直降 ${formatPct(rx.estimatedSavingsPct)}）`))}`
  );
  out.push(
    c.dim(
      `  Next:  ${c.cyan('npx tokenfat --cure')} ${t(lang, '(install guard + /handoff)', '（一键主动治疗）')}   ` +
        `${c.cyan('npx tokenfat --card')} ${t(lang, '(Nutrition PNG)', '（营养成分表）')}   ` +
        `${c.cyan('npx tokenfat --html')} ${t(lang, '(web report)', '（交互报告）')}`
    )
  );
  out.push('');

  return out.join('\n');
}

export function renderFixPlan(
  report: AuditReport,
  lang: Lang,
  applied?: { writtenFiles: string[]; skippedFiles: string[] }
): string {
  const rx = report.prescription;
  const out: string[] = [];
  const line = c.dim('─'.repeat(74));

  out.push('');
  out.push(
    `${c.bold(c.brightGreen('🥗 tokenfat --fix'))}  ${c.dim('•')}  ${t(
      lang,
      'Personalized Context Diet Prescription',
      '个性化上下文瘦身处方'
    )}`
  );
  out.push(
    `  ${t(lang, 'Before:', '优化前:')} ${c.red(formatUsd(rx.beforeMonthlyUsd) + '/mo')}   →   ` +
      `${t(lang, 'After:', '优化后:')} ${c.brightGreen(c.bold(formatUsd(rx.afterMonthlyUsd) + '/mo'))}   ` +
      c.green(`(-${formatUsd(rx.estimatedMonthlySavingsUsd)}/mo · -${formatPct(rx.estimatedSavingsPct)})`)
  );
  out.push(line);

  if (rx.actions.length === 0) {
    out.push(c.brightGreen(t(lang, '  Your setup is already lean! No urgent fixes needed.', '  你的配置已经非常精干，暂无急需瘦身项！')));
    out.push('');
    return out.join('\n');
  }

  for (let i = 0; i < rx.actions.length; i++) {
    const a = rx.actions[i];
    const badge = a.priority === 1 ? c.bgRed(' P1 ') : c.bgYellow(' P2 ');
    const autoTag = a.autoApplicable ? c.brightGreen(t(lang, ' [auto-fixable]', ' [可一键写入]')) : '';
    out.push(`  ${badge} ${c.bold(`${i + 1}. ${lang === 'zh' ? a.titleZh : a.titleEn}`)}${autoTag}`);
    out.push(`       ${c.dim(lang === 'zh' ? a.detailZh : a.detailEn)}`);
    if (a.commandHint) {
      out.push(`       ${c.cyan('$ ' + a.commandHint)}`);
    }
    if (a.targetPath) {
      out.push(`       ${c.dim(t(lang, 'Target:', '写入目标:') + ' ' + a.targetPath)}`);
    }
    out.push('');
  }

  out.push(line);
  if (applied) {
    if (applied.writtenFiles.length > 0) {
      out.push(
        c.brightGreen(
          `  ✓ ${t(lang, 'Applied diet rules to:', '已成功写入瘦身配置：')} ${applied.writtenFiles.join(', ')}`
        )
      );
    } else {
      out.push(c.dim(`  ${t(lang, 'No files changed (rules already present).', '无需修改（对应规则已存在）。')}`));
    }
  } else {
    out.push(
      `  ${c.dim(t(lang, 'Dry-run preview. To apply safe local ignore/deny patches automatically, run:', '当前为安全预览模式（未改动任何文件）。如需自动写入安全拦截配置，请执行：'))}`
    );
    out.push(`  ${c.cyan('npx tokenfat --fix --apply')}`);
  }
  out.push('');

  return out.join('\n');
}

function formatSignedUsd(amount: number): string {
  if (!Number.isFinite(amount) || Math.abs(amount) < 0.00005) return '$0.00';
  return `${amount < 0 ? '-' : '+'}${formatUsd(Math.abs(amount))}`;
}

function formatSignedTokens(n: number): string {
  if (!Number.isFinite(n) || Math.round(n) === 0) return '0';
  return `${n < 0 ? '-' : '+'}${formatTokens(Math.abs(n))}`;
}

export function renderGainReport(report: NetGainReport, lang: Lang): string {
  const out: string[] = [];
  const line = c.dim('─'.repeat(74));
  const winLabel =
    report.windowDays === 'all'
      ? t(lang, 'All time', '全量历史')
      : t(lang, `Last ${report.windowDays}d`, `近 ${report.windowDays} 天`);

  out.push('');
  out.push(
    `${c.bold(c.brightCyan('📈 tokenfat gain'))} ${c.dim(`v${VERSION}`)}  ${c.dim('•')}  ${t(
      lang,
      `Net Verified Savings Ledger (${winLabel})`,
      `实时净省账本（${winLabel}）`
    )}${report.isDemo ? '  ' + c.bgYellow(' DEMO ') : ''}`
  );
  out.push(
    c.dim(
      t(
        lang,
        `100% Local • Real Model Pricing (${report.compoundingAssumptions.pricingModelUsed}) • Self-Overhead Honestly Deducted`,
        `100% 纯本地 • 真实模型定价（${report.compoundingAssumptions.pricingModelUsed}）• 主动扣除自身启动税`
      )
    )
  );
  out.push(line);

  // Hero Net Verified Savings
  const netColor = report.isNetNegative ? c.brightRed : c.brightGreen;
  const netBadge = report.isNetNegative
    ? c.bgRed(t(lang, ' NET NEGATIVE ', ' 净收益为负 '))
    : c.bgGreen(t(lang, ' NET VERIFIED SAVINGS ', ' 净省收益 '));

  out.push(
    `  ${netBadge}   ${netColor(c.bold(formatSignedTokens(report.netSavedTokens) + ' tok'))}   ` +
      `${netColor(c.bold(`(${formatSignedUsd(report.netSavedUsd)})`))}`
  );
  out.push('');

  out.push(
    `  ${c.bold(padDisplayEnd(t(lang, 'Direct Saved:', '直接截省:'), 22))} ` +
      `${c.brightGreen(formatTokens(report.directSavedTokens).padStart(8))} tok  ` +
      `${c.green(formatUsd(report.directSavedUsd).padStart(8))}  ` +
      `${c.dim(
        t(
          lang,
          `(${report.savingEventsCount} saving event(s)${report.anchorsSaved + report.anchorsRestored > 0 ? ` · ${report.anchorsSaved} anchors saved / ${report.anchorsRestored} restored` : ''})`,
          `（${report.savingEventsCount} 次有效拦截/压缩${report.anchorsSaved + report.anchorsRestored > 0 ? ` · ${report.anchorsSaved} 次锚点写入 / ${report.anchorsRestored} 次注回` : ''}）`
        )
      )}`
  );
  out.push(
    `  ${c.bold(padDisplayEnd(t(lang, 'Compounded Carry:', '保守复利估算:'), 22))} ` +
      `${c.cyan(('+' + formatTokens(report.compoundedCarryTokens)).padStart(8))} tok  ` +
      `${c.cyan(('+' + formatUsd(report.compoundedCarryUsd)).padStart(8))}  ` +
      `${c.dim(
        t(
          lang,
          `(×${report.compoundingAssumptions.effectiveAvgRemainingTurns} cached turns → ${report.compoundingAssumptions.effectiveMultiplier}× gross)`,
          `（保守 ${report.compoundingAssumptions.effectiveAvgRemainingTurns} 轮缓存复利 → 总计 ${report.compoundingAssumptions.effectiveMultiplier}×）`
        )
      )}`
  );
  out.push(
    `  ${c.bold(padDisplayEnd(t(lang, 'Gross Saved Total:', '毛省总额:'), 22))} ` +
      `${c.bold(formatTokens(report.grossSavedTokens).padStart(8))} tok  ` +
      `${c.bold(formatUsd(report.grossSavedUsd).padStart(8))}`
  );

  const oh = report.selfOverhead;
  const mcpTag =
    oh.mcpMode === 'legacy'
      ? c.brightRed(t(lang, `legacy MCP ${oh.mcpTokensPerTurn}t`, `旧版常驻MCP ${oh.mcpTokensPerTurn}t`))
      : oh.mcpMode === 'router'
        ? c.cyan(t(lang, `router MCP ${oh.mcpTokensPerTurn}t`, `路由MCP ${oh.mcpTokensPerTurn}t`))
        : c.brightGreen(t(lang, '0 MCP', '0 MCP'));

  out.push(
    `  ${c.bold(padDisplayEnd(t(lang, 'Self-Tax Deducted:', '扣除自身启动税:'), 22))} ` +
      `${c.yellow(('-' + formatTokens(report.selfOverheadTokens)).padStart(8))} tok  ` +
      `${c.yellow(('-' + formatUsd(report.selfOverheadUsd)).padStart(8))}  ` +
      `${c.dim(`(${oh.tokensPerTurn}t/turn × ${oh.windowTurns} turns · hygiene ${oh.hygieneTokensPerTurn}t + skill ${oh.skillTokensPerTurn}t + `)}${mcpTag}${c.dim(')')}`
  );

  if (report.shellActivity && report.shellActivity.shellCommands > 0) {
    const { shellCommands, agentTrimmed } = report.shellActivity;
    const pct = Math.round((agentTrimmed / shellCommands) * 100);
    out.push(
      `  ${c.bold(padDisplayEnd(t(lang, 'Agent Self-Trimmed:', 'AI 自行截断:'), 22))} ` +
        `${c.dim(
          t(
            lang,
            `${agentTrimmed.toLocaleString('en-US')} / ${shellCommands.toLocaleString('en-US')} shell cmds (${pct}%, | tail / | head / | grep…) · not counted as savings`,
            `${agentTrimmed.toLocaleString('en-US')} / ${shellCommands.toLocaleString('en-US')} 条命令（${pct}%，| tail / | head / | grep…）· 不计入节省`
          )
        )}`
    );
  }

  out.push(
    `  ${c.dim(
      'ℹ ' + (lang === 'zh' ? report.compoundingAssumptions.noteZh : report.compoundingAssumptions.noteEn)
    )}`
  );

  if (report.remediationHint) {
    out.push('');
    out.push(
      `  ${report.selfOverhead.hasLegacyMcp || report.isNetNegative ? c.bgRed(' ACTION ') : c.bgYellow(' TIP ')} ` +
        `${c.brightYellow(lang === 'zh' ? report.remediationHint.zh : report.remediationHint.en)}`
    );
  }

  out.push(line);

  // Breakdown by compressor / event type
  if (report.byCompressor.length === 0) {
    out.push(
      c.dim(
        t(
          lang,
          '  No savings events recorded in this window yet (~/.tokenfat/savings.jsonl).',
          '  当前周期内 ~/.tokenfat/savings.jsonl 暂无拦截或压缩记录。'
        )
      )
    );
    out.push(
      c.dim(
        t(
          lang,
          '  Tip: Run `npx tokenfat --cure --apply` to activate zero-MCP shields, or `npx tokenfat gain --demo` to preview.',
          '  提示：运行 `npx tokenfat --cure --apply --zh` 启用零 MCP 压缩守卫，或运行 `npx tokenfat gain --demo --zh` 查看演示。'
        )
      )
    );
  } else {
    out.push(
      c.bold(t(lang, '1. BREAKDOWN BY EVENT TYPE / COMPRESSOR', '1. 按事件类型 / 压缩器分类明细'))
    );
    const maxTok = Math.max(...report.byCompressor.map((x) => x.grossSavedTokens), 1);
    for (const item of report.byCompressor.slice(0, 8)) {
      const label = padDisplayEnd(
        truncate(
          item.compressor !== item.kind
            ? `${item.compressor} (${gainKindLabel(item.kind, lang)})`
            : gainKindLabel(item.kind, lang),
          28
        ),
        28
      );
      const barStr =
        item.grossSavedTokens > 0
          ? c.brightGreen(bar(item.grossSavedTokens / maxTok, 14))
          : c.dim(bar(0, 14));
      out.push(
        `  ${label} ${barStr} ${c.bold(formatTokens(item.grossSavedTokens).padStart(7))} tok  ` +
          `${c.green(formatUsd(item.grossSavedUsd).padStart(7))}  ` +
          `${c.dim(`(direct ${formatTokens(item.directSavedTokens)} · ${item.eventsCount}x)`)}`
      );
    }
  }

  // Top 5 single biggest interceptions
  if (report.topEvents.length > 0) {
    out.push('');
    out.push(c.bold(t(lang, '2. TOP 5 SINGLE INTERCEPTIONS', '2. Top 5 单次最大拦截战绩')));
    report.topEvents.slice(0, 5).forEach((ev, idx) => {
      const targetStr = truncate(ev.target || ev.kind, 32);
      const modelTag = ev.model ? ` · ${ev.model}` : '';
      out.push(
        `  ${c.dim(`${idx + 1}.`)} ${c.brightGreen(c.bold(formatTokens(ev.directSavedTokens).padStart(7)))} ${c.dim('direct')} ` +
          `${c.dim('→')} ${c.cyan(formatTokens(ev.grossSavedTokens).padStart(7))} ${c.dim('gross')}  ` +
          `${c.green(formatUsd(ev.grossSavedUsd).padStart(7))}  ` +
          `${c.bold(ev.compressor)} ${c.cyan(targetStr)} ` +
          `${c.dim(`[${formatDateShort(ev.ts)}${modelTag}]`)}`
      );
    });
  }

  // Ledger health footer
  const lh = report.ledgerHealth;
  out.push('');
  out.push(line);
  out.push(
    c.dim(
      `  ${t(lang, 'Ledger:', '账本状态:')} savings.jsonl ${formatBytes(lh.activeBytes)} / ${formatBytes(lh.maxBytes)}` +
        (lh.compactionCount > 0
          ? ` · ${t(
              lang,
              `archived ${lh.totalArchivedRecords} rec (${lh.compactionCount} compactions, ${formatBytes(lh.archiveBytes)})`,
              `已归档 ${lh.totalArchivedRecords} 条（压缩 ${lh.compactionCount} 次，${formatBytes(lh.archiveBytes)}）`
            )}`
          : ` · ${lh.activeRecords} ${t(lang, 'active record(s)', '条活跃记录')}`) +
        `  ·  ${c.cyan('npx tokenfat --compare')}`
    )
  );
  out.push('');
  return out.join('\n');
}

export function renderSnapshotConfirmation(snapshot: BaselineSnapshot, lang: Lang): string {
  const out: string[] = [];
  const line = c.dim('─'.repeat(70));
  out.push('');
  out.push(
    `${c.bold(c.brightGreen('📸 tokenfat --snapshot'))}  ${c.dim('•')}  ${t(
      lang,
      'Permanent Baseline Snapshot Frozen',
      '永久基线快照已冻结写入 ~/.tokenfat/baselines.json'
    )}`
  );
  out.push(line);
  out.push(`  ${c.bold('ID / Label:')}     ${c.cyan(snapshot.id)} (${snapshot.label})`);
  out.push(
    `  ${c.bold(t(lang, 'Sample:', '样本规模:'))}         ${snapshot.forensicSessions} ${t(lang, 'forensic sessions', '个可审计会话')} / ${snapshot.totalTurns} ${t(lang, 'turns', '轮')} (${snapshot.windowDays}d)`
  );
  out.push(
    `  ${c.bold(t(lang, 'Context / Cost:', '上下文/成本:'))}  avg ${c.bold(formatTokens(snapshot.avgContextTokensPerTurn))}/turn · elephant ${formatPct(snapshot.elephantSharePct)} · avg ${formatUsd(snapshot.avgCostPerSessionUsd)}/sess`
  );
  out.push(
    `  ${c.bold(t(lang, 'Cache / Tool:', '缓存/复利:'))}    cache hit ${c.cyan(formatPct(snapshot.cacheHitRatePct))} · tool compound ${formatPct(snapshot.toolCompoundSharePct)} · grade ${snapshot.grade} (${formatPct(snapshot.fatPct)} fat)`
  );
  out.push(
    `  ${c.bold(t(lang, 'Self-Overhead:', '当前自身税:'))}  ${snapshot.selfOverheadTokensPerTurn} tok/turn`
  );
  out.push(line);
  out.push(
    c.dim(
      `  ${t(lang, 'Immune to 30-day client log rotation. Run `npx tokenfat --compare` anytime to compare against this baseline.', '彻底免疫 30 天客户端日志轮转丢失。之后随时运行 `npx tokenfat --compare --zh` 即可与本基线严谨对比。')}`
    )
  );
  out.push('');
  return out.join('\n');
}

const MCP_DIET_SKIP_LABELS: Record<McpDietSkipReason, [string, string]> = {
  'builtin-self': ['built-in', '内置自身'],
  disabled: ['disabled', '已禁用'],
  'http-only': ['remote HTTP/SSE kept', '远程 HTTP/SSE 保留原样'],
  'below-threshold': ['below threshold', '低于阈值'],
  'not-selected': ['not in --servers', '未在 --servers 中'],
  'jsonc-protected': ['JSONC/comment file protected', 'JSONC/注释文件安全跳过'],
  'missing-file': ['config file missing', '配置文件缺失'],
  'not-found': ['entry not found', '条目未找到'],
  'write-error': ['write failed', '写入失败'],
};

/**
 * Renders the `--diet-mcp` (preview or `--apply`) Lazy MCP Proxy migration report (EN / ZH).
 * Before: N servers / M tools / X tok  ->  After: 1 proxy / 2 meta-tools / <=160 tok.
 */
export function renderMcpDietReport(result: McpDietExecutionResult, lang: Lang): string {
  const { plan } = result;
  const out: string[] = [];
  const line = c.dim('─'.repeat(70));
  const isPreview = !result.applied;
  out.push('');
  out.push(
    `${c.bold(c.brightCyan('🪶 tokenfat --diet-mcp'))}  ${c.dim('•')}  ${t(
      lang,
      isPreview ? 'Lazy MCP Proxy Diet (dry-run preview, nothing written)' : 'Lazy MCP Proxy Diet (applied)',
      isPreview ? 'Lazy MCP Proxy 一键瘦身（安全预览，未写入任何文件）' : 'Lazy MCP Proxy 一键瘦身（已应用）'
    )}`
  );
  out.push(line);

  if (plan.candidates.length === 0) {
    out.push(
      c.yellow(
        `  ${t(
          lang,
          `No stdio MCP server qualifies for proxying (threshold >= ${plan.minTokens} tok/turn${plan.selectedServersFilter ? `, --servers ${plan.selectedServersFilter.join(',')}` : ''}).`,
          `没有符合托管条件的 stdio MCP 服务器（阈值 >= ${plan.minTokens} tok/turn${plan.selectedServersFilter ? `，--servers ${plan.selectedServersFilter.join(',')}` : ''}）。`
        )}`
      )
    );
  } else {
    const toolsPrefix = plan.beforeToolCountEstimated ? '~' : '';
    const srvUnit = t(lang, plan.beforeServerCount === 1 ? 'server' : 'servers', '个服务器');
    const toolUnit = t(lang, plan.beforeToolCount === 1 ? 'tool' : 'tools', '个工具');
    out.push(
      `  ${c.bold(t(lang, 'Before:', '迁移前:'))}  ${c.brightRed(String(plan.beforeServerCount))} ${srvUnit} / ${c.brightRed(`${toolsPrefix}${plan.beforeToolCount}`)} ${toolUnit} / ${c.brightRed(formatTokens(plan.beforeTokensPerTurn))} tok/turn`
    );
    out.push(
      `  ${c.bold(t(lang, 'After:', '迁移后:'))}   ${c.brightGreen(String(plan.afterProxyCount))} ${t(lang, 'proxy', '个代理')} / ${c.brightGreen(String(plan.afterToolCount))} ${t(lang, 'meta-tools', '个元工具')} / ${c.brightGreen(String(plan.afterTokensPerTurn))} tok/turn (<=160)`
    );
    out.push(
      `  ${c.bold(t(lang, 'Saved:', '每轮节省:'))}   ${c.bold(c.brightGreen(`-${formatTokens(plan.savedTokensPerTurn)} tok/turn`))}  (${c.brightGreen(`-${formatPct(plan.reductionPct)}`)})`
    );
    out.push(line);
    out.push(`  ${c.bold(t(lang, 'Servers moved behind tokenfat-proxy:', '托管至 tokenfat-proxy 的服务器:'))}`);
    for (const cand of plan.candidates) {
      out.push(
        `   ${c.cyan('•')} ${padDisplayEnd(cand.name, 22)} ${c.dim(cand.agent.padEnd(11))} ${formatMcpMeasurement(cand.estimatedSchemaTokens, cand.toolCount, cand.measurementSource, lang, 'tok/turn')}`
      );
    }
  }

  const skipped = result.skipped.filter((s) => s.reasonCode !== 'builtin-self');
  if (skipped.length > 0) {
    out.push(`  ${c.bold(t(lang, 'Kept untouched:', '保留原样:'))}`);
    for (const sk of skipped.slice(0, 20)) {
      const [en, zh] = MCP_DIET_SKIP_LABELS[sk.reasonCode] ?? [sk.reasonCode, sk.reasonCode];
      out.push(`   ${c.dim('·')} ${padDisplayEnd(sk.name, 22)} ${c.dim(sk.agent.padEnd(11))} ${c.dim(t(lang, en, zh))}`);
    }
    if (skipped.length > 20) out.push(c.dim(`   … +${skipped.length - 20}`));
  }

  for (const w of result.warnings) {
    const localizedWarning =
      lang === 'zh'
        ? w.replace(
            /^Pre-indexing probe for "([^"]+)" did not complete \((.+)\); index will be built lazily on first mcp_search\.$/,
            '预建索引探测 "$1" 未完成（$2）；首次调用 mcp_search 时将自动懒加载索引。'
          )
        : w;
    out.push(c.yellow(`  ⚠ ${localizedWarning}`));
  }

  out.push(line);
  if (isPreview) {
    out.push(
      c.dim(
        `  ${t(
          lang,
          plan.candidates.length > 0
            ? 'Dry-run only. Add --apply to migrate (atomic backup; 100% reversible via --undiet-mcp or --uncure).'
            : 'Tune with --min-tokens <n> or --servers <a,b>.',
          plan.candidates.length > 0
            ? '仅预览。加 --apply 执行迁移（原子备份；随时可用 --undiet-mcp 或 --uncure 无损还原）。'
            : '可用 --min-tokens <n> 或 --servers <a,b> 调整筛选。'
        )}`
      )
    );
  } else if (result.migrated.length > 0) {
    out.push(
      c.brightGreen(
        `  ✓ ${t(
          lang,
          `Migrated ${result.migrated.length} server entr${result.migrated.length === 1 ? 'y' : 'ies'} into ${result.proxyConfigPath}`,
          `已将 ${result.migrated.length} 个服务器条目托管至 ${result.proxyConfigPath}`
        )}`
      )
    );
    for (const f of result.updatedFiles) out.push(c.dim(`    ${t(lang, 'updated', '已更新')}: ${f}`));
    out.push(c.dim(`    ${t(lang, 'backup', '备份')}: ${result.backupPath}`));
    out.push(c.dim(`  ${t(lang, 'Restart your MCP clients. Undo anytime: npx tokenfat --undiet-mcp', '请重启 MCP 客户端。随时还原：npx tokenfat --undiet-mcp --zh')}`));
  }
  out.push('');
  return out.join('\n');
}

export function renderMcpUndietReport(res: McpDietRestoreResult, lang: Lang): string {
  const out: string[] = [];
  if (res.restored.length === 0 && res.proxiesRemoved.length === 0 && res.skipped.length === 0 && res.failed.length === 0) {
    out.push(c.yellow(t(lang, 'No --diet-mcp backup found; nothing to restore.', '未找到 --diet-mcp 备份，无需还原。')));
    return out.join('\n');
  }
  out.push(
    c.brightGreen(
      `✓ ${t(
        lang,
        `Restored ${res.restored.length} MCP server(s); removed tokenfat-proxy from ${res.proxiesRemoved.length} config(s)`,
        `已无损还原 ${res.restored.length} 个 MCP 服务器；已从 ${res.proxiesRemoved.length} 处配置移除 tokenfat-proxy`
      )}`
    )
  );
  for (const sk of res.skipped) out.push(c.yellow(`  ⚠ ${sk.name} (${sk.agent}): ${sk.reason}`));
  for (const f of res.failed) out.push(c.yellow(`  ⚠ ${f}`));
  return out.join('\n');
}
