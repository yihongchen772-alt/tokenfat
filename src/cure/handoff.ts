import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Lang } from '../types.js';
import { getHomeDir } from '../utils/paths.js';
import { estimateTokens } from '../utils/tokens.js';
import { atomicWriteFile } from '../storage/ledger.js';
import {
  findAndBuildWorkspaceAnchor,
  findGitRepoInfo,
  readGitBranchFast,
  redactInlineSecrets,
  type AnchorAgent,
  type AnchorData,
} from './compact-anchor.js';

export const HANDOFF_FILENAME = '.tokenfat-handoff.md';
export const HANDOFF_MAX_LINES = 35;
export const DEFAULT_HANDOFF_MAX_TOKENS = 500;

export interface WorkspaceGitSnapshot {
  isGitRepo: boolean;
  repoRoot?: string;
  branch: string;
  dirtyFiles: string[];
  diffStatSummary: string;
  fileDiffStats: Array<{ file: string; added: number; deleted: number }>;
  recentCommits: Array<{ hash: string; subject: string }>;
}

export interface GenerateHandoffOptions {
  homeDir?: string;
  cwd?: string;
  outPath?: string;
  /** Write `.tokenfat-handoff.md` atomically to disk (default: true; set false for --stdout / --dry-run). */
  write?: boolean;
  project?: string;
  /** Optional explicit next-step note (e.g. from `--next` or `/handoff <note>`). */
  nextStep?: string;
  /** Redact home paths, emails, IPs, JWTs, and long hex tokens in addition to inline secrets. */
  redact?: boolean;
  lang?: Lang;
  maxLines?: number;
  maxTokens?: number;
  nowMs?: number;
}

export interface DeterministicHandoffResult {
  ok: boolean;
  written: boolean;
  outputPath: string;
  projectName: string;
  cwd: string;
  lang: Lang;
  redacted: boolean;
  git: WorkspaceGitSnapshot;
  anchorFound: boolean;
  anchorAgent?: AnchorAgent;
  anchorSource?: string;
  activeFiles: string[];
  verificationStatus: 'pass' | 'fail' | 'unknown';
  lines: number;
  estimatedTokens: number;
  durationMs: number;
  markdown: string;
}

function runGitSafe(cwd: string, args: string[], timeoutMs = 1500): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactHandoffText(raw: string, homeDir: string, extraRedact: boolean): string {
  let text = redactInlineSecrets(String(raw || ''));
  if (!extraRedact) return text;

  const homeVariants = new Set<string>();
  if (homeDir) {
    const norm = homeDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (norm) homeVariants.add(norm);
    try {
      const real = fs.realpathSync(homeDir).replace(/\\/g, '/').replace(/\/+$/, '');
      if (real) homeVariants.add(real);
    } catch {
      // ignore
    }
  }
  for (const hv of homeVariants) {
    text = text.replace(new RegExp(escapeRegExp(hv), 'g'), '~');
  }

  text = text
    .replace(/\/Users\/[^/\s`'")]+/g, '/Users/***')
    .replace(/\/home\/[^/\s`'")]+/g, '/home/***')
    .replace(/[A-Za-z]:\\Users\\[^\\\s`'")]+/g, 'C:\\Users\\***')
    .replace(/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g, '***@***')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '***.***.***.***')
    .replace(/\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g, '***JWT_REDACTED***')
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '***HEX_REDACTED***');

  return text;
}

function cleanLine(raw: string, maxLen: number, homeDir: string, redact: boolean): string {
  const cleaned = redactHandoffText(raw.replace(/\x1b\[[0-9;]*m/g, ''), homeDir, redact)
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

/**
 * Pure local, zero-network git workspace collector (fail-open for non-git & empty repos).
 */
export function collectWorkspaceGitSnapshot(cwd: string): WorkspaceGitSnapshot {
  const info = findGitRepoInfo(cwd);
  if (!info) {
    return {
      isGitRepo: false,
      branch: '',
      dirtyFiles: [],
      diffStatSummary: 'no-git',
      fileDiffStats: [],
      recentCommits: [],
    };
  }

  const repoRoot = info.repoRoot;
  const branch = readGitBranchFast(repoRoot) || 'HEAD';

  const statusRaw = runGitSafe(repoRoot, ['status', '--short']) ?? '';
  const allStatusLines = statusRaw
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0 && !l.trim().endsWith(HANDOFF_FILENAME))
    .map((l) => l.trim().replace(/\s+/g, ' '));
  const untrackedCount = allStatusLines.filter((l) => l.startsWith('?? ')).length;
  const dirtyFiles = allStatusLines.slice(0, 20);

  // Merge unstaged + staged numstat by file path
  const statMap = new Map<string, { added: number; deleted: number }>();
  for (const args of [['diff', '--numstat'], ['diff', '--cached', '--numstat']]) {
    const raw = runGitSafe(repoRoot, args);
    if (!raw) continue;
    for (const line of raw.split('\n')) {
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
      const deleted = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
      const file = parts.slice(2).join('\t').trim();
      if (!file) continue;
      const prev = statMap.get(file) ?? { added: 0, deleted: 0 };
      statMap.set(file, { added: prev.added + added, deleted: prev.deleted + deleted });
    }
  }

  const fileDiffStats = [...statMap.entries()]
    .map(([file, s]) => ({ file, added: s.added, deleted: s.deleted }))
    .sort((a, b) => b.added + b.deleted - (a.added + a.deleted));

  let totalAdded = 0;
  let totalDeleted = 0;
  for (const f of fileDiffStats) {
    totalAdded += f.added;
    totalDeleted += f.deleted;
  }

  let diffStatSummary = 'clean';
  if (fileDiffStats.length > 0 || untrackedCount > 0) {
    const parts: string[] = [];
    if (fileDiffStats.length > 0) {
      parts.push(`${fileDiffStats.length} modified (+${totalAdded}/-${totalDeleted})`);
    }
    if (untrackedCount > 0) {
      parts.push(`${untrackedCount} untracked`);
    }
    diffStatSummary = parts.join(', ');
  } else if (dirtyFiles.length > 0) {
    diffStatSummary = `${dirtyFiles.length} dirty`;
  }

  const logRaw = runGitSafe(repoRoot, ['log', '-n', '3', '--format=%h\t%s']) ?? '';
  const recentCommits: Array<{ hash: string; subject: string }> = [];
  for (const line of logRaw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tabIdx = trimmed.indexOf('\t');
    if (tabIdx === -1) continue;
    const hash = trimmed.slice(0, tabIdx).trim();
    const subject = trimmed.slice(tabIdx + 1).trim();
    if (hash && subject) {
      recentCommits.push({ hash, subject });
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    branch,
    dirtyFiles,
    diffStatSummary,
    fileDiffStats,
    recentCommits,
  };
}

interface HandoffRenderState {
  lang: Lang;
  projectName: string;
  contextLine: string;
  goalLine: string;
  commitLines: string[];
  fileLines: string[];
  decisionLines: string[];
  verificationLine: string;
  constraintLines: string[];
  errorLines: string[];
  nextStepLine: string;
  resumeLine: string;
}

function renderHandoffMarkdownLines(s: HandoffRenderState): string[] {
  const isZh = s.lang === 'zh';
  const out: string[] = [];

  out.push(
    isZh
      ? `# 会话交接 — ${s.projectName}（tokenfat 零模型成本）`
      : `# Handoff — ${s.projectName} (tokenfat, 0 LLM tokens)`
  );
  out.push(s.contextLine);

  out.push(isZh ? '## 1. 目标 (Goal)' : '## 1. Goal');
  out.push(`- ${s.goalLine}`);

  out.push(isZh ? '## 2. 已完成与活跃变更文件 (Done & Active Files)' : '## 2. Done & Active Files');
  for (const c of s.commitLines) out.push(`- ${c}`);
  for (const f of s.fileLines) out.push(`- ${f}`);
  for (const d of s.decisionLines) out.push(`- ${d}`);
  if (s.commitLines.length === 0 && s.fileLines.length === 0 && s.decisionLines.length === 0) {
    out.push(isZh ? '- 当前工作区无未提交变更。' : '- Clean workspace (no uncommitted changes).');
  }

  out.push(isZh ? '## 3. 验证状态与硬性约束 (Verification & Constraints)' : '## 3. Verification & Constraints');
  out.push(`- ${s.verificationLine}`);
  for (const e of s.errorLines) out.push(`- ${e}`);
  for (const con of s.constraintLines) out.push(`- ${con}`);

  out.push(isZh ? '## 4. 下一步 (Exact Next Step)' : '## 4. Exact Next Step');
  out.push(`- ${s.nextStepLine}`);
  out.push(s.resumeLine);

  return out;
}

function fitHandoffToBudget(
  initial: HandoffRenderState,
  maxLines: number,
  maxTokens: number
): { lines: string[]; markdown: string; estimatedTokens: number } {
  const s: HandoffRenderState = {
    ...initial,
    commitLines: [...initial.commitLines],
    fileLines: [...initial.fileLines],
    decisionLines: [...initial.decisionLines],
    constraintLines: [...initial.constraintLines],
    errorLines: [...initial.errorLines],
  };

  const trimSteps: Array<() => boolean> = [
    () => (s.commitLines.length > 1 ? (s.commitLines.pop(), true) : false),
    () => (s.fileLines.length > 4 ? (s.fileLines.pop(), true) : false),
    () => (s.decisionLines.length > 1 ? (s.decisionLines.pop(), true) : false),
    () => (s.constraintLines.length > 3 ? (s.constraintLines.pop(), true) : false),
    () => (s.errorLines.length > 2 ? (s.errorLines.pop(), true) : false),
    () => (s.commitLines.length > 0 ? (s.commitLines.pop(), true) : false),
    () => (s.fileLines.length > 2 ? (s.fileLines.pop(), true) : false),
    () => (s.decisionLines.length > 0 ? (s.decisionLines.pop(), true) : false),
    () => (s.constraintLines.length > 1 ? (s.constraintLines.pop(), true) : false),
    () => (s.errorLines.length > 1 ? (s.errorLines.pop(), true) : false),
    () => (s.fileLines.length > 1 ? (s.fileLines.pop(), true) : false),
    () => (s.constraintLines.length > 0 ? (s.constraintLines.pop(), true) : false),
  ];

  let lines = renderHandoffMarkdownLines(s);
  let md = lines.join('\n') + '\n';
  let tok = estimateTokens(md);
  let guard = 0;

  while ((lines.length > maxLines || tok > maxTokens) && guard++ < 60) {
    let trimmed = false;
    for (const step of trimSteps) {
      if (step()) {
        trimmed = true;
        break;
      }
    }
    if (!trimmed) break;
    lines = renderHandoffMarkdownLines(s);
    md = lines.join('\n') + '\n';
    tok = estimateTokens(md);
  }

  if (lines.length > maxLines) {
    const resume = lines[lines.length - 1];
    lines = lines.slice(0, maxLines - 1);
    lines.push(resume);
    md = lines.join('\n') + '\n';
    tok = estimateTokens(md);
  }

  return { lines, markdown: md, estimatedTokens: tok };
}

/**
 * Generates a strictly <=35-line `.tokenfat-handoff.md` in milliseconds with
 * ZERO network requests and ZERO LLM API tokens by combining workspace git state
 * (branch, diffstat, dirty files, recent commits) with local Anchor v2 session state.
 */
export function generateDeterministicHandoff(opts: GenerateHandoffOptions = {}): DeterministicHandoffResult {
  const startMs = Date.now();
  const homeDir = getHomeDir(opts.homeDir);
  const cwd = path.resolve(opts.cwd || process.cwd());
  const lang: Lang = opts.lang === 'zh' ? 'zh' : 'en';
  const isZh = lang === 'zh';
  const redact = opts.redact === true;
  const shouldWrite = opts.write !== false;
  const maxLines = Math.max(12, Math.min(HANDOFF_MAX_LINES, Math.round(opts.maxLines ?? HANDOFF_MAX_LINES)));
  const maxTokens = Math.max(150, Math.min(1000, Math.round(opts.maxTokens ?? DEFAULT_HANDOFF_MAX_TOKENS)));

  const outputPath = opts.outPath
    ? path.isAbsolute(opts.outPath)
      ? opts.outPath
      : path.resolve(cwd, opts.outPath)
    : path.join(cwd, HANDOFF_FILENAME);

  const git = collectWorkspaceGitSnapshot(cwd);
  const anchorLookup = findAndBuildWorkspaceAnchor(homeDir, cwd, opts.project, {
    lang,
    includeGitStatus: false,
    persist: false,
  });
  const anchor: AnchorData | undefined = anchorLookup.found ? anchorLookup.anchor : undefined;

  const projectName = cleanLine(
    path.basename((git.repoRoot || cwd).replace(/[/\\]+$/, '')) || 'workspace',
    60,
    homeDir,
    redact
  );
  const shortTs = new Date(opts.nowMs ?? Date.now()).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

  const branchLabel = git.isGitRepo
    ? `${isZh ? '分支' : 'branch'} \`${cleanLine(git.branch, 48, homeDir, redact)}\``
    : '`no-git`';
  const diffLabel = isZh
    ? git.diffStatSummary
        .replace(/^clean$/, '工作区干净')
        .replace(/^no-git$/, '非 Git 目录')
        .replace(/(\d+)\s+modified\b/, '$1 处修改')
        .replace(/(\d+)\s+untracked\b/, '$1 个未跟踪')
        .replace(/(\d+)\s+dirty\b/, '$1 项未提交')
    : git.diffStatSummary;
  const sourceLabel =
    anchor && anchor.agent !== 'unknown' ? ` · anchor: \`${anchor.agent}\`` : anchor ? ' · anchor: `cached`' : '';
  const contextLine = `- **Context**: \`${projectName}\` · ${branchLabel} · ${diffLabel}${sourceLabel} · \`${shortTs}\``;

  // 1. Goal
  const rawGoal =
    anchor?.initialGoal ||
    (git.recentCommits[0]
      ? isZh
        ? `延续近期提交工作：${git.recentCommits[0].subject}`
        : `Continue work following recent commit: ${git.recentCommits[0].subject}`
      : git.dirtyFiles.length > 0
        ? isZh
          ? `推进并验证 ${projectName} 的当前未提交改动（${git.dirtyFiles.length} 项）`
          : `Complete and verify active workspace changes in ${projectName} (${git.dirtyFiles.length} file(s))`
        : isZh
          ? `基于 ${projectName} 工作区当前状态继续开发`
          : `Continue development in ${projectName} workspace`);
  const goalLine = cleanLine(rawGoal, 115, homeDir, redact);

  // 2. Active files (merge git diffstat + dirty files + anchor modifiedFiles)
  const diffStatByFile = new Map(git.fileDiffStats.map((f) => [f.file, `+${f.added}/-${f.deleted}`]));
  const activeFiles: string[] = [];
  const seenFiles = new Set<string>();
  const outputBase = path.basename(outputPath).toLowerCase();
  const addActiveFile = (fp: string) => {
    const clean = fp.trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (key === HANDOFF_FILENAME.toLowerCase() || path.basename(key) === outputBase) return;
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    activeFiles.push(clean);
  };

  for (const f of git.fileDiffStats) addActiveFile(f.file);
  for (const entry of git.dirtyFiles) {
    const m = /^\S+\s+(.+)$/.exec(entry);
    if (m) addActiveFile(m[1].includes(' -> ') ? m[1].split(' -> ').pop()! : m[1]);
  }
  for (const f of anchor?.modifiedFiles ?? []) addActiveFile(f);

  const commitLines = git.recentCommits.slice(0, 2).map((c) => {
    const subj = cleanLine(c.subject, 82, homeDir, redact);
    return `${isZh ? '最近提交' : 'Recent commit'} \`${c.hash}\`: ${subj}`;
  });

  const fileLines: string[] = [];
  const topFiles = activeFiles.slice(0, 8);
  for (let i = 0; i < topFiles.length; i += 2) {
    const chunk = topFiles.slice(i, i + 2).map((fp) => {
      const safePath = cleanLine(fp, 55, homeDir, redact);
      const ds = diffStatByFile.get(fp);
      const cnt = anchor?.modifiedFileCounts[fp];
      const meta = [ds, cnt && cnt > 1 ? `×${cnt}` : ''].filter(Boolean).join(', ');
      return meta ? `\`${safePath}\` (${meta})` : `\`${safePath}\``;
    });
    fileLines.push(`${isZh ? '变更文件' : 'Active'}: ${chunk.join(', ')}`);
  }

  const decisionLines = (anchor?.decisions ?? [])
    .slice(0, 2)
    .map((d) => `${isZh ? '决策' : 'Decision'}: ${cleanLine(d, 95, homeDir, redact)}`);

  // 3. Verification, errors & constraints
  const vStatus = anchor?.verificationStatus.status ?? 'unknown';
  const checksStr = (anchor?.verificationStatus.lastChecks ?? [])
    .map((ck) => cleanLine(ck, 60, homeDir, redact))
    .join('; ');
  const verificationLine = isZh
    ? `验证状态: \`${vStatus.toUpperCase()}\`${checksStr ? ` — ${checksStr}` : '（暂无近期测试/构建记录）'}`
    : `Verification: \`${vStatus.toUpperCase()}\`${checksStr ? ` — ${checksStr}` : ' (no recent test/build run recorded)'}`;

  const errorLines = (anchor?.commandSignals ?? [])
    .filter((sig) => sig.startsWith('[FAIL]'))
    .slice(0, 2)
    .map((sig) => cleanLine(sig, 105, homeDir, redact));

  const constraintLines = (anchor?.constraints ?? [])
    .slice(0, 4)
    .map((con) => `${isZh ? '约束' : 'Constraint'}: ${cleanLine(con, 100, homeDir, redact)}`);

  // 4. Exact Next Step + Resume prompt
  const explicitNext = opts.nextStep?.trim();
  const rawNextStep = explicitNext
    ? explicitNext
    : anchor?.openItems[0]
      ? anchor.openItems[0]
      : anchor?.latestIntents[anchor.latestIntents.length - 1]
        ? anchor.latestIntents[anchor.latestIntents.length - 1]
        : activeFiles.length > 0
          ? isZh
            ? `检查 \`${activeFiles[0]}\` 等未提交变更并运行测试验证`
            : `Review active changes starting at \`${activeFiles[0]}\` and run verification tests`
          : isZh
            ? `确认下一步目标并使用 \`tokenfat --digest\` / \`tokenfat read\` 按需读取代码`
            : `Confirm next task and use \`tokenfat --digest\` or \`tokenfat read\` for targeted code reads`;

  const nextStepLine = cleanLine(rawNextStep, 115, homeDir, redact);
  const resumeLine = isZh
    ? '> 开新会话 / `/clear` 后直接发送：`读取 .tokenfat-handoff.md，从下一步继续。`'
    : '> Fresh session: run `/clear` then send: `Read .tokenfat-handoff.md and continue from Exact Next Step.`';

  const fitted = fitHandoffToBudget(
    {
      lang,
      projectName,
      contextLine,
      goalLine,
      commitLines,
      fileLines,
      decisionLines,
      verificationLine,
      constraintLines,
      errorLines,
      nextStepLine,
      resumeLine,
    },
    maxLines,
    maxTokens
  );

  let written = false;
  if (shouldWrite) {
    atomicWriteFile(outputPath, fitted.markdown);
    written = true;
  }

  return {
    ok: true,
    written,
    outputPath,
    projectName,
    cwd,
    lang,
    redacted: redact,
    git,
    anchorFound: Boolean(anchor),
    anchorAgent: anchor?.agent,
    anchorSource: anchorLookup.sourceFile ?? anchorLookup.anchorPath,
    activeFiles,
    verificationStatus: vStatus,
    lines: fitted.lines.length,
    estimatedTokens: fitted.estimatedTokens,
    durationMs: Math.max(1, Date.now() - startMs),
    markdown: fitted.markdown,
  };
}
