import path from 'node:path';
import {
  collapseConsecutiveRepeats,
  isErrorLikeLine,
  normalizeOutputText,
  trimBlankEdges,
} from './common.js';

/**
 * Lockfiles, minified bundles, sourcemaps, snapshots, and generated code files
 * that can be safely folded to 1 line inside `git diff` while 100% preserving
 * every business source file diff verbatim.
 */
const DIFF_NOISE_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|uv\.lock|flake\.lock|Podfile\.lock|packages\.lock\.json|.*\.min\.(?:js|css|mjs|cjs)|.*\.bundle\.(?:js|css)|.*\.(?:js|css|d\.ts)\.map|.*\.snap|.*\.generated\.[a-z0-9]+|.*\.pb\.go|.*_pb2\.py)$/i;

export function isDiffFoldableNoiseFile(filePath: string): boolean {
  const clean = filePath.replace(/^["']|["']$/g, '').replace(/^[ab]\//, '').trim();
  return DIFF_NOISE_FILE_RE.test(clean);
}

/**
 * `git diff` / `git show` semantic compressor:
 * - Automatically folds lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `go.sum`, ...),
 *   minified bundles (`*.min.js`), sourcemaps (`*.map`), snapshots (`*.snap`), and generated protobuf/codegen files
 *   into 1 crisp line: `diff --git a/<file> b/<file> [+N/-M lines folded — lockfile/generated]`.
 * - 100% VERBATIM preservation of ALL real business source code diffs (every header, `@@` hunk, `+`/`-` line)!
 */
export function compressGitDiff(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const out: string[] = [];
  let inSection = false;
  let sectionFoldable = false;
  let sectionHeader = '';
  let sectionBuffer: string[] = [];
  let added = 0;
  let removed = 0;
  let foldedFileCount = 0;

  const flushSection = (): void => {
    if (!inSection) return;
    if (sectionFoldable) {
      foldedFileCount++;
      out.push(`${sectionHeader}  [+${added}/-${removed} lines folded — lockfile/generated]`);
    } else {
      out.push(...sectionBuffer);
    }
    inSection = false;
    sectionFoldable = false;
    sectionHeader = '';
    sectionBuffer = [];
    added = 0;
    removed = 0;
  };

  for (const line of lines) {
    const diffMatch = /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(line);
    if (diffMatch) {
      flushSection();
      inSection = true;
      sectionHeader = line;
      const targetPath = diffMatch[2] || diffMatch[1];
      sectionFoldable = isDiffFoldableNoiseFile(targetPath);
      sectionBuffer = [line];
      continue;
    }

    if (!inSection) {
      // Commit header or preamble before first `diff --git`
      out.push(line);
      continue;
    }

    if (sectionFoldable) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) removed++;
    } else {
      sectionBuffer.push(line);
    }
  }
  flushSection();

  if (foldedFileCount === 0) {
    // No noise files folded -> return original text unmodified so caller keeps business diff 100% verbatim
    return clean;
  }

  return out.join('\n');
}

/**
 * `git status` compressor:
 * - Preserves branch header and 100% of Unmerged/conflict paths.
 * - Strips verbose `(use "git add ...")` hint lines.
 * - When a section has many files (>12), groups entries by directory (`dir/ (N files; e.g. a, b, c)`).
 */
export function compressGitStatus(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const headerLines: string[] = [];
  interface StatusSection {
    title: string;
    isConflict: boolean;
    entries: Array<{ status: string; file: string; rawLine: string }>;
  }
  const sections: StatusSection[] = [];
  let current: StatusSection | null = null;

  // Also detect porcelain / short format (`M  path/to/file`, `?? path/to/file`)
  const shortEntries: Array<{ status: string; file: string; rawLine: string }> = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Strip standard git advice lines
    if (/^\(use "git\s+/.test(trimmed) || /^\(fix conflicts and run/.test(trimmed)) {
      continue;
    }

    if (/^(?:On branch|HEAD detached|Your branch|nothing to commit|no changes added)/i.test(trimmed)) {
      headerLines.push(trimmed);
      continue;
    }

    if (/^(?:Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths):/i.test(trimmed)) {
      current = {
        title: trimmed,
        isConflict: /^Unmerged paths:/i.test(trimmed),
        entries: [],
      };
      sections.push(current);
      continue;
    }

    if (current && /^\s+/.test(line)) {
      const m = /^([a-z ]+):\s+(.+)$/i.exec(trimmed);
      if (m) {
        current.entries.push({ status: m[1].trim(), file: m[2].trim(), rawLine: line });
      } else {
        current.entries.push({ status: 'untracked', file: trimmed, rawLine: line });
      }
      continue;
    }

    // Short / porcelain format
    const shortM = /^([ MADRCU?!]{2})\s+(.+)$/.exec(line);
    if (shortM && !current) {
      shortEntries.push({ status: shortM[1].trim() || 'M', file: shortM[2].trim(), rawLine: line });
      continue;
    }

    if (isErrorLikeLine(trimmed)) {
      headerLines.push(line);
    }
  }

  const renderGroupedEntries = (
    entries: Array<{ status: string; file: string; rawLine: string }>,
    forceVerbatim: boolean
  ): string[] => {
    if (forceVerbatim || entries.length <= 12) {
      return entries.map((e) => `  ${e.status}: ${e.file}`);
    }

    const byDir = new Map<string, Array<{ status: string; file: string }>>();
    for (const e of entries) {
      const cleanPath = e.file.split(' -> ').pop() || e.file;
      const parts = cleanPath.split('/').filter(Boolean);
      const dirKey = parts.length >= 2 ? `${parts.slice(0, Math.min(2, parts.length - 1)).join('/')}/` : './';
      const arr = byDir.get(dirKey) ?? [];
      arr.push({ status: e.status, file: path.basename(cleanPath) });
      byDir.set(dirKey, arr);
    }

    const sortedDirs = [...byDir.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    const rows: string[] = [];
    for (const [dir, list] of sortedDirs) {
      const statusTally = new Map<string, number>();
      for (const item of list) statusTally.set(item.status, (statusTally.get(item.status) ?? 0) + 1);
      const tallyStr = [...statusTally.entries()].map(([s, n]) => `${n} ${s}`).join(', ');
      const samples = list
        .slice(0, 3)
        .map((i) => i.file)
        .join(', ');
      const more = list.length > 3 ? `, +${list.length - 3} more` : '';
      rows.push(`  ${dir} (${list.length}: ${tallyStr}; e.g. ${samples}${more})`);
    }
    return rows;
  };

  const out: string[] = [...headerLines];
  if (sections.length > 0) {
    for (const sec of sections) {
      out.push(`${sec.title} (${sec.entries.length})`);
      out.push(...renderGroupedEntries(sec.entries, sec.isConflict));
    }
  } else if (shortEntries.length > 0) {
    const conflicts = shortEntries.filter((e) => e.status.includes('U') || e.status === 'AA' || e.status === 'DD');
    const rest = shortEntries.filter((e) => !conflicts.includes(e));
    if (conflicts.length > 0) {
      out.push(`Unmerged paths (${conflicts.length}):`);
      out.push(...renderGroupedEntries(conflicts, true));
    }
    out.push(`Changed files (${rest.length}):`);
    out.push(...renderGroupedEntries(rest, false));
  }

  return trimBlankEdges(out).join('\n');
}

/**
 * `git log` compressor:
 * - Compacts multi-line `commit <hash> / Author / Date / message` blocks into 1 tight line per commit:
 *   `<short-hash> <date> <author> · <subject>` (+ optional `--stat` file summary).
 * - If >50 commits, keeps top 35 + folded count + last 5.
 */
export function compressGitLog(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const compactCommits: string[] = [];
  let hash = '';
  let author = '';
  let date = '';
  let subject = '';
  let statSummary = '';

  const flushCommit = (): void => {
    if (!hash) return;
    const parts = [hash.slice(0, 7)];
    if (date) parts.push(date);
    if (author) parts.push(author);
    const left = parts.join(' ');
    const statPart = statSummary ? ` [${statSummary}]` : '';
    compactCommits.push(`${left} · ${subject || '(no subject)'}${statPart}`);
    hash = '';
    author = '';
    date = '';
    subject = '';
    statSummary = '';
  };

  for (const line of lines) {
    const commitM = /^commit\s+([0-9a-f]{7,40})(?:\s+\((.+)\))?/i.exec(line);
    if (commitM) {
      flushCommit();
      hash = commitM[1];
      continue;
    }
    if (hash) {
      const authM = /^Author:\s+([^<]+)/i.exec(line);
      if (authM) {
        author = authM[1].trim().slice(0, 24);
        continue;
      }
      const dateM = /^Date:\s+(.+)$/i.exec(line);
      if (dateM) {
        const parsed = Date.parse(dateM[1].trim());
        date = Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : dateM[1].trim().slice(0, 16);
        continue;
      }
      if (/^Merge:\s+/i.test(line)) continue;

      const statSumM = /^\s*(\d+\s+files?\s+changed(?:,\s+\d+\s+insertions?\(\+\))?(?:,\s+\d+\s+deletions?\(-\))?)/i.exec(
        line
      );
      if (statSumM) {
        statSummary = statSumM[1];
        continue;
      }

      if (!subject && /^\s{2,}\S/.test(line)) {
        subject = line.trim().slice(0, 110);
      }
    }
  }
  flushCommit();

  // If input was already `--oneline` format (no `commit <sha>` headers)
  if (compactCommits.length === 0) {
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    if (nonEmpty.length > 50) {
      return [
        ...nonEmpty.slice(0, 35),
        `... (${nonEmpty.length - 40} middle commits folded)`,
        ...nonEmpty.slice(-5),
      ].join('\n');
    }
    return collapseConsecutiveRepeats(nonEmpty, 3).join('\n');
  }

  if (compactCommits.length > 50) {
    return [
      `git log (${compactCommits.length} commits compacted):`,
      ...compactCommits.slice(0, 35),
      `... (${compactCommits.length - 40} older commits folded)`,
      ...compactCommits.slice(-5),
    ].join('\n');
  }

  return [`git log (${compactCommits.length} commits):`, ...compactCommits].join('\n');
}

/**
 * `find` / `tree` / `ls -R` / `fd` compressor:
 * - Preserves top-level structure (depth 1-2) and error lines (e.g. `Permission denied`).
 * - Folds deep/large directories into directory file-count summaries with top extensions and sample filenames.
 */
export function compressFileTree(raw: string): string {
  const clean = normalizeOutputText(raw);
  const lines = clean.split('\n');

  const errors: string[] = [];
  const summaryLines: string[] = [];
  const paths: string[] = [];

  // Detect `ls -R` blocks (`./dir:` or `src/foo:`) vs `tree` box-drawing vs `find` paths
  let currentLsDir: string | null = null;
  let isTreeFormat = false;
  const treeStack: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^\d+\s+director(?:y|ies),\s+\d+\s+files?$/i.test(trimmed)) {
      summaryLines.push(trimmed);
      continue;
    }
    if (/^(?:find|ls|tree):/i.test(trimmed) || /Permission denied|No such file/i.test(trimmed)) {
      errors.push(trimmed);
      continue;
    }

    // `ls -R` directory header
    if (/^[^\s].*:$/.test(trimmed) && !trimmed.includes('://')) {
      currentLsDir = trimmed.slice(0, -1).replace(/^\.\//, '');
      continue;
    }
    if (currentLsDir !== null) {
      if (/^total\s+\d+$/i.test(trimmed)) continue;
      // Extract filename from either `ls -laR` (`-rw-r--r-- ... filename`) or plain `ls -R`
      const tokens = trimmed.split(/\s+/);
      const name =
        /^[drwxlcbps-]{10}/.test(tokens[0]) && tokens.length >= 9
          ? tokens.slice(8).join(' ')
          : trimmed;
      if (name === '.' || name === '..') continue;
      paths.push(currentLsDir && currentLsDir !== '.' ? `${currentLsDir}/${name}` : name);
      continue;
    }

    // `tree` box-drawing line (`├── foo`, `│   └── bar.ts`)
    const treeM = /^([│\s]*)(?:├──|└──|\|--|`--)\s+(.+)$/.exec(line);
    if (treeM) {
      isTreeFormat = true;
      const depth = Math.floor(treeM[1].length / 4);
      const name = treeM[2].trim();
      treeStack.length = depth;
      treeStack[depth] = name;
      paths.push(treeStack.join('/'));
      continue;
    }
    if (isTreeFormat && trimmed === '.') continue;

    // Plain `find` / `fd` path line
    paths.push(trimmed.replace(/^\.\//, ''));
  }

  if (paths.length === 0) {
    return trimBlankEdges([...errors, ...summaryLines]).join('\n') || clean;
  }

  // Group files by top-level (or 2-level) directory
  const topLevelItems: string[] = [];
  const dirGroups = new Map<string, string[]>();

  for (const p of paths) {
    const cleanP = p.replace(/\/+$/, '');
    if (!cleanP || cleanP === '.') continue;
    const parts = cleanP.split('/').filter(Boolean);

    // Immediately bucket giant vendor/build folders at depth 1
    if (['node_modules', '.git', 'dist', 'build', 'target', '.next', '__pycache__', '.venv'].includes(parts[0])) {
      const k = `${parts[0]}/`;
      const arr = dirGroups.get(k) ?? [];
      arr.push(cleanP);
      dirGroups.set(k, arr);
      continue;
    }

    if (parts.length <= 1) {
      topLevelItems.push(cleanP);
    } else {
      const groupDepth = parts.length >= 3 ? 2 : 1;
      const key = `${parts.slice(0, groupDepth).join('/')}/`;
      const arr = dirGroups.get(key) ?? [];
      arr.push(cleanP);
      dirGroups.set(key, arr);
    }
  }

  const out: string[] = [`Directory listing (${paths.length.toLocaleString('en-US')} entries folded by directory):`];
  if (topLevelItems.length > 0) {
    const shownTop = topLevelItems.slice(0, 15).join(', ');
    const moreTop = topLevelItems.length > 15 ? ` (+${topLevelItems.length - 15} more)` : '';
    out.push(`  ./ (${topLevelItems.length}): ${shownTop}${moreTop}`);
  }

  const sortedGroups = [...dirGroups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const MAX_GROUPS = 30;
  for (const [dir, items] of sortedGroups.slice(0, MAX_GROUPS)) {
    const extCounts = new Map<string, number>();
    for (const item of items) {
      const ext = path.extname(item).toLowerCase() || '(dir/no-ext)';
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
    }
    const topExts = [...extCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([ext, n]) => `${n} ${ext}`)
      .join(', ');
    const samples = items
      .slice(0, 3)
      .map((i) => path.basename(i))
      .join(', ');
    out.push(`  ${dir} (${items.length} entries: ${topExts}; e.g. ${samples})`);
  }
  if (sortedGroups.length > MAX_GROUPS) {
    const restCount = sortedGroups.slice(MAX_GROUPS).reduce((s, [, arr]) => s + arr.length, 0);
    out.push(`  ... (+${sortedGroups.length - MAX_GROUPS} more directories, ${restCount} entries folded)`);
  }

  if (errors.length > 0) {
    out.push('');
    out.push(...collapseConsecutiveRepeats(errors, 3));
  }
  if (summaryLines.length > 0) {
    out.push(...summaryLines);
  }

  return trimBlankEdges(out).join('\n');
}
