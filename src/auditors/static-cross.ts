import type {
  AgentId,
  NormalizedSession,
  StaticAuditSnapshot,
  ZombieAssetFinding,
} from '../types.js';
import { getModelPricing } from '../pricing.js';

export interface StaticCrossAuditResult {
  zombieAssets: ZombieAssetFinding[];
  totalWastedTokens: number;
  totalWastedCostUsd: number;
}

const TOKENFAT_SELF_ASSETS = new Set(['tokenfat', 'handoff']);

/**
 * Cross-audits static MCP servers & Skills against actual historical tool calls & prompts.
 * Exposes "Zombie MCPs" and "Zombie Skills" configured in dotfiles/repos that were called
 * ZERO times in the scan window while silently charging an eager startup schema tax.
 */
export function auditStaticCrossReference(
  sessions: NormalizedSession[],
  staticAudit: StaticAuditSnapshot
): StaticCrossAuditResult {
  const mcpCallCounts = new Map<string, number>();
  const skillReferenceCounts = new Map<string, number>();
  const sessionsByAgent = new Map<AgentId, { count: number; turns: number; dominantModel: string }>();

  for (const s of sessions) {
    if (s.mode !== 'forensic') continue;
    const entry = sessionsByAgent.get(s.agent) ?? {
      count: 0,
      turns: 0,
      dominantModel: s.model,
    };
    entry.count += 1;
    entry.turns += s.turns.length;
    entry.dominantModel = s.model || entry.dominantModel;
    sessionsByAgent.set(s.agent, entry);

    for (const turn of s.turns) {
      const promptLower = (turn.userPrompt ?? '').toLowerCase();
      const invokedSet = new Set((turn.invokedSkills ?? []).map((x) => x.toLowerCase()));

      for (const skill of staticAudit.configuredSkills) {
        const sLower = skill.name.toLowerCase();
        const key = `${skill.agent}:${sLower}`;
        if (invokedSet.has(sLower) || promptLower.includes(sLower)) {
          skillReferenceCounts.set(key, (skillReferenceCounts.get(key) ?? 0) + 1);
        }
      }

      for (const tc of turn.toolCalls) {
        if (tc.mcpServer) {
          const key = `${s.agent}:${tc.mcpServer.toLowerCase()}`;
          mcpCallCounts.set(key, (mcpCallCounts.get(key) ?? 0) + 1);
        }
        // Detect skill loading via Skill tool (`skillName`), slash command, or SKILL.md read
        const skillLower = (tc.skillName ?? '').toLowerCase();
        const toolLower = `${tc.name} ${tc.filePath ?? ''}`.toLowerCase();
        for (const skill of staticAudit.configuredSkills) {
          const sLower = skill.name.toLowerCase();
          const key = `${skill.agent}:${sLower}`;
          if (
            (skillLower && (skillLower === sLower || skillLower.endsWith(`:${sLower}`))) ||
            toolLower.includes(sLower)
          ) {
            skillReferenceCounts.set(key, (skillReferenceCounts.get(key) ?? 0) + 1);
          }
        }
      }
    }
  }

  const zombieAssets: ZombieAssetFinding[] = [];
  let totalWastedTokens = 0;
  let totalWastedCostUsd = 0;

  for (const mcp of staticAudit.configuredMcpServers) {
    const lowerName = mcp.name.toLowerCase();
    // Never accuse tokenfat's own MCP server right after installation
    if (TOKENFAT_SELF_ASSETS.has(lowerName)) continue;

    const key = `${mcp.agent}:${lowerName}`;
    const calls = mcpCallCounts.get(key) ?? 0;
    if (calls > 0) continue;

    // Honest audit: ONLY flag Zombie MCPs for agents where we actually observed forensic sessions!
    // (Never fabricate 0-call accusations for Cursor Lite which has zero parsed logs.)
    const agentStats = sessionsByAgent.get(mcp.agent);
    if (!agentStats || agentStats.count === 0) continue;

    const pricing = getModelPricing(
      agentStats.dominantModel ||
        (mcp.agent === 'gemini' || mcp.agent === 'antigravity'
          ? 'gemini-2.5-pro'
          : mcp.agent === 'codex'
            ? 'gpt-5-codex'
            : 'claude-sonnet-4-5')
    );

    const writeTokens = mcp.estimatedSchemaTokens * agentStats.count;
    const readTokens = mcp.estimatedSchemaTokens * Math.max(0, agentStats.turns - agentStats.count);
    // Apply 0.5 factor on Claude Code / Antigravity since modern clients defer many tool schemas
    const eagerFactor = mcp.agent === 'claude' || mcp.agent === 'antigravity' ? 0.5 : 1.0;

    const wastedTokens = Math.round((writeTokens + readTokens) * eagerFactor);
    const wastedCostUsd =
      ((writeTokens * eagerFactor) / 1_000_000) * pricing.cacheWrite5mPerM +
      ((readTokens * eagerFactor) / 1_000_000) * pricing.cacheReadPerM;

    zombieAssets.push({
      kind: 'mcp',
      agent: mcp.agent,
      name: mcp.name,
      sourcePath: mcp.sourcePath,
      estimatedTokensPerSession: mcp.estimatedSchemaTokens,
      callsInWindow: 0,
      estimatedWastedCostUsd: wastedCostUsd,
    });
    totalWastedTokens += wastedTokens;
    totalWastedCostUsd += wastedCostUsd;
  }

  for (const skill of staticAudit.configuredSkills) {
    const lowerName = skill.name.toLowerCase();
    // Never flag or self-archive tokenfat's own installed helper skills!
    if (TOKENFAT_SELF_ASSETS.has(lowerName)) continue;

    const key = `${skill.agent}:${lowerName}`;
    const refs = skillReferenceCounts.get(key) ?? 0;
    if (refs > 0) continue;

    const agentStats = sessionsByAgent.get(skill.agent);
    if (!agentStats || agentStats.count === 0) continue;

    // Only skill metadata (~120-160 tokens) is eagerly injected per turn in modern progressive skill loaders
    const metadataTokens = Math.min(skill.estimatedTokens, 160);
    const pricing = getModelPricing(agentStats.dominantModel);
    const wastedTokens = metadataTokens * agentStats.turns;
    const wastedCostUsd = (wastedTokens / 1_000_000) * pricing.cacheReadPerM;

    zombieAssets.push({
      kind: 'skill',
      agent: skill.agent,
      name: skill.name,
      sourcePath: skill.sourcePath,
      estimatedTokensPerSession: metadataTokens,
      callsInWindow: 0,
      estimatedWastedCostUsd: wastedCostUsd,
    });
    totalWastedTokens += wastedTokens;
    totalWastedCostUsd += wastedCostUsd;
  }

  zombieAssets.sort((a, b) => b.estimatedWastedCostUsd - a.estimatedWastedCostUsd);

  return {
    zombieAssets,
    totalWastedTokens,
    totalWastedCostUsd,
  };
}
