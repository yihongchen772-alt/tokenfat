/**
 * Zero-dependency secret redaction shared by anchors/handoffs and on-disk spill logs.
 */
export function redactInlineSecrets(raw: string): string {
  return raw
    .replace(/\b(sk-(?:ant-|proj-)?[a-zA-Z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{12,})\b/g, '***REDACTED***')
    .replace(/\b(AIza[0-9A-Za-z\-_]{20,})\b/g, '***REDACTED***')
    .replace(/\b(gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/g, '***REDACTED***')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, '***REDACTED***')
    .replace(/\b(xox[baprs]-[a-zA-Z0-9-]{12,})\b/g, '***REDACTED***')
    .replace(/\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g, '***REDACTED***')
    .replace(/\bBearer\s+[a-zA-Z0-9._\-]{16,}\b/gi, 'Bearer ***REDACTED***')
    .replace(
      /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/)([^/\s:@'"]*):([^@\s'"]+)@/gi,
      '$1***REDACTED***@'
    )
    .replace(
      /\b((?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|DATABASE_URL|STRIPE_SECRET(?:_KEY)?|SUPABASE_SERVICE_ROLE_KEY|AWS_SECRET_ACCESS_KEY)\s*[:=]\s*['"]?)[^\s'",}]+/gi,
      '$1***REDACTED***'
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '***REDACTED PRIVATE KEY***')
    .replace(/\b(npm_[a-zA-Z0-9]{30,}|glpat-[a-zA-Z0-9_-]{20,}|hf_[a-zA-Z0-9]{30,}|vcp_[a-zA-Z0-9]{20,})\b/g, '***REDACTED***')
    .replace(
      /\b((?:[A-Z0-9_]*_)?(?:PASSWORD|PASSWD)\s*[:=]\s*['"]?|(?:[A-Z0-9_]*_)?PASS\s*=\s*['"]?)[^\s'",}]{4,}/gi,
      '$1***REDACTED***'
    )
    .replace(
      /\b((?:[A-Z0-9_]*_)?(?:API_KEY|SECRET_KEY|SECRET_ACCESS_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET)\s*[:=]\s*['"]?)[^\s'",}]{6,}/gi,
      '$1***REDACTED***'
    )
    .replace(
      /\b((?:[A-Z0-9_]*_)?TOKEN\s*[:=]\s*['"]?)[^\s'",}]{8,}/gi,
      '$1***REDACTED***'
    );
}
