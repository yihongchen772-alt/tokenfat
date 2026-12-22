/**
 * Claude Code Bash permission-rule matching used to make `--shell-diet` safe by default.
 *
 * The hook only rewrites a command (into the trim-exec wrapper) when the user's own rules
 * already allow the ORIGINAL command, and then answers `permissionDecision: "allow"` for it.
 * Anything not allow-listed, or hit by a deny/ask rule, is left untouched so the normal
 * permission prompt (or auto-mode review) still sees the real, readable command.
 *
 * Every function here is self-contained (no imports, no outer references besides each other)
 * because the hook script embeds them via `Function.prototype.toString()`.
 */

export interface BashPermissionRules {
  allow: string[];
  deny: string[];
  ask: string[];
}

/** Returns the inner pattern of a `Bash(...)` rule, '*' for a bare `Bash`, or null for other tools. */
export function bashRulePattern(rule: string): string | null {
  const r = String(rule || '').trim();
  if (r === 'Bash' || r === 'Bash()' || r === 'Bash(*)') return '*';
  const m = /^Bash\(([\s\S]*)\)$/.exec(r);
  return m ? m[1].trim() : null;
}

/** Matches one command against one Bash rule pattern (`npm test`, `npm run test:*`, `git status *`). */
export function bashPatternMatches(pattern: string, command: string): boolean {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  if (pattern === '*') return true;
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2).trim();
    return cmd === prefix || cmd.startsWith(prefix + ' ') || (prefix.endsWith(' ') && cmd.startsWith(prefix));
  }
  if (!pattern.includes('*')) return cmd === pattern;
  const re = new RegExp(
    '^' +
      pattern
        .split('*')
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[\\s\\S]*') +
      '$'
  );
  return re.test(cmd);
}

/**
 * True only when every `&&` / newline segment of the command is allowed (a leading `cd <dir>`,
 * `PATH=... cd <dir>`, or `export VAR=...` without command substitution counts as allowed) and
 * no segment hits a deny or ask rule.
 */
export function isBashCommandAllowedByRules(command: string, rules: BashPermissionRules): boolean {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  const patterns = (list: string[]) =>
    (Array.isArray(list) ? list : []).map(bashRulePattern).filter((p): p is string => p !== null);
  const allow = patterns(rules.allow);
  const blockers = [...patterns(rules.deny), ...patterns(rules.ask)];
  if (allow.length === 0) return false;

  const hits = (list: string[], c: string) => list.some((p) => bashPatternMatches(p, c));
  if (hits(blockers, cmd)) return false;
  if (hits(allow, cmd)) return true;

  const balanced = (part: string): boolean => {
    let quote = '';
    for (let i = 0; i < part.length; i++) {
      const ch = part[i];
      if (quote) {
        if (ch === '\\' && quote === '"') i++;
        else if (ch === quote) quote = '';
      } else if (ch === '\\') i++;
      else if (ch === '"' || ch === "'") quote = ch;
    }
    return quote === '';
  };
  const inlineEnvRe = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"']*)\s+)+/;
  const safeExportRe = /^export\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s&|;<>`]+)(?:\s+|$))+$/;

  const parts = cmd.split(/[ \t]*(?:&&|\n)\s*/).map((s) => s.trim());
  if (parts.length < 2) return false;
  return parts.every((part, i) => {
    if (!part || !balanced(part) || hits(blockers, part)) return false;
    if (hits(allow, part)) return true;
    const isLeading = i < parts.length - 1;
    if (!isLeading) return false;
    if (/[`]|\$\(/.test(part)) return false;
    const withoutEnv = part.replace(inlineEnvRe, '');
    if (/^cd\s+(?:"[^"]+"|'[^']+'|\S+)$/.test(withoutEnv)) return true;
    return safeExportRe.test(part);
  });
}

/** Reads allow/deny/ask from user + project Claude Code settings (fail-open to "no rules"). */
export function readClaudeBashRules(
  homeDir: string,
  cwd: string,
  readText: (file: string) => string
): BashPermissionRules {
  const out: BashPermissionRules = { allow: [], deny: [], ask: [] };
  const files = [`${homeDir}/.claude/settings.json`, `${homeDir}/.claude/settings.local.json`];
  if (cwd) files.push(`${cwd}/.claude/settings.json`, `${cwd}/.claude/settings.local.json`);
  for (const f of files) {
    try {
      const perms = JSON.parse(readText(f))?.permissions ?? {};
      for (const key of ['allow', 'deny', 'ask'] as const) {
        if (Array.isArray(perms[key])) {
          out[key].push(...perms[key].filter((x: unknown): x is string => typeof x === 'string'));
        }
      }
    } catch {
      // missing or unparsable settings file
    }
  }
  return out;
}

/** Source for embedding all matchers into a generated hook script. */
export function buildPermissionMatchInlineCode(): string {
  return [bashRulePattern, bashPatternMatches, isBashCommandAllowedByRules, readClaudeBashRules]
    .map((fn) => fn.toString())
    .join('\n\n');
}
