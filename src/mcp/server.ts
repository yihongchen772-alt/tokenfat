import path from 'node:path';
import fs from 'node:fs';
import type { AgentId, Lang, ScanOptions } from '../types.js';
import { getHomeDir } from '../utils/paths.js';
import { scanAllAgents } from '../parsers/index.js';
import { runForensicAudit } from '../auditors/index.js';
import { exportNutritionCard } from '../renderers/card-svg.js';
import { formatBytes, formatPct, formatTokens, formatUsd } from '../utils/format.js';
import { gradeLabel, t } from '../i18n.js';

const ALL_AGENTS: AgentId[] = ['claude', 'antigravity', 'gemini', 'codex', 'opencode', 'cursor'];
const SERVER_VERSION = '0.3.0';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    name: 'tokenfat_audit',
    description:
      'Run a 100% local, zero-network forensic token waste audit across Claude Code, Antigravity, Codex, Gemini CLI, OpenCode, and Cursor. Returns exact waste breakdown, Context Fat %, most expensive prompt, and zombie configs.',
    inputSchema: {
      type: 'object',
      properties: {
        agents: {
          type: 'string',
          description: 'Comma-separated agents or "all" (claude,antigravity,codex,gemini,opencode,cursor). Default: all',
        },
        days: {
          type: 'number',
          description: 'Lookback window in days (default: 30)',
        },
        lang: {
          type: 'string',
          enum: ['en', 'zh'],
          description: 'Report language: en or zh (default: zh)',
        },
        redact: {
          type: 'boolean',
          description: 'Mask prompt snippets for privacy (default: true)',
        },
      },
    },
  },
  {
    name: 'tokenfat_cure_plan',
    description:
      'Generate a personalized Before/After context diet & active treatment plan based on local agent history.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Lookback window in days (default: 30)' },
        lang: { type: 'string', enum: ['en', 'zh'], description: 'Language (default: zh)' },
      },
    },
  },
  {
    name: 'tokenfat_export_card',
    description:
      'Export a high-DPI shareable "Token Nutrition Facts" PNG/SVG scorecard to disk and return the saved file path.',
    inputSchema: {
      type: 'object',
      properties: {
        outputPath: { type: 'string', description: 'Output path ending in .png or .svg (default: ~/tokenfat-card.png)' },
        days: { type: 'number', description: 'Lookback window in days (default: 30)' },
        lang: { type: 'string', enum: ['en', 'zh'], description: 'Language (default: zh)' },
        redact: { type: 'boolean', description: 'Mask prompt text (default: true)' },
      },
    },
  },
  {
    name: 'tokenfat_handoff_template',
    description:
      'Return the ultra-compact <=35-line handoff template so the user can painlessly reset a bloated session without losing context.',
    inputSchema: {
      type: 'object',
      properties: {
        lang: { type: 'string', enum: ['en', 'zh'] },
      },
    },
  },
];

function parseAgentList(raw?: unknown): AgentId[] {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().toLowerCase() === 'all') {
    return [...ALL_AGENTS];
  }
  const list = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is AgentId => (ALL_AGENTS as string[]).includes(s));
  return list.length > 0 ? list : [...ALL_AGENTS];
}

function formatAuditMarkdown(report: ReturnType<typeof runForensicAudit>, lang: Lang): string {
  const lines: string[] = [];
  lines.push(
    `## ⚡ tokenfat ${t(lang, 'Forensic Autopsy', '法医体检报告')} (${t(lang, `Last ${report.windowDays}d`, `近 ${report.windowDays} 天`)})`
  );
  lines.push('');
  lines.push(
    `- **${t(lang, 'Fat Grade', '肥胖等级')}**: **${report.grade}** (${gradeLabel(report.grade, lang)}) · **${t(lang, 'Context Fat', '含脂率')}**: **${formatPct(report.fatPct)}**`
  );
  lines.push(
    `- **${t(lang, 'Total Spend', '总账单')}**: ${formatUsd(report.totalCostUsd)} · **${t(lang, 'Pure Waste', '纯冤枉钱')}**: **${formatUsd(report.totalWastedCostUsd)}** (${formatTokens(report.totalTokens)} tok / ${report.totalSessions} ${t(lang, 'sessions', '会话')})`
  );
  lines.push(
    `- **${t(lang, 'Persona', '诊断称号')}**: **${lang === 'zh' ? report.persona.titleZh : report.persona.titleEn}** — ${lang === 'zh' ? report.persona.roastZh : report.persona.roastEn}`
  );
  lines.push('');

  if (report.categories.length > 0) {
    lines.push(`### ${t(lang, 'Waste Breakdown', '冤枉钱归因')}`);
    for (const cat of report.categories) {
      lines.push(
        `- **${lang === 'zh' ? cat.labelZh : cat.labelEn}**: ${formatUsd(cat.wastedCostUsd)} (${formatPct(cat.shareOfWastePct)}, ${cat.incidentCount}x, ${formatTokens(cat.wastedTokens)} tok)`
      );
    }
    lines.push('');
  }

  if (report.agentSummaries.length > 0) {
    lines.push(`### ${t(lang, 'By Agent', '各工具分账')}`);
    for (const a of report.agentSummaries) {
      if (a.mode === 'lite') {
        const d = report.staticAudit.cursorDisk;
        lines.push(`- **${a.label}**: state.vscdb ${d ? formatBytes(d.sizeBytes) : '—'} (${a.sessions} chats, ${d?.mcpCount ?? 0} MCPs)`);
      } else {
        lines.push(
          `- **${a.label}**: ${formatUsd(a.totalCostUsd)} (${t(lang, 'waste', '浪费')} ${formatUsd(a.wastedCostUsd)}, ${a.sessions} sess, ${a.turns} turns, cache ${formatPct(a.cacheHitRatePct)})${a.isEstimatedCost ? ' *(Est. API)*' : ''}`
        );
      }
    }
    lines.push('');
  }

  if (report.mostExpensivePrompt) {
    const p = report.mostExpensivePrompt;
    lines.push(
      `### ${t(lang, 'Most Expensive Single Message', '最贵一句废话')}: **${formatUsd(p.turnCostUsd)}**`
    );
    lines.push(`> "${p.promptText}"  _(${p.agent} · ${p.projectName} · ctx ${formatTokens(p.contextTokens)})_`);
    lines.push('');
  }

  if (report.topToolBombs.length > 0) {
    lines.push(`### ${t(lang, 'Top Compounding Tool Bombs', '工具输出复利核弹 Top 3')}`);
    for (const b of report.topToolBombs.slice(0, 3)) {
      lines.push(
        `- **${formatUsd(b.wastedCostUsd)}** — \`${b.toolName}\` \`${b.target}\` (${formatTokens(b.outputTokens)} × ${b.remainingTurns} turns = ${formatTokens(b.compoundedTokens)} tok)`
      );
    }
    lines.push('');
  }

  const rx = report.prescription;
  lines.push(
    `**${t(lang, 'Diet Projection', '瘦身预计')}**: ${formatUsd(rx.beforeMonthlyUsd)}/mo → **${formatUsd(rx.afterMonthlyUsd)}/mo** (${t(lang, 'save', '月省')} ~${formatUsd(rx.estimatedMonthlySavingsUsd)}/mo)`
  );
  return lines.join('\n');
}

export async function handleMcpRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  const { id, method, params } = req;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null; // Notifications expect no response
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'tokenfat', version: SERVER_VERSION },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOL_DEFINITIONS },
    };
  }

  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '');
    const args = (params?.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>;
    const lang: Lang = args.lang === 'en' ? 'en' : 'zh';
    const days = typeof args.days === 'number' && args.days > 0 ? Math.min(365, Math.round(args.days)) : 30;
    const redact = args.redact !== false;
    const homeDir = getHomeDir();

    try {
      if (toolName === 'tokenfat_handoff_template') {
        const text =
          lang === 'zh'
            ? [
                '请将当前会话进展浓缩写入工作区根目录 `.tokenfat-handoff.md`（严格 <= 35 行），仅包含：',
                '1. **目标（Goal）**：1-2 句话说明正在做的事。',
                '2. **已完成与关键文件（Done & Files）**：改过哪些文件、定下哪些核心决策。',
                '3. **坑与约束（Gotchas）**：必须记住的坑/环境限制。',
                '4. **下一步（Exact Next Step）**：新会话第一件要做的具体动作。',
                '',
                '写完后请立即新开会话 / `/clear`，只发：`读 .tokenfat-handoff.md，从下一步继续`。',
              ].join('\n')
            : [
                'Write a compact <=35-line `.tokenfat-handoff.md` in workspace root with ONLY:',
                '1. **Goal**: 1-2 sentences on what we are building/fixing.',
                '2. **Done & Modified Files**: Key files touched and locked decisions.',
                '3. **Gotchas / Constraints**: Critical bugs or env details.',
                '4. **Exact Next Step**: Single concrete action for the fresh session.',
                '',
                'Then run `/clear` or start a new chat with: `Read .tokenfat-handoff.md and continue from Exact Next Step.`',
              ].join('\n');
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text }] },
        };
      }

      const startMs = Date.now();
      const agents = parseAgentList(args.agents);
      const options: ScanOptions = {
        agents,
        days,
        cwd: process.cwd(),
        homeDir,
        demo: false,
        lang,
        redactPrompts: redact,
      };
      const bundle = await scanAllAgents(options);
      const report = runForensicAudit(
        bundle.sessions,
        bundle.staticAudit,
        options,
        bundle.scannedAgents,
        Math.max(1, Date.now() - startMs)
      );

      if (toolName === 'tokenfat_audit') {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: formatAuditMarkdown(report, lang) }] },
        };
      }

      if (toolName === 'tokenfat_cure_plan') {
        const rx = report.prescription;
        const lines: string[] = [
          `## 💊 tokenfat ${t(lang, 'Diet & Active Cure Plan', '个性化瘦身与治疗处方')}`,
          `- **${t(lang, 'Projected Monthly Savings', '预计月省')}**: **${formatUsd(rx.estimatedMonthlySavingsUsd)}/mo** (${formatUsd(rx.beforeMonthlyUsd)} → ${formatUsd(rx.afterMonthlyUsd)}/mo)`,
          '',
        ];
        rx.actions.forEach((a, idx) => {
          lines.push(`${idx + 1}. **[P${a.priority}] ${lang === 'zh' ? a.titleZh : a.titleEn}**`);
          lines.push(`   ${lang === 'zh' ? a.detailZh : a.detailEn}`);
          if (a.commandHint) lines.push(`   \`${a.commandHint}\``);
        });
        lines.push('');
        lines.push(
          t(
            lang,
            'Run `npx tokenfat --cure --apply` in terminal to install Guard Hooks + `/handoff` + Context Hygiene across Claude, Antigravity & Codex.',
            '在终端运行 `tokenfat --cure --apply --zh` 即可一次性给 Claude、Antigravity 和 Codex 装上实时防大象守卫 + `/handoff` 无痛换场 + 防复利纪律。'
          )
        );
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: lines.join('\n') }] },
        };
      }

      if (toolName === 'tokenfat_export_card') {
        const rawOut =
          typeof args.outputPath === 'string' && args.outputPath.trim()
            ? args.outputPath.trim()
            : path.join(homeDir, 'tokenfat-card.png');
        const resolved = rawOut.startsWith('~') ? path.join(homeDir, rawOut.slice(1)) : path.resolve(rawOut);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        const exported = await exportNutritionCard(report, lang, resolved);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: t(
                  lang,
                  `Exported Token Nutrition Facts card (${exported.format.toUpperCase()}) to: ${exported.path}`,
                  `已生成 Token 营养成分体检卡片 (${exported.format.toUpperCase()})：${exported.path}`
                ),
              },
            ],
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `tokenfat error: ${err instanceof Error ? err.message : String(err)}` }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

/**
 * Starts the zero-dependency JSON-RPC 2.0 Stdio MCP server.
 * Supports BOTH standard MCP newline-delimited JSON and Content-Length framed messages.
 */
export function startMcpStdioServer(): void {
  let buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;

  function sendResponse(obj: Record<string, unknown>): void {
    const body = JSON.stringify(obj);
    if (useContentLengthFraming) {
      const bytes = Buffer.byteLength(body, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${body}`);
    } else {
      process.stdout.write(body + '\n');
    }
  }

  async function processMessage(rawJson: string): Promise<void> {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(rawJson) as JsonRpcRequest;
    } catch {
      return;
    }
    const resp = await handleMcpRequest(req);
    if (resp) sendResponse(resp);
  }

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length > 0) {
      const str = buffer.toString('utf8');
      if (str.startsWith('Content-Length:')) {
        useContentLengthFraming = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const header = buffer.slice(0, headerEnd).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match) {
          buffer = buffer.slice(headerEnd + 4);
          continue;
        }
        const len = Number(match[1]);
        const totalNeeded = headerEnd + 4 + len;
        if (buffer.length < totalNeeded) break;
        const body = buffer.slice(headerEnd + 4, totalNeeded).toString('utf8');
        buffer = buffer.slice(totalNeeded);
        void processMessage(body);
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = buffer.slice(0, nlIdx).toString('utf8').trim();
        buffer = buffer.slice(nlIdx + 1);
        if (line) void processMessage(line);
      }
    }
  });

  process.stdin.resume();
}
