import fs from 'node:fs';
import type { AuditReport, FatGrade, Lang } from '../types.js';
import { gradeLabel, t } from '../i18n.js';
import {
  escapeXml,
  formatBytes,
  formatPct,
  formatTokens,
  formatUsd,
  truncate,
} from '../utils/format.js';

function gradeColors(
  grade: FatGrade,
  hasData: boolean
): { bg: string; softBg: string; fg: string; ringStart: string; ringEnd: string } {
  if (!hasData) {
    return { bg: '#8e8e93', softBg: '#f2f2f7', fg: '#636366', ringStart: '#c7c7cc', ringEnd: '#8e8e93' };
  }
  switch (grade) {
    case 'A':
      return { bg: '#34c759', softBg: '#e6f9ec', fg: '#1e9e49', ringStart: '#34c759', ringEnd: '#30d158' };
    case 'B':
      return { bg: '#007aff', softBg: '#e5f1ff', fg: '#0066d6', ringStart: '#34c759', ringEnd: '#007aff' };
    case 'C':
      return { bg: '#ff9500', softBg: '#fff4e5', fg: '#cc7700', ringStart: '#ffcc00', ringEnd: '#ff9500' };
    case 'D':
      return { bg: '#ff6b00', softBg: '#fff0e6', fg: '#d95300', ringStart: '#ff9500', ringEnd: '#ff3b30' };
    case 'F':
      return { bg: '#ff3b30', softBg: '#ffebe9', fg: '#d70015', ringStart: '#ff9500', ringEnd: '#ff3b30' };
  }
}

const ROW_HIG_COLORS = ['#ff3b30', '#ff9500', '#007aff', '#af52de', '#34c759'];

/**
 * Generates an Apple iOS / Apple Health inspired "Token Nutrition Facts" scorecard SVG.
 * Crisp pearl backdrop, frosted squircle cards, Apple Activity Ring gauge, and HIG typography.
 */
export function renderNutritionCardSvg(report: AuditReport, lang: Lang): string {
  const W = 880;
  const H = 1160;
  const pad = 44;
  const innerW = W - pad * 2;
  const hasData = report.totalSessions > 0 || Boolean(report.staticAudit.cursorDisk);
  const gc = gradeColors(report.grade, hasData);

  const fontSans =
    lang === 'zh'
      ? "'PingFang SC', 'SF Pro Display', 'Hiragino Sans GB', 'Noto Sans CJK SC', -apple-system, sans-serif"
      : "'SF Pro Display', 'Helvetica Neue', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif";
  const fontMono = "'SF Mono', 'JetBrains Mono', 'Menlo', 'Consolas', monospace";

  const title = t(lang, 'Token Nutrition Facts', 'Token 营养成分体检单');
  const subtitle = t(
    lang,
    `${report.totalSessions} Sessions · ${report.totalTurns} Turns · Last ${report.windowDays} Days`,
    `${report.totalSessions} 个会话 · ${report.totalTurns} 轮对话 · 近 ${report.windowDays} 天`
  );
  const agentsList =
    report.agentSummaries.map((a) => a.label).join('  ·  ') || 'Claude Code · Antigravity · Codex · Gemini CLI · Cursor';

  const personaBadge = hasData ? report.persona.badge : 'EMPTY';
  const personaTitle = hasData
    ? lang === 'zh'
      ? report.persona.titleZh
      : report.persona.titleEn
    : t(lang, 'No Local Sessions Found', '暂未扫到本地会话');
  const personaRoast = hasData
    ? truncate(lang === 'zh' ? report.persona.roastZh : report.persona.roastEn, lang === 'zh' ? 40 : 105)
    : t(lang, 'Run `npx tokenfat --demo` to preview, or expand `--days 90`.', '可运行 `npx tokenfat --demo --zh` 预览效果，或加大 `--days 90`。');

  // Activity Ring math: r=64 -> circumference = 402.1
  const ringCirc = 402.1;
  const ringDash = hasData
    ? Math.max(24, Math.min(ringCirc, Math.round((report.fatPct / 100) * ringCirc)))
    : 0;

  // Top 5 waste categories inside iOS inset grouped container
  const rows = report.categories.slice(0, 5);
  const maxRowCost = Math.max(...rows.map((r) => r.wastedCostUsd), 0.01);

  let rowsSvg = '';
  if (rows.length === 0) {
    rowsSvg = `
      <text x="${W / 2}" y="610" text-anchor="middle" font-family="${fontSans}" font-size="17" font-weight="700" fill="#6e6e73">${escapeXml(
        hasData
          ? t(lang, 'Zero significant waste categories detected — super clean!', '未检出明显浪费项，非常健康！')
          : t(lang, `No agent sessions found in the last ${report.windowDays} days`, `近 ${report.windowDays} 天未检测到本地 Agent 会话`)
      )}</text>
      <text x="${W / 2}" y="638" text-anchor="middle" font-family="${fontMono}" font-size="13" fill="#86868b">${escapeXml(
        t(lang, 'Tip: npx tokenfat --demo --card', '提示：npx tokenfat --demo --zh --card')
      )}</text>`;
  } else {
    let rowY = 486;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const dotColor = ROW_HIG_COLORS[i % ROW_HIG_COLORS.length];
      const label = escapeXml(truncate(lang === 'zh' ? r.labelZh : r.labelEn, 26));
      const pctStr = escapeXml(formatPct(r.shareOfWastePct));
      const costStr = escapeXml(formatUsd(r.wastedCostUsd));
      const tokStr = escapeXml(`${formatTokens(r.wastedTokens)} tok · ${r.incidentCount}x`);
      const barW = Math.max(10, Math.round((r.wastedCostUsd / maxRowCost) * 165));

      rowsSvg += `
        <g transform="translate(0, ${rowY})">
          <circle cx="${pad + 46}" cy="-5" r="5.5" fill="${dotColor}"/>
          <text x="${pad + 64}" y="0" font-family="${fontSans}" font-size="17" font-weight="700" fill="#1d1d1f">${label}</text>
          <text x="${pad + 64}" y="20" font-family="${fontMono}" font-size="12" fill="#86868b">${tokStr}</text>
          <rect x="${pad + 392}" y="-11" width="165" height="11" rx="5.5" fill="#e5e5ea"/>
          <rect x="${pad + 392}" y="-11" width="${barW}" height="11" rx="5.5" fill="${dotColor}"/>
          <text x="${W - pad - 110}" y="0" text-anchor="end" font-family="${fontMono}" font-size="17" font-weight="800" fill="#1d1d1f">${costStr}</text>
          <text x="${W - pad - 42}" y="0" text-anchor="end" font-family="${fontMono}" font-size="15" font-weight="600" fill="#6e6e73">${pctStr}</text>
          ${i < rows.length - 1 ? `<line x1="${pad + 64}" y1="33" x2="${W - pad - 42}" y2="33" stroke="#e5e5ea" stroke-width="1"/>` : ''}
        </g>`;
      rowY += 58;
    }
  }

  // Highlight Box 1: Most Expensive Single Prompt
  const expPrompt = report.mostExpensivePrompt;
  const promptQuote = expPrompt
    ? escapeXml(`"${truncate(expPrompt.promptText, lang === 'zh' ? 28 : 44)}"`)
    : escapeXml(t(lang, 'No single-message blowups detected', '未检测到单句天价消费'));
  const promptPrice = expPrompt ? escapeXml(formatUsd(expPrompt.turnCostUsd)) : '$0.00';
  const promptHeader = expPrompt
    ? `${escapeXml(t(lang, 'MOST EXPENSIVE SINGLE MESSAGE', '本期最贵一句废话'))}  ·  ${escapeXml(`${expPrompt.agent.toUpperCase()}  ·  ${expPrompt.projectName}  ·  CTX ${formatTokens(expPrompt.contextTokens)}`)}`
    : escapeXml(t(lang, 'MOST EXPENSIVE SINGLE MESSAGE', '本期最贵一句废话'));

  // Highlight Box 2: Zombie MCPs / Cursor Disk / Secret Alert (consistent unique count!)
  const zombieMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');
  const uniqueZombieNames = [...new Set(zombieMcps.map((z) => z.name))];
  const zombieLine =
    uniqueZombieNames.length > 0
      ? escapeXml(
          t(
            lang,
            `${uniqueZombieNames.length} Zombie MCP(s) (0 calls): ${uniqueZombieNames.slice(0, 5).join(', ')}${uniqueZombieNames.length > 5 ? ` +${uniqueZombieNames.length - 5}` : ''}`,
            `${uniqueZombieNames.length} 个僵尸 MCP（0 调用）：${uniqueZombieNames.slice(0, 5).join(', ')}${uniqueZombieNames.length > 5 ? ` +${uniqueZombieNames.length - 5}` : ''}`
          )
        )
      : escapeXml(t(lang, '0 Zombie MCPs — clean config', '0 个僵尸 MCP，配置很干净'));

  const extraLine = report.staticAudit.cursorDisk
    ? escapeXml(
        t(
          lang,
          `Cursor state.vscdb: ${formatBytes(report.staticAudit.cursorDisk.sizeBytes)} (${report.staticAudit.cursorDisk.status.toUpperCase()})`,
          `Cursor 本地库体积：${formatBytes(report.staticAudit.cursorDisk.sizeBytes)}（${report.staticAudit.cursorDisk.status.toUpperCase()}）`
        )
      )
    : report.staticAudit.secretLeaks.length > 0
      ? escapeXml(
          t(
            lang,
            `SECURITY: ${report.staticAudit.secretLeaks.length} potential plaintext secret(s) detected in local config`,
            `安全红灯：本地配置检出 ${report.staticAudit.secretLeaks.length} 处疑似明文密钥`
          )
        )
      : escapeXml(
          t(
            lang,
            `Cache Hit Rate: ${formatPct(report.cacheHitRatePct)}  ·  Static Context: ${formatTokens(report.staticAudit.totalStaticTokens)} tok`,
            `全局缓存命中率：${formatPct(report.cacheHitRatePct)}  ·  静态配置体积：${formatTokens(report.staticAudit.totalStaticTokens)} tok`
          )
        );

  const rx = report.prescription;
  const dietBeforeAfter = escapeXml(
    t(
      lang,
      `DIET PROJECTION:  ${formatUsd(rx.beforeMonthlyUsd)}/mo  ->  ${formatUsd(rx.afterMonthlyUsd)}/mo  (Save ${formatUsd(rx.estimatedMonthlySavingsUsd)}/mo · -${formatPct(rx.estimatedSavingsPct)})`,
      `主动治疗预计：${formatUsd(rx.beforeMonthlyUsd)}/月  ->  ${formatUsd(rx.afterMonthlyUsd)}/月  （月省 ${formatUsd(rx.estimatedMonthlySavingsUsd)} · -${formatPct(rx.estimatedSavingsPct)}）`
    )
  );

  const gradeText = hasData ? report.grade : '—';
  const gradeSubtext = hasData ? gradeLabel(report.grade, lang) : t(lang, 'NO DATA', '无数据');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="iosBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#f5f5f7"/>
      <stop offset="55%" stop-color="#f7f9fc"/>
      <stop offset="100%" stop-color="#ecf2fa"/>
    </linearGradient>
    <radialGradient id="orbA" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#007aff" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="#007aff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="orbB" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${gc.ringEnd}" stop-opacity="0.12"/>
      <stop offset="100%" stop-color="${gc.ringEnd}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${gc.ringStart}"/>
      <stop offset="100%" stop-color="${gc.ringEnd}"/>
    </linearGradient>
    <filter id="iosCardShadow" x="-10%" y="-10%" width="120%" height="122%">
      <feDropShadow dx="0" dy="18" stdDeviation="24" flood-color="#1d1d1f" flood-opacity="0.09"/>
    </filter>
  </defs>

  <!-- Apple Pearl Canvas + Luminous Pastel Orbs -->
  <rect width="${W}" height="${H}" fill="url(#iosBg)"/>
  <circle cx="140" cy="140" r="340" fill="url(#orbA)"/>
  <circle cx="${W - 120}" cy="${H - 160}" r="360" fill="url(#orbB)"/>

  <!-- Main Floating iOS Card -->
  <rect x="${pad}" y="${pad}" width="${innerW}" height="${H - pad * 2}" rx="34" fill="#ffffff" stroke="#e5e5ea" stroke-width="1.4" filter="url(#iosCardShadow)"/>

  <!-- Header -->
  <text x="${pad + 34}" y="${pad + 60}" font-family="${fontSans}" font-size="36" font-weight="800" letter-spacing="-0.8" fill="#1d1d1f">${escapeXml(title)}</text>
  <rect x="${W - pad - 144}" y="${pad + 30}" width="110" height="34" rx="17" fill="#1d1d1f"/>
  <text x="${W - pad - 89}" y="${pad + 52}" text-anchor="middle" font-family="${fontMono}" font-size="13.5" font-weight="800" fill="#ffffff">tokenfat</text>

  <text x="${pad + 34}" y="${pad + 89}" font-family="${fontSans}" font-size="15.5" font-weight="600" fill="#6e6e73">${escapeXml(subtitle)}</text>
  <text x="${pad + 34}" y="${pad + 112}" font-family="${fontMono}" font-size="12.5" fill="#86868b">${escapeXml(truncate(agentsList, 76))}</text>

  <line x1="${pad + 34}" y1="${pad + 132}" x2="${W - pad - 34}" y2="${pad + 132}" stroke="#e5e5ea" stroke-width="1.5"/>

  <!-- Hero Apple Activity Ring + Metrics -->
  <g transform="translate(${pad + 104}, ${pad + 220})">
    <circle cx="0" cy="0" r="64" fill="none" stroke="#f2f2f7" stroke-width="18"/>
    ${ringDash > 0 ? `<circle cx="0" cy="0" r="64" fill="none" stroke="url(#ringGrad)" stroke-width="18" stroke-linecap="round" stroke-dasharray="${ringDash} ${ringCirc}" transform="rotate(-90)"/>` : ''}
    <text x="0" y="6" text-anchor="middle" font-family="${fontSans}" font-size="26" font-weight="800" fill="#1d1d1f">${escapeXml(hasData ? formatPct(report.fatPct) : '—')}</text>
    <text x="0" y="25" text-anchor="middle" font-family="${fontSans}" font-size="10.5" font-weight="700" fill="#86868b">${escapeXml(t(lang, 'FAT', '含脂率'))}</text>
  </g>

  <text x="${pad + 204}" y="${pad + 186}" font-family="${fontSans}" font-size="13.5" font-weight="700" fill="#86868b">${escapeXml(t(lang, 'PURE WASTE / TOTAL SPEND', '纯冤枉钱 / 总账单'))}</text>
  <text x="${pad + 204}" y="${pad + 234}" font-family="${fontMono}" font-size="38" font-weight="800" letter-spacing="-1" fill="${gc.bg}">${escapeXml(formatUsd(report.totalWastedCostUsd))} <tspan font-size="22" fill="#86868b" font-weight="600">/ ${escapeXml(formatUsd(report.totalCostUsd))}</tspan></text>
  <text x="${pad + 204}" y="${pad + 266}" font-family="${fontSans}" font-size="14" font-weight="600" fill="#3a3a3c">${escapeXml(t(lang, `Cache Hit ${formatPct(report.cacheHitRatePct)}  ·  ${formatTokens(report.totalTokens)} tokens`, `缓存命中率 ${formatPct(report.cacheHitRatePct)}  ·  共 ${formatTokens(report.totalTokens)} tok`))}</text>

  <!-- Apple Grade Badge Pill -->
  <rect x="${W - pad - 166}" y="${pad + 162}" width="132" height="96" rx="22" fill="${gc.softBg}"/>
  <text x="${W - pad - 100}" y="${pad + 188}" text-anchor="middle" font-family="${fontSans}" font-size="11" font-weight="800" fill="${gc.fg}">${escapeXml(t(lang, 'FAT GRADE', '体脂等级'))}</text>
  <text x="${W - pad - 100}" y="${pad + 232}" text-anchor="middle" font-family="${fontSans}" font-size="44" font-weight="900" fill="${gc.bg}">${escapeXml(gradeText)}</text>
  <text x="${W - pad - 100}" y="${pad + 250}" text-anchor="middle" font-family="${fontSans}" font-size="10.5" font-weight="700" fill="${gc.fg}">${escapeXml(gradeSubtext)}</text>

  <!-- Roast Persona Dark Apple Pill -->
  <rect x="${pad + 30}" y="${pad + 302}" width="${innerW - 60}" height="68" rx="20" fill="#1d1d1f"/>
  <rect x="${pad + 46}" y="${pad + 317}" width="78" height="24" rx="12" fill="${gc.bg}"/>
  <text x="${pad + 85}" y="${pad + 333}" text-anchor="middle" font-family="${fontMono}" font-size="11" font-weight="800" fill="#ffffff">${escapeXml(personaBadge)}</text>
  <text x="${pad + 136}" y="${pad + 335}" font-family="${fontSans}" font-size="17" font-weight="700" fill="#ffffff">${escapeXml(personaTitle)}</text>
  <text x="${pad + 46}" y="${pad + 357}" font-family="${fontSans}" font-size="13.5" fill="#a1a1a6">${escapeXml(personaRoast)}</text>

  <!-- Section Title -->
  <text x="${pad + 34}" y="${pad + 404}" font-family="${fontSans}" font-size="13.5" font-weight="800" fill="#007aff" letter-spacing="0.4">${escapeXml(t(lang, 'WASTE INGREDIENT BREAKDOWN', '主要「长胖成分」法医明细'))}</text>
  <text x="${W - pad - 110}" y="${pad + 404}" text-anchor="end" font-family="${fontMono}" font-size="12" font-weight="700" fill="#86868b">${escapeXml(t(lang, 'WASTED', '浪费'))}</text>
  <text x="${W - pad - 42}" y="${pad + 404}" text-anchor="end" font-family="${fontMono}" font-size="12" font-weight="700" fill="#86868b">${escapeXml(t(lang, 'SHARE', '占比'))}</text>

  <!-- iOS Inset Grouped Table Surface -->
  <rect x="${pad + 30}" y="${pad + 416}" width="${innerW - 60}" height="304" rx="22" fill="#f5f5f7"/>
  ${rowsSvg}

  <!-- Callout 1: Most Expensive Single Prompt -->
  <rect x="${pad + 30}" y="784" width="${innerW - 60}" height="82" rx="22" fill="#fff2f2" stroke="#ffd6d6" stroke-width="1.2"/>
  <text x="${pad + 50}" y="812" font-family="${fontMono}" font-size="11.5" font-weight="800" fill="#ff3b30">${promptHeader}</text>
  <text x="${pad + 50}" y="848" font-family="${fontSans}" font-size="22" font-weight="800" fill="#1d1d1f">${promptQuote}</text>
  <rect x="${W - pad - 150}" y="810" width="102" height="36" rx="18" fill="#ff3b30"/>
  <text x="${W - pad - 99}" y="833" text-anchor="middle" font-family="${fontMono}" font-size="16" font-weight="900" fill="#ffffff">${promptPrice}</text>

  <!-- Callout 2: Static / Zombie / Cursor summary -->
  <rect x="${pad + 30}" y="880" width="${innerW - 60}" height="74" rx="22" fill="#f5f5f7"/>
  <text x="${pad + 50}" y="910" font-family="${fontSans}" font-size="15" font-weight="700" fill="#1d1d1f">${zombieLine}</text>
  <text x="${pad + 50}" y="936" font-family="${fontMono}" font-size="12.5" font-weight="600" fill="#6e6e73">${extraLine}</text>

  <!-- Callout 3: Diet Projection Green iOS Pill -->
  <rect x="${pad + 30}" y="968" width="${innerW - 60}" height="52" rx="18" fill="#eefbf1" stroke="#c3f0ce" stroke-width="1.2"/>
  <text x="${W / 2}" y="1000" text-anchor="middle" font-family="${fontMono}" font-size="14.5" font-weight="800" fill="#1e9e49">${dietBeforeAfter}</text>

  <!-- Footer -->
  <text x="${pad + 34}" y="${H - pad - 28}" font-family="${fontMono}" font-size="14.5" font-weight="800" fill="#1d1d1f">$ npx tokenfat --card</text>
  <text x="${W - pad - 34}" y="${H - pad - 28}" text-anchor="end" font-family="${fontSans}" font-size="12.5" font-weight="600" fill="#86868b">${escapeXml(t(lang, '100% Local · Zero Telemetry · Claude · Antigravity · Codex · Gemini · Cursor', '100% 纯本地 · 零遥测 · Claude · Antigravity · Codex · Gemini · Cursor'))}</text>
</svg>`;
}

export async function exportNutritionCard(
  report: AuditReport,
  lang: Lang,
  outputPath: string
): Promise<{ path: string; format: 'png' | 'svg' }> {
  const svg = renderNutritionCardSvg(report, lang);

  if (outputPath.toLowerCase().endsWith('.svg')) {
    fs.writeFileSync(outputPath, svg, 'utf8');
    return { path: outputPath, format: 'svg' };
  }

  // Render crisp 2x Retina PNG via @resvg/resvg-js (optional dep; gracefully falls back to SVG!)
  try {
    const { Resvg } = await import('@resvg/resvg-js');
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: 1760 },
      font: {
        loadSystemFonts: true,
        defaultFontFamily: lang === 'zh' ? 'PingFang SC' : 'Helvetica Neue',
      },
    });
    const pngData = resvg.render();
    const pngBuffer = pngData.asPng();
    fs.writeFileSync(outputPath, pngBuffer);
    return { path: outputPath, format: 'png' };
  } catch {
    const fallbackPath = outputPath.replace(/\.png$/i, '.svg');
    fs.writeFileSync(fallbackPath, svg, 'utf8');
    return { path: fallbackPath, format: 'svg' };
  }
}
