/**
 * Fast deterministic token estimator (zero dependencies, zero network).
 * Handles both English/code (~3.7 chars/token) and CJK (~1.4 chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  return Math.max(1, Math.round(otherCount / 3.7 + cjkCount / 1.4));
}

export function estimateTokensFromBytes(bytes: number): number {
  if (bytes <= 0) return 0;
  return Math.max(1, Math.round(bytes / 3.8));
}

/**
 * Typical MCP server schema footprint when loaded eagerly into system context.
 * Real-world servers (Playwright, GitHub, Postgres, Notion) average ~1,800 - 4,500 tokens.
 */
export function estimateMcpSchemaTokens(serverName: string): number {
  const lower = serverName.toLowerCase();
  if (/github|gitlab|jira|linear|atlassian|notion|slack|salesforce/.test(lower)) return 4200;
  if (/playwright|puppeteer|browser|chrome|devtools/.test(lower)) return 3600;
  if (/postgres|mysql|sqlite|supabase|firebase|aws|gcp|k8s|docker/.test(lower)) return 2800;
  return 1800;
}
