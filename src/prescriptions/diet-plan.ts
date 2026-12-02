import fs from 'node:fs';
import path from 'node:path';
import type {
  AuditReport,
  DietPrescription,
  PrescriptionAction,
} from '../types.js';
import { formatBytes, formatUsd } from '../utils/format.js';

const DEFAULT_NOISY_PATTERNS = [
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'dist/**',
  'build/**',
  '.next/**',
  'coverage/**',
  '*.log',
  '*.min.js',
  '*.map',
];

export function buildDietPrescription(
  report: Omit<AuditReport, 'prescription'>,
  bashWasteCostUsd: number,
  noisyFilePaths: string[],
  cwd: string
): DietPrescription {
  const monthScale = 30 / Math.max(1, report.windowDays);
  const beforeMonthlyUsd = report.totalCostUsd * monthScale;
  const actions: PrescriptionAction[] = [];

  const denyPatterns = new Set<string>([
    'Read(**/package-lock.json)',
    'Read(**/pnpm-lock.yaml)',
    'Read(**/yarn.lock)',
    'Read(dist/**)',
    'Read(build/**)',
    'Read(**/*.log)',
  ]);
  const ignorePatterns = new Set<string>(DEFAULT_NOISY_PATTERNS);

  for (const fp of noisyFilePaths.slice(0, 4)) {
    const base = path.basename(fp);
    if (base && /\.(lock|log|json|csv|sql|min\.js|map)$/i.test(base)) {
      denyPatterns.add(`Read(**/${base})`);
      ignorePatterns.add(base);
    }
  }

  const recommendedDenyPatterns = [...denyPatterns];
  const recommendedIgnorePatterns = [...ignorePatterns];

  // 1. Tool Output / Bash Compounding Bomb -> rtk + deny rules
  const recommendedRtkSavingsUsd = bashWasteCostUsd * 0.72 * monthScale;
  if (bashWasteCostUsd >= 0.05) {
    actions.push({
      id: 'install-rtk-shell-filter',
      priority: 1,
      titleEn: `Stop Bash log compounding bombs (save ~${formatUsd(recommendedRtkSavingsUsd)}/mo)`,
      titleZh: `拦截 Bash 终端日志复利爆炸（预计月省 ${formatUsd(recommendedRtkSavingsUsd)}）`,
      detailEn:
        'Giant test/build outputs are being re-read for 10–30 turns. Pipe noisy commands through `| tail -n 60`, or install rtk (Rust Token Killer) to trim shell noise automatically.',
      detailZh:
        '大段测试/构建日志被后续十几轮对话反复携带。给高频命令加 `| tail -n 60`，或装上 rtk 自动过滤终端噪音。',
      estimatedMonthlySavingsUsd: recommendedRtkSavingsUsd,
      autoApplicable: false,
      commandHint: 'brew install rtk-ai/tap/rtk && rtk init --global',
    });
  }

  // 2. Claude permissions.deny (NOT just .claudeignore!)
  const hasClaude = report.scannedAgents.includes('claude') || report.agentSummaries.some((a) => a.agent === 'claude');
  const fileWasteUsd =
    (report.categories.find((c) => c.id === 'repeated-reads')?.wastedCostUsd ?? 0) +
    Math.max(0, (report.categories.find((c) => c.id === 'tool-compound')?.wastedCostUsd ?? 0) - bashWasteCostUsd);

  if (hasClaude && (fileWasteUsd >= 0.02 || report.topRepeatedReads.length > 0)) {
    const est = Math.max(fileWasteUsd * 0.55 * monthScale, 1.5);
    const targetPath = path.join(cwd, '.claude', 'settings.json');
    const previewJson = JSON.stringify({ permissions: { deny: recommendedDenyPatterns } }, null, 2);
    actions.push({
      id: 'claude-permissions-deny',
      priority: 1,
      titleEn: 'Enforce hard file blocks in `.claude/settings.json` (permissions.deny)',
      titleZh: '在 `.claude/settings.json` 写入强拦截 `permissions.deny`',
      detailEn:
        'Heads up: `.claudeignore` is NOT a hard boundary—Claude `Read` can still bypass it. Using `permissions.deny` blocks lockfiles, dist/, and huge logs for real.',
      detailZh:
        '避坑提示：`.claudeignore` 拦不住 Claude 直接调用 `Read` 读文件，真正生效的硬边界是 `.claude/settings.json` 里的 `permissions.deny`。',
      estimatedMonthlySavingsUsd: est,
      autoApplicable: true,
      targetPath,
      previewDiff: previewJson,
    });
  }

  // 3. Gemini & Cursor ignore files
  const hasGemini = report.scannedAgents.includes('gemini') || report.agentSummaries.some((a) => a.agent === 'gemini');
  const hasCursor = report.scannedAgents.includes('cursor') || Boolean(report.staticAudit.cursorDisk);
  if (hasGemini) {
    actions.push({
      id: 'gemini-ignore',
      priority: 2,
      titleEn: 'Generate `.geminiignore` to shield Gemini CLI from lockfiles & build artifacts',
      titleZh: '生成 `.geminiignore` 屏蔽锁文件与构建产物',
      detailEn: 'Prevents Gemini CLI file discovery and @-mentions from pulling huge generated bundles into your prompt.',
      detailZh: '避免 Gemini CLI 索引或 @ 引用把巨型构建产物、锁文件吸进上下文。',
      estimatedMonthlySavingsUsd: Math.max(0.8, fileWasteUsd * 0.25 * monthScale),
      autoApplicable: true,
      targetPath: path.join(cwd, '.geminiignore'),
      previewDiff: recommendedIgnorePatterns.join('\n') + '\n',
    });
  }

  if (hasCursor && !fs.existsSync(path.join(cwd, '.cursorignore'))) {
    actions.push({
      id: 'cursor-ignore',
      priority: 2,
      titleEn: 'Create `.cursorignore` to trim Cursor indexing & @codebase noise',
      titleZh: '创建 `.cursorignore` 给 Cursor 索引减脂',
      detailEn: 'Keeps lockfiles, logs, and build artifacts out of Cursor context and slows down state.vscdb growth.',
      detailZh: '阻止锁文件、日志和编译目录进入 Cursor 上下文，同时减缓 state.vscdb 体积膨胀。',
      estimatedMonthlySavingsUsd: 1.5,
      autoApplicable: true,
      targetPath: path.join(cwd, '.cursorignore'),
      previewDiff: recommendedIgnorePatterns.join('\n') + '\n',
    });
  }

  // 4. Zombie MCP & Skill Cleanup
  const zombieMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');
  if (zombieMcps.length > 0) {
    const zombieSavings = zombieMcps.reduce((s, z) => s + z.estimatedWastedCostUsd, 0) * monthScale;
    const names = zombieMcps.slice(0, 6).map((z) => z.name).join(', ');
    actions.push({
      id: 'prune-zombie-mcps',
      priority: 1,
      titleEn: `Disable ${zombieMcps.length} Zombie MCP server(s) with 0 calls in ${report.windowDays}d`,
      titleZh: `清理 ${zombieMcps.length} 个过去 ${report.windowDays} 天 0 次调用的僵尸 MCP`,
      detailEn: `Unused servers (${names}) still inflate system tool schemas. Disable them or enable deferred tool loading.`,
      detailZh: `这些 MCP（${names}）从未被调用却默默占上下文开局税，建议移除或改为按需加载。`,
      estimatedMonthlySavingsUsd: zombieSavings,
      autoApplicable: false,
    });
  }

  // 5. Cache Miss Hygiene
  const cacheWaste = (report.categories.find((c) => c.id === 'cache-miss')?.wastedCostUsd ?? 0) * monthScale;
  if (cacheWaste >= 0.2) {
    actions.push({
      id: 'cache-hygiene',
      priority: 2,
      titleEn: `Stop paying Cache Miss tax (~${formatUsd(cacheWaste * 0.6)}/mo recoverable)`,
      titleZh: `减少 Cache Miss 重建暴击（预计月省 ${formatUsd(cacheWaste * 0.6)}）`,
      detailEn:
        'Run `/clear` or `/compact` before stepping away >5 mins, or batch follow-up instructions instead of sending 1-word "continue" prompts after a break.',
      detailZh:
        '离开超 5 分钟回来先 `/clear` 或 `/compact`，不要对着过期缓存发一句“继续”，一次就能白烧几美金。',
      estimatedMonthlySavingsUsd: cacheWaste * 0.6,
      autoApplicable: false,
    });
  }

  // 5b. Elephant Session Context Rot (>180K) Discipline
  const elephantCat = report.categories.find((c) => c.id === 'elephant-sessions');
  const elephantWaste = (elephantCat?.wastedCostUsd ?? 0) * monthScale;
  const elephantCount = elephantCat?.incidentCount ?? report.elephantSessions.length;
  if (elephantWaste >= 0.5) {
    const estSave = elephantWaste * 0.7;
    actions.push({
      id: 'tame-elephant-sessions',
      priority: 1,
      titleEn: `Tame ${elephantCount} Elephant Session(s) past 180K tokens (save ~${formatUsd(estSave)}/mo)`,
      titleZh: `治理 ${elephantCount} 个突破 180K 的“大象会话”（预计月省 ${formatUsd(estSave)}）`,
      detailEn:
        'Use `/compact` or start a fresh session with `/clear` whenever context crosses 120K–150K. Past 180K, both cost and hallucination rate spike.',
      detailZh:
        '当对话上下文逼近 120K–150K 时果断 `/compact` 或 `/clear` 开新会话；超过 180K 后不仅每句话极贵，模型还会因上下文腐化变蠢。',
      estimatedMonthlySavingsUsd: estSave,
      autoApplicable: false,
    });
  }

  // 6. Bloated Rules docs (> 200 lines)
  const bloatedRules = report.staticAudit.items.filter(
    (item) => (item.kind === 'rules' || item.kind === 'memory') && (item.lines ?? 0) > 200
  );
  if (bloatedRules.length > 0) {
    const names = bloatedRules.map((b) => `${b.name} (${b.lines} lines)`).join(', ');
    actions.push({
      id: 'slim-rules-docs',
      priority: 2,
      titleEn: `Trim bloated instruction file(s) over 200-line ceiling`,
      titleZh: `精简超过 200 行红线的规则文档`,
      detailEn: `Oversized files (${names}) are injected on every single turn. Split rare workflows into on-demand SKILL.md files.`,
      detailZh: `文档过长（${names}）会每轮强制加载，建议把低频流程拆进按需触发的 SKILL.md。`,
      estimatedMonthlySavingsUsd: 2.0,
      autoApplicable: false,
    });
  }

  // 7. Cursor state.vscdb Disk Obesity
  if (report.staticAudit.cursorDisk && report.staticAudit.cursorDisk.status !== 'healthy') {
    const d = report.staticAudit.cursorDisk;
    actions.push({
      id: 'cursor-vscdb-vacuum',
      priority: 2,
      titleEn: `Cursor state.vscdb is ${formatBytes(d.sizeBytes)} (${d.status.toUpperCase()})`,
      titleZh: `Cursor 本地库 state.vscdb 已膨胀至 ${formatBytes(d.sizeBytes)}`,
      detailEn: `Close Cursor, back up ${d.dbPath}, and run SQLite VACUUM or clear old composer history to reclaim gigabytes and speed up IDE startup.`,
      detailZh: `退出 Cursor 并备份后清理历史 composer 记录并执行 sqlite3 VACUUM，可瞬间释放数 GB 空间并解决卡顿。`,
      estimatedMonthlySavingsUsd: 0,
      autoApplicable: false,
      commandHint: `sqlite3 "${d.dbPath}" "VACUUM;"`,
    });
  }

  // 8. Secret Leak Red Alert
  if (report.staticAudit.secretLeaks.length > 0) {
    actions.push({
      id: 'rotate-leaked-secrets',
      priority: 1,
      titleEn: `SECURITY: ${report.staticAudit.secretLeaks.length} potential plaintext secret(s) in local agent config`,
      titleZh: `安全红灯：在本地 Agent 配置中发现 ${report.staticAudit.secretLeaks.length} 处疑似明文密钥`,
      detailEn:
        'Move inline API keys/tokens out of `.claude/settings.local.json` into environment variables or secret managers and rotate exposed credentials.',
      detailZh:
        '请立即把 `.claude/settings.local.json` 中记录的明文密钥移出并轮换，改用环境变量注入。',
      estimatedMonthlySavingsUsd: 0,
      autoApplicable: false,
    });
  }

  actions.sort((a, b) => a.priority - b.priority || b.estimatedMonthlySavingsUsd - a.estimatedMonthlySavingsUsd);

  const rawSavings = actions.reduce((sum, a) => sum + a.estimatedMonthlySavingsUsd, 0);
  const cappedSavings = Math.min(rawSavings, beforeMonthlyUsd * 0.78);
  const afterMonthlyUsd = Math.max(0, beforeMonthlyUsd - cappedSavings);
  const estimatedSavingsPct = beforeMonthlyUsd > 0 ? (cappedSavings / beforeMonthlyUsd) * 100 : 0;

  return {
    beforeMonthlyUsd,
    afterMonthlyUsd,
    estimatedMonthlySavingsUsd: cappedSavings,
    estimatedSavingsPct,
    actions,
    recommendedRtkSavingsUsd,
    recommendedDenyPatterns,
    recommendedIgnorePatterns,
  };
}

export interface ApplyResult {
  writtenFiles: string[];
  skippedFiles: string[];
}

export function applyDietPrescription(prescription: DietPrescription): ApplyResult {
  const writtenFiles: string[] = [];
  const skippedFiles: string[] = [];

  for (const action of prescription.actions) {
    if (!action.autoApplicable || !action.targetPath || !action.previewDiff) continue;

    if (action.id === 'claude-permissions-deny') {
      const dir = path.dirname(action.targetPath);
      fs.mkdirSync(dir, { recursive: true });
      let existing: Record<string, unknown> = {};
      if (fs.existsSync(action.targetPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(action.targetPath, 'utf8')) as Record<string, unknown>;
        } catch {
          skippedFiles.push(action.targetPath);
          continue;
        }
      }
      const perms = (existing.permissions && typeof existing.permissions === 'object'
        ? existing.permissions
        : {}) as Record<string, unknown>;
      const prevDeny = Array.isArray(perms.deny) ? (perms.deny as string[]) : [];
      const merged = [...new Set([...prevDeny, ...prescription.recommendedDenyPatterns])];
      existing.permissions = { ...perms, deny: merged };
      fs.writeFileSync(action.targetPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
      writtenFiles.push(action.targetPath);
    } else if (action.id === 'gemini-ignore' || action.id === 'cursor-ignore') {
      let existingLines: string[] = [];
      if (fs.existsSync(action.targetPath)) {
        existingLines = fs.readFileSync(action.targetPath, 'utf8').split('\n').map((l) => l.trim());
      }
      const toAdd = prescription.recommendedIgnorePatterns.filter((p) => !existingLines.includes(p));
      if (toAdd.length === 0) {
        skippedFiles.push(action.targetPath);
        continue;
      }
      const prefix = existingLines.length > 0 && existingLines[existingLines.length - 1] !== '' ? '\n' : '';
      const header = '# Added by tokenfat --fix\n';
      fs.appendFileSync(action.targetPath, `${prefix}${header}${toAdd.join('\n')}\n`, 'utf8');
      writtenFiles.push(action.targetPath);
    }
  }

  return { writtenFiles, skippedFiles };
}
