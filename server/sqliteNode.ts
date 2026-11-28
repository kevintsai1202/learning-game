/**
 * 本機與測試用 SQLite 資料庫轉接層（使用 Node 24 內建 node:sqlite DatabaseSync）。
 * 獨立成檔避免被 server/worker.ts 引用而進入 Cloudflare Worker 打包產物。
 */
import { DatabaseSync } from 'node:sqlite';
import { normalizeParams, type BatchStatement, type Db, type Queryable } from './db';

/**
 * 開啟本機或記憶體 SQLite 資料庫。
 * @param filePath 檔案路徑；省略或傳空字串時使用記憶體資料庫 `:memory:`。
 */
export async function openSqlite(filePath?: string): Promise<Db> {
  const sqlite = new DatabaseSync(filePath || ':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  if (filePath) sqlite.exec('PRAGMA journal_mode = WAL');

  /** Promise 互斥鎖尾端：確保非同步呼叫依序進入同一個 SQLite 連線 */
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(job: () => Promise<T> | T): Promise<T> => {
    const run = tail.then(job, job);
    tail = run.catch(() => undefined);
    return run;
  };

  /** 同步執行單筆 SQL 並轉為一般物件陣列（避免 null prototype 影響測試比對） */
  const runSync = <T>(sql: string, params: readonly unknown[] = []): T[] => {
    const norm = normalizeParams(params);
    const stmt = sqlite.prepare(sql);
    if (stmt.columns().length > 0) {
      const rows = stmt.all(...norm) as Record<string, unknown>[];
      return rows.map((r) => ({ ...r })) as T[];
    }
    stmt.run(...norm);
    return [];
  };

  /** 供交易內部使用的 Queryable（直接執行，不重複排隊鎖） */
  const txQueryable: Queryable = {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      return runSync<T>(sql, params);
    },
  };

  return {
    dialect: 'sqlite',
    query: <T>(sql: string, params: unknown[] = []): Promise<T[]> => exclusive(() => runSync<T>(sql, params)),
    transaction: <T>(fn: (tx: Queryable) => Promise<T>): Promise<T> =>
      exclusive(async () => {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          const result = await fn(txQueryable);
          sqlite.exec('COMMIT');
          return result;
        } catch (err) {
          try {
            sqlite.exec('ROLLBACK');
          } catch {
            // 若交易已被 SQLite 自動復原則忽略
          }
          throw err;
        }
      }),
    batch: (stmts: readonly BatchStatement[]): Promise<void> =>
      exclusive(() => {
        if (!stmts.length) return;
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          for (const s of stmts) runSync(s.sql, s.params ?? []);
          sqlite.exec('COMMIT');
        } catch (err) {
          try {
            sqlite.exec('ROLLBACK');
          } catch {
            // 忽略重複復原錯誤
          }
          throw err;
        }
      }),
    close: (): Promise<void> =>
      exclusive(() => {
        sqlite.close();
      }),
  };
}

/** 開啟本機資料庫（對齊舊介面，供 main.ts 與測試使用） */
export async function openDb(opts: { sqliteFile?: string } = {}): Promise<Db> {
  return openSqlite(opts.sqliteFile);
}
