/**
 * Shared read-only JSONC parsing, JSON MCP entry normalization,
 * and Codex TOML `[mcp_servers.<name>]` parsing + lossless block stripping/restoration.
 */

export interface ParsedJsonMcpEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  disabled: boolean;
  rawEntry: unknown;
}

export interface ParsedCodexTomlMcpServer {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  disabled: boolean;
  rawTomlBlock: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Strips `//` and `/* ... *\/` comments and trailing commas outside string literals.
 * STRICTLY FOR READ-ONLY CONFIG DISCOVERY! All config writes MUST use `safeReadJsonObject`.
 */
export function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      if (i < raw.length) i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // Remove trailing commas before `}` or `]` outside strings
  let cleaned = '';
  inString = false;
  escape = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

/**
 * Read-only JSON/JSONC parser for static discovery. Never used for mutating files.
 */
export function parseJsonObjectLenient(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    try {
      const parsed = JSON.parse(stripJsonComments(trimmed));
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

function normalizeStringRecord(v: unknown): Record<string, string> | undefined {
  if (!isPlainObject(v)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'string') {
      out[k] = val;
      count++;
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      out[k] = String(val);
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Normalizes an MCP server config entry from Claude/Antigravity/Gemini/Cursor/OpenCode JSON configs.
 */
export function parseJsonMcpServerEntry(entry: unknown): ParsedJsonMcpEntry {
  if (!isPlainObject(entry)) {
    return { disabled: false, rawEntry: entry };
  }

  const disabled = entry.disabled === true || entry.enabled === false;
  let command: string | undefined;
  let args: string[] | undefined;

  if (typeof entry.command === 'string' && entry.command.trim()) {
    command = entry.command.trim();
  } else if (Array.isArray(entry.command) && entry.command.length > 0) {
    // OpenCode native local MCP format: command: ["npx", "-y", "pkg"]
    const parts = entry.command.filter((x): x is string => typeof x === 'string');
    if (parts.length > 0 && parts[0].trim()) {
      command = parts[0].trim();
      if (parts.length > 1) {
        args = parts.slice(1);
      }
    }
  }

  if (Array.isArray(entry.args)) {
    const parsedArgs = entry.args.filter((x): x is string => typeof x === 'string');
    args = args ? [...args, ...parsedArgs] : parsedArgs;
  }

  const env = normalizeStringRecord(entry.env ?? entry.environment);

  const rawUrl = entry.url ?? entry.serverUrl ?? entry.httpUrl;
  const url = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : undefined;

  return {
    command,
    args,
    env,
    url,
    disabled,
    rawEntry: entry,
  };
}

// ---------------------------------------------------------------------------
// Codex TOML `[mcp_servers.<name>]` helpers
// ---------------------------------------------------------------------------

function stripTomlInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function deltaBracketDepth(code: string): number {
  let inDouble = false;
  let inSingle = false;
  let escape = false;
  let delta = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (inDouble) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '[') delta++;
      else if (ch === ']') delta--;
    }
  }
  return delta;
}

function splitTomlDottedPath(inner: string): string[] | null {
  const parts: string[] = [];
  let i = 0;
  const len = inner.length;

  while (i < len) {
    while (i < len && /\s/.test(inner[i])) i++;
    if (i >= len) break;

    if (inner[i] === '"') {
      let val = '';
      i++;
      let closed = false;
      while (i < len) {
        const ch = inner[i];
        if (ch === '\\' && i + 1 < len) {
          const next = inner[i + 1];
          val += next === 'n' ? '\n' : next === 't' ? '\t' : next;
          i += 2;
        } else if (ch === '"') {
          i++;
          closed = true;
          break;
        } else {
          val += ch;
          i++;
        }
      }
      if (!closed) return null;
      parts.push(val);
    } else if (inner[i] === "'") {
      let val = '';
      i++;
      let closed = false;
      while (i < len) {
        if (inner[i] === "'") {
          i++;
          closed = true;
          break;
        }
        val += inner[i++];
      }
      if (!closed) return null;
      parts.push(val);
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(inner[i])) i++;
      if (i === start) return null;
      parts.push(inner.slice(start, i));
    }

    while (i < len && /\s/.test(inner[i])) i++;
    if (i < len) {
      if (inner[i] === '.') {
        i++;
      } else {
        return null;
      }
    }
  }

  return parts.length > 0 ? parts : null;
}

interface ParsedTableHeader {
  isArrayTable: boolean;
  segments: string[];
  mcpServerName?: string;
  mcpSubTable?: string;
}

function parseTomlTableHeader(line: string): ParsedTableHeader | null {
  const trimmed = stripTomlInlineComment(line).trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;

  const isArrayTable = trimmed.startsWith('[[') && trimmed.endsWith(']]');
  const inner = isArrayTable ? trimmed.slice(2, -2).trim() : trimmed.slice(1, -1).trim();
  if (!inner) return null;

  const segments = splitTomlDottedPath(inner);
  if (!segments) return null;

  if (!isArrayTable && segments[0] === 'mcp_servers' && segments.length >= 2) {
    return {
      isArrayTable: false,
      segments,
      mcpServerName: segments[1],
      mcpSubTable: segments.length > 2 ? segments.slice(2).join('.') : undefined,
    };
  }

  return { isArrayTable, segments };
}

function parseTomlStringValue(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return undefined;
}

function parseTomlStringArray(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    if (inner[i] === '"') {
      let buf = '"';
      i++;
      while (i < inner.length) {
        const ch = inner[i];
        buf += ch;
        if (ch === '\\' && i + 1 < inner.length) {
          buf += inner[i + 1];
          i += 2;
        } else if (ch === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      const parsed = parseTomlStringValue(buf);
      if (parsed !== undefined) items.push(parsed);
    } else if (inner[i] === "'") {
      let buf = "'";
      i++;
      while (i < inner.length) {
        const ch = inner[i++];
        buf += ch;
        if (ch === "'") break;
      }
      const parsed = parseTomlStringValue(buf);
      if (parsed !== undefined) items.push(parsed);
    } else {
      // Skip non-string token until comma
      while (i < inner.length && inner[i] !== ',') i++;
    }
  }
  return items;
}

function parseTomlInlineEnv(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  const inner = trimmed.slice(1, -1);
  const env: Record<string, string> = {};
  let count = 0;
  const pairRegex = /(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g;
  let m: RegExpExecArray | null;
  while ((m = pairRegex.exec(inner)) !== null) {
    const k = m[1] || m[2] || m[3];
    const v = parseTomlStringValue(m[4]);
    if (k && v !== undefined) {
      env[k] = v;
      count++;
    }
  }
  return count > 0 ? env : undefined;
}

function parseTomlKeyVal(code: string): { key: string; value: string } | null {
  let inDouble = false;
  let inSingle = false;
  let escape = false;
  let eqIdx = -1;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (inDouble) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '=') {
        eqIdx = i;
        break;
      }
    }
  }
  if (eqIdx === -1) return null;
  const rawKey = code.slice(0, eqIdx).trim();
  const value = code.slice(eqIdx + 1).trim();
  if (!rawKey) return null;
  const unquoted = parseTomlStringValue(rawKey) ?? rawKey;
  return { key: unquoted, value };
}

/**
 * Parses all `[mcp_servers.<name>]` (and nested `[mcp_servers.<name>.*]`) tables from Codex `config.toml`.
 * Captures `command`, `args`, `url`, `env`, `disabled` (`enabled = false` / `disabled = true`), and exact `rawTomlBlock`.
 */
export function parseCodexTomlMcpServers(toml: string): ParsedCodexTomlMcpServer[] {
  const lines = toml.split(/\r?\n/);
  interface ServerAccum {
    name: string;
    hasMainTable: boolean;
    command?: string;
    args?: string[];
    env: Record<string, string>;
    url?: string;
    disabled: boolean;
    rawLines: string[];
  }

  const order: string[] = [];
  const byName = new Map<string, ServerAccum>();

  let currentName: string | undefined;
  let currentSubTable: string | undefined;
  let pendingGap: string[] = [];
  let pendingArrayKey: string | null = null;
  let pendingArrayBuf = '';
  let arrayDepth = 0;

  function ensureServer(name: string): ServerAccum {
    let acc = byName.get(name);
    if (!acc) {
      acc = { name, hasMainTable: false, env: {}, disabled: false, rawLines: [] };
      byName.set(name, acc);
      order.push(name);
    }
    return acc;
  }

  function applyAssignment(acc: ServerAccum, subTable: string | undefined, key: string, value: string): void {
    if (!subTable) {
      if (key === 'command') {
        const s = parseTomlStringValue(value);
        if (s) acc.command = s;
      } else if (key === 'args') {
        const arr = parseTomlStringArray(value);
        if (arr) acc.args = arr;
      } else if (key === 'url' || key === 'http_url' || key === 'server_url') {
        const s = parseTomlStringValue(value);
        if (s) acc.url = s;
      } else if (key === 'enabled') {
        if (value.trim() === 'false') acc.disabled = true;
        else if (value.trim() === 'true') acc.disabled = false;
      } else if (key === 'disabled') {
        if (value.trim() === 'true') acc.disabled = true;
        else if (value.trim() === 'false') acc.disabled = false;
      } else if (key === 'env') {
        const inline = parseTomlInlineEnv(value);
        if (inline) Object.assign(acc.env, inline);
      }
    } else if (subTable === 'env') {
      const s = parseTomlStringValue(value);
      if (s !== undefined) {
        acc.env[key] = s;
      }
    }
  }

  for (const line of lines) {
    const code = stripTomlInlineComment(line);
    const trimmed = code.trim();

    // Continue multiline array if active
    if (arrayDepth > 0) {
      if (currentName) {
        const acc = ensureServer(currentName);
        if (pendingGap.length > 0) {
          acc.rawLines.push(...pendingGap);
          pendingGap = [];
        }
        acc.rawLines.push(line);
        if (pendingArrayKey) {
          pendingArrayBuf += ' ' + trimmed;
        }
      }
      arrayDepth = Math.max(0, arrayDepth + deltaBracketDepth(code));
      if (arrayDepth === 0 && currentName && pendingArrayKey) {
        applyAssignment(ensureServer(currentName), currentSubTable, pendingArrayKey, pendingArrayBuf);
        pendingArrayKey = null;
        pendingArrayBuf = '';
      }
      continue;
    }

    const header = parseTomlTableHeader(line);
    if (header) {
      if (header.mcpServerName) {
        const acc = ensureServer(header.mcpServerName);
        if (!header.mcpSubTable) acc.hasMainTable = true;
        if (currentName === header.mcpServerName && pendingGap.length > 0) {
          acc.rawLines.push(...pendingGap);
        } else if (currentName !== header.mcpServerName && acc.rawLines.length > 0) {
          acc.rawLines.push('');
        }
        pendingGap = [];
        acc.rawLines.push(line);
        currentName = header.mcpServerName;
        currentSubTable = header.mcpSubTable;
      } else {
        currentName = undefined;
        currentSubTable = undefined;
        pendingGap = [];
      }
      continue;
    }

    if (!currentName) {
      // Track multiline array even outside mcp_servers so we never misparse table headers
      const kvOutside = parseTomlKeyVal(trimmed);
      if (kvOutside && kvOutside.value.startsWith('[')) {
        const d = deltaBracketDepth(kvOutside.value);
        if (d > 0) arrayDepth = d;
      }
      continue;
    }

    const acc = ensureServer(currentName);
    if (trimmed === '') {
      pendingGap.push(line);
      continue;
    }

    // Active line inside current server section: flush pending internal gap/comments
    if (pendingGap.length > 0) {
      acc.rawLines.push(...pendingGap);
      pendingGap = [];
    }
    acc.rawLines.push(line);

    const kv = parseTomlKeyVal(trimmed);
    if (kv) {
      if (kv.value.startsWith('[')) {
        const d = deltaBracketDepth(kv.value);
        if (d > 0) {
          arrayDepth = d;
          pendingArrayKey = kv.key;
          pendingArrayBuf = kv.value;
          continue;
        }
      }
      applyAssignment(acc, currentSubTable, kv.key, kv.value);
    }
  }

  const results: ParsedCodexTomlMcpServer[] = [];
  for (const name of order) {
    const acc = byName.get(name)!;
    if (!acc.hasMainTable) continue; // Skip orphan sub-tables
    const envKeys = Object.keys(acc.env);
    results.push({
      name: acc.name,
      command: acc.command,
      args: acc.args,
      env: envKeys.length > 0 ? acc.env : undefined,
      url: acc.url,
      disabled: acc.disabled,
      rawTomlBlock: acc.rawLines.join('\n').trim(),
    });
  }
  return results;
}

export function hasCodexTomlMcpServer(toml: string, serverName: string): boolean {
  return parseCodexTomlMcpServers(toml).some((s) => s.name === serverName);
}

/**
 * Losslessly strips `[mcp_servers.<name>]` and ALL `[mcp_servers.<name>.*]` sub-tables from Codex `config.toml`,
 * preserving every other TOML table, key, and comment cleanly.
 */
export function stripCodexTomlMcpServer(
  toml: string,
  serverName: string
): { removed: boolean; rawTomlBlock?: string; nextToml: string } {
  const lines = toml.split(/\r?\n/);
  const keptLines: string[] = [];
  const removedLines: string[] = [];
  let inTarget = false;
  let pendingGap: string[] = [];
  let arrayDepth = 0;
  let removedAny = false;

  for (const line of lines) {
    const code = stripTomlInlineComment(line);
    const trimmed = code.trim();

    if (arrayDepth > 0) {
      if (inTarget) {
        if (pendingGap.length > 0) {
          removedLines.push(...pendingGap);
          pendingGap = [];
        }
        removedLines.push(line);
      } else {
        keptLines.push(line);
      }
      arrayDepth = Math.max(0, arrayDepth + deltaBracketDepth(code));
      continue;
    }

    const header = parseTomlTableHeader(line);
    if (header) {
      if (header.mcpServerName === serverName) {
        if (inTarget && pendingGap.length > 0) {
          removedLines.push(...pendingGap);
        } else if (!inTarget && removedLines.length > 0) {
          removedLines.push('');
        }
        pendingGap = [];
        inTarget = true;
        removedAny = true;
        removedLines.push(line);
      } else {
        if (inTarget) {
          // Comments / blank lines right before a DIFFERENT table belong to the kept file!
          if (pendingGap.length > 0) {
            keptLines.push(...pendingGap);
            pendingGap = [];
          }
          inTarget = false;
        }
        keptLines.push(line);
      }
      continue;
    }

    if (inTarget) {
      if (trimmed === '') {
        pendingGap.push(line);
        continue;
      }
      if (pendingGap.length > 0) {
        removedLines.push(...pendingGap);
        pendingGap = [];
      }
      removedLines.push(line);
      const kv = parseTomlKeyVal(trimmed);
      if (kv && kv.value.startsWith('[')) {
        const d = deltaBracketDepth(kv.value);
        if (d > 0) arrayDepth = d;
      }
    } else {
      keptLines.push(line);
      const kv = parseTomlKeyVal(trimmed);
      if (kv && kv.value.startsWith('[')) {
        const d = deltaBracketDepth(kv.value);
        if (d > 0) arrayDepth = d;
      }
    }
  }

  if (inTarget && pendingGap.length > 0) {
    keptLines.push(...pendingGap);
  }

  if (!removedAny) {
    return { removed: false, nextToml: toml };
  }

  const cleaned = keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    removed: true,
    rawTomlBlock: removedLines.join('\n').trim(),
    nextToml: cleaned ? cleaned + '\n' : '',
  };
}

export function appendCodexTomlMcpBlock(currentToml: string, rawTomlBlock: string): string {
  const block = rawTomlBlock.trim();
  const base = currentToml.trimEnd();
  if (!base) return block + '\n';
  return `${base}\n\n${block}\n`;
}

/**
 * Safely resolves a JSON container object for `configKeyPath`:
 * - `mcpServers` -> `root.mcpServers`
 * - `mcp` -> `root.mcp`
 * - `projects.<cwd>.mcpServers` -> `root.projects[<cwd>].mcpServers` (handles dots in `<cwd>` safely!)
 */
export function resolveJsonKeyContainer(
  root: Record<string, unknown>,
  configKeyPath: string,
  createMissing: boolean
): Record<string, unknown> | null {
  if (configKeyPath === 'mcpServers' || configKeyPath === 'mcp') {
    if (!isPlainObject(root[configKeyPath])) {
      if (!createMissing) return null;
      root[configKeyPath] = {};
    }
    return root[configKeyPath] as Record<string, unknown>;
  }

  if (configKeyPath.startsWith('projects.') && configKeyPath.endsWith('.mcpServers')) {
    const projectKey = configKeyPath.slice('projects.'.length, -'.mcpServers'.length);
    if (!projectKey) return null;
    if (!isPlainObject(root.projects)) {
      if (!createMissing) return null;
      root.projects = {};
    }
    const projects = root.projects as Record<string, unknown>;
    if (!isPlainObject(projects[projectKey])) {
      if (!createMissing) return null;
      projects[projectKey] = {};
    }
    const projEntry = projects[projectKey] as Record<string, unknown>;
    if (!isPlainObject(projEntry.mcpServers)) {
      if (!createMissing) return null;
      projEntry.mcpServers = {};
    }
    return projEntry.mcpServers as Record<string, unknown>;
  }

  const segments = configKeyPath.split('.').filter(Boolean);
  if (segments.length === 0) return null;
  let cur: Record<string, unknown> = root;
  for (const seg of segments) {
    if (!isPlainObject(cur[seg])) {
      if (!createMissing) return null;
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  return cur;
}

/**
 * Formats and idempotently upserts a managed `[mcp_servers.<serverName>]` block into Codex `config.toml`.
 */
export function upsertCodexTomlManagedMcpServer(
  currentToml: string,
  serverName: string,
  spec: { command: string; args: string[] },
  markers: { start: string; end: string }
): { updated: boolean; nextToml: string } {
  const argsToml = spec.args.map((a) => JSON.stringify(a)).join(', ');
  const key = /^[A-Za-z0-9_-]+$/.test(serverName) ? serverName : JSON.stringify(serverName);
  const block = `${markers.start}
[mcp_servers.${key}]
command = ${JSON.stringify(spec.command)}
args = [${argsToml}]
${markers.end}`;

  const sIdx = currentToml.indexOf(markers.start);
  const eIdx = currentToml.indexOf(markers.end);
  if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
    const nextToml = currentToml.slice(0, sIdx) + block + currentToml.slice(eIdx + markers.end.length);
    return { updated: nextToml !== currentToml, nextToml };
  }

  // If an unmarked [mcp_servers.<serverName>] already exists, replace it cleanly with the managed block
  if (hasCodexTomlMcpServer(currentToml, serverName)) {
    const stripped = stripCodexTomlMcpServer(currentToml, serverName);
    const base = stripped.nextToml.trimEnd();
    const nextToml = base ? `${base}\n\n${block}\n` : `${block}\n`;
    return { updated: nextToml !== currentToml, nextToml };
  }

  const base = currentToml.trimEnd();
  const nextToml = base ? `${base}\n\n${block}\n` : `${block}\n`;
  return { updated: true, nextToml };
}

/**
 * Cleanly removes a managed `[mcp_servers.<serverName>]` block (and fallback unmarked table) from Codex `config.toml`.
 */
export function removeCodexTomlManagedMcpServer(
  currentToml: string,
  serverName: string,
  markers: { start: string; end: string }
): { removed: boolean; nextToml: string } {
  const sIdx = currentToml.indexOf(markers.start);
  const eIdx = currentToml.indexOf(markers.end);
  if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
    const before = currentToml.slice(0, sIdx).replace(/\n+$/, '');
    const after = currentToml.slice(eIdx + markers.end.length).replace(/^\n+/, '');
    const joined = [before, after].filter(Boolean).join('\n\n');
    const nextToml = joined ? joined + '\n' : '';
    return { removed: true, nextToml };
  }

  const stripped = stripCodexTomlMcpServer(currentToml, serverName);
  return { removed: stripped.removed, nextToml: stripped.nextToml };
}
