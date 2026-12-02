export interface ReadOnlySqliteDb {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Array<Record<string, unknown>>;
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
  };
  close: () => void;
}

/**
 * Safely loads Node's built-in `node:sqlite` without allowing bundlers (esbuild/tsup)
 * to strip the required `node:` scheme prefix.
 */
export async function openReadOnlySqlite(dbPath: string): Promise<ReadOnlySqliteDb | null> {
  try {
    const spec = ['node', 'sqlite'].join(':');
    const mod = (await import(spec)) as {
      DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => ReadOnlySqliteDb;
    };
    if (!mod.DatabaseSync) return null;
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}
