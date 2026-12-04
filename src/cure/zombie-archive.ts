import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, ConfiguredMcpServer, ZombieAssetFinding } from '../types.js';
import { safeReadJsonObject } from '../utils/paths.js';
import {
  appendCodexTomlMcpBlock,
  hasCodexTomlMcpServer,
  resolveJsonKeyContainer,
  stripCodexTomlMcpServer,
} from '../utils/mcp-config.js';

export interface ArchiveEntry {
  agent: string;
  name: string;
  originalDir: string;
  archivedDir: string;
  archivedAt: string;
}

export interface ArchivedMcpEntry {
  id: string;
  agent: AgentId;
  name: string;
  sourcePath: string;
  configFormat: 'json' | 'toml';
  configKeyPath: string;
  rawEntry?: unknown;
  rawTomlBlock?: string;
  archivedAt: string;
}

export interface SkippedMcpArchive {
  name: string;
  agent: AgentId;
  sourcePath: string;
  reason: string;
}

function getManifestPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'archive-manifest.json');
}

export function getArchivedMcpsPath(homeDir: string): string {
  return path.join(homeDir, '.tokenfat', 'archived-mcps.json');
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

export function readArchivedMcps(homeDir: string): ArchivedMcpEntry[] {
  const p = getArchivedMcpsPath(homeDir);
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? (parsed as ArchivedMcpEntry[]) : [];
  } catch {
    return [];
  }
}

function writeArchivedMcps(homeDir: string, entries: ArchivedMcpEntry[]): void {
  const p = getArchivedMcpsPath(homeDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(entries, null, 2) + '\n', 'utf8');
}

function makeArchivedMcpId(
  agent: AgentId,
  name: string,
  sourcePath: string,
  configKeyPath: string,
  existingIds: Set<string>
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${agent}\0${name}\0${path.resolve(sourcePath)}\0${configKeyPath}`)
    .digest('hex')
    .slice(0, 10);
  const base = `${agent}:${name}:${hash}`;
  if (!existingIds.has(base)) return base;
  let n = 2;
  while (existingIds.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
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

/**
 * Safely archives 0-call zombie MCP servers into ~/.tokenfat/archived-mcps.json
 * and removes ONLY the target server entry from its JSON or Codex TOML config file.
 *
 * Safety guarantees:
 * - JSON files MUST pass strict `safeReadJsonObject` validation (JSONC/commented or malformed files are skipped untouched).
 * - Preserves all other MCP servers, keys, projects, tables, and comments.
 * - Writes backup entry BEFORE modifying the config file (rolls back backup on write error).
 * - 100% lossless & reversible via `restoreArchivedMcps()`.
 */
export function archiveZombieMcps(
  homeDir: string,
  zombies: ZombieAssetFinding[],
  configuredMcpServers: ConfiguredMcpServer[] = []
): { archived: ArchivedMcpEntry[]; skipped: SkippedMcpArchive[] } {
  const mcpZombies = zombies.filter((z) => z.kind === 'mcp');
  const manifest = readArchivedMcps(homeDir);
  const existingIds = new Set(manifest.map((e) => e.id));
  const archived: ArchivedMcpEntry[] = [];
  const skipped: SkippedMcpArchive[] = [];

  const lookupConfigured = (z: ZombieAssetFinding): ConfiguredMcpServer | undefined => {
    const resolvedTarget = path.resolve(z.sourcePath);
    return (
      configuredMcpServers.find(
        (m) => m.agent === z.agent && m.name === z.name && path.resolve(m.sourcePath) === resolvedTarget
      ) ??
      configuredMcpServers.find(
        (m) => m.agent === z.agent && m.name === z.name && m.sourcePath === z.sourcePath
      )
    );
  };

  for (const z of mcpZombies) {
    const matched = lookupConfigured(z);
    const sourcePath = matched?.sourcePath ?? z.sourcePath;
    const configFormat: 'json' | 'toml' =
      matched?.configFormat ?? z.configFormat ?? (sourcePath.toLowerCase().endsWith('.toml') ? 'toml' : 'json');
    const configKeyPath =
      matched?.configKeyPath ??
      z.configKeyPath ??
      (configFormat === 'toml'
        ? `mcp_servers.${z.name}`
        : z.agent === 'opencode'
          ? 'mcp'
          : 'mcpServers');

    if (!fs.existsSync(sourcePath)) {
      skipped.push({
        name: z.name,
        agent: z.agent,
        sourcePath,
        reason: `Config file not found: ${sourcePath}`,
      });
      continue;
    }

    if (configFormat === 'json') {
      const parsed = safeReadJsonObject(sourcePath);
      if (!parsed.ok) {
        skipped.push({
          name: z.name,
          agent: z.agent,
          sourcePath,
          reason: `Preserved ${sourcePath} without modification: ${parsed.error}`,
        });
        continue;
      }

      const container = resolveJsonKeyContainer(parsed.data, configKeyPath, false);
      if (!container || !Object.prototype.hasOwnProperty.call(container, z.name)) {
        skipped.push({
          name: z.name,
          agent: z.agent,
          sourcePath,
          reason: `Server "${z.name}" not found at ${configKeyPath} in ${sourcePath}`,
        });
        continue;
      }

      const rawEntry = container[z.name];
      const id = makeArchivedMcpId(z.agent, z.name, sourcePath, configKeyPath, existingIds);
      const entry: ArchivedMcpEntry = {
        id,
        agent: z.agent,
        name: z.name,
        sourcePath,
        configFormat: 'json',
        configKeyPath,
        rawEntry,
        archivedAt: new Date().toISOString(),
      };

      // Backup-first write order
      manifest.push(entry);
      existingIds.add(id);
      writeArchivedMcps(homeDir, manifest);

      try {
        delete container[z.name];
        fs.writeFileSync(sourcePath, JSON.stringify(parsed.data, null, 2) + '\n', 'utf8');
        archived.push(entry);
      } catch (err) {
        manifest.pop();
        existingIds.delete(id);
        writeArchivedMcps(homeDir, manifest);
        skipped.push({
          name: z.name,
          agent: z.agent,
          sourcePath,
          reason: `Failed writing ${sourcePath}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      continue;
    }

    // Codex TOML safe editing
    let rawToml: string;
    try {
      rawToml = fs.readFileSync(sourcePath, 'utf8');
    } catch (err) {
      skipped.push({
        name: z.name,
        agent: z.agent,
        sourcePath,
        reason: `Failed reading ${sourcePath}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const stripped = stripCodexTomlMcpServer(rawToml, z.name);
    if (!stripped.removed || !stripped.rawTomlBlock) {
      skipped.push({
        name: z.name,
        agent: z.agent,
        sourcePath,
        reason: `Server "[mcp_servers.${z.name}]" not found in ${sourcePath}`,
      });
      continue;
    }

    const id = makeArchivedMcpId(z.agent, z.name, sourcePath, configKeyPath, existingIds);
    const entry: ArchivedMcpEntry = {
      id,
      agent: z.agent,
      name: z.name,
      sourcePath,
      configFormat: 'toml',
      configKeyPath,
      rawTomlBlock: stripped.rawTomlBlock,
      archivedAt: new Date().toISOString(),
    };

    manifest.push(entry);
    existingIds.add(id);
    writeArchivedMcps(homeDir, manifest);

    try {
      fs.writeFileSync(sourcePath, stripped.nextToml, 'utf8');
      archived.push(entry);
    } catch (err) {
      manifest.pop();
      existingIds.delete(id);
      writeArchivedMcps(homeDir, manifest);
      skipped.push({
        name: z.name,
        agent: z.agent,
        sourcePath,
        reason: `Failed writing ${sourcePath}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { archived, skipped };
}

/**
 * Losslessly restores archived MCP servers from ~/.tokenfat/archived-mcps.json back to their exact
 * original files and key paths (JSON & Codex TOML).
 * Idempotent: NEVER overwrites a user-created server with the same name.
 */
export function restoreArchivedMcps(homeDir: string): {
  restored: ArchivedMcpEntry[];
  skipped: SkippedMcpArchive[];
  failed: string[];
} {
  const manifest = readArchivedMcps(homeDir);
  const restored: ArchivedMcpEntry[] = [];
  const skipped: SkippedMcpArchive[] = [];
  const failed: string[] = [];
  const remaining: ArchivedMcpEntry[] = [];

  for (const entry of manifest) {
    if (entry.configFormat === 'json') {
      const parsed = safeReadJsonObject(entry.sourcePath);
      if (!parsed.ok) {
        failed.push(`${entry.name} (${entry.agent}): ${parsed.error}`);
        remaining.push(entry);
        continue;
      }

      const existingContainer = resolveJsonKeyContainer(parsed.data, entry.configKeyPath, false);
      if (existingContainer && Object.prototype.hasOwnProperty.call(existingContainer, entry.name)) {
        skipped.push({
          name: entry.name,
          agent: entry.agent,
          sourcePath: entry.sourcePath,
          reason: `Server "${entry.name}" already exists at ${entry.configKeyPath} (preserved without overwriting)`,
        });
        remaining.push(entry);
        continue;
      }

      const targetContainer = resolveJsonKeyContainer(parsed.data, entry.configKeyPath, true);
      if (!targetContainer) {
        failed.push(`${entry.name} (${entry.agent}): invalid configKeyPath "${entry.configKeyPath}"`);
        remaining.push(entry);
        continue;
      }

      try {
        fs.mkdirSync(path.dirname(entry.sourcePath), { recursive: true });
        targetContainer[entry.name] = entry.rawEntry;
        fs.writeFileSync(entry.sourcePath, JSON.stringify(parsed.data, null, 2) + '\n', 'utf8');
        restored.push(entry);
      } catch (err) {
        failed.push(
          `${entry.name} (${entry.agent}): ${err instanceof Error ? err.message : String(err)}`
        );
        remaining.push(entry);
      }
      continue;
    }

    // Codex TOML restoration
    if (!entry.rawTomlBlock || !entry.rawTomlBlock.trim()) {
      failed.push(`${entry.name} (${entry.agent}): missing archived TOML block`);
      continue;
    }

    let currentToml = '';
    if (fs.existsSync(entry.sourcePath)) {
      try {
        currentToml = fs.readFileSync(entry.sourcePath, 'utf8');
      } catch (err) {
        failed.push(
          `${entry.name} (${entry.agent}): ${err instanceof Error ? err.message : String(err)}`
        );
        remaining.push(entry);
        continue;
      }
    }

    if (hasCodexTomlMcpServer(currentToml, entry.name)) {
      skipped.push({
        name: entry.name,
        agent: entry.agent,
        sourcePath: entry.sourcePath,
        reason: `Server "[mcp_servers.${entry.name}]" already exists in ${entry.sourcePath} (preserved without overwriting)`,
      });
      remaining.push(entry);
      continue;
    }

    try {
      fs.mkdirSync(path.dirname(entry.sourcePath), { recursive: true });
      const nextToml = appendCodexTomlMcpBlock(currentToml, entry.rawTomlBlock);
      fs.writeFileSync(entry.sourcePath, nextToml, 'utf8');
      restored.push(entry);
    } catch (err) {
      failed.push(
        `${entry.name} (${entry.agent}): ${err instanceof Error ? err.message : String(err)}`
      );
      remaining.push(entry);
    }
  }

  writeArchivedMcps(homeDir, remaining);
  return { restored, skipped, failed };
}

/**
 * Convenience wrapper to archive zombie Skills and/or zombie MCPs in one call.
 * Defaults to archiving BOTH Skills and MCPs (`skills: true, mcps: true`).
 */
export function archiveZombies(
  homeDir: string,
  zombies: ZombieAssetFinding[],
  configuredMcpServers: ConfiguredMcpServer[] = [],
  opts?: { skills?: boolean; mcps?: boolean }
): {
  skills: { archived: ArchiveEntry[]; skipped: string[] };
  mcps: { archived: ArchivedMcpEntry[]; skipped: SkippedMcpArchive[] };
} {
  const doSkills = opts?.skills !== false;
  const doMcps = opts?.mcps !== false;
  return {
    skills: doSkills ? archiveZombieSkills(homeDir, zombies) : { archived: [], skipped: [] },
    mcps: doMcps ? archiveZombieMcps(homeDir, zombies, configuredMcpServers) : { archived: [], skipped: [] },
  };
}

/**
 * One-click restore of ALL archived zombie Skills and archived zombie MCPs.
 */
export function restoreAllArchivedZombies(homeDir: string): {
  skills: { restored: ArchiveEntry[]; failed: string[] };
  mcps: { restored: ArchivedMcpEntry[]; skipped: SkippedMcpArchive[]; failed: string[] };
} {
  return {
    skills: restoreArchivedSkills(homeDir),
    mcps: restoreArchivedMcps(homeDir),
  };
}
