import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityConfigDir,
  getClaudeDesktopConfigPath,
} from '../utils/paths.js';
import { injectHygieneIntoFile, removeHygieneFromFile } from './hygiene-rules.js';
import { DEFAULT_GUARD_CONFIG, type GuardConfig } from './guard-hook.js';

export interface ClientInstallResult {
  antigravity: string[];
  codex: string[];
  claudeDesktop: string[];
  claudeCode: string[];
  geminiCli: string[];
}

export interface ClientUninstallResult {
  removed: string[];
}

/**
 * Resolves how MCP clients (Claude Desktop, Antigravity, Codex) should launch `tokenfat --mcp`.
 * Uses the exact local node binary + built dist/cli.js so it works immediately offline without needing npm publish!
 */
export function resolveMcpLaunchSpec(): { command: string; args: string[] } {
  const thisFile = fileURLToPath(import.meta.url);
  // When bundled by tsup, cli.js sits in the same dist/ directory as index.js / cli.js
  const distDir = path.dirname(thisFile);
  const cliJs = path.join(distDir, 'cli.js');
  if (fs.existsSync(cliJs)) {
    return { command: process.execPath, args: [cliJs, '--mcp'] };
  }
  return { command: 'npx', args: ['-y', 'tokenfat', '--mcp'] };
}

function buildTokenfatSkillMd(cliPath?: string): string {
  const runCmd = cliPath ? `node "${cliPath}"` : 'npx tokenfat';
  return `---
name: tokenfat
description: >-
  Diagnose and cure AI coding token waste across Claude Code, Antigravity, Codex,
  Gemini CLI, OpenCode, and Cursor. Use when the user asks to check token usage,
  audit context fat/waste, generate a Token Nutrition Facts card, or slim down context.
---

# tokenfat — Context Fat Autopsy & Active Diet Skill

<!-- installed by tokenfat -->

When the user asks to audit token spend, check waste/fat, export a Nutrition Facts card, or optimize context:

1. If the \`tokenfat\` MCP server tools (\`tokenfat_audit\`, \`tokenfat_cure_plan\`, \`tokenfat_export_card\`) are available, call them directly!
2. Otherwise run the local zero-network CLI:
   \`\`\`bash
   ${runCmd} --zh --redact
   \`\`\`
3. For a shareable PNG Nutrition Facts card:
   \`\`\`bash
   ${runCmd} --zh --redact --card ~/tokenfat-card.png
   \`\`\`
4. For the personalized cure / diet plan preview:
   \`\`\`bash
   ${runCmd} --zh --cure
   \`\`\`
5. Always summarize the top 2–3 actionable waste drivers clearly (Elephant Sessions >180K, Cache Miss spikes, Tool Output Compounding Bombs, Zombie MCPs/Skills).
`;
}

const HANDOFF_SKILL_MD = `---
name: handoff
description: >-
  Write an ultra-compact <=35-line .tokenfat-handoff.md snapshot so the user can
  painlessly start a fresh conversation / run /clear without losing context.
  Use whenever the user asks for a handoff, context reset, or fresh session summary.
---

# Painless Context Handoff

<!-- installed by tokenfat -->

Summarize our current working state into a crisp file named \`.tokenfat-handoff.md\` in the workspace root (**strictly <= 35 lines**):

1. **Goal**: 1–2 sentences on what we are building/solving.
2. **Done & Modified Files**: Bullet list of key files touched and decisions locked in.
3. **Gotchas / Constraints**: Critical bugs, paths, or rules to avoid repeating mistakes.
4. **Exact Next Step**: The single concrete action to run immediately in the fresh session.

After writing \`.tokenfat-handoff.md\`, tell the user in 2 lines:
- Open a fresh chat / run \`/clear\` now (drops context from 200K+ back to ~2K tokens)
- Send: \`Read .tokenfat-handoff.md and continue from Exact Next Step.\`
`;

const ANTIGRAVITY_HYGIENE_RULE_MD = `# Context Hygiene (managed by tokenfat)

<!-- installed by tokenfat -->

To prevent Context Rot and token compounding waste across long conversations:
- **Avoid log compounding bombs**: Never dump full verbose test/build logs or massive directory trees into the main conversation; pipe verbose commands through \`| tail -n 60\` or show failing lines only.
- **Isolate heavy exploration**: Delegate web browsing, broad codebase research, and reading massive files to subagents so raw payloads stay out of the main context window.
- **Skip noise files**: Avoid reading lockfiles (\`package-lock.json\`, \`pnpm-lock.yaml\`, \`yarn.lock\`), build bundles (\`dist/\`, \`build/\`), or giant logs directly.
- **Prevent Elephant Sessions**: When a conversation grows long or switches tasks, proactively suggest using the \`handoff\` skill (\`.tokenfat-handoff.md\`) and starting a fresh chat.
`;

/**
 * Generates Antigravity's native PreInvocation Hook (~/.tokenfat/agy-guard-hook.mjs).
 * Uses Antigravity's `metadata.user_markdown` (`systemMessage: ""`) so context warnings render
 * directly to the user in the chat UI at ZERO extra token cost to the model!
 */
export function buildAntigravityGuardHookScript(config: GuardConfig = DEFAULT_GUARD_CONFIG): string {
  return `#!/usr/bin/env node
// Installed by tokenfat --cure for Antigravity PreInvocation (100% local, <5ms, 0 model tokens!)
import fs from 'node:fs';

const CONFIG = ${JSON.stringify(config)};

function readTail(filePath, maxBytes = 262144) {
  const st = fs.statSync(filePath);
  const start = Math.max(0, st.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { process.stdout.write('{}'); process.exit(0); }

let event = {};
try { event = JSON.parse(raw || '{}'); } catch { process.stdout.write('{}'); process.exit(0); }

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

let tail = '';
try { tail = readTail(transcriptPath); } catch { process.stdout.write('{}'); process.exit(0); }

const lines = tail.split('\\n');
let lastCtx = 0;
let lastTs = 0;

for (const line of lines) {
  if (!line || line[0] !== '{') continue;
  let obj;
  try { obj = JSON.parse(line); } catch { continue; }
  if (obj.type === 'PLANNER_RESPONSE') {
    const ctx = Number(obj.input_tokens || 0) + Number(obj.cache_read_tokens || 0);
    if (ctx > 0) lastCtx = ctx;
    const ts = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : 0;
    if (ts > 0) lastTs = ts;
  }
}

const idleMin = lastTs > 0 && Date.now() > lastTs ? Math.round(((Date.now() - lastTs) / 60000) * 10) / 10 : 0;
const k = Math.round(lastCtx / 1000);
const trimmed = prompt.trim();
const isShort = trimmed.length > 0 && trimmed.length <= 28;

if (CONFIG.strictCacheBlock && lastCtx >= CONFIG.warnTokens && idleMin >= CONFIG.ttlMinutes && isShort) {
  process.stdout.write(JSON.stringify({
    injectSteps: [{
      errorMessage: {
        userMessage: \`⚡ [tokenfat guard] 已拦截高危缓存重建（当前上下文 \${k}K，已静置 \${idleMin} 分钟）。建议先说“做个 handoff”再开新对话；如坚持发送请在句首加 !\`
      }
    }],
    terminationBehavior: 'terminate'
  }));
  process.exit(0);
}

if (lastCtx >= CONFIG.critTokens) {
  process.stdout.write(JSON.stringify({
    injectSteps: [{
      systemMessage: {
        systemMessage: '',
        metadata: {
          user_markdown: \`> 🔴 **tokenfat 守卫提醒**：当前对话上下文已达 **\${k}K Token**（大象会话区，容易变慢/变蠢）。建议先说一句 **「做个 handoff」** 生成 35 行交接文档，再开新对话继续！\`
        }
      }
    }]
  }));
  process.exit(0);
}

if (lastCtx >= CONFIG.warnTokens) {
  process.stdout.write(JSON.stringify({
    injectSteps: [{
      systemMessage: {
        systemMessage: '',
        metadata: {
          user_markdown: \`> 🟡 **tokenfat 守卫提醒**：当前对话上下文已达 **\${k}K Token**。切换小任务时建议先 **「做个 handoff」** 再开新对话保持丝滑。\`
        }
      }
    }]
  }));
  process.exit(0);
}

process.stdout.write('{}');
process.exit(0);
`;
}

function mergeMcpJson(configPath: string, serverSpec: { command: string; args: string[] }): boolean {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  let json: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) {
      try {
        json = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // Don't clobber malformed user config
        return false;
      }
    }
  }
  const mcpServers = (json.mcpServers && typeof json.mcpServers === 'object'
    ? { ...(json.mcpServers as Record<string, unknown>) }
    : {}) as Record<string, unknown>;

  mcpServers.tokenfat = {
    command: serverSpec.command,
    args: serverSpec.args,
  };
  json.mcpServers = mcpServers;
  fs.writeFileSync(configPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return true;
}

function removeFromMcpJson(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  const raw = fs.readFileSync(configPath, 'utf8').trim();
  if (!raw) return false;
  try {
    const json = JSON.parse(raw) as Record<string, unknown>;
    const mcpServers = json.mcpServers as Record<string, unknown> | undefined;
    if (mcpServers && typeof mcpServers === 'object' && 'tokenfat' in mcpServers) {
      delete mcpServers.tokenfat;
      fs.writeFileSync(configPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
      return true;
    }
  } catch {
    // ignore
  }
  return false;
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
  if (sIdx === -1 || eIdx === -1 || eIdx <= sIdx) return false;

  const before = current.slice(0, sIdx).replace(/\n+$/, '');
  const after = current.slice(eIdx + CODEX_MCP_END.length).replace(/^\n+/, '');
  const next = [before, after].filter(Boolean).join('\n\n');
  fs.writeFileSync(tomlPath, next ? next + '\n' : '', 'utf8');
  return true;
}

/**
 * Installs tokenfat seamlessly across:
 * 1. Antigravity (~/.gemini/config/: Skills, Rule, PreInvocation Guard Hook, MCP Server)
 * 2. Codex (~/.codex/: Skills, /handoff prompt, AGENTS.md hygiene, config.toml MCP Server)
 * 3. Claude Desktop (claude_desktop_config.json MCP Server)
 * 4. Claude Code (~/.claude/skills/tokenfat/SKILL.md)
 * 5. Gemini CLI (~/.gemini/skills/tokenfat/SKILL.md)
 */
export function installCrossClientIntegrations(
  homeDir: string,
  config: GuardConfig = DEFAULT_GUARD_CONFIG
): ClientInstallResult {
  const res: ClientInstallResult = {
    antigravity: [],
    codex: [],
    claudeDesktop: [],
    claudeCode: [],
    geminiCli: [],
  };

  const launchSpec = resolveMcpLaunchSpec();
  const localCliJs =
    launchSpec.args[0] && launchSpec.args[0].endsWith('cli.js') ? launchSpec.args[0] : undefined;
  const skillMd = buildTokenfatSkillMd(localCliJs);

  // 1. Antigravity (~/.gemini/config/)
  const agyCfg = getAntigravityConfigDir(homeDir);
  if (fs.existsSync(agyCfg) || fs.existsSync(path.join(homeDir, '.gemini', 'antigravity'))) {
    // Skills
    const agySkill = path.join(agyCfg, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(agySkill), { recursive: true });
    fs.writeFileSync(agySkill, skillMd, 'utf8');
    res.antigravity.push(agySkill);

    const agyHandoff = path.join(agyCfg, 'skills', 'handoff', 'SKILL.md');
    fs.mkdirSync(path.dirname(agyHandoff), { recursive: true });
    fs.writeFileSync(agyHandoff, HANDOFF_SKILL_MD, 'utf8');
    res.antigravity.push(agyHandoff);

    // Rule
    const agyRule = path.join(agyCfg, 'rules', 'tokenfat-hygiene.md');
    fs.mkdirSync(path.dirname(agyRule), { recursive: true });
    fs.writeFileSync(agyRule, ANTIGRAVITY_HYGIENE_RULE_MD, 'utf8');
    res.antigravity.push(agyRule);

    // Native PreInvocation Guard Hook
    const agyHookScript = path.join(homeDir, '.tokenfat', 'agy-guard-hook.mjs');
    fs.mkdirSync(path.dirname(agyHookScript), { recursive: true });
    fs.writeFileSync(agyHookScript, buildAntigravityGuardHookScript(config), {
      encoding: 'utf8',
      mode: 0o755,
    });

    const agyToolHookScript = path.join(homeDir, '.tokenfat', 'agy-tool-diet.mjs');
    const hooksJsonPath = path.join(agyCfg, 'hooks.json');
    let hooksJson: Record<string, unknown> = {};
    if (fs.existsSync(hooksJsonPath)) {
      try {
        hooksJson = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as Record<string, unknown>;
      } catch {
        hooksJson = {};
      }
    }
    hooksJson['tokenfat-guard'] = {
      enabled: true,
      PreInvocation: [
        {
          type: 'command',
          command: `"${process.execPath}" "${agyHookScript}"`,
          timeout: 5,
        },
      ],
      PreToolUse: [
        {
          matcher: 'run_command|read_file',
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${agyToolHookScript}"`,
              timeout: 5,
            },
          ],
        },
      ],
    };
    fs.writeFileSync(hooksJsonPath, JSON.stringify(hooksJson, null, 2) + '\n', 'utf8');
    res.antigravity.push(hooksJsonPath);

    // MCP server in ~/.gemini/config/mcp_config.json
    const agyMcp = path.join(agyCfg, 'mcp_config.json');
    if (mergeMcpJson(agyMcp, launchSpec)) {
      res.antigravity.push(agyMcp);
    }
  }

  // 2. Codex (~/.codex/)
  const codexDir = path.join(homeDir, '.codex');
  if (fs.existsSync(codexDir)) {
    const codexSkill = path.join(codexDir, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(codexSkill), { recursive: true });
    fs.writeFileSync(codexSkill, skillMd, 'utf8');
    res.codex.push(codexSkill);

    const codexHandoffSkill = path.join(codexDir, 'skills', 'handoff', 'SKILL.md');
    fs.mkdirSync(path.dirname(codexHandoffSkill), { recursive: true });
    fs.writeFileSync(codexHandoffSkill, HANDOFF_SKILL_MD, 'utf8');
    res.codex.push(codexHandoffSkill);

    const codexPrompt = path.join(codexDir, 'prompts', 'handoff.md');
    fs.mkdirSync(path.dirname(codexPrompt), { recursive: true });
    fs.writeFileSync(codexPrompt, HANDOFF_SKILL_MD, 'utf8');
    res.codex.push(codexPrompt);

    const codexAgentsMd = path.join(codexDir, 'AGENTS.md');
    const hStatus = injectHygieneIntoFile(codexAgentsMd);
    if (hStatus !== 'unchanged') res.codex.push(codexAgentsMd);

    const codexToml = path.join(codexDir, 'config.toml');
    if (mergeCodexTomlMcp(codexToml, launchSpec)) {
      res.codex.push(codexToml);
    }
  }

  // 3. Claude Desktop (claude_desktop_config.json)
  const claudeDesktopCfg = getClaudeDesktopConfigPath(homeDir);
  if (fs.existsSync(path.dirname(claudeDesktopCfg))) {
    if (mergeMcpJson(claudeDesktopCfg, launchSpec)) {
      res.claudeDesktop.push(claudeDesktopCfg);
    }
  }

  // 4. Claude Code Skill (~/.claude/skills/tokenfat/SKILL.md)
  const claudeDir = path.join(homeDir, '.claude');
  if (fs.existsSync(claudeDir)) {
    const ccSkill = path.join(claudeDir, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(ccSkill), { recursive: true });
    fs.writeFileSync(ccSkill, skillMd, 'utf8');
    res.claudeCode.push(ccSkill);
  }

  // 5. Gemini CLI Skill (~/.gemini/skills/tokenfat/SKILL.md)
  const geminiDir = path.join(homeDir, '.gemini');
  if (fs.existsSync(geminiDir)) {
    const gmSkill = path.join(geminiDir, 'skills', 'tokenfat', 'SKILL.md');
    fs.mkdirSync(path.dirname(gmSkill), { recursive: true });
    fs.writeFileSync(gmSkill, skillMd, 'utf8');
    res.geminiCli.push(gmSkill);
  }

  return res;
}

function unlinkIfManaged(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    if (text.includes('installed by tokenfat')) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function uninstallCrossClientIntegrations(homeDir: string): ClientUninstallResult {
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
  if (fs.existsSync(hooksJsonPath)) {
    try {
      const json = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as Record<string, unknown>;
      if ('tokenfat-guard' in json) {
        delete json['tokenfat-guard'];
        fs.writeFileSync(hooksJsonPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
        removed.push(`${hooksJsonPath} (tokenfat-guard)`);
      }
    } catch {
      // ignore
    }
  }

  // MCP configs
  const agyMcp = path.join(agyCfg, 'mcp_config.json');
  if (removeFromMcpJson(agyMcp)) removed.push(`${agyMcp} (tokenfat MCP)`);

  const claudeDesktopCfg = getClaudeDesktopConfigPath(homeDir);
  if (removeFromMcpJson(claudeDesktopCfg)) removed.push(`${claudeDesktopCfg} (tokenfat MCP)`);

  const codexToml = path.join(codexDir, 'config.toml');
  if (removeCodexTomlMcp(codexToml)) removed.push(`${codexToml} (tokenfat MCP)`);

  const codexAgentsMd = path.join(codexDir, 'AGENTS.md');
  if (removeHygieneFromFile(codexAgentsMd)) removed.push(`${codexAgentsMd} (hygiene)`);

  return { removed };
}
