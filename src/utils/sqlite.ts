import { execFileSync } from 'node:child_process';

export interface ReadOnlySqliteDb {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Array<Record<string, unknown>>;
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
  };
  close: () => void;
}

export type SqliteEngineKind = 'node:sqlite' | 'sqlite3-cli' | 'unavailable';

let cachedNodeSqlite: {
  DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => ReadOnlySqliteDb;
} | null | undefined;
let cachedSqliteCliAvailable: boolean | undefined;

async function loadNodeSqlite(): Promise<typeof cachedNodeSqlite> {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const spec = ['node', 'sqlite'].join(':');
    const mod = (await import(spec)) as {
      DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => ReadOnlySqliteDb;
    };
    cachedNodeSqlite = mod.DatabaseSync ? mod : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

function hasSqlite3Cli(): boolean {
  if (cachedSqliteCliAvailable !== undefined) return cachedSqliteCliAvailable;
  try {
    execFileSync('sqlite3', ['--version'], { stdio: 'ignore', timeout: 2000 });
    cachedSqliteCliAvailable = true;
  } catch {
    cachedSqliteCliAvailable = false;
  }
  return cachedSqliteCliAvailable;
}

function bindSqlLiteral(sql: string, args: unknown[]): string {
  let idx = 0;
  return sql.replace(/\?/g, () => {
    const val = args[idx++];
    if (val === null || val === undefined) return 'NULL';
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) return '0';
      return String(val);
    }
    if (typeof val === 'boolean') return val ? '1' : '0';
    return `'${String(val).replace(/'/g, "''")}'`;
  });
}

function createCliReadOnlySqlite(dbPath: string): ReadOnlySqliteDb {
  const runQuery = (sql: string, args: unknown[]): Array<Record<string, unknown>> => {
    const bound = bindSqlLiteral(sql, args);
    const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, bound], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
  };

  return {
    prepare(sql: string) {
      return {
        all: (...args: unknown[]) => runQuery(sql, args),
        get: (...args: unknown[]) => runQuery(sql, args)[0],
      };
    },
    close() {
      // no persistent handle
    },
  };
}

export async function getSqliteEngineStatus(): Promise<SqliteEngineKind> {
  const mod = await loadNodeSqlite();
  if (mod?.DatabaseSync) return 'node:sqlite';
  if (hasSqlite3Cli()) return 'sqlite3-cli';
  return 'unavailable';
}

/**
 * Safely loads Node's built-in `node:sqlite` (Node >=22.5) without allowing bundlers (esbuild/tsup)
 * to strip the required `node:` scheme prefix. Falls back to read-only `sqlite3 -json` CLI on Node 20.
 */
export async function openReadOnlySqlite(dbPath: string): Promise<ReadOnlySqliteDb | null> {
  const mod = await loadNodeSqlite();
  if (mod?.DatabaseSync) {
    try {
      return new mod.DatabaseSync(dbPath, { readOnly: true });
    } catch {
      return null;
    }
  }
  if (hasSqlite3Cli()) {
    return createCliReadOnlySqlite(dbPath);
  }
  return null;
}
