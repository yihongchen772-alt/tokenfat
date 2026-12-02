import { describe, expect, it } from 'vitest';
import {
  buildOpenCodeSession,
  parseClaudeSessionContent,
  parseCodexSessionContent,
  parseGeminiSessionContent,
  scanFileForSecrets,
} from '../src/index.js';

describe('Agent Log Parsers & Pitfall Guards', () => {
  it('Claude Code: deduplicates streaming message.id rows and splits 5m vs 1h cache writes', () => {
    const jsonl = [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-1',
        cwd: '/Users/dev/app',
        timestamp: '2026-12-01T10:00:00Z',
        message: { role: 'user', content: 'run tests' },
      }),
      // Intermediate streaming chunk with same msg id
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-1',
        cwd: '/Users/dev/app',
        timestamp: '2026-12-01T10:00:02Z',
        message: {
          id: 'msg_01',
          model: 'claude-opus-5-5',
          usage: {
            input_tokens: 10,
            output_tokens: 40,
            cache_creation_input_tokens: 20000,
            cache_read_input_tokens: 50000,
            cache_creation: { ephemeral_1h_input_tokens: 20000, ephemeral_5m_input_tokens: 0 },
          },
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm test' } }],
        },
      }),
      // Final streaming chunk with same msg id (higher output_tokens)
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-1',
        cwd: '/Users/dev/app',
        timestamp: '2026-12-01T10:00:04Z',
        message: {
          id: 'msg_01',
          model: 'claude-opus-5-5',
          usage: {
            input_tokens: 10,
            output_tokens: 420,
            cache_creation_input_tokens: 20000,
            cache_read_input_tokens: 50000,
            cache_creation: { ephemeral_1h_input_tokens: 20000, ephemeral_5m_input_tokens: 0 },
          },
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm test' } }],
        },
      }),
      // Tool result with array content
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-1',
        timestamp: '2026-12-01T10:00:05Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              content: [{ type: 'text', text: 'FAIL '.repeat(2000) }],
              is_error: true,
            },
          ],
        },
      }),
    ].join('\n');

    const sess = parseClaudeSessionContent(jsonl, 'fallback', '/fallback');
    expect(sess).not.toBeNull();
    expect(sess!.turns).toHaveLength(1); // deduplicated!
    expect(sess!.totalUsage.outputTokens).toBe(420);
    expect(sess!.totalUsage.cacheWrite1hTokens).toBe(20000);
    expect(sess!.totalUsage.cacheWrite5mTokens).toBe(0);
    expect(sess!.turns[0].toolCalls[0].isError).toBe(true);
    expect(sess!.turns[0].toolCalls[0].resultChars).toBe(10000);
  });

  it('Gemini CLI: parses both legacy JSON object and modern JSONL formats without double-counting cached tokens', () => {
    const legacyJson = JSON.stringify({
      sessionId: 'gem-legacy-1',
      projectPath: '/Users/dev/gemini-app',
      messages: [
        { type: 'user', timestamp: '2026-12-01T12:00:00Z', content: 'audit api routes' },
        {
          type: 'gemini',
          timestamp: '2026-12-01T12:00:05Z',
          model: 'gemini-2.5-pro',
          tokens: { input: 60000, cached: 45000, output: 1200, thoughts: 800, tool: 500 },
          toolCalls: [
            {
              id: 'gc1',
              name: 'read_file',
              args: { file_path: 'src/routes.ts' },
              result: 'export const routes = []'.repeat(400),
              status: 'success',
            },
          ],
        },
      ],
    });

    const sess1 = parseGeminiSessionContent(legacyJson, 'fb', '/fb');
    expect(sess1).not.toBeNull();
    expect(sess1!.agent).toBe('gemini');
    expect(sess1!.isEstimatedCost).toBe(true);
    expect(sess1!.totalUsage.inputTokens).toBe(15000); // 60000 - 45000 cached
    expect(sess1!.totalUsage.cacheReadTokens).toBe(45000);
    expect(sess1!.totalUsage.thinkingTokens).toBe(800);
    expect(sess1!.turns[0].toolCalls[0].filePath).toBe('src/routes.ts');

    const jsonl = [
      JSON.stringify({ type: 'user', timestamp: '2026-12-01T13:00:00Z', content: 'hello gemini' }),
      JSON.stringify({
        type: 'gemini',
        timestamp: '2026-12-01T13:00:03Z',
        model: 'gemini-3-flash',
        tokens: { input: 12000, cached: 8000, output: 300, thoughts: 100 },
      }),
    ].join('\n');

    const sess2 = parseGeminiSessionContent(jsonl, 'gem-jsonl', '/Users/dev/g2');
    expect(sess2).not.toBeNull();
    expect(sess2!.totalUsage.inputTokens).toBe(4000);
    expect(sess2!.totalUsage.cacheReadTokens).toBe(8000);
  });

  it('Codex CLI: computes deltas from cumulative total_token_usage without double-summing', () => {
    const jsonl = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-1', cwd: '/repo', model: 'gpt-5-codex' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-01T10:00:00Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 20000, cached_input_tokens: 10000, output_tokens: 500 } },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-01T10:01:00Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 35000, cached_input_tokens: 22000, output_tokens: 900 } },
        },
      }),
    ].join('\n');

    const sess = parseCodexSessionContent(jsonl, 'fb');
    expect(sess).not.toBeNull();
    expect(sess!.turns).toHaveLength(2);
    // Turn 1 delta: rawIn=20000, cached=10000 -> input=10000
    // Turn 2 delta: rawIn=15000, cached=12000 -> input=3000
    expect(sess!.totalUsage.inputTokens).toBe(13000);
    expect(sess!.totalUsage.cacheReadTokens).toBe(22000);
    expect(sess!.totalUsage.outputTokens).toBe(900);
  });

  it('OpenCode: subtracts cache.read from tokens.input to prevent double counting', () => {
    const parts = new Map<string, Array<Record<string, unknown>>>();
    parts.set('m1', [{ type: 'text', text: 'add tests' }]);
    parts.set('m2', []);
    const sess = buildOpenCodeSession(
      'oc-1',
      '/repo/edge',
      [
        { id: 'm1', role: 'user', createdAt: 1000, data: { role: 'user' } },
        {
          id: 'm2',
          role: 'assistant',
          createdAt: 2000,
          data: {
            role: 'assistant',
            modelID: 'claude-sonnet-4-5',
            tokens: { input: 50000, output: 1000, reasoning: 0, cache: { read: 42000, write: 3000 } },
          },
        },
      ],
      parts
    );
    expect(sess).not.toBeNull();
    expect(sess!.totalUsage.inputTokens).toBe(8000);
    expect(sess!.totalUsage.cacheReadTokens).toBe(42000);
  });

  it('Secret scanner catches and redacts plaintext API keys in settings.local.json', () => {
    const fake = '{"permissions":{"allow":["Bash(ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdef1234567890 curl)"]}}';
    const leaks = scanFileForSecrets('.claude/settings.local.json', fake);
    expect(leaks.length).toBe(1);
    expect(leaks[0].redactedPreview).not.toContain('1234567890abcdef');
    expect(leaks[0].redactedPreview).toContain('REDACTED');
  });
});
