import type { NormalizedSession, NormalizedTurn, StaticAuditSnapshot, ToolCallRecord } from '../types.js';
import { addUsage, calculateUsageCost, emptyUsage } from '../pricing.js';

function makeTurn(
  index: number,
  timestamp: number,
  model: string,
  opts: {
    userPrompt?: string;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite5m?: number;
    cacheWrite1h?: number;
    thinking?: number;
    toolCalls?: ToolCallRecord[];
    isEstimatedCost?: boolean;
  }
): NormalizedTurn {
  const usage = emptyUsage();
  usage.inputTokens = opts.input ?? 0;
  usage.outputTokens = opts.output ?? 0;
  usage.cacheReadTokens = opts.cacheRead ?? 0;
  usage.cacheWrite5mTokens = opts.cacheWrite5m ?? 0;
  usage.cacheWrite1hTokens = opts.cacheWrite1h ?? 0;
  usage.thinkingTokens = opts.thinking ?? 0;

  const costUsd = calculateUsageCost(usage, model);
  return {
    index,
    timestamp,
    model,
    userPrompt: opts.userPrompt,
    userPromptChars: opts.userPrompt?.length ?? 0,
    usage,
    costUsd,
    isEstimatedCost: Boolean(opts.isEstimatedCost),
    toolCalls: opts.toolCalls ?? [],
    contextWindowUsed:
      usage.inputTokens + usage.cacheReadTokens + usage.cacheWrite5mTokens + usage.cacheWrite1hTokens,
  };
}

function packSession(
  id: string,
  agent: NormalizedSession['agent'],
  projectPath: string,
  projectName: string,
  model: string,
  turns: NormalizedTurn[],
  isEstimatedCost = false
): NormalizedSession {
  const totalUsage = emptyUsage();
  let totalCostUsd = 0;
  for (const t of turns) {
    addUsage(totalUsage, t.usage);
    totalCostUsd += t.costUsd;
  }
  return {
    id,
    agent,
    mode: 'forensic',
    projectPath,
    projectName,
    startedAt: turns[0]?.timestamp ?? Date.now(),
    endedAt: turns[turns.length - 1]?.timestamp ?? Date.now(),
    model,
    turns,
    totalUsage,
    totalCostUsd,
    isEstimatedCost,
  };
}

/**
 * Ultra-realistic multi-agent demo dataset covering Claude Code, Gemini CLI, Codex CLI,
 * OpenCode, and Cursor Lite so anyone can experience `npx tokenfat --demo` in 1 second.
 */
export function buildDemoDataset(): {
  sessions: NormalizedSession[];
  staticAudit: StaticAuditSnapshot;
} {
  const now = Date.now();
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;

  // 1. Claude Code Session A: Giant npm test log dump compounded across 22 turns + Cache Miss after coffee break
  const claudeTurnsA: NormalizedTurn[] = [];
  const t0 = now - 3 * day;
  claudeTurnsA.push(
    makeTurn(0, t0, 'claude-opus-4-6', {
      userPrompt: 'Fix the failing Stripe webhook tests and refactor invoice retries',
      input: 120,
      cacheWrite1h: 48_000,
      output: 1_200,
      toolCalls: [
        {
          id: 't1',
          name: 'Bash',
          command: 'npm test -- --verbose',
          resultChars: 176_000,
          resultTokens: 46_200,
          isError: true,
        },
        {
          id: 't2',
          name: 'Read',
          filePath: 'package-lock.json',
          resultChars: 125_000,
          resultTokens: 32_500,
          isError: false,
        },
      ],
    })
  );
  // 18 follow-up turns carrying that giant 46K log + 32K lockfile forward!
  for (let i = 1; i <= 18; i++) {
    const isCoffeeBreak = i === 11;
    const isRetryBurst = i >= 4 && i <= 7;
    const ts = t0 + i * 2 * min + (isCoffeeBreak ? 14 * min : 0);
    claudeTurnsA.push(
      makeTurn(i, ts, 'claude-opus-4-6', {
        userPrompt: isCoffeeBreak ? 'continue' : i === 2 ? 'check invoice.ts again' : undefined,
        input: 80,
        cacheRead: isCoffeeBreak ? 0 : 128_000 + i * 4_500,
        cacheWrite1h: isCoffeeBreak ? 182_000 : 0,
        cacheWrite5m: isCoffeeBreak ? 0 : 2_600,
        output: 950,
        toolCalls: isRetryBurst
          ? [
              {
                id: `retry-${i}`,
                name: 'Bash',
                command: 'npm test -- --verbose',
                resultChars: 24_000,
                resultTokens: 6_300,
                isError: true,
              },
            ]
          : i === 2 || i === 9 || i === 14
            ? [
                {
                  id: `read-${i}`,
                  name: 'Read',
                  filePath: 'src/billing/invoice-engine.ts',
                  resultChars: 28_000,
                  resultTokens: 7_400,
                  isError: false,
                },
              ]
            : [
                {
                  id: `edit-${i}`,
                  name: 'Edit',
                  filePath: 'src/billing/webhook-handler.ts',
                  resultChars: 600,
                  resultTokens: 160,
                  isError: false,
                },
              ],
      })
    );
  }
  // 4 more elephant turns past 210K context
  for (let i = 19; i <= 22; i++) {
    claudeTurnsA.push(
      makeTurn(i, t0 + (i + 15) * 2 * min, 'claude-opus-4-6', {
        userPrompt: i === 20 ? 'looks good, also update README' : undefined,
        input: 90,
        cacheRead: 215_000 + (i - 18) * 14_000,
        cacheWrite5m: 4_200,
        output: 1_100,
        toolCalls: [
          {
            id: `mcp-${i}`,
            name: 'mcp__github__get_pull_request',
            mcpServer: 'github',
            resultChars: 8_200,
            resultTokens: 2_150,
            isError: false,
          },
        ],
      })
    );
  }

  // 2. Claude Code Session B: Sonnet session with multiple 5m TTL expirations
  const claudeTurnsB: NormalizedTurn[] = [];
  const t1 = now - 6 * day;
  for (let i = 0; i < 14; i++) {
    const expired = i === 5 || i === 10;
    const ts = t1 + i * 3 * min + (expired ? 9 * min : 0);
    claudeTurnsB.push(
      makeTurn(i, ts, 'claude-sonnet-4-6', {
        userPrompt: i === 0 ? 'Add dark mode charts to analytics dashboard' : expired ? 'ok keep going' : undefined,
        input: 65,
        cacheRead: expired || i === 0 ? 0 : 92_000 + i * 3_200,
        cacheWrite5m: i === 0 ? 52_000 : expired ? 118_000 : 1_800,
        output: 1_100,
        toolCalls:
          i === 1
            ? [
                {
                  id: 'b-gitdiff',
                  name: 'Bash',
                  command: 'git diff HEAD~20',
                  resultChars: 98_000,
                  resultTokens: 25_800,
                  isError: false,
                },
              ]
            : [],
      })
    );
  }

  // 3. Gemini CLI Session: Large codebase audit with Gemini 2.5 Pro + big grep output & cache drops
  const geminiTurns: NormalizedTurn[] = [];
  const t2 = now - 2 * day;
  for (let i = 0; i < 16; i++) {
    const cacheDropped = i === 7 || i === 13;
    const ts = t2 + i * 2 * min + (cacheDropped ? 12 * min : 0);
    geminiTurns.push(
      makeTurn(i, ts, 'gemini-2.5-pro', {
        userPrompt:
          i === 0
            ? 'Audit all API routes for N+1 queries and generate migration plan'
            : cacheDropped
              ? 'yes apply it'
              : undefined,
        input: i === 0 ? 64_000 : cacheDropped ? 148_000 : 4_200,
        cacheRead: i === 0 || cacheDropped ? 0 : 132_000 + i * 5_000,
        output: 1_800,
        thinking: 2_400,
        isEstimatedCost: true,
        toolCalls:
          i === 1
            ? [
                {
                  id: 'g-1',
                  name: 'run_shell_command',
                  command: 'npx prisma migrate diff --script',
                  resultChars: 112_000,
                  resultTokens: 29_500,
                  isError: false,
                },
              ]
            : i === 3 || i === 6 || i === 9
              ? [
                  {
                    id: `g-read-${i}`,
                    name: 'read_file',
                    filePath: 'prisma/schema.prisma',
                    resultChars: 34_000,
                    resultTokens: 8_900,
                    isError: false,
                  },
                ]
              : [],
      })
    );
  }

  // 4. Codex CLI Session: Build loop thrashing on GPT-5-Codex
  const codexTurns: NormalizedTurn[] = [];
  const t3 = now - 4 * day;
  for (let i = 0; i < 12; i++) {
    const isErr = i >= 2 && i <= 6;
    codexTurns.push(
      makeTurn(i, t3 + i * 2 * min, 'gpt-5-codex', {
        userPrompt: i === 0 ? 'Migrate build pipeline from webpack to rolldown' : i === 8 ? 'try again' : undefined,
        input: i === 0 ? 42_000 : i === 8 ? 86_000 : 3_100,
        cacheRead: i === 0 || i === 8 ? 0 : 78_000 + i * 4_000,
        output: 1_450,
        toolCalls: isErr
          ? [
              {
                id: `cx-${i}`,
                name: 'shell',
                command: 'pnpm build --debug',
                resultChars: 68_000,
                resultTokens: 17_900,
                isError: true,
              },
            ]
          : [],
      })
    );
  }

  // 5. OpenCode Session: Compact coding session on Claude Sonnet
  const openCodeTurns: NormalizedTurn[] = [];
  const t4 = now - 5 * day;
  for (let i = 0; i < 8; i++) {
    openCodeTurns.push(
      makeTurn(i, t4 + i * 2 * min, 'claude-sonnet-4-5', {
        userPrompt: i === 0 ? 'Write unit tests for rate limiter middleware' : undefined,
        input: 45,
        cacheRead: i === 0 ? 0 : 34_000 + i * 1_800,
        cacheWrite5m: i === 0 ? 31_000 : 950,
        output: 780,
        toolCalls: [],
      })
    );
  }

  // 6. Healthy Lean Claude Code Session C (keeps overall demo Fat % around a super realistic ~45-52%)
  const claudeLeanTurns: NormalizedTurn[] = [];
  const t5 = now - 1 * day;
  for (let i = 0; i < 14; i++) {
    claudeLeanTurns.push(
      makeTurn(i, t5 + i * 90_000, 'claude-opus-4-6', {
        userPrompt: i === 0 ? 'Implement webhook signature verification with strict unit tests' : undefined,
        input: 60,
        cacheRead: i === 0 ? 0 : 54_000 + i * 2_200,
        cacheWrite5m: i === 0 ? 46_000 : 1_400,
        output: 2_600,
        toolCalls: [
          {
            id: `lean-${i}`,
            name: 'Edit',
            filePath: `src/webhooks/part-${i % 4}.ts`,
            resultChars: 420,
            resultTokens: 110,
            isError: false,
          },
        ],
      })
    );
  }

  // 7. Healthy Lean Gemini CLI Session B (clean cached feature work)
  const geminiLeanTurns: NormalizedTurn[] = [];
  const t6 = now - 1 * day - 4 * hour;
  for (let i = 0; i < 12; i++) {
    geminiLeanTurns.push(
      makeTurn(i, t6 + i * 90_000, 'gemini-2.5-pro', {
        userPrompt: i === 0 ? 'Generate OpenAPI specs and SDK client types for v2 endpoints' : undefined,
        input: i === 0 ? 38_000 : 1_200,
        cacheRead: i === 0 ? 0 : 42_000 + i * 1_600,
        output: 3_400,
        thinking: 1_800,
        isEstimatedCost: true,
        toolCalls: [],
      })
    );
  }

  // 8. Antigravity Session: Large Playwright/browser test run with Gemini 3 Pro
  const agyTurns: NormalizedTurn[] = [];
  const t7 = now - 2 * day - 3 * hour;
  for (let i = 0; i < 10; i++) {
    const isDrop = i === 6;
    agyTurns.push(
      makeTurn(i, t7 + i * 2 * min + (isDrop ? 11 * min : 0), 'gemini-3-pro', {
        userPrompt: i === 0 ? 'Debug checkout modal layout and verify E2E screenshots' : isDrop ? 'continue' : undefined,
        input: i === 0 ? 42_000 : isDrop ? 96_000 : 2_800,
        cacheRead: i === 0 || isDrop ? 0 : 88_000 + i * 3_600,
        output: 1_250,
        isEstimatedCost: true,
        toolCalls:
          i === 1
            ? [
                {
                  id: 'agy-1',
                  name: 'run_command',
                  command: 'npx playwright test',
                  resultChars: 88_000,
                  resultTokens: 23_100,
                  isError: false,
                },
              ]
            : [],
      })
    );
  }

  const sessions: NormalizedSession[] = [
    packSession('sess-claude-billing', 'claude', '/Users/dev/saas-billing', 'saas-billing', 'claude-opus-4-6', claudeTurnsA),
    packSession('sess-claude-ui', 'claude', '/Users/dev/analytics-web', 'analytics-web', 'claude-sonnet-4-6', claudeTurnsB),
    packSession('sess-claude-lean', 'claude', '/Users/dev/saas-billing', 'saas-billing', 'claude-opus-4-6', claudeLeanTurns),
    packSession('sess-agy-e2e', 'antigravity', '/Users/dev/analytics-web', 'analytics-web', 'gemini-3-pro', agyTurns, true),
    packSession('sess-gemini-api', 'gemini', '/Users/dev/saas-billing', 'saas-billing', 'gemini-2.5-pro', geminiTurns, true),
    packSession('sess-gemini-sdk', 'gemini', '/Users/dev/sdk-ts', 'sdk-ts', 'gemini-2.5-pro', geminiLeanTurns, true),
    packSession('sess-codex-build', 'codex', '/Users/dev/monorepo-core', 'monorepo-core', 'gpt-5-codex', codexTurns),
    packSession('sess-opencode-rl', 'opencode', '/Users/dev/edge-gateway', 'edge-gateway', 'claude-sonnet-4-5', openCodeTurns),
  ];

  // Static audit snapshot with realistic zombie MCPs, bloated CLAUDE.md, Cursor 8.4GB state.vscdb & secret warning
  const staticAudit: StaticAuditSnapshot = {
    items: [
      {
        agent: 'claude',
        kind: 'rules',
        name: 'CLAUDE.md',
        path: '/Users/dev/saas-billing/CLAUDE.md',
        bytes: 18_400,
        estimatedTokens: 4_850,
        lines: 342,
      },
      {
        agent: 'gemini',
        kind: 'rules',
        name: 'GEMINI.md',
        path: '/Users/dev/saas-billing/GEMINI.md',
        bytes: 6_200,
        estimatedTokens: 1_680,
        lines: 128,
      },
      {
        agent: 'claude',
        kind: 'mcp',
        name: '~/.claude.json',
        path: '/Users/dev/.claude.json',
        bytes: 2_800,
        estimatedTokens: 21_400,
        serverCount: 7,
        mcpServers: ['github', 'notion', 'linear', 'slack', 'playwright', 'postgres', 'jira'],
      },
      {
        agent: 'gemini',
        kind: 'mcp',
        name: '~/.gemini/settings.json',
        path: '/Users/dev/.gemini/settings.json',
        bytes: 1_400,
        estimatedTokens: 10_600,
        serverCount: 3,
        mcpServers: ['figma', 'supabase', 'chrome-devtools'],
      },
      {
        agent: 'cursor',
        kind: 'mcp',
        name: '~/.cursor/mcp.json',
        path: '/Users/dev/.cursor/mcp.json',
        bytes: 1_100,
        estimatedTokens: 7_800,
        serverCount: 2,
        mcpServers: ['notion', 'playwright'],
      },
    ],
    configuredMcpServers: [
      { agent: 'claude', name: 'github', sourcePath: '~/.claude.json', estimatedSchemaTokens: 4200 },
      { agent: 'claude', name: 'notion', sourcePath: '~/.claude.json', estimatedSchemaTokens: 4200 },
      { agent: 'claude', name: 'linear', sourcePath: '~/.claude.json', estimatedSchemaTokens: 4200 },
      { agent: 'claude', name: 'slack', sourcePath: '~/.claude.json', estimatedSchemaTokens: 4200 },
      { agent: 'claude', name: 'playwright', sourcePath: '~/.claude.json', estimatedSchemaTokens: 3600 },
      { agent: 'claude', name: 'postgres', sourcePath: '~/.claude.json', estimatedSchemaTokens: 2800 },
      { agent: 'claude', name: 'jira', sourcePath: '~/.claude.json', estimatedSchemaTokens: 4200 },
      { agent: 'gemini', name: 'figma', sourcePath: '~/.gemini/settings.json', estimatedSchemaTokens: 2800 },
      { agent: 'gemini', name: 'supabase', sourcePath: '~/.gemini/settings.json', estimatedSchemaTokens: 2800 },
      { agent: 'gemini', name: 'chrome-devtools', sourcePath: '~/.gemini/settings.json', estimatedSchemaTokens: 3600 },
      { agent: 'cursor', name: 'notion', sourcePath: '~/.cursor/mcp.json', estimatedSchemaTokens: 4200 },
      { agent: 'cursor', name: 'playwright', sourcePath: '~/.cursor/mcp.json', estimatedSchemaTokens: 3600 },
    ],
    configuredSkills: [
      { agent: 'claude', name: 'k8s-helm-migrator', sourcePath: '~/.claude/skills/k8s-helm-migrator/SKILL.md', estimatedTokens: 1900 },
      { agent: 'gemini', name: 'terraform-aws-audit', sourcePath: '~/.gemini/skills/terraform-aws-audit/SKILL.md', estimatedTokens: 1600 },
    ],
    secretLeaks: [
      {
        filePath: '.claude/settings.local.json',
        lineNumber: 14,
        kind: 'Inline Bearer / Secret Env',
        redactedPreview: '"Bash(STRIPE_SECRET=***REDACTED*** curl https://api.stripe.com/...)"',
      },
    ],
    cursorDisk: {
      dbPath: '~/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
      sizeBytes: 8.4 * 1024 ** 3,
      status: 'critical',
      estimatedSessions: 312,
      rulesTokens: 2_900,
      mcpCount: 2,
    },
    totalStaticTokens: 46_330,
  };

  return { sessions, staticAudit };
}
