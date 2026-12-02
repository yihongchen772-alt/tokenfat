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
      for (const skill of staticAudit.configuredSkills) {
        const key = `${skill.agent}:${skill.name.toLowerCase()}`;
        if (promptLower.includes(skill.name.toLowerCase())) {
          skillReferenceCounts.set(key, (skillReferenceCounts.get(key) ?? 0) + 1);
        }
      }

      for (const tc of turn.toolCalls) {
        if (tc.mcpServer) {
          const key = `${s.agent}:${tc.mcpServer.toLowerCase()}`;
          mcpCallCounts.set(key, (mcpCallCounts.get(key) ?? 0) + 1);
        }
        // Also detect skill loading via Skill tool or SKILL.md read
        const toolLower = `${tc.name} ${tc.filePath ?? ''}`.toLowerCase();
        for (const skill of staticAudit.configuredSkills) {
          const key = `${skill.agent}:${skill.name.toLowerCase()}`;
          if (toolLower.includes(skill.name.toLowerCase())) {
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
    const key = `${mcp.agent}:${mcp.name.toLowerCase()}`;
    const calls = mcpCallCounts.get(key) ?? 0;
    if (calls > 0) continue;

    const agentStats = sessionsByAgent.get(mcp.agent);
    // For Cursor Lite or agents with 0 sessions in window, estimate modest 15 sessions/month tax
    const effectiveSessions = agentStats ? agentStats.count : mcp.agent === 'cursor' ? 15 : 0;
    const effectiveTurns = agentStats ? agentStats.turns : mcp.agent === 'cursor' ? 120 : 0;
    if (effectiveSessions === 0) continue;

    const pricing = getModelPricing(
      agentStats?.dominantModel ??
        (mcp.agent === 'gemini'
          ? 'gemini-2.5-pro'
          : mcp.agent === 'codex'
            ? 'gpt-5-codex'
            : 'claude-sonnet-4-5')
    );

    // Conservative: 1 cache write per session + cache read on subsequent turns
    const writeTokens = mcp.estimatedSchemaTokens * effectiveSessions;
    const readTokens = mcp.estimatedSchemaTokens * Math.max(0, effectiveTurns - effectiveSessions);
    // Apply 0.5 factor on Claude Code since modern Claude Code may defer some tools via Tool Search
    const eagerFactor = mcp.agent === 'claude' ? 0.5 : 1.0;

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
    const key = `${skill.agent}:${skill.name.toLowerCase()}`;
    const refs = skillReferenceCounts.get(key) ?? 0;
    if (refs > 0) continue;

    const agentStats = sessionsByAgent.get(skill.agent);
    if (!agentStats || agentStats.count === 0) continue;

    // Only skill metadata (~120 tokens) is eagerly injected per session in modern skill systems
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
