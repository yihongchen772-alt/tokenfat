import type { AuditReport, Lang } from '../types.js';
import { VERSION } from '../version.js';
import { gradeLabel, t } from '../i18n.js';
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

  // 6. Zombie MCPs / Skills & Security Alerts
  const zombieMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');
  const zombieSkills = report.zombieAssets.filter((z) => z.kind === 'skill');
  if (zombieMcps.length > 0 || zombieSkills.length > 0 || report.staticAudit.secretLeaks.length > 0) {
    out.push(
      c.bold(
        t(
          lang,
          '6. ZOMBIE CONFIGS & SECURITY CHECK (STATIC × LOG CROSS-AUDIT)',
          '6. 僵尸配置捉鬼 & 安全红灯（静态配置 × 历史日志交叉审计）'
        )
      )
    );
    if (zombieMcps.length > 0) {
      const names = zombieMcps.slice(0, 6).map((z) => `${z.name}(${z.agent})`).join(', ');
      const extra = zombieMcps.length > 6 ? ` +${zombieMcps.length - 6}` : '';
      out.push(
        `  ${c.yellow('⚠')} ${t(
          lang,
          `${zombieMcps.length} Zombie MCP(s) with 0 calls in ${report.windowDays}d:`,
          `发现 ${zombieMcps.length} 个僵尸 MCP（近 ${report.windowDays} 天 0 次调用）：`
        )} ${c.bold(names + extra)}`
      );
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
