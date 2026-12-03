import fs from 'node:fs';
import path from 'node:path';
import type { ZombieAssetFinding } from '../types.js';

interface ArchiveEntry {
  agent: string;
  name: string;
  originalDir: string;
  archivedDir: string;
  archivedAt: string;
}

function getManifestPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'archive-manifest.json');
}

function readManifest(homeDir: string): ArchiveEntry[] {
  const p = getManifestPath(homeDir);
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? (parsed as ArchiveEntry[]) : [];
  } catch {
    return [];
  }
}

function writeManifest(homeDir: string, entries: ArchiveEntry[]): void {
  const p = getManifestPath(homeDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(entries, null, 2) + '\n', 'utf8');
}

function moveDirSafe(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
      fs.cpSync(src, dest, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

/**
 * Safely moves 0-call zombie skills out of active skill directories into ~/.tokenfat/archived-skills/.
 * 100% lossless & reversible via restoreArchivedSkills().
 */
export function archiveZombieSkills(
  homeDir: string,
  zombies: ZombieAssetFinding[]
): { archived: ArchiveEntry[]; skipped: string[] } {
  const skillZombies = zombies.filter((z) => z.kind === 'skill');
  const manifest = readManifest(homeDir);
  const archived: ArchiveEntry[] = [];
  const skipped: string[] = [];
  const normalizedHome = path.resolve(homeDir) + path.sep;

  for (const z of skillZombies) {
    // z.sourcePath points to .../<skillName>/SKILL.md
    const skillDir = path.resolve(path.dirname(z.sourcePath));
    // Guard: must be inside homeDir, must exist, and must NEVER be the parent `skills` root folder!
    if (
      !fs.existsSync(skillDir) ||
      !skillDir.startsWith(normalizedHome) ||
      path.basename(skillDir).toLowerCase() === 'skills'
    ) {
      skipped.push(z.name);
      continue;
    }

    const destDir = path.join(homeDir, '.tokenfat', 'archived-skills', z.agent, z.name);
    if (fs.existsSync(destDir)) {
      skipped.push(z.name);
      continue;
    }

    moveDirSafe(skillDir, destDir);

    const entry: ArchiveEntry = {
      agent: z.agent,
      name: z.name,
      originalDir: skillDir,
      archivedDir: destDir,
      archivedAt: new Date().toISOString(),
    };
    manifest.push(entry);
    archived.push(entry);
  }

  if (archived.length > 0) {
    writeManifest(homeDir, manifest);
  }

  return { archived, skipped };
}

export function restoreArchivedSkills(homeDir: string): { restored: ArchiveEntry[]; failed: string[] } {
  const manifest = readManifest(homeDir);
  const restored: ArchiveEntry[] = [];
  const remaining: ArchiveEntry[] = [];
  const failed: string[] = [];

  for (const entry of manifest) {
    if (!fs.existsSync(entry.archivedDir)) {
      failed.push(entry.name);
      continue;
    }
    if (fs.existsSync(entry.originalDir)) {
      failed.push(`${entry.name} (destination already exists)`);
      remaining.push(entry);
      continue;
    }
    moveDirSafe(entry.archivedDir, entry.originalDir);
    restored.push(entry);
  }

  writeManifest(homeDir, remaining);
  return { restored, failed };
}
