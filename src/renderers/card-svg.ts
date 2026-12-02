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

function gradeColors(grade: FatGrade): { bg: string; fg: string; accent: string } {
  switch (grade) {
    case 'A':
      return { bg: '#059669', fg: '#ffffff', accent: '#10b981' };
    case 'B':
      return { bg: '#0d9488', fg: '#ffffff', accent: '#14b8a6' };
    case 'C':
      return { bg: '#d97706', fg: '#ffffff', accent: '#f59e0b' };
    case 'D':
      return { bg: '#ea580c', fg: '#ffffff', accent: '#f97316' };
    case 'F':
      return { bg: '#dc2626', fg: '#ffffff', accent: '#ef4444' };
  }
}

/**
 * Generates an editorial, FDA-inspired "Token Nutrition Facts" receipt card as clean SVG.
 * Designed specifically for crisp high-DPI sharing on X/Twitter, Reddit, V2EX, Jike & Xiaohongshu.
 */
export function renderNutritionCardSvg(report: AuditReport, lang: Lang): string {
  const W = 860;
  const H = 1140;
  const pad = 42;
  const innerW = W - pad * 2;
  const gc = gradeColors(report.grade);

  const fontSans =
    lang === 'zh'
      ? "'PingFang SC', 'Hiragino Sans GB', 'Noto Sans CJK SC', 'Microsoft YaHei', -apple-system, Helvetica, Arial, sans-serif"
      : "'Helvetica Neue', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif";
  const fontMono = "'SF Mono', 'JetBrains Mono', 'Menlo', 'Consolas', monospace";

  const title = t(lang, 'Token Nutrition Facts', 'Token 营养成分体检单');
  const subtitle = t(
    lang,
    `Serving Size: ${report.totalSessions} Sessions (${report.totalTurns} Turns · Last ${report.windowDays}d)`,
    `检测样本：${report.totalSessions} 个会话（${report.totalTurns} 轮对话 · 近 ${report.windowDays} 天）`
  );
  const agentsList =
    report.agentSummaries.map((a) => a.label).join('  ·  ') || 'Claude Code · Gemini CLI · Codex · Cursor';

  const personaTitle = lang === 'zh' ? report.persona.titleZh : report.persona.titleEn;
  const personaRoast = truncate(lang === 'zh' ? report.persona.roastZh : report.persona.roastEn, lang === 'zh' ? 38 : 74);

  // Top 5 waste categories for Nutrition Facts table
  const rows = report.categories.slice(0, 5);
  const maxRowCost = Math.max(...rows.map((r) => r.wastedCostUsd), 0.01);

  let rowsSvg = '';
  let rowY = 472;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const label = escapeXml(truncate(lang === 'zh' ? r.labelZh : r.labelEn, 28));
    const pctStr = escapeXml(formatPct(r.shareOfWastePct));
    const costStr = escapeXml(formatUsd(r.wastedCostUsd));
    const tokStr = escapeXml(`${formatTokens(r.wastedTokens)} tok · ${r.incidentCount}x`);
    const barW = Math.max(10, Math.round((r.wastedCostUsd / maxRowCost) * 195));

    rowsSvg += `
      <g transform="translate(0, ${rowY})">
        <text x="${pad + 18}" y="0" font-family="${fontSans}" font-size="19" font-weight="700" fill="#111827">${label}</text>
        <text x="${pad + 18}" y="22" font-family="${fontMono}" font-size="13" fill="#6b7280">${tokStr}</text>
        <rect x="${pad + 355}" y="-14" width="195" height="14" rx="4" fill="#e5e7eb"/>
        <rect x="${pad + 355}" y="-14" width="${barW}" height="14" rx="4" fill="${i === 0 ? gc.bg : '#111827'}"/>
        <text x="${W - pad - 115}" y="0" text-anchor="end" font-family="${fontMono}" font-size="19" font-weight="800" fill="${i === 0 ? gc.bg : '#111827'}">${costStr}</text>
        <text x="${W - pad - 18}" y="0" text-anchor="end" font-family="${fontMono}" font-size="17" font-weight="700" fill="#374151">${pctStr}</text>
        <line x1="${pad + 18}" y1="36" x2="${W - pad - 18}" y2="36" stroke="#d1d5db" stroke-width="1.5"/>
      </g>`;
    rowY += 62;
  }

  // Highlight Box 1: Most Expensive Single Prompt
  const expPrompt = report.mostExpensivePrompt;
  const promptQuote = expPrompt
    ? escapeXml(`"${truncate(expPrompt.promptText, lang === 'zh' ? 28 : 48)}"`)
    : escapeXml(t(lang, 'No single-message blowups detected', '未检测到单句天价消费'));
  const promptMeta = expPrompt
    ? escapeXml(`${formatUsd(expPrompt.turnCostUsd)}  ·  ${expPrompt.agent}  ·  ${expPrompt.projectName}`)
    : '';

  // Highlight Box 2: Zombie MCPs / Cursor Disk / Secret Alert
  const zombieMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');
  const uniqueZombieNames = [...new Set(zombieMcps.map((z) => z.name))];
  const zombieLine =
    zombieMcps.length > 0
      ? escapeXml(
          t(
            lang,
            `${zombieMcps.length} Zombie MCP(s) (0 calls): ${uniqueZombieNames.slice(0, 5).join(', ')}${uniqueZombieNames.length > 5 ? ` +${uniqueZombieNames.length - 5}` : ''}`,
            `${zombieMcps.length} 个僵尸 MCP（0 调用）：${uniqueZombieNames.slice(0, 5).join(', ')}${uniqueZombieNames.length > 5 ? ` +${uniqueZombieNames.length - 5}` : ''}`
          )
        )
      : escapeXml(t(lang, '0 Zombie MCPs — clean config!', '0 个僵尸 MCP，配置很干净！'));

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
            `SECURITY ALERT: ${report.staticAudit.secretLeaks.length} potential plaintext secret(s) in local config`,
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
      `DIET PLAN: ${formatUsd(rx.beforeMonthlyUsd)}/mo  ->  ${formatUsd(rx.afterMonthlyUsd)}/mo  (Save ${formatUsd(rx.estimatedMonthlySavingsUsd)}/mo · -${formatPct(rx.estimatedSavingsPct)})`,
      `一键瘦身预计：${formatUsd(rx.beforeMonthlyUsd)}/月  ->  ${formatUsd(rx.afterMonthlyUsd)}/月  （省 ${formatUsd(rx.estimatedMonthlySavingsUsd)}/月 · -${formatPct(rx.estimatedSavingsPct)}）`
    )
  );

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
    <filter id="cardShadow" x="-5%" y="-5%" width="110%" height="110%">
      <feDropShadow dx="0" dy="14" stdDeviation="18" flood-color="#000000" flood-opacity="0.38"/>
    </filter>
  </defs>

  <!-- Sleek dark slate canvas -->
  <rect width="${W}" height="${H}" fill="url(#bgGrad)"/>

  <!-- Subtle dot grid texture -->
  <circle cx="90" cy="80" r="220" fill="${gc.accent}" opacity="0.10"/>
  <circle cx="${W - 80}" cy="${H - 90}" r="260" fill="#38bdf8" opacity="0.08"/>

  <!-- Cream-White Brutalist FDA Nutrition Label Card -->
  <rect x="${pad}" y="${pad}" width="${innerW}" height="${H - pad * 2}" rx="18" fill="#fdfbf7" stroke="#111827" stroke-width="5" filter="url(#cardShadow)"/>

  <!-- Header -->
  <text x="${pad + 24}" y="${pad + 58}" font-family="${fontSans}" font-size="42" font-weight="900" letter-spacing="-1" fill="#0f172a">${escapeXml(title)}</text>
  <rect x="${W - pad - 154}" y="${pad + 22}" width="130" height="34" rx="17" fill="#0f172a"/>
  <text x="${W - pad - 89}" y="${pad + 44}" text-anchor="middle" font-family="${fontMono}" font-size="14" font-weight="700" fill="#38bdf8">tokenfat</text>

  <text x="${pad + 24}" y="${pad + 88}" font-family="${fontSans}" font-size="16" font-weight="600" fill="#374151">${escapeXml(subtitle)}</text>
  <text x="${pad + 24}" y="${pad + 112}" font-family="${fontMono}" font-size="13" fill="#6b7280">${escapeXml(truncate(agentsList, 78))}</text>

  <!-- Thick FDA Top Bar -->
  <rect x="${pad + 20}" y="${pad + 128}" width="${innerW - 40}" height="12" fill="#0f172a"/>

  <!-- Hero Metrics Row -->
  <text x="${pad + 24}" y="${pad + 164}" font-family="${fontSans}" font-size="15" font-weight="800" fill="#374151">${escapeXml(t(lang, 'AMOUNT OF PURE FAT (WASTED SPEND)', '纯冤枉钱与上下文含脂率'))}</text>

  <!-- Big Fat % -->
  <text x="${pad + 24}" y="${pad + 236}" font-family="${fontSans}" font-size="76" font-weight="900" letter-spacing="-2" fill="${gc.bg}">${escapeXml(formatPct(report.fatPct))}</text>

  <!-- Spend & Waste stack -->
  <text x="${pad + 295}" y="${pad + 198}" font-family="${fontSans}" font-size="15" font-weight="700" fill="#6b7280">${escapeXml(t(lang, 'WASTED / TOTAL BILL', '浪费金额 / 总账单'))}</text>
  <text x="${pad + 295}" y="${pad + 234}" font-family="${fontMono}" font-size="30" font-weight="900" fill="#0f172a">${escapeXml(formatUsd(report.totalWastedCostUsd))} <tspan font-size="20" fill="#6b7280" font-weight="600">/ ${escapeXml(formatUsd(report.totalCostUsd))}</tspan></text>

  <!-- Fat Grade Stamp -->
  <rect x="${W - pad - 156}" y="${pad + 158}" width="132" height="92" rx="12" fill="${gc.bg}"/>
  <text x="${W - pad - 90}" y="${pad + 184}" text-anchor="middle" font-family="${fontMono}" font-size="13" font-weight="700" fill="${gc.fg}" opacity="0.9">${escapeXml(t(lang, 'FAT GRADE', '肥胖等级'))}</text>
  <text x="${W - pad - 90}" y="${pad + 228}" text-anchor="middle" font-family="${fontSans}" font-size="48" font-weight="900" fill="${gc.fg}">${report.grade}</text>
  <text x="${W - pad - 90}" y="${pad + 244}" text-anchor="middle" font-family="${fontSans}" font-size="11" font-weight="700" fill="${gc.fg}">${escapeXml(gradeLabel(report.grade, lang))}</text>

  <!-- Roast Persona Strip -->
  <rect x="${pad + 20}" y="${pad + 264}" width="${innerW - 40}" height="68" rx="10" fill="#111827"/>
  <rect x="${pad + 34}" y="${pad + 278}" width="84" height="24" rx="5" fill="${gc.accent}"/>
  <text x="${pad + 76}" y="${pad + 295}" text-anchor="middle" font-family="${fontMono}" font-size="12" font-weight="800" fill="#ffffff">${escapeXml(report.persona.badge)}</text>
  <text x="${pad + 130}" y="${pad + 296}" font-family="${fontSans}" font-size="18" font-weight="800" fill="#ffffff">${escapeXml(personaTitle)}</text>
  <text x="${pad + 34}" y="${pad + 320}" font-family="${fontSans}" font-size="14" fill="#cbd5e1">${escapeXml(personaRoast)}</text>

  <!-- Medium FDA Bar + Table Header -->
  <rect x="${pad + 20}" y="${pad + 348}" width="${innerW - 40}" height="6" fill="#0f172a"/>
  <text x="${pad + 22}" y="${pad + 378}" font-family="${fontSans}" font-size="14" font-weight="900" fill="#111827">${escapeXml(t(lang, 'WASTE INGREDIENT BREAKDOWN', '主要“长胖成分”法医明细'))}</text>
  <text x="${W - pad - 115}" y="${pad + 378}" text-anchor="end" font-family="${fontMono}" font-size="13" font-weight="800" fill="#111827">${escapeXml(t(lang, 'WASTED', '浪费'))}</text>
  <text x="${W - pad - 18}" y="${pad + 378}" text-anchor="end" font-family="${fontMono}" font-size="13" font-weight="800" fill="#111827">${escapeXml(t(lang, '% FAT', '占比'))}</text>
  <line x1="${pad + 20}" y1="${pad + 390}" x2="${W - pad - 20}" y2="${pad + 390}" stroke="#0f172a" stroke-width="2.5"/>

  <!-- Breakdown Rows -->
  ${rowsSvg}

  <!-- Thick Separator -->
  <rect x="${pad + 20}" y="794" width="${innerW - 40}" height="8" fill="#0f172a"/>

  <!-- Callout 1: Most Expensive Single Prompt -->
  <rect x="${pad + 20}" y="818" width="${innerW - 40}" height="74" rx="10" fill="#fef2f2" stroke="#fca5a5" stroke-width="1.5"/>
  <text x="${pad + 36}" y="843" font-family="${fontMono}" font-size="12" font-weight="800" fill="#b91c1c">${escapeXml(t(lang, 'MOST EXPENSIVE SINGLE MESSAGE', '本期最贵一句废话'))}  ${promptMeta}</text>
  <text x="${pad + 36}" y="874" font-family="${fontSans}" font-size="20" font-weight="800" fill="#7f1d1d">${promptQuote}</text>

  <!-- Callout 2: Static / Zombie / Cursor / Cache summary -->
  <rect x="${pad + 20}" y="906" width="${innerW - 40}" height="68" rx="10" fill="#f3f4f6" stroke="#d1d5db" stroke-width="1.5"/>
  <text x="${pad + 36}" y="932" font-family="${fontSans}" font-size="15" font-weight="700" fill="#1f2937">${zombieLine}</text>
  <text x="${pad + 36}" y="958" font-family="${fontMono}" font-size="13" font-weight="600" fill="#4b5563">${extraLine}</text>

  <!-- Callout 3: Diet Savings Strip -->
  <rect x="${pad + 20}" y="988" width="${innerW - 40}" height="46" rx="10" fill="#ecfdf5" stroke="#6ee7b7" stroke-width="1.5"/>
  <text x="${W / 2}" y="1017" text-anchor="middle" font-family="${fontMono}" font-size="15" font-weight="800" fill="#065f46">${dietBeforeAfter}</text>

  <!-- Footer -->
  <text x="${pad + 24}" y="${H - pad - 20}" font-family="${fontMono}" font-size="15" font-weight="800" fill="#0f172a">$ npx tokenfat --card</text>
  <text x="${W - pad - 24}" y="${H - pad - 20}" text-anchor="end" font-family="${fontSans}" font-size="13" font-weight="600" fill="#6b7280">${escapeXml(t(lang, '100% Local · Zero Telemetry · Claude · Gemini · Codex · OpenCode · Cursor', '100% 纯本地 · 零遥测 · Claude · Gemini · Codex · OpenCode · Cursor'))}</text>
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

  // Render crisp 2x Retina PNG via @resvg/resvg-js (works everywhere, zero headless browser!)
  try {
    const { Resvg } = await import('@resvg/resvg-js');
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: 1720 },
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
    // Graceful fallback to SVG if native resvg unavailable on an exotic platform
    const fallbackPath = outputPath.replace(/\.png$/i, '.svg');
    fs.writeFileSync(fallbackPath, svg, 'utf8');
    return { path: fallbackPath, format: 'svg' };
  }
}
