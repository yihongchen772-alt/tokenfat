/**
 * Antigravity sometimes stores tool args as a JSON-encoded string (`"export PATH=\"...\"\nnode ..."`),
 * and long ones are cut with a trailing `\n<truncated N bytes>` marker, which breaks a plain
 * JSON.parse. This decodes both shapes and leaves real shell commands that merely start with a
 * quote (`"$HOME/bin/tool" status`) untouched.
 */
const TRUNCATION_MARKER_RE = /\r?\n?<truncated \d+ bytes>\s*$/;

export function unwrapPossiblyJsonString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length < 2 || !trimmed.startsWith('"')) return trimmed;

  if (trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim() || undefined;
    } catch {
      // fall through: may be a truncated encoding or a real quoted command
    }
  }

  const marker = TRUNCATION_MARKER_RE.exec(trimmed);
  if (marker) {
    // Drop the marker, then any half-cut escape sequence left at the cut point.
    let body = trimmed.slice(1, marker.index);
    body = body.replace(/\\u[0-9a-fA-F]{0,3}$/, '');
    if (/(?:^|[^\\])(?:\\\\)*\\$/.test(body)) body = body.slice(0, -1);
    try {
      const parsed = JSON.parse(`"${body}"`);
      if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
    } catch {
      // not a JSON string body after all
    }
  }
  return trimmed;
}
