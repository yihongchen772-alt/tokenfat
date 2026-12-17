import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Lang } from '../types.js';
import {
  getAntigravityConfigDir,
  getClaudeDesktopConfigPath,
  resolveStableNodeBin,
  safeReadJsonObject,
} from '../utils/paths.js';
import {
  ANTIGRAVITY_HYGIENE_RULE_MD,
  injectHygieneIntoFile,
  isManagedAntigravityRuleText,
  removeHygieneFromFile,
} from './hygiene-rules.js';
import { DEFAULT_GUARD_CONFIG, formatNodeHookCommand, type GuardConfig } from './guard-hook.js';
import { LEGACY_TOOL_DEFINITIONS } from '../mcp/server.js';
import { estimateTokens } from '../utils/tokens.js';

export const LEGACY_TOKENFAT_MCP_TOKENS = estimateTokens(JSON.stringify(LEGACY_TOOL_DEFINITIONS));

export interface ClientIntegrationOptions {
  lang?: Lang;
  detected?: DetectedClients;
  enableShellRewrite?: boolean;
  /** Opt-in: register the compact single-tool `tokenfat` MCP router (default: false = 0 persistent MCP tax). */
  enableMcp?: boolean;
}

export interface ClientInstallResult {
  antigravity: string[];
  codex: string[];
  claudeDesktop: string[];
  claudeCode: string[];
  geminiCli: string[];
  skippedWarnings: string[];
  createdHygieneFiles: string[];
  removedLegacyMcps: string[];
  removedLegacyMcpTokensSaved: number;
}

export interface ClientUninstallResult {
  removed: string[];
}

export interface DetectedClients {
  claudeCode: boolean;
  antigravity: boolean;
  codex: boolean;
  claudeDesktop: boolean;
  geminiCli: boolean;
  cursor: boolean;
  opencode: boolean;
}

/**
 * Detects which AI coding clients already exist on this machine BEFORE making any writes,
 * so installing for one client never falsely creates config directories for uninstalled clients!
 */
export function detectInstalledClients(homeDir: string): DetectedClients {
  const agyCfg = getAntigravityConfigDir(homeDir);
  const claudeDesktopCfg = getClaudeDesktopConfigPath(homeDir);
  return {
    claudeCode: fs.existsSync(path.join(homeDir, '.claude')),
    antigravity:
      fs.existsSync(agyCfg) ||
      fs.existsSync(path.join(homeDir, '.gemini', 'antigravity')) ||
      fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli')) ||
      fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-ide')),
    codex: fs.existsSync(path.join(homeDir, '.codex')),
    claudeDesktop: fs.existsSync(path.dirname(claudeDesktopCfg)),
    geminiCli:
      fs.existsSync(path.join(homeDir, '.gemini', 'tmp')) ||
      fs.existsSync(path.join(homeDir, '.gemini', 'settings.json')) ||
      fs.existsSync(path.join(homeDir, '.gemini', 'GEMINI.md')),
    cursor:
      fs.existsSync(path.join(homeDir, '.cursor')) ||
      fs.existsSync(path.join(homeDir, 'Library', 'Application Support', 'Cursor')) ||
      fs.existsSync(path.join(homeDir, '.config', 'Cursor')) ||
      fs.existsSync(path.join(homeDir, 'AppData', 'Roaming', 'Cursor')),
    opencode:
      fs.existsSync(path.join(homeDir, '.local', 'share', 'opencode')) ||
      fs.existsSync(path.join(homeDir, '.config', 'opencode')),
  };
}

/**
 * Resolves how MCP clients (Claude Desktop, Antigravity, Codex) should launch `tokenfat --mcp`.
 * - Avoids hardcoding ephemeral `npx` / `bunx` / `pnpm dlx` / `/tmp` cache paths.
 * - Uses stable Node binary (never version-pinned Homebrew Cellar paths!).
 * - When falling back to `npx`, prefers absolute `npx` beside stable Node so GUI apps (Claude Desktop) find it!
 */
export function resolveMcpLaunchSpec(): { command: string; args: string[] } {
  const thisFile = fileURLToPath(import.meta.url);
  const distDir = path.dirname(thisFile);
  const cliJs = path.join(distDir, 'cli.js');
  const isEphemeralCache = /[/\\](?:_npx|bunx[^/\\]*|dlx)[/\\]|^\/tmp\/|[/\\]AppData[/\\]Local[/\\]Temp[/\\]/i.test(
    cliJs
  );
  const stableNode = resolveStableNodeBin();
  if (!isEphemeralCache && fs.existsSync(cliJs)) {
    return { command: stableNode, args: [cliJs, '--mcp'] };
  }
  const npxName = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const siblingNpx = path.join(path.dirname(stableNode), npxName);
  const npxCmd = fs.existsSync(siblingNpx) ? siblingNpx : 'npx';
  return { command: npxCmd, args: ['-y', 'tokenfat', '--mcp'] };
}

function buildTokenfatSkillMd(cliPath: string | undefined, lang: Lang = 'en'): string {
  const runCmd = cliPath ? `node "${cliPath}"` : 'npx tokenfat';
  const langFlag = lang === 'zh' ? ' --zh' : '';
  return `---
name: tokenfat
description: Token audit, digest, symbol read, run/recall, anchors & savings CLI.
---

# tokenfat — Smart Digest, Lossless Anchors & Context Diet Skill

<!-- installed by tokenfat -->

1. **Whole-folder & large-file inspection (NEVER refuse or skip)**:
   - Run \`${runCmd} --digest <path>\` first to get a complete line-indexed structural map at ~10x fewer tokens, then read exact needed sections in full — or delegate full-text deep reads to a subagent so 100% of the content is covered without permanently bloating the main chat.
2. **Forensic token audit & startup tax**:
   - Run the local zero-network CLI:
     \`\`\`bash
     ${runCmd}${langFlag} --redact
     \`\`\`
   - Note: MCP is opt-in (\`--with-mcp\`, 0 persistent MCP by default). If the optional \`tokenfat\` MCP router tool is connected, you may also call \`tokenfat({ action: "digest" | "anchor" | "audit" | "cure_plan" | "export_card" | "handoff", args })\`.
3. **Verified Before-vs-After savings & health**:
   \`\`\`bash
   ${runCmd}${langFlag} --compare
   ${runCmd}${langFlag} --status
   \`\`\`
4. **Lossless session anchor v2, zero-LLM handoff & shareable Nutrition Facts card**:
   \`\`\`bash
   ${runCmd} --anchor
   ${runCmd}${langFlag} handoff
   ${runCmd}${langFlag} --redact --card ~/tokenfat-card.png
   \`\`\`
5. Always highlight concrete, 0-risk savings first (Startup Tax from 0-call Zombie MCPs/Skills, Elephant Sessions >180K, Tool Compounding Bombs, Cache Miss spikes).
`;
}

function buildHandoffSkillMd(cliPath: string | undefined, lang: Lang = 'en'): string {
  const runCmd = cliPath ? `node "${cliPath}" handoff` : 'npx tokenfat handoff';
  const langFlag = lang === 'zh' ? ' --zh' : '';
  return `---
name: handoff
description: Zero-LLM <=35-line .tokenfat-handoff.md before /clear.
---

# Zero-LLM Context Handoff

<!-- installed by tokenfat -->

Prefer deterministic ZERO-LLM local generation first (milliseconds, $0 model tokens):

1. Run in shell:
   \`\`\`bash
   ${runCmd}${langFlag}
   \`\`\`
   (Add \`--next "<exact next step>"\` if a specific next action is known, or \`--redact\` for privacy.)
2. Verify \`.tokenfat-handoff.md\` was written (**strictly <= 35 lines**). Only patch 1 line if a crucial unwritten detail is missing.
3. Fallback (ONLY if the CLI is unavailable): summarize Goal, Done & Modified Files, Gotchas/Constraints, and Exact Next Step into \`.tokenfat-handoff.md\` (<= 35 lines).

Then tell the user in 2 lines:
- Open a fresh chat / run \`/clear\` now (drops context from 200K+ back to ~2K tokens)
- Send: \`Read .tokenfat-handoff.md and continue from Exact Next Step.\`
`;
}

export { ANTIGRAVITY_HYGIENE_RULE_MD };

/**
 * Generates Antigravity's native PreInvocation Hook (~/.tokenfat/agy-guard-hook.mjs).
 * v0.6.0:
 * - ZERO prompt blocking (NEVER returns terminationBehavior: 'terminate').
 * - Strictly checks `invocationNum === 1` so it NEVER fires mid-turn during tool loops.
 * - Staircase deduplication in ~/.tokenfat/guard-state.json (180K, 240K, +60K; auto-resets <120K).
 * - Silently refreshes deterministic session anchor at 150K/180K/240K (+60K) with 0 model tokens.
 * - Uses Antigravity's `metadata.user_markdown` (`systemMessage: ""`) for ZERO extra model tokens!
 */
export function buildAntigravityGuardHookScript(
  config: GuardConfig = DEFAULT_GUARD_CONFIG,
  lang: Lang = 'en'
): string {
  const isZh = lang === 'zh';
  const safeConfig = {
    warnTokens: config.warnTokens || 180_000,
    critTokens: config.critTokens || 240_000,
    stepTokens: config.stepTokens || 60_000,
    resetTokens: config.resetTokens ?? 120_000,
    anchorTokens: config.anchorTokens ?? 150_000,
  };
  return `#!/usr/bin/env node
// Installed by tokenfat --cure for Antigravity PreInvocation (Staircase Guard + Silent Anchor Refresh, 0 model tokens, NEVER blocks prompts)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONFIG = ${JSON.stringify(safeConfig)};
const IS_ZH = ${JSON.stringify(isZh)};
const TOKENFAT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME_DIR = path.dirname(TOKENFAT_DIR);
const STATE_FILE = path.join(TOKENFAT_DIR, 'guard-state.json');
const ANCHORS_DIR = path.join(TOKENFAT_DIR, 'anchors');
const ANCHOR_MODULE = path.join(TOKENFAT_DIR, 'compact-anchor.mjs');

function readTail(filePath, maxBytes) {
  const st = fs.statSync(filePath);
  const start = Math.max(0, st.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString('utf8'), truncated: start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function scanPlanner(tailText) {
  const lines = tailText.split('\\n');
  let lastCtx = 0;
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type === 'PLANNER_RESPONSE') {
      const ctx = Number(obj.input_tokens || 0) + Number(obj.cache_read_tokens || 0);
      if (ctx > 0) lastCtx = ctx;
    }
  }
  return lastCtx;
}

function computeReminderMilestone(ctx) {
  if (ctx < CONFIG.warnTokens) return 0;
  if (ctx < CONFIG.critTokens) return CONFIG.warnTokens;
  return CONFIG.critTokens + Math.floor((ctx - CONFIG.critTokens) / CONFIG.stepTokens) * CONFIG.stepTokens;
}

function computeAnchorMilestone(ctx) {
  if (ctx < CONFIG.anchorTokens) return 0;
  const rem = computeReminderMilestone(ctx);
  return rem > 0 ? rem : CONFIG.anchorTokens;
}

function readState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(state) {
  try {
    const entries = Object.entries(state)
      .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
      .slice(0, 100);
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(Object.fromEntries(entries), null, 2) + '\\n', 'utf8');
  } catch {}
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.stdout.write('{}'); process.exit(0); }

let event = {};
try { event = JSON.parse(raw || '{}'); } catch { process.stdout.write('{}'); process.exit(0); }

// CRITICAL: Only run on the FIRST invocation of a user turn!
if (typeof event.invocationNum === 'number' && event.invocationNum > 1) {
  process.stdout.write('{}');
  process.exit(0);
}

const transcriptPath = event.transcriptPath;
const prompt = String(event.lastUserInput || '');
if (!transcriptPath || !fs.existsSync(transcriptPath)) {
  process.stdout.write('{}');
  process.exit(0);
}
if (/handoff|\\/clear|\\/compact|^!/i.test(prompt.trim())) {
  process.stdout.write('{}');
  process.exit(0);
}

let lastCtx = 0;
try {
  const first = readTail(transcriptPath, 262144);
  lastCtx = scanPlanner(first.text);
  if (lastCtx === 0 && first.truncated) {
    const wider = readTail(transcriptPath, 2 * 1024 * 1024);
    lastCtx = scanPlanner(wider.text);
  }
} catch {
  process.stdout.write('{}');
  process.exit(0);
}

const sessionKey = path.resolve(transcriptPath);
const state = readState();
const prev = state[sessionKey] && typeof state[sessionKey] === 'object' ? state[sessionKey] : { lastNotified: 0, lastAnchor: 0 };

// Auto-reset staircase when context drops below resetTokens (e.g. after /compact)
if (lastCtx < CONFIG.resetTokens) {
  if ((prev.lastNotified || 0) > 0 || (prev.lastAnchor || 0) > 0) {
    state[sessionKey] = { lastNotified: 0, lastAnchor: 0, updatedAt: Date.now() };
    writeState(state);
  }
  process.stdout.write('{}');
  process.exit(0);
}

const reminderMilestone = computeReminderMilestone(lastCtx);
const anchorMilestone = computeAnchorMilestone(lastCtx);
let stateChanged = false;
let nextNotified = Number(prev.lastNotified || 0);
let nextAnchor = Number(prev.lastAnchor || 0);

const workspaceRoots = Array.isArray(event.workspaceRoots)
  ? event.workspaceRoots
  : (Array.isArray(event.workspace_roots) ? event.workspace_roots : []);
const eventCwd = typeof event.cwd === 'string' && event.cwd
  ? event.cwd
  : (typeof workspaceRoots[0] === 'string' ? workspaceRoots[0] : '');

const crossedReminder = reminderMilestone > nextNotified;
let refreshedAnchor = null;
let handoffWritten = false;

// Silent zero-token deterministic anchor refresh at 150K / 180K / 240K (+60K)
// + silent .tokenfat-handoff.md refresh in valid project dirs when crossing >=180K
if ((anchorMilestone > nextAnchor || crossedReminder) && fs.existsSync(ANCHOR_MODULE)) {
  if (anchorMilestone > nextAnchor) {
    nextAnchor = anchorMilestone;
    stateChanged = true;
  }
  try {
    const mod = await import(pathToFileURL(ANCHOR_MODULE).href);
    if (typeof mod.refreshAnchorFromTranscript === 'function') {
      refreshedAnchor = mod.refreshAnchorFromTranscript({
        transcriptPath,
        sessionId: typeof event.conversationId === 'string' ? event.conversationId : '',
        cwd: eventCwd,
        agent: 'antigravity',
        homeDir: HOME_DIR,
        anchorsDir: ANCHORS_DIR,
        logEvent: false,
        lang: IS_ZH ? 'zh' : 'en',
      });
    }
    if (crossedReminder && refreshedAnchor && typeof mod.writeSilentHandoffFromAnchor === 'function') {
      handoffWritten = Boolean(
        mod.writeSilentHandoffFromAnchor(refreshedAnchor, eventCwd || refreshedAnchor.cwd, {
          homeDir: HOME_DIR,
          lang: IS_ZH ? 'zh' : 'en',
        })
      );
    }
  } catch {}
} else if (anchorMilestone > nextAnchor) {
  nextAnchor = anchorMilestone;
  stateChanged = true;
}

let output = '{}';
// Staircase deduplicated 0-token user_markdown reminder ONLY when crossing 180K, 240K, +60K
if (crossedReminder) {
  nextNotified = reminderMilestone;
  stateChanged = true;
  const k = Math.round(lastCtx / 1000);
  const perTurnUsd = ((lastCtx / 1_000_000) * 0.5).toFixed(2);
  const isCritical = lastCtx >= CONFIG.critTokens;
  const icon = isCritical ? '🔴' : '🟡';
  const md = handoffWritten
    ? (IS_ZH
      ? \`> \${icon} **tokenfat 提醒**：当前上下文已\${isCritical ? '突破' : '达'} **\${k}K Token**（~\${k}K ctx ≈ $\${perTurnUsd}/轮）。已备好 \\\`.tokenfat-handoff.md\\\`，随时 \\\`/clear\\\` 或新开对话即可无痛换场。\`
      : \`> \${icon} **tokenfat**: Session context crossed **\${k}K tokens** (~\${k}K ctx ≈ $\${perTurnUsd}/turn). \\\`.tokenfat-handoff.md\\\` is ready — run \\\`/clear\\\` or start a fresh chat anytime for a seamless switch.\`)
    : (IS_ZH
      ? \`> \${icon} **tokenfat 提醒**：当前上下文已\${isCritical ? '突破' : '达'} **\${k}K Token**（~\${k}K ctx ≈ $\${perTurnUsd}/轮，已静默保存无损锚点）。建议说 **「做个 handoff」** 或新开对话保持回答精准高速。\`
      : \`> \${icon} **tokenfat**: Session context crossed **\${k}K tokens** (~\${k}K ctx ≈ $\${perTurnUsd}/turn, lossless anchor saved). Consider saying **"handoff"** or starting a fresh chat to keep reasoning sharp.\`);
  output = JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: md } } }],
  });
}

if (stateChanged) {
  state[sessionKey] = { lastNotified: nextNotified, lastAnchor: nextAnchor, updatedAt: Date.now() };
  writeState(state);
}

process.stdout.write(output);
process.exit(0);
`;
}

function mergeMcpJson(
  configPath: string,
  serverSpec: { command: string; args: string[] }
): { updated: boolean; warning?: string } {
  const parsed = safeReadJsonObject(configPath);
  if (!parsed.ok) {
    return { updated: false, warning: `Skipped ${configPath} to preserve existing file: ${parsed.error}` };
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const json = parsed.data;
  const mcpServers = (json.mcpServers && typeof json.mcpServers === 'object'
    ? { ...(json.mcpServers as Record<string, unknown>) }
    : {}) as Record<string, unknown>;

  mcpServers.tokenfat = {
    command: serverSpec.command,
    args: serverSpec.args,
  };
  json.mcpServers = mcpServers;
  fs.writeFileSync(configPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return { updated: true };
}

function removeFromMcpJson(configPath: string): { removed: boolean; warning?: string } {
  if (!fs.existsSync(configPath)) return { removed: false };
  const parsed = safeReadJsonObject(configPath);
  if (!parsed.ok) {
    // Preserve JSONC/commented files untouched; only warn if file actually references a tokenfat MCP entry
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      if (/["']tokenfat["']\s*:/.test(raw)) {
        return {
          removed: false,
          warning: `Skipped removing legacy tokenfat MCP from ${configPath} to preserve existing file: ${parsed.error}`,
        };
      }
    } catch {
      // ignore
    }
    return { removed: false };
  }
  if (!parsed.exists) return { removed: false };
  const json = parsed.data;
  const mcpServers = json.mcpServers as Record<string, unknown> | undefined;
  if (mcpServers && typeof mcpServers === 'object' && 'tokenfat' in mcpServers) {
    delete mcpServers.tokenfat;
    fs.writeFileSync(configPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
    return { removed: true };
  }
  return { removed: false };
}

const CODEX_MCP_START = '# tokenfat:mcp:start';
const CODEX_MCP_END = '# tokenfat:mcp:end';

function mergeCodexTomlMcp(tomlPath: string, serverSpec: { command: string; args: string[] }): boolean {
  fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
  const argsToml = serverSpec.args.map((a) => JSON.stringify(a)).join(', ');
  const block = `${CODEX_MCP_START}
[mcp_servers.tokenfat]
command = ${JSON.stringify(serverSpec.command)}
args = [${argsToml}]
${CODEX_MCP_END}`;

  if (!fs.existsSync(tomlPath)) {
    fs.writeFileSync(tomlPath, block + '\n', 'utf8');
    return true;
  }

  const current = fs.readFileSync(tomlPath, 'utf8');
  const sIdx = current.indexOf(CODEX_MCP_START);
  const eIdx = current.indexOf(CODEX_MCP_END);
  if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
    const next = current.slice(0, sIdx) + block + current.slice(eIdx + CODEX_MCP_END.length);
    fs.writeFileSync(tomlPath, next, 'utf8');
    return true;
  }

  // Avoid duplicate if user already defined [mcp_servers.tokenfat] manually
  if (/^\s*\[mcp_servers\.tokenfat\]/m.test(current)) return false;
  const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(tomlPath, `${current}${sep}${block}\n`, 'utf8');
  return true;
}

function removeCodexTomlMcp(tomlPath: string): boolean {
  if (!fs.existsSync(tomlPath)) return false;
  const current = fs.readFileSync(tomlPath, 'utf8');
  const sIdx = current.indexOf(CODEX_MCP_START);
  const eIdx = current.indexOf(CODEX_MCP_END);
  if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
    const before = current.slice(0, sIdx).replace(/\n+$/, '');
    const after = current.slice(eIdx + CODEX_MCP_END.length).replace(/^\n+/, '');
    const next = [before, after].filter(Boolean).join('\n\n');
    fs.writeFileSync(tomlPath, next ? next + '\n' : '', 'utf8');
    return true;
  }

  // Fallback: safely strip unmarked legacy [mcp_servers.tokenfat] (and any [mcp_servers.tokenfat.*] sub-tables)
  if (!/^\s*\[mcp_servers\.tokenfat(?:\.[^\]]+)?\]\s*(?:#.*)?$/m.test(current)) {
    return false;
  }

  const lines = current.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  let pendingComments: string[] = [];
  let removedAny = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const isTableHeader =
      /^\[\[?\s*[A-Za-z0-9_."'-]+(?:\s*\.\s*[A-Za-z0-9_."'-]+)*\s*\]?\]\s*(?:#.*)?$/.test(trimmed);
    const isTokenfatTable = /^\[mcp_servers\.tokenfat(?:\.[^\]]+)?\]\s*(?:#.*)?$/.test(trimmed);

    if (isTokenfatTable) {
      skipping = true;
      removedAny = true;
      pendingComments = [];
      continue;
    }

    if (skipping) {
      if (isTableHeader) {
        skipping = false;
        const trailingComments = pendingComments.filter((l) => l.trim().startsWith('#'));
        if (out.length > 0 && out[out.length - 1].trim() !== '') {
          out.push('');
        }
        if (trailingComments.length > 0) {
          out.push(...trailingComments);
        }
        pendingComments = [];
        out.push(line);
      } else if (trimmed === '') {
        pendingComments = [];
      } else if (trimmed.startsWith('#')) {
        pendingComments.push(line);
      } else {
        pendingComments = [];
      }
      continue;
    }

    out.push(line);
  }

  if (!removedAny) return false;
  const cleaned = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  fs.writeFileSync(tomlPath, cleaned ? cleaned + '\n' : '', 'utf8');
  return true;
}

/**
 * Installs tokenfat seamlessly across detected clients ONLY:
 * 1. Antigravity (~/.gemini/config/: Skills, Rule, PreInvocation Guard Hook, PreToolUse Hook; opt-in MCP via --with-mcp)
 * 2. Codex (~/.codex/: Skills, /handoff prompt, AGENTS.md hygiene; opt-in config.toml MCP via --with-mcp)
 * 3. Claude Desktop (opt-in claude_desktop_config.json MCP via --with-mcp)
 * 4. Claude Code (~/.claude/skills/tokenfat/SKILL.md)
 * 5. Gemini CLI (~/.gemini/skills/tokenfat/SKILL.md)
 *
 * By default (`enableMcp: false`), registers 0 persistent MCP servers (0 startup schema tax)
 * and safely removes any legacy v0.6.x `tokenfat` MCP entry from detected clients.
 */
export function installCrossClientIntegrations(
  homeDir: string,
  config: GuardConfig = DEFAULT_GUARD_CONFIG,
  opts?: ClientIntegrationOptions
): ClientInstallResult {
  const res: ClientInstallResult = {
    antigravity: [],
    codex: [],
    claudeDesktop: [],
    claudeCode: [],
    geminiCli: [],
    skippedWarnings: [],
    createdHygieneFiles: [],
    removedLegacyMcps: [],
    removedLegacyMcpTokensSaved: 0,
  };

  const lang = opts?.lang ?? 'en';
  const detected = opts?.detected ?? detectInstalledClients(homeDir);
  const enableMcp = opts?.enableMcp === true;
  const launchSpec = resolveMcpLaunchSpec();
  const nodeBin = resolveStableNodeBin();
  const localCliJs =
    launchSpec.args[0] && launchSpec.args[0].endsWith('cli.js') ? launchSpec.args[0] : undefined;
  const skillMd = buildTokenfatSkillMd(localCliJs, lang);
  const handoffSkillMd = buildHandoffSkillMd(localCliJs, lang);

  // 1. Antigravity (~/.gemini/config/)
  const agyCfg = getAntigravityConfigDir(homeDir);
  if (detected.antigravity) {
    // Skills
    const agySkill = path.join(agyCfg, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(agySkill), { recursive: true });
    fs.writeFileSync(agySkill, skillMd, 'utf8');
    res.antigravity.push(agySkill);

    const agyHandoff = path.join(agyCfg, 'skills', 'handoff', 'SKILL.md');
    fs.mkdirSync(path.dirname(agyHandoff), { recursive: true });
    fs.writeFileSync(agyHandoff, handoffSkillMd, 'utf8');
    res.antigravity.push(agyHandoff);

    // Rule
    const agyRule = path.join(agyCfg, 'rules', 'tokenfat-hygiene.md');
    fs.mkdirSync(path.dirname(agyRule), { recursive: true });
    fs.writeFileSync(agyRule, ANTIGRAVITY_HYGIENE_RULE_MD, 'utf8');
    res.antigravity.push(agyRule);

    // Native PreInvocation Guard Hook
    const agyHookScript = path.join(homeDir, '.tokenfat', 'agy-guard-hook.mjs');
    fs.mkdirSync(path.dirname(agyHookScript), { recursive: true });
    fs.writeFileSync(agyHookScript, buildAntigravityGuardHookScript(config, lang), {
      encoding: 'utf8',
      mode: 0o755,
    });

    const agyToolHookScript = path.join(homeDir, '.tokenfat', 'agy-tool-diet.mjs');
    const hooksJsonPath = path.join(agyCfg, 'hooks.json');
    const parsedHooks = safeReadJsonObject(hooksJsonPath);
    if (!parsedHooks.ok) {
      res.skippedWarnings.push(`Skipped ${hooksJsonPath} to preserve existing file: ${parsedHooks.error}`);
    } else {
      const hooksJson = parsedHooks.data;
      hooksJson['tokenfat-guard'] = {
        enabled: true,
        PreInvocation: [
          {
            type: 'command',
            command: formatNodeHookCommand(nodeBin, agyHookScript),
            timeout: 5,
          },
        ],
        PreToolUse: [
          {
            matcher: opts?.enableShellRewrite === true ? 'run_command|read_file' : 'read_file',
            hooks: [
              {
                type: 'command',
                command: formatNodeHookCommand(nodeBin, agyToolHookScript),
                timeout: 5,
              },
            ],
          },
        ],
      };
      fs.writeFileSync(hooksJsonPath, JSON.stringify(hooksJson, null, 2) + '\n', 'utf8');
      res.antigravity.push(hooksJsonPath);
    }

    // Opt-in MCP server in ~/.gemini/config/mcp_config.json (default: 0 persistent MCP + auto-clean legacy)
    const agyMcp = path.join(agyCfg, 'mcp_config.json');
    if (enableMcp) {
      const mcpRes = mergeMcpJson(agyMcp, launchSpec);
      if (mcpRes.updated) res.antigravity.push(agyMcp);
      else if (mcpRes.warning) res.skippedWarnings.push(mcpRes.warning);
    } else {
      const cleanRes = removeFromMcpJson(agyMcp);
      if (cleanRes.removed) res.removedLegacyMcps.push(agyMcp);
      else if (cleanRes.warning) res.skippedWarnings.push(cleanRes.warning);
    }
  }

  // 2. Codex (~/.codex/)
  const codexDir = path.join(homeDir, '.codex');
  if (detected.codex) {
    const codexSkill = path.join(codexDir, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(codexSkill), { recursive: true });
    fs.writeFileSync(codexSkill, skillMd, 'utf8');
    res.codex.push(codexSkill);

    const codexHandoffSkill = path.join(codexDir, 'skills', 'handoff', 'SKILL.md');
    fs.mkdirSync(path.dirname(codexHandoffSkill), { recursive: true });
    fs.writeFileSync(codexHandoffSkill, handoffSkillMd, 'utf8');
    res.codex.push(codexHandoffSkill);

    const codexPrompt = path.join(codexDir, 'prompts', 'handoff.md');
    fs.mkdirSync(path.dirname(codexPrompt), { recursive: true });
    fs.writeFileSync(codexPrompt, handoffSkillMd, 'utf8');
    res.codex.push(codexPrompt);

    const codexAgentsMd = path.join(codexDir, 'AGENTS.md');
    const hStatus = injectHygieneIntoFile(codexAgentsMd);
    if (hStatus !== 'unchanged') res.codex.push(codexAgentsMd);
    if (hStatus === 'created') res.createdHygieneFiles.push(codexAgentsMd);

    const codexToml = path.join(codexDir, 'config.toml');
    if (enableMcp) {
      if (mergeCodexTomlMcp(codexToml, launchSpec)) {
        res.codex.push(codexToml);
      }
    } else if (removeCodexTomlMcp(codexToml)) {
      res.removedLegacyMcps.push(codexToml);
    }
  }

  // 3. Claude Desktop (claude_desktop_config.json)
  const claudeDesktopCfg = getClaudeDesktopConfigPath(homeDir);
  if (detected.claudeDesktop) {
    if (enableMcp) {
      const mcpRes = mergeMcpJson(claudeDesktopCfg, launchSpec);
      if (mcpRes.updated) res.claudeDesktop.push(claudeDesktopCfg);
      else if (mcpRes.warning) res.skippedWarnings.push(mcpRes.warning);
    } else {
      const cleanRes = removeFromMcpJson(claudeDesktopCfg);
      if (cleanRes.removed) res.removedLegacyMcps.push(claudeDesktopCfg);
      else if (cleanRes.warning) res.skippedWarnings.push(cleanRes.warning);
    }
  }

  // 4. Claude Code Skill (~/.claude/skills/tokenfat/SKILL.md)
  const claudeDir = path.join(homeDir, '.claude');
  if (detected.claudeCode) {
    const ccSkill = path.join(claudeDir, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(ccSkill), { recursive: true });
    fs.writeFileSync(ccSkill, skillMd, 'utf8');
    res.claudeCode.push(ccSkill);
  }

  // 5. Gemini CLI Skill (~/.gemini/skills/tokenfat/SKILL.md)
  const geminiDir = path.join(homeDir, '.gemini');
  if (detected.geminiCli) {
    const gmSkill = path.join(geminiDir, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(gmSkill), { recursive: true });
    fs.writeFileSync(gmSkill, skillMd, 'utf8');
    res.geminiCli.push(gmSkill);
  }

  res.removedLegacyMcpTokensSaved = res.removedLegacyMcps.length * LEGACY_TOKENFAT_MCP_TOKENS;

  return res;
}

function unlinkIfManaged(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const managed =
      path.basename(filePath) === 'tokenfat-hygiene.md'
        ? isManagedAntigravityRuleText(text)
        : text.includes('installed by tokenfat');
    if (managed) {
      fs.unlinkSync(filePath);
      // Clean up empty leaf skill/prompt dir left behind (e.g. skills/tokenfat/)
      try {
        const parent = path.dirname(filePath);
        if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
      } catch {
        // ignore
      }
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function uninstallCrossClientIntegrations(
  homeDir: string,
  createdHygieneSet?: Set<string>
): ClientUninstallResult {
  const removed: string[] = [];
  const agyCfg = getAntigravityConfigDir(homeDir);
  const codexDir = path.join(homeDir, '.codex');

  // Managed markdown/skill files
  for (const p of [
    path.join(agyCfg, 'skills', 'tokenfat', 'SKILL.md'),
    path.join(agyCfg, 'skills', 'handoff', 'SKILL.md'),
    path.join(agyCfg, 'rules', 'tokenfat-hygiene.md'),
    path.join(codexDir, 'skills', 'tokenfat', 'SKILL.md'),
    path.join(codexDir, 'skills', 'handoff', 'SKILL.md'),
    path.join(codexDir, 'prompts', 'handoff.md'),
    path.join(homeDir, '.claude', 'skills', 'tokenfat', 'SKILL.md'),
    path.join(homeDir, '.gemini', 'skills', 'tokenfat', 'SKILL.md'),
  ]) {
    if (unlinkIfManaged(p)) removed.push(p);
  }

  // Antigravity Guard Hook
  const agyHookScript = path.join(homeDir, '.tokenfat', 'agy-guard-hook.mjs');
  if (fs.existsSync(agyHookScript)) {
    fs.unlinkSync(agyHookScript);
    removed.push(agyHookScript);
  }
  const hooksJsonPath = path.join(agyCfg, 'hooks.json');
  const parsedHooks = safeReadJsonObject(hooksJsonPath);
  if (parsedHooks.ok && parsedHooks.exists && 'tokenfat-guard' in parsedHooks.data) {
    delete parsedHooks.data['tokenfat-guard'];
    fs.writeFileSync(hooksJsonPath, JSON.stringify(parsedHooks.data, null, 2) + '\n', 'utf8');
    removed.push(`${hooksJsonPath} (tokenfat-guard)`);
  }

  // MCP configs
  const agyMcp = path.join(agyCfg, 'mcp_config.json');
  if (removeFromMcpJson(agyMcp).removed) removed.push(`${agyMcp} (tokenfat MCP)`);

  const claudeDesktopCfg = getClaudeDesktopConfigPath(homeDir);
  if (removeFromMcpJson(claudeDesktopCfg).removed) removed.push(`${claudeDesktopCfg} (tokenfat MCP)`);

  const codexToml = path.join(codexDir, 'config.toml');
  if (removeCodexTomlMcp(codexToml)) removed.push(`${codexToml} (tokenfat MCP)`);

  const codexAgentsMd = path.join(codexDir, 'AGENTS.md');
  const deleteAgentsIfEmpty = createdHygieneSet ? createdHygieneSet.has(codexAgentsMd) : true;
  if (removeHygieneFromFile(codexAgentsMd, deleteAgentsIfEmpty)) {
    removed.push(`${codexAgentsMd} (hygiene)`);
  }

  return { removed };
}
