import type { AuditReport, Lang } from '../types.js';
import { gradeLabel, t } from '../i18n.js';
import {
  escapeHtml,
  formatBytes,
  formatDateShort,
  formatPct,
  formatTokens,
  formatUsd,
} from '../utils/format.js';

/**
 * Zero-backend, 100% offline single-file interactive HTML forensic report.
 */
export function renderHtmlReport(report: AuditReport, lang: Lang): string {
  const title = t(lang, 'tokenfat — AI Coding Context Fat Autopsy', 'tokenfat — AI 编程上下文含脂率法医体检报告');

  // Safely embed minimal JSON payload for client-side filtering (no secrets, zero external CDNs)
  const payload = {
    lang,
    grade: report.grade,
    fatPct: report.fatPct,
    totalCostUsd: report.totalCostUsd,
    totalWastedCostUsd: report.totalWastedCostUsd,
    agentSummaries: report.agentSummaries,
    topFattestSessions: report.topFattestSessions,
    topToolBombs: report.topToolBombs,
    topCacheMisses: report.topCacheMisses,
    topRepeatedReads: report.topRepeatedReads,
    topThrashing: report.topThrashing,
    zombieAssets: report.zombieAssets,
    configuredMcpServers: report.staticAudit.configuredMcpServers.map((m) => ({
      agent: m.agent,
      name: m.name,
      sourcePath: m.sourcePath,
      estimatedSchemaTokens: m.estimatedSchemaTokens,
      toolCount: m.toolCount,
      measurementSource: m.measurementSource ?? 'heuristic',
    })),
    secretLeaks: report.staticAudit.secretLeaks,
    cursorDisk: report.staticAudit.cursorDisk,
    prescription: report.prescription,
  };

  const jsonSafe = JSON.stringify(payload).replace(/</g, '\\u003c');

  const gradeColor =
    report.grade === 'A'
      ? '#10b981'
      : report.grade === 'B'
        ? '#14b8a6'
        : report.grade === 'C'
          ? '#f59e0b'
          : report.grade === 'D'
            ? '#f97316'
            : '#ef4444';

  const catHtml = report.categories
    .map((cat) => {
      const label = escapeHtml(lang === 'zh' ? cat.labelZh : cat.labelEn);
      return `<div class="cat-row">
        <div class="cat-meta">
          <span class="cat-name">${label}</span>
          <span class="cat-nums"><strong>${escapeHtml(formatUsd(cat.wastedCostUsd))}</strong> · ${escapeHtml(formatPct(cat.shareOfWastePct))} · ${cat.incidentCount}x (${escapeHtml(formatTokens(cat.wastedTokens))} tok)</span>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, Math.min(100, cat.shareOfWastePct))}%;background:${gradeColor}"></div></div>
      </div>`;
    })
    .join('');

  const agentCards = report.agentSummaries
    .map((a) => {
      if (a.mode === 'lite') {
        const d = report.staticAudit.cursorDisk;
        return `<div class="agent-card">
          <div class="agent-top"><span class="agent-name">${escapeHtml(a.label)}</span><span class="pill lite">LITE</span></div>
          <div class="agent-big">${escapeHtml(d ? formatBytes(d.sizeBytes) : '—')}</div>
          <div class="agent-sub">state.vscdb · ${a.sessions} chats · ${d?.mcpCount ?? 0} MCPs</div>
        </div>`;
      }
      return `<div class="agent-card">
        <div class="agent-top"><span class="agent-name">${escapeHtml(a.label)}</span><span class="pill">${escapeHtml(formatPct(a.fatPct))} FAT</span></div>
        <div class="agent-big">${escapeHtml(formatUsd(a.totalCostUsd))} <span class="waste-inline">(${escapeHtml(formatUsd(a.wastedCostUsd))} fat)</span></div>
        <div class="agent-sub">${a.sessions} sess · ${a.turns} turns · cache ${escapeHtml(formatPct(a.cacheHitRatePct))}${a.isEstimatedCost ? ' · Est. API' : ''}</div>
      </div>`;
    })
    .join('');

  const promptBlock = report.mostExpensivePrompt
    ? `<section class="panel alert-panel">
        <div class="panel-title">${escapeHtml(t(lang, 'Most Expensive Single Message', '本期最贵一句废话'))}</div>
        <div class="expensive-quote">
          <span class="price-tag">${escapeHtml(formatUsd(report.mostExpensivePrompt.turnCostUsd))}</span>
          <span class="quote-text">"${escapeHtml(report.mostExpensivePrompt.promptText)}"</span>
        </div>
        <div class="muted">${escapeHtml(report.mostExpensivePrompt.agent)} · ${escapeHtml(report.mostExpensivePrompt.projectName)} · ${escapeHtml(formatDateShort(report.mostExpensivePrompt.timestamp))} · Context ${escapeHtml(formatTokens(report.mostExpensivePrompt.contextTokens))} tokens</div>
      </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #0b1120;
    --panel: #111827;
    --panel-2: #1e293b;
    --border: #1f2937;
    --text: #f8fafc;
    --muted: #94a3b8;
    --accent: ${gradeColor};
    --cyan: #38bdf8;
    --green: #10b981;
    --red: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 32px 20px 64px;
    background: radial-gradient(circle at top right, rgba(56,189,248,0.08), transparent 40%), var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', sans-serif;
    line-height: 1.5;
  }
  .wrap { max-width: 1080px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; }
  .brand { font-size: 28px; font-weight: 900; letter-spacing: -0.5px; }
  .brand span { color: var(--cyan); }
  .muted { color: var(--muted); font-size: 13px; }
  .hero { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 20px; }
  .stat { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 18px; }
  .stat-label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 700; }
  .stat-val { font-size: 32px; font-weight: 900; margin-top: 6px; font-variant-numeric: tabular-nums; }
  .grade-pill { display: inline-block; padding: 4px 12px; border-radius: 999px; background: var(--accent); color: #fff; font-weight: 800; font-size: 14px; margin-top: 6px; }
  .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 20px; margin-bottom: 18px; }
  .panel-title { font-size: 14px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.06em; color: var(--cyan); margin-bottom: 14px; }
  .alert-panel { border-color: rgba(239,68,68,0.45); background: linear-gradient(135deg, rgba(127,29,29,0.28), var(--panel)); }
  .expensive-quote { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
  .price-tag { background: var(--red); color: #fff; font-weight: 900; padding: 4px 10px; border-radius: 8px; font-family: ui-monospace, monospace; font-size: 18px; }
  .quote-text { font-size: 20px; font-weight: 800; }
  .cat-row { margin-bottom: 14px; }
  .cat-meta { display: flex; justify-content: space-between; gap: 12px; font-size: 14px; margin-bottom: 6px; flex-wrap: wrap; }
  .bar-track { height: 10px; background: var(--panel-2); border-radius: 99px; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 99px; }
  .agent-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .agent-card { background: var(--panel-2); border-radius: 12px; padding: 14px; border: 1px solid rgba(255,255,255,0.06); }
  .agent-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .agent-name { font-weight: 800; font-size: 15px; }
  .pill { font-size: 11px; font-weight: 800; padding: 2px 8px; border-radius: 999px; background: rgba(239,68,68,0.2); color: #fca5a5; font-family: ui-monospace, monospace; }
  .pill.lite { background: rgba(56,189,248,0.2); color: #7dd3fc; }
  .agent-big { font-size: 20px; font-weight: 800; }
  .waste-inline { font-size: 13px; color: #fca5a5; font-weight: 600; }
  .agent-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
  .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
  .tab-btn { background: var(--panel-2); color: var(--muted); border: 1px solid var(--border); padding: 8px 14px; border-radius: 8px; cursor: pointer; font-weight: 700; font-size: 13px; }
  .tab-btn.active { background: var(--cyan); color: #0f172a; border-color: var(--cyan); }
  .filter-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
  .chip { background: transparent; color: var(--muted); border: 1px solid var(--border); padding: 4px 10px; border-radius: 999px; cursor: pointer; font-size: 12px; font-weight: 700; }
  .chip.active { border-color: var(--cyan); color: var(--cyan); background: rgba(56,189,248,0.12); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .cost { color: #fca5a5; font-weight: 800; }
  .rx-card { background: var(--panel-2); border-radius: 10px; padding: 14px; margin-bottom: 10px; border-left: 4px solid var(--green); }
  .rx-cmd { background: #020617; color: var(--cyan); padding: 6px 10px; border-radius: 6px; font-family: ui-monospace, monospace; font-size: 12px; margin-top: 8px; display: inline-block; }
  .footer { text-align: center; color: var(--muted); font-size: 12px; margin-top: 28px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="brand">⚡ <span>tokenfat</span> ${report.isDemo ? '<span class="pill lite">DEMO</span>' : ''}</div>
      <div class="muted">${escapeHtml(t(lang, '100% Local • Zero Network • Zero LLM Cost', '100% 纯本地 • 零联网 • 0 API 费用'))} · ${escapeHtml(t(lang, `Last ${report.windowDays} days`, `近 ${report.windowDays} 天`))} · ${report.scanDurationMs}ms</div>
    </div>
    <div class="muted mono">${escapeHtml(report.generatedAt.slice(0, 19).replace('T', ' '))} UTC</div>
  </header>

  <section class="hero">
    <div class="stat">
      <div class="stat-label">${escapeHtml(t(lang, 'Context Fat %', '上下文含脂率'))}</div>
      <div class="stat-val" style="color:${gradeColor}">${escapeHtml(formatPct(report.fatPct))}</div>
      <div class="grade-pill">${escapeHtml(t(lang, 'GRADE', '等级'))} ${report.grade} · ${escapeHtml(gradeLabel(report.grade, lang))}</div>
    </div>
    <div class="stat">
      <div class="stat-label">${escapeHtml(t(lang, 'Pure Waste / Total', '纯冤枉钱 / 总账单'))}</div>
      <div class="stat-val" style="color:#fca5a5">${escapeHtml(formatUsd(report.totalWastedCostUsd))}</div>
      <div class="muted">${escapeHtml(t(lang, 'out of', '总计'))} ${escapeHtml(formatUsd(report.totalCostUsd))} (${escapeHtml(formatTokens(report.totalTokens))} tok)</div>
    </div>
    <div class="stat">
      <div class="stat-label">${escapeHtml(t(lang, 'Diet Projection', '一键瘦身预计'))}</div>
      <div class="stat-val" style="color:var(--green)">-${escapeHtml(formatUsd(report.prescription.estimatedMonthlySavingsUsd))}/mo</div>
      <div class="muted">${escapeHtml(formatUsd(report.prescription.beforeMonthlyUsd))} → ${escapeHtml(formatUsd(report.prescription.afterMonthlyUsd))}/mo</div>
    </div>
    <div class="stat">
      <div class="stat-label">${escapeHtml(t(lang, 'Diagnosis Persona', '毒舌诊断称号'))}</div>
      <div class="stat-val" style="font-size:20px">${escapeHtml(lang === 'zh' ? report.persona.titleZh : report.persona.titleEn)}</div>
      <div class="muted">${escapeHtml(lang === 'zh' ? report.persona.roastZh : report.persona.roastEn)}</div>
    </div>
  </section>

  ${promptBlock}

  <section class="panel">
    <div class="panel-title">${escapeHtml(t(lang, 'Waste Autopsy Breakdown', '冤枉钱归因构成'))}</div>
    ${catHtml || '<div class="muted">—</div>'}
  </section>

  <section class="panel">
    <div class="panel-title">${escapeHtml(t(lang, 'By AI Coding Agent', '各 AI 编程工具分账'))}</div>
    <div class="agent-grid">${agentCards}</div>
  </section>

  <section class="panel">
    <div class="panel-title">${escapeHtml(t(lang, 'Forensic Drill-Down', '法医证据下钻'))}</div>
    <div class="filter-bar" id="agentFilter"></div>
    <div class="tabs" id="tabs">
      <button class="tab-btn active" data-tab="bombs">${escapeHtml(t(lang, 'Tool Compounding Bombs', '工具输出复利核弹'))}</button>
      <button class="tab-btn" data-tab="sessions">${escapeHtml(t(lang, 'Fattest Sessions', '最胖会话曲线'))}</button>
      <button class="tab-btn" data-tab="cache">${escapeHtml(t(lang, 'Cache Misses', 'Cache Miss 暴击'))}</button>
      <button class="tab-btn" data-tab="zombies">${escapeHtml(t(lang, 'Zombie MCPs & Security', '僵尸配置与安全'))}</button>
      <button class="tab-btn" data-tab="rx">${escapeHtml(t(lang, 'Diet Plan (--fix)', '瘦身处方 (--fix)'))}</button>
    </div>
    <div id="tabBody"></div>
  </section>

  <div class="footer">Generated locally by <strong>npx tokenfat --html</strong> · Zero telemetry · Your logs never left your machine.</div>
</div>

<script>
const DATA = ${jsonSafe};
let currentTab = 'bombs';
let currentAgent = 'all';

const fmtUsd = (n) => '$' + (Number(n || 0)).toFixed(2);
const fmtTok = (n) => n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'K' : String(Math.round(n||0));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));

function renderFilters() {
  const agents = ['all', ...DATA.agentSummaries.map(a => a.agent)];
  const el = document.getElementById('agentFilter');
  el.innerHTML = agents.map(a =>
    '<button class="chip ' + (currentAgent === a ? 'active' : '') + '" data-agent="' + a + '">' + esc(a.toUpperCase()) + '</button>'
  ).join('');
  el.querySelectorAll('.chip').forEach(btn => {
    btn.onclick = () => { currentAgent = btn.dataset.agent; renderFilters(); renderTab(); };
  });
}

function renderTab() {
  const body = document.getElementById('tabBody');
  const match = (x) => currentAgent === 'all' || x.agent === currentAgent;

  if (currentTab === 'bombs') {
    const rows = DATA.topToolBombs.filter(match);
    if (!rows.length) { body.innerHTML = '<div class="muted">No compounding bombs in selection.</div>'; return; }
    body.innerHTML = '<table><thead><tr><th>Agent</th><th>Tool / Target</th><th>Output</th><th>Carried</th><th>Compounded</th><th>Wasted</th></tr></thead><tbody>' +
      rows.map(r => '<tr><td class="mono">' + esc(r.agent) + '</td><td><strong>' + esc(r.toolName) + '</strong> <span class="mono muted">' + esc(r.target) + '</span></td><td class="mono">' + fmtTok(r.outputTokens) + '</td><td class="mono">' + r.remainingTurns + ' turns</td><td class="mono">' + fmtTok(r.compoundedTokens) + '</td><td class="mono cost">' + fmtUsd(r.wastedCostUsd) + '</td></tr>').join('') +
      '</tbody></table>';
  } else if (currentTab === 'sessions') {
    const rows = (DATA.topFattestSessions || []).filter(match);
    if (!rows.length) { body.innerHTML = '<div class="muted">No sessions in selection.</div>'; return; }
    const spark = (curve) => {
      if (!curve || !curve.length) return '';
      const mx = Math.max(...curve, 1);
      return '<div style="display:flex;align-items:flex-end;gap:2px;height:22px;width:110px">' +
        curve.map(v => {
          const h = Math.max(2, Math.round((v / mx) * 22));
          const col = v >= 180000 ? '#ef4444' : v >= 120000 ? '#f59e0b' : '#38bdf8';
          return '<span style="flex:1;height:' + h + 'px;background:' + col + ';border-radius:1px"></span>';
        }).join('') + '</div>';
    };
    body.innerHTML = '<table><thead><tr><th>Agent</th><th>Project / Session</th><th>Turns</th><th>Peak Context</th><th>Context Curve</th><th>Waste / Total</th></tr></thead><tbody>' +
      rows.map(r => '<tr><td class="mono">' + esc(r.agent) + '</td><td><strong>' + esc(r.projectName) + '</strong> <span class="mono muted">' + esc(String(r.sessionId).slice(0, 12)) + '</span></td><td class="mono">' + r.turns + '</td><td class="mono">' + fmtTok(r.peakContextTokens) + '</td><td>' + spark(r.contextCurve) + '</td><td class="mono"><span class="cost">' + fmtUsd(r.wastedCostUsd) + '</span> <span class="muted">/ ' + fmtUsd(r.totalCostUsd) + '</span></td></tr>').join('') +
      '</tbody></table>';
  } else if (currentTab === 'cache') {
    const rows = DATA.topCacheMisses.filter(match);
    if (!rows.length) { body.innerHTML = '<div class="muted">No cache misses in selection.</div>'; return; }
    body.innerHTML = '<table><thead><tr><th>Agent</th><th>Project</th><th>Reason</th><th>Gap</th><th>Rewritten</th><th>Prompt</th><th>Penalty</th></tr></thead><tbody>' +
      rows.map(r => '<tr><td class="mono">' + esc(r.agent) + '</td><td>' + esc(r.projectName) + '</td><td class="mono">' + esc(r.reason) + '</td><td class="mono">' + r.gapMinutes + 'm</td><td class="mono">' + fmtTok(r.cacheWriteTokens) + '</td><td>' + esc(r.userPromptSnippet) + '</td><td class="mono cost">' + fmtUsd(r.extraCostUsd) + '</td></tr>').join('') +
      '</tbody></table>';
  } else if (currentTab === 'zombies') {
    const z = DATA.zombieAssets.filter(match);
    const mcps = (DATA.configuredMcpServers || []).filter(match);
    const measBadge = (src) => {
      const measured = src === 'disk-cache' || src === 'stdio-probe';
      const label = DATA.lang === 'zh' ? (measured ? '实测' : '估算') : (measured ? 'measured' : 'est');
      const style = measured ? 'background:rgba(16,185,129,0.2);color:#6ee7b7' : 'background:rgba(148,163,184,0.16);color:#94a3b8';
      return '<span class="pill" style="' + style + ';margin-left:6px">' + label + '</span>';
    };
    let html = '';
    if (DATA.secretLeaks.length) {
      html += '<div class="rx-card" style="border-left-color:#ef4444"><strong>SECURITY WARNING (' + DATA.secretLeaks.length + ')</strong><br/>' +
        DATA.secretLeaks.map(l => '<div class="mono muted">' + esc(l.filePath) + ':' + l.lineNumber + ' — ' + esc(l.kind) + ' (' + esc(l.redactedPreview) + ')</div>').join('') + '</div>';
    }
    if (!z.length) {
      html += '<div class="muted">No zombie MCPs or skills detected.</div>';
    } else {
      html += '<table><thead><tr><th>Type</th><th>Agent</th><th>Name</th><th>Tools</th><th>Schema Tax/Sess</th><th>Calls</th><th>Est. Waste</th></tr></thead><tbody>' +
        z.map(r => '<tr><td class="mono">' + esc(r.kind.toUpperCase()) + '</td><td class="mono">' + esc(r.agent) + '</td><td><strong>' + esc(r.name) + '</strong></td><td class="mono">' + (r.toolCount != null ? r.toolCount : '—') + '</td><td class="mono">' + fmtTok(r.estimatedTokensPerSession) + (r.kind === 'mcp' ? measBadge(r.measurementSource) : '') + '</td><td class="mono">0</td><td class="mono cost">' + fmtUsd(r.estimatedWastedCostUsd) + '</td></tr>').join('') +
        '</tbody></table>';
    }
    if (mcps.length) {
      html += '<div class="panel-title" style="margin-top:18px">' + (DATA.lang === 'zh' ? '全部已配置 MCP Schema 税' : 'All Configured MCP Servers') + '</div>';
      html += '<table><thead><tr><th>Agent</th><th>Name</th><th>Tools</th><th>Schema Tax/Sess</th><th>Source</th></tr></thead><tbody>' +
        mcps.map(m => '<tr><td class="mono">' + esc(m.agent) + '</td><td><strong>' + esc(m.name) + '</strong></td><td class="mono">' + (m.toolCount != null ? m.toolCount : '—') + '</td><td class="mono">' + fmtTok(m.estimatedSchemaTokens) + measBadge(m.measurementSource) + '</td><td class="mono muted">' + esc(m.sourcePath) + '</td></tr>').join('') +
        '</tbody></table>';
    }
    body.innerHTML = html;
  } else if (currentTab === 'rx') {
    const acts = DATA.prescription.actions;
    body.innerHTML = acts.map(a =>
      '<div class="rx-card"><div><strong>P' + a.priority + ' · ' + esc(DATA.lang === 'zh' ? a.titleZh : a.titleEn) + '</strong></div>' +
      '<div class="muted" style="margin-top:4px">' + esc(DATA.lang === 'zh' ? a.detailZh : a.detailEn) + '</div>' +
      (a.commandHint ? '<div class="rx-cmd">$ ' + esc(a.commandHint) + '</div>' : '') + '</div>'
    ).join('');
  }
}

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentTab = btn.dataset.tab;
    renderTab();
  };
});

renderFilters();
renderTab();
</script>
</body>
</html>`;
}
