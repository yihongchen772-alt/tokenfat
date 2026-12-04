export type AgentId = 'claude' | 'antigravity' | 'gemini' | 'codex' | 'opencode' | 'cursor';

export type Lang = 'en' | 'zh';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  thinkingTokens: number;
  toolTokens: number;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  mcpServer?: string;
  skillName?: string;
  filePath?: string;
  lineRange?: string;
  command?: string;
  resultChars: number;
  resultTokens: number;
  isError: boolean;
  preview?: string;
}

export interface NormalizedTurn {
  index: number;
  timestamp: number; // ms epoch
  model: string;
  userPrompt?: string;
  userPromptChars: number;
  invokedSkills?: string[];
  usage: TokenUsage;
  costUsd: number;
  isEstimatedCost: boolean; // e.g., Gemini OAuth free tier or Cursor Lite
  toolCalls: ToolCallRecord[];
  contextWindowUsed: number; // total input context for this turn
}

export interface NormalizedSession {
  id: string;
  agent: AgentId;
  mode: 'forensic' | 'lite';
  projectPath: string;
  projectName: string;
  startedAt: number;
  endedAt: number;
  model: string;
  turns: NormalizedTurn[];
  totalUsage: TokenUsage;
  totalCostUsd: number;
  isEstimatedCost: boolean;
  sourceFile?: string;
}

export interface StaticConfigItem {
  agent: AgentId;
  kind: 'rules' | 'memory' | 'skill' | 'mcp' | 'ignore' | 'settings';
  name: string;
  path: string;
  bytes: number;
  estimatedTokens: number;
  lines?: number;
  serverCount?: number;
  mcpServers?: string[];
}

export interface SecretLeakFinding {
  filePath: string;
  lineNumber: number;
  kind: string;
  redactedPreview: string;
}

export interface CursorDiskHealth {
  dbPath: string;
  sizeBytes: number;
  status: 'healthy' | 'bloated' | 'critical';
  estimatedSessions: number;
  rulesTokens: number;
  mcpCount: number;
}

export type McpMeasurementSource = 'disk-cache' | 'stdio-probe' | 'heuristic';

export interface ConfiguredMcpServer {
  agent: AgentId;
  name: string;
  sourcePath: string;
  estimatedSchemaTokens: number;
  configFormat?: 'json' | 'toml';
  configKeyPath?: string; // e.g. 'mcpServers', 'projects.<cwd>.mcpServers', 'mcp'
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  disabled?: boolean;
  rawEntry?: unknown;
  rawTomlBlock?: string;
  toolCount?: number;
  measurementSource?: McpMeasurementSource;
}

export interface StaticAuditSnapshot {
  items: StaticConfigItem[];
  configuredMcpServers: ConfiguredMcpServer[];
  configuredSkills: Array<{ agent: AgentId; name: string; sourcePath: string; estimatedTokens: number }>;
  secretLeaks: SecretLeakFinding[];
  cursorDisk?: CursorDiskHealth;
  totalStaticTokens: number;
}

export interface CacheMissIncident {
  agent: AgentId;
  sessionId: string;
  projectName: string;
  timestamp: number;
  gapMinutes: number;
  cacheWriteTokens: number;
  extraCostUsd: number;
  totalTurnCostUsd: number;
  userPromptSnippet: string;
  reason: 'ttl-expired' | 'prefix-busted';
}

export interface ExpensivePromptFinding {
  agent: AgentId;
  sessionId: string;
  projectName: string;
  timestamp: number;
  promptText: string;
  promptChars: number;
  turnCostUsd: number;
  extraCacheCostUsd: number;
  contextTokens: number;
}

export interface ToolCompoundIncident {
  agent: AgentId;
  sessionId: string;
  projectName: string;
  timestamp: number;
  toolName: string;
  target: string; // command or file path
  outputTokens: number;
  remainingTurns: number;
  compoundedTokens: number;
  wastedCostUsd: number;
}

export interface RepeatedReadIncident {
  agent: AgentId;
  sessionId: string;
  projectName: string;
  filePath: string;
  readCount: number;
  wastedTokens: number;
  wastedCostUsd: number;
}

export interface ThrashingIncident {
  agent: AgentId;
  sessionId: string;
  projectName: string;
  kind: 'retry-loop' | 'edit-thrash';
  target: string;
  occurrences: number;
  wastedTokens: number;
  wastedCostUsd: number;
}

export interface ElephantSessionFinding {
  agent: AgentId;
  sessionId: string;
  projectName: string;
  peakContextTokens: number;
  turnsAboveThreshold: number;
  wastedCostUsd: number;
}

export interface FatSessionSummary {
  agent: AgentId;
  sessionId: string;
  projectName: string;
  model: string;
  startedAt: number;
  turns: number;
  peakContextTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  wastedCostUsd: number;
  contextCurve: number[]; // sampled context tokens per turn for sparkline/drill-down
}

export interface ZombieAssetFinding {
  kind: 'mcp' | 'skill';
  agent: AgentId;
  name: string;
  sourcePath: string;
  estimatedTokensPerSession: number;
  callsInWindow: number;
  estimatedWastedCostUsd: number;
  toolCount?: number;
  measurementSource?: McpMeasurementSource;
  configFormat?: 'json' | 'toml';
  configKeyPath?: string;
}

export type FatGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface RoastPersona {
  id: 'lean-machine' | 'cache-killer' | 'log-hoarder' | 'zombie-collector' | 'loop-victim' | 'elephant-rider';
  badge: string;
  titleEn: string;
  titleZh: string;
  roastEn: string;
  roastZh: string;
}

export interface WasteCategoryBreakdown {
  id: 'tool-compound' | 'cache-miss' | 'repeated-reads' | 'thrashing' | 'elephant-sessions' | 'zombie-tax';
  labelEn: string;
  labelZh: string;
  wastedTokens: number;
  wastedCostUsd: number;
  shareOfWastePct: number;
  incidentCount: number;
}

export interface AgentSummary {
  agent: AgentId;
  label: string;
  mode: 'forensic' | 'lite';
  sessions: number;
  turns: number;
  totalTokens: number;
  totalCostUsd: number;
  wastedCostUsd: number;
  fatPct: number;
  isEstimatedCost: boolean;
  cacheHitRatePct: number;
}

export interface PrescriptionAction {
  id: string;
  priority: 1 | 2 | 3;
  titleEn: string;
  titleZh: string;
  detailEn: string;
  detailZh: string;
  estimatedMonthlySavingsUsd: number;
  autoApplicable: boolean;
  targetPath?: string;
  previewDiff?: string;
  commandHint?: string;
}

export interface DietPrescription {
  beforeMonthlyUsd: number;
  afterMonthlyUsd: number;
  estimatedMonthlySavingsUsd: number;
  estimatedSavingsPct: number;
  actions: PrescriptionAction[];
  recommendedRtkSavingsUsd: number;
  recommendedDenyPatterns: string[];
  recommendedIgnorePatterns: string[];
}

export interface AuditReport {
  generatedAt: string;
  windowDays: number;
  isDemo: boolean;
  projectFilter?: string;
  scannedAgents: AgentId[];
  agentSummaries: AgentSummary[];
  totalSessions: number;
  totalTurns: number;
  totalTokens: number;
  totalCostUsd: number;
  totalWastedTokens: number;
  totalWastedCostUsd: number;
  fatPct: number; // 0..100
  grade: FatGrade;
  cacheHitRatePct: number;
  persona: RoastPersona;
  categories: WasteCategoryBreakdown[];
  mostExpensivePrompt?: ExpensivePromptFinding;
  topToolBombs: ToolCompoundIncident[];
  topCacheMisses: CacheMissIncident[];
  topRepeatedReads: RepeatedReadIncident[];
  topThrashing: ThrashingIncident[];
  elephantSessions: ElephantSessionFinding[];
  topFattestSessions: FatSessionSummary[];
  zombieAssets: ZombieAssetFinding[];
  staticAudit: StaticAuditSnapshot;
  warnings?: string[];
  prescription: DietPrescription;
  dietProgress?: {
    previousFatPct: number;
    fatPctDelta: number;
    wasteUsdDelta: number;
    daysSincePrevious: number;
  };
  liveSavings?: {
    eventsCount: number;
    rawTokensSaved: number;
    compoundedTokensSaved: number;
    estimatedUsdSaved: number;
  };
  sessions: NormalizedSession[];
  scanDurationMs: number;
}

export interface ScanOptions {
  agents: AgentId[];
  days: number;
  projectPath?: string;
  cwd: string;
  homeDir: string;
  demo: boolean;
  lang: Lang;
  redactPrompts: boolean;
  /** Opt-in L2 lightweight stdio MCP protocol probe (default: false; L1 disk/cache always runs). */
  probeMcp?: boolean;
}
