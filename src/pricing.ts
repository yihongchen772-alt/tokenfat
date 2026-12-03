import type { TokenUsage } from './types.js';

export interface ModelPricing {
  /** USD per 1M base input tokens */
  inputPerM: number;
  /** USD per 1M output tokens (including thinking tokens) */
  outputPerM: number;
  /** USD per 1M cache read tokens */
  cacheReadPerM: number;
  /** USD per 1M 5-minute ephemeral cache write tokens */
  cacheWrite5mPerM: number;
  /** USD per 1M 1-hour ephemeral cache write tokens */
  cacheWrite1hPerM: number;
  /** Context window size for Context Rot alerts */
  contextWindow: number;
}

const PRICING_TABLE: Array<{ match: RegExp; pricing: ModelPricing }> = [
  // Anthropic Claude Opus 4.5 / 4.6 / 4.7 / 5.x (modern $5/$25 tier — match hyphen OR dot BEFORE legacy Opus 4.0/4.1!)
  {
    match: /claude-opus-(?:4[-.](?:[5-9]|\d{2})|[5-9])/i,
    pricing: {
      inputPerM: 5.0,
      outputPerM: 25.0,
      cacheReadPerM: 0.5,
      cacheWrite5mPerM: 6.25,
      cacheWrite1hPerM: 10.0,
      contextWindow: 1_000_000,
    },
  },
  // Legacy Anthropic Claude Opus 3 / 4.0 / 4.1 ($15/$75 tier)
  {
    match: /claude-opus-4(?:[-.][01])?(?!\d)|claude-3-opus/i,
    pricing: {
      inputPerM: 15.0,
      outputPerM: 75.0,
      cacheReadPerM: 1.5,
      cacheWrite5mPerM: 18.75,
      cacheWrite1hPerM: 30.0,
      contextWindow: 200_000,
    },
  },
  {
    match: /claude-opus/i,
    pricing: {
      inputPerM: 5.0,
      outputPerM: 25.0,
      cacheReadPerM: 0.5,
      cacheWrite5mPerM: 6.25,
      cacheWrite1hPerM: 10.0,
      contextWindow: 1_000_000,
    },
  },
  // Anthropic Claude Sonnet (3.5 / 3.7 / 4.x / 5.x)
  {
    match: /claude-sonnet|claude-3-7-sonnet|claude-3-5-sonnet/i,
    pricing: {
      inputPerM: 3.0,
      outputPerM: 15.0,
      cacheReadPerM: 0.3,
      cacheWrite5mPerM: 3.75,
      cacheWrite1hPerM: 6.0,
      contextWindow: 200_000,
    },
  },
  // Anthropic Claude Haiku
  {
    match: /claude-haiku-4|claude-4.*haiku/i,
    pricing: {
      inputPerM: 1.0,
      outputPerM: 5.0,
      cacheReadPerM: 0.1,
      cacheWrite5mPerM: 1.25,
      cacheWrite1hPerM: 2.0,
      contextWindow: 200_000,
    },
  },
  {
    match: /claude-.*haiku/i,
    pricing: {
      inputPerM: 0.8,
      outputPerM: 4.0,
      cacheReadPerM: 0.08,
      cacheWrite5mPerM: 1.0,
      cacheWrite1hPerM: 1.6,
      contextWindow: 200_000,
    },
  },

  // Google Gemini 4 / 3 / 2.5 Pro (90% implicit cache discount on 2.5+)
  {
    match: /gemini-4|gemini-3.*pro|gemini-2\.5-pro|gemini-pro/i,
    pricing: {
      inputPerM: 1.25,
      outputPerM: 10.0,
      cacheReadPerM: 0.125,
      cacheWrite5mPerM: 1.25,
      cacheWrite1hPerM: 1.25,
      contextWindow: 1_000_000,
    },
  },
  // Google Gemini Flash-Lite
  {
    match: /gemini.*flash-lite/i,
    pricing: {
      inputPerM: 0.1,
      outputPerM: 0.4,
      cacheReadPerM: 0.01,
      cacheWrite5mPerM: 0.1,
      cacheWrite1hPerM: 0.1,
      contextWindow: 1_000_000,
    },
  },
  // Google Gemini 3 / 2.5 / 2.0 Flash
  {
    match: /gemini.*flash/i,
    pricing: {
      inputPerM: 0.3,
      outputPerM: 2.5,
      cacheReadPerM: 0.03,
      cacheWrite5mPerM: 0.3,
      cacheWrite1hPerM: 0.3,
      contextWindow: 1_000_000,
    },
  },
  // Generic Gemini fallback
  {
    match: /gemini/i,
    pricing: {
      inputPerM: 1.25,
      outputPerM: 10.0,
      cacheReadPerM: 0.125,
      cacheWrite5mPerM: 1.25,
      cacheWrite1hPerM: 1.25,
      contextWindow: 1_000_000,
    },
  },

  // OpenAI GPT-5/6 mini / o4-mini / o3-mini
  {
    match: /gpt-[56].*mini|o4-mini|o3-mini/i,
    pricing: {
      inputPerM: 0.25,
      outputPerM: 2.0,
      cacheReadPerM: 0.025,
      cacheWrite5mPerM: 0.25,
      cacheWrite1hPerM: 0.25,
      contextWindow: 200_000,
    },
  },
  // OpenAI o3
  {
    match: /\bo3(?!-mini)\b/i,
    pricing: {
      inputPerM: 2.0,
      outputPerM: 8.0,
      cacheReadPerM: 0.5,
      cacheWrite5mPerM: 2.0,
      cacheWrite1hPerM: 2.0,
      contextWindow: 200_000,
    },
  },
  // OpenAI GPT-5 / GPT-6 / Codex (90% cache read discount)
  {
    match: /gpt-6|gpt-5|codex/i,
    pricing: {
      inputPerM: 1.25,
      outputPerM: 10.0,
      cacheReadPerM: 0.125,
      cacheWrite5mPerM: 1.25,
      cacheWrite1hPerM: 1.25,
      contextWindow: 272_000,
    },
  },
  {
    match: /gpt-4\.1|gpt-4o/i,
    pricing: {
      inputPerM: 2.0,
      outputPerM: 8.0,
      cacheReadPerM: 0.5,
      cacheWrite5mPerM: 2.0,
      cacheWrite1hPerM: 2.0,
      contextWindow: 128_000,
    },
  },

  // DeepSeek / Qwen / OpenCode common models
  {
    match: /deepseek/i,
    pricing: {
      inputPerM: 0.27,
      outputPerM: 1.1,
      cacheReadPerM: 0.07,
      cacheWrite5mPerM: 0.27,
      cacheWrite1hPerM: 0.27,
      contextWindow: 128_000,
    },
  },
];

const DEFAULT_PRICING: ModelPricing = {
  inputPerM: 3.0,
  outputPerM: 15.0,
  cacheReadPerM: 0.3,
  cacheWrite5mPerM: 3.75,
  cacheWrite1hPerM: 6.0,
  contextWindow: 200_000,
};

export function getModelPricing(model: string): ModelPricing {
  if (!model) return DEFAULT_PRICING;
  for (const entry of PRICING_TABLE) {
    if (entry.match.test(model)) {
      return entry.pricing;
    }
  }
  return DEFAULT_PRICING;
}

export function calculateUsageCost(usage: TokenUsage, model: string): number {
  const p = getModelPricing(model);
  const inputCost = (usage.inputTokens / 1_000_000) * p.inputPerM;
  const outputCost = ((usage.outputTokens + usage.thinkingTokens) / 1_000_000) * p.outputPerM;
  const cacheReadCost = (usage.cacheReadTokens / 1_000_000) * p.cacheReadPerM;
  const cacheWrite5mCost = (usage.cacheWrite5mTokens / 1_000_000) * p.cacheWrite5mPerM;
  const cacheWrite1hCost = (usage.cacheWrite1hTokens / 1_000_000) * p.cacheWrite1hPerM;
  return inputCost + outputCost + cacheReadCost + cacheWrite5mCost + cacheWrite1hCost;
}

export function sumTokens(usage: TokenUsage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheReadTokens +
    usage.cacheWrite5mTokens +
    usage.cacheWrite1hTokens +
    usage.thinkingTokens +
    usage.toolTokens
  );
}

export function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    thinkingTokens: 0,
    toolTokens: 0,
  };
}

export function addUsage(target: TokenUsage, delta: TokenUsage): void {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens += delta.cacheReadTokens;
  target.cacheWrite5mTokens += delta.cacheWrite5mTokens;
  target.cacheWrite1hTokens += delta.cacheWrite1hTokens;
  target.thinkingTokens += delta.thinkingTokens;
  target.toolTokens += delta.toolTokens;
}
