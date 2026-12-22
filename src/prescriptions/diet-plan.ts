import fs from 'node:fs';
import path from 'node:path';
import type {
  AuditReport,
  DietPrescription,
  PrescriptionAction,
} from '../types.js';
import { formatBytes, formatUsd } from '../utils/format.js';
import { safeReadJsonObject } from '../utils/paths.js';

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

const SAFE_AUTO_DENY_BASENAME = /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|.*\.lock|.*\.log|.*\.min\.(?:js|css)|.*\.map)$/i;

export function buildDietPrescription(
  report: Omit<AuditReport, 'prescription'>,
  bashWasteCostUsd: number,
  noisyFilePaths: string[],
  cwd: string,
  homeDir?: string
): DietPrescription {
  const monthScale = 30 / Math.max(1, report.windowDays);
  const beforeMonthlyUsd = report.totalCostUsd * monthScale;
  const monthlyWasteUsd = report.totalWastedCostUsd * monthScale;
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

  // Strictly only add verified lockfiles/logs/minified/sourcemaps — NEVER package.json, tsconfig.json, or schema.sql!
  for (const fp of noisyFilePaths.slice(0, 4)) {
    const base = path.basename(fp);
    if (base && SAFE_AUTO_DENY_BASENAME.test(base)) {
      denyPatterns.add(`Read(**/${base})`);
      ignorePatterns.add(base);
    }
  }

  const recommendedDenyPatterns = [...denyPatterns];
  const recommendedIgnorePatterns = [...ignorePatterns];

  // Detect which clients are ACTUALLY present (avoid creating .geminiignore / .cursorignore on machines without them!)
  const hasAgentData = (aid: string) =>
    report.agentSummaries.some((a) => a.agent === aid) ||
    report.staticAudit.items.some((i) => i.agent === aid);

  const hasClaude =
    hasAgentData('claude') || Boolean(homeDir && fs.existsSync(path.join(homeDir, '.claude')));
  const hasGemini =
    hasAgentData('gemini') ||
    Boolean(homeDir && fs.existsSync(path.join(homeDir, '.gemini', 'tmp'))) ||
    Boolean(homeDir && fs.existsSync(path.join(homeDir, '.gemini', 'settings.json')));
  const hasCursor =
    hasAgentData('cursor') ||
    Boolean(report.staticAudit.cursorDisk) ||
    Boolean(homeDir && fs.existsSync(path.join(homeDir, '.cursor')));

  // 1. Tool Output / Bash Compounding Bomb -> built-in PreToolUse Auto-Diet (or pipe `| tail -n 60`)
  const recommendedRtkSavingsUsd = bashWasteCostUsd * 0.72 * monthScale;
  if (bashWasteCostUsd >= 0.05) {
    actions.push({
      id: 'install-auto-diet-shell-filter',
      priority: 1,
      titleEn: `Stop Bash log compounding bombs (save ~${formatUsd(recommendedRtkSavingsUsd)}/mo)`,
      titleZh: `拦截 Bash 终端日志复利爆炸（预计月省 ${formatUsd(recommendedRtkSavingsUsd)}）`,
      detailEn:
        'Giant test/build outputs are being re-read for 10–30 turns. Pipe verbose commands through `| tail -n 60`, or run `npx tokenfat --cure --apply` (allowlist-gated shell compression is on by default in v0.7+, preserving exit codes and redacted Shadow Spill logs in `~/.tokenfat/spill/`).',
      detailZh:
        '大段测试/构建日志被后续十几轮对话反复携带。给高频命令加 `| tail -n 60`，或运行 `npx tokenfat --cure --apply --zh`（v0.7 起默认开启白名单门控终端压缩，保留精确退出码与脱敏私密 `~/.tokenfat/spill/` 兜底）。',
      estimatedMonthlySavingsUsd: recommendedRtkSavingsUsd,
      autoApplicable: false,
      commandHint: 'npx tokenfat --cure --apply',
    });
  }

  // 2. Claude permissions.deny (NOT just .claudeignore!)
  const fileWasteUsd =
    (report.categories.find((c) => c.id === 'repeated-reads')?.wastedCostUsd ?? 0) +
    Math.max(0, (report.categories.find((c) => c.id === 'tool-compound')?.wastedCostUsd ?? 0) - bashWasteCostUsd);

  if (hasClaude && (fileWasteUsd >= 0.02 || report.topRepeatedReads.length > 0)) {
    const est = fileWasteUsd * 0.55 * monthScale;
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

  // 3. Gemini & Cursor ignore files (only when actually detected!)
  if (hasGemini && (fileWasteUsd >= 0.02 || report.agentSummaries.some((a) => a.agent === 'gemini'))) {
    actions.push({
      id: 'gemini-ignore',
      priority: 2,
      titleEn: 'Generate `.geminiignore` to shield Gemini CLI from lockfiles & build artifacts',
      titleZh: '生成 `.geminiignore` 屏蔽锁文件与构建产物',
      detailEn: 'Prevents Gemini CLI file discovery and @-mentions from pulling huge generated bundles into your prompt.',
      detailZh: '避免 Gemini CLI 索引或 @ 引用把巨型构建产物、锁文件吸进上下文。',
      estimatedMonthlySavingsUsd: fileWasteUsd * 0.2 * monthScale,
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
      estimatedMonthlySavingsUsd: 0,
      autoApplicable: true,
      targetPath: path.join(cwd, '.cursorignore'),
      previewDiff: recommendedIgnorePatterns.join('\n') + '\n',
    });
  }

  // 4. Zombie MCP & Skill Cleanup (100% lossless & reversible via --prune-mcp / --prune-zombies + --restore-zombies)
  const zombieMcps = report.zombieAssets.filter((z) => z.kind === 'mcp');
  if (zombieMcps.length > 0) {
    const zombieSavings = zombieMcps.reduce((s, z) => s + z.estimatedWastedCostUsd, 0) * monthScale;
    const names = zombieMcps.slice(0, 6).map((z) => z.name).join(', ');
    const hasLegacyTokenfat = zombieMcps.some((z) => z.name.toLowerCase() === 'tokenfat');
    actions.push({
      id: 'prune-zombie-mcps',
      priority: 1,
      titleEn: `Archive ${zombieMcps.length} Zombie MCP server(s) with 0 calls in ${report.windowDays}d`,
      titleZh: `一键可逆清理 ${zombieMcps.length} 个过去 ${report.windowDays} 天 0 次调用的僵尸 MCP`,
      detailEn: hasLegacyTokenfat
        ? `Unused servers (${names}) still inflate system tool schemas. Run \`npx tokenfat --prune-mcp --apply\` (or \`npx tokenfat --cure --apply --prune-zombies\`) to safely back up to ~/.tokenfat/archived-mcps.json and remove them (100% reversible via \`--restore-zombies\`).`
        : `Unused servers (${names}) still inflate system tool schemas. Run \`npx tokenfat --prune-mcp --apply\` (or \`--prune-zombies --apply\` for Skills + MCPs) to back up to ~/.tokenfat/archived-mcps.json and remove them cleanly (restore anytime with \`--restore-zombies\`).`,
      detailZh: hasLegacyTokenfat
        ? `这些 MCP（${names}）从未被调用却默默占上下文开局税。运行 \`npx tokenfat --prune-mcp --apply\`（或 \`npx tokenfat --cure --apply --prune-zombies\`）可备份至 ~/.tokenfat/archived-mcps.json 并安全移除（随时 \`--restore-zombies\` 无损还原）。`
        : `这些 MCP（${names}）从未被调用却默默占上下文开局税。运行 \`npx tokenfat --prune-mcp --apply\`（或 \`--prune-zombies --apply\` 同时清理 Skill+MCP）可安全可逆归档（随时 \`--restore-zombies\` 无损还原）。`,
      estimatedMonthlySavingsUsd: zombieSavings,
      autoApplicable: true,
      commandHint: hasLegacyTokenfat
        ? 'npx tokenfat --cure --apply --prune-zombies'
        : 'npx tokenfat --prune-mcp --apply',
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
        'Run `/handoff` then `/clear` before stepping away >5 mins, or batch follow-up instructions instead of sending 1-word "continue" prompts after a break.',
      detailZh:
        '离开超 5 分钟回来先 `/handoff` 再 `/clear`，不要对着过期缓存发一句“继续”，一次就能白烧几美金。',
      estimatedMonthlySavingsUsd: cacheWaste * 0.6,
      autoApplicable: false,
    });
  }

  // 5b. Elephant Session Context Rot (>180K) Discipline
  const elephantCat = report.categories.find((c) => c.id === 'elephant-sessions');
  const elephantWaste = (elephantCat?.wastedCostUsd ?? 0) * monthScale;
  const elephantCount = elephantCat?.incidentCount ?? report.elephantSessions.length;
  if (elephantWaste >= 0.2) {
    const estSave = elephantWaste * 0.7;
    actions.push({
      id: 'tame-elephant-sessions',
      priority: 1,
      titleEn: `Tame ${elephantCount} Elephant Session(s) past 180K tokens (save ~${formatUsd(estSave)}/mo)`,
      titleZh: `治理 ${elephantCount} 个突破 180K 的“大象会话”（预计月省 ${formatUsd(estSave)}）`,
      detailEn:
        'Use `/handoff` + `/clear` whenever context crosses 120K–150K. Past 180K, both cost and hallucination rate spike.',
      detailZh:
        '当对话上下文逼近 120K–150K 时果断 `/handoff` + `/clear` 开新会话；超过 180K 后不仅每句话极贵，模型还会因上下文腐化变蠢。',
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
      estimatedMonthlySavingsUsd: 0,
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
  // Mathematically honest cap: projected savings can NEVER exceed detected waste (max 90% of waste, max 78% of bill)
  const maxRecoverable = Math.min(monthlyWasteUsd * 0.9, beforeMonthlyUsd * 0.78);
  const cappedSavings = Math.min(rawSavings, maxRecoverable);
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

export interface WorkspacePatchRecord {
  kind: 'claude-deny' | 'ignore-file';
  path: string;
  createdFile: boolean;
  addedEntries: string[];
}

export interface ApplyResult {
  writtenFiles: string[];
  skippedFiles: string[];
  patchRecords: WorkspacePatchRecord[];
}

const IGNORE_BLOCK_START = '# tokenfat:ignore:start';
const IGNORE_BLOCK_END = '# tokenfat:ignore:end';

export function applyDietPrescription(prescription: DietPrescription): ApplyResult {
  const writtenFiles: string[] = [];
  const skippedFiles: string[] = [];
  const patchRecords: WorkspacePatchRecord[] = [];

  for (const action of prescription.actions) {
    if (!action.autoApplicable || !action.targetPath || !action.previewDiff) continue;

    if (action.id === 'claude-permissions-deny') {
      const parsed = safeReadJsonObject(action.targetPath);
      if (!parsed.ok) {
        skippedFiles.push(action.targetPath);
        continue;
      }
      const createdFile = !parsed.exists;
      const existing = parsed.data;
      const perms = (existing.permissions && typeof existing.permissions === 'object'
        ? existing.permissions
        : {}) as Record<string, unknown>;
      const prevDeny = Array.isArray(perms.deny) ? (perms.deny as string[]) : [];
      const addedEntries = prescription.recommendedDenyPatterns.filter((p) => !prevDeny.includes(p));
      if (addedEntries.length === 0) {
        skippedFiles.push(action.targetPath);
        continue;
      }
      fs.mkdirSync(path.dirname(action.targetPath), { recursive: true });
      existing.permissions = { ...perms, deny: [...prevDeny, ...addedEntries] };
      fs.writeFileSync(action.targetPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
      writtenFiles.push(action.targetPath);
      patchRecords.push({
        kind: 'claude-deny',
        path: action.targetPath,
        createdFile,
        addedEntries,
      });
    } else if (action.id === 'gemini-ignore' || action.id === 'cursor-ignore') {
      const existed = fs.existsSync(action.targetPath);
      const raw = existed ? fs.readFileSync(action.targetPath, 'utf8') : '';
      const existingLines = raw.split('\n').map((l) => l.trim());
      const toAdd = prescription.recommendedIgnorePatterns.filter((p) => !existingLines.includes(p));
      if (toAdd.length === 0) {
        skippedFiles.push(action.targetPath);
        continue;
      }
      const prefix = raw.length > 0 ? (raw.endsWith('\n\n') ? '' : raw.endsWith('\n') ? '\n' : '\n\n') : '';
      const block = `${IGNORE_BLOCK_START}\n${toAdd.join('\n')}\n${IGNORE_BLOCK_END}\n`;
      fs.appendFileSync(action.targetPath, `${prefix}${block}`, 'utf8');
      writtenFiles.push(action.targetPath);
      patchRecords.push({
        kind: 'ignore-file',
        path: action.targetPath,
        createdFile: !existed,
        addedEntries: toAdd,
      });
    }
  }

  return { writtenFiles, skippedFiles, patchRecords };
}

/**
 * Cleanly reverts workspace patches previously recorded by `applyDietPrescription`.
 */
export function revertWorkspacePatches(records: WorkspacePatchRecord[]): string[] {
  const reverted: string[] = [];

  for (const rec of records) {
    if (!fs.existsSync(rec.path)) continue;

    if (rec.kind === 'claude-deny') {
      const parsed = safeReadJsonObject(rec.path);
      if (!parsed.ok) continue;
      const perms = parsed.data.permissions as Record<string, unknown> | undefined;
      if (!perms || !Array.isArray(perms.deny)) continue;
      const toRemove = new Set(rec.addedEntries);
      const nextDeny = (perms.deny as string[]).filter((item) => !toRemove.has(item));
      if (nextDeny.length === perms.deny.length) continue;

      if (nextDeny.length === 0) {
        delete perms.deny;
      } else {
        perms.deny = nextDeny;
      }
      if (Object.keys(perms).length === 0) {
        delete parsed.data.permissions;
      }

      if (rec.createdFile && Object.keys(parsed.data).length === 0) {
        fs.unlinkSync(rec.path);
        try {
          const dir = path.dirname(rec.path);
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
        } catch {
          // ignore
        }
      } else {
        fs.writeFileSync(rec.path, JSON.stringify(parsed.data, null, 2) + '\n', 'utf8');
      }
      reverted.push(rec.path);
    } else if (rec.kind === 'ignore-file') {
      const current = fs.readFileSync(rec.path, 'utf8');
      const sIdx = current.indexOf(IGNORE_BLOCK_START);
      const eIdx = current.indexOf(IGNORE_BLOCK_END);
      if (sIdx === -1 || eIdx === -1 || eIdx <= sIdx) continue;

      const before = current.slice(0, sIdx).replace(/\n+$/, '');
      const after = current.slice(eIdx + IGNORE_BLOCK_END.length).replace(/^\n+/, '');
      const next = [before, after].filter(Boolean).join('\n\n');

      if (rec.createdFile && !next.trim()) {
        fs.unlinkSync(rec.path);
      } else {
        fs.writeFileSync(rec.path, next ? next + '\n' : '', 'utf8');
      }
      reverted.push(rec.path);
    }
  }

  return reverted;
}
