/**
 * AI 工作的資料庫存放（老師 AI 出題、AI 學習分析共用；docs/plans/ai-questions.md、docs/plans/learning-report.md）：
 * 一次 AI 呼叫可能要一分鐘以上，改存 Cloudflare D1 / SQLite 的 ai_jobs 表後，即使 POST 與 GET 落在不同 Worker isolate 也能拿到結果；
 * 並於 Workers 環境透過 waitUntil 保活背景 Promise 到寫入完成。
 * 結果只給同一個 owner、同一個 scope（例如同一班）拿；拿到結果（完成或失敗）就刪掉，太久沒人拿也刪掉。
 */
import { randomUUID } from 'node:crypto';
import { parseJson, type Db, type Queryable } from './db';

/** 查工作的結果 */
export type JobPeek<R> = { status: 'running' } | { status: 'done'; result: R } | { status: 'failed' };

/** AI 工作的種類 */
export type AiJobKind = 'questions' | 'analysis';

/** 工作預設保留時間（10 分鐘） */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

export interface JobStore<R> {
  /** 開始一個工作（背景執行 run）；回傳工作編號 */
  start: (owner: string, scope: string, run: () => Promise<R>) => Promise<string>;
  /** 查結果：不存在或不是這個 owner／scope 回 null；完成或失敗就刪掉 */
  take: (id: string, owner: string, scope: string) => Promise<JobPeek<R> | null>;
  /** 這個 owner 還在跑的工作數 */
  running: (owner: string) => Promise<number>;
}

/** createJobStore 的設定 */
export interface JobStoreOptions {
  db: Db;
  kind: AiJobKind;
  now: () => Date;
  ttlMs?: number;
  /** Workers 背景非同步工作註冊（ctx.waitUntil），確保回應後仍可把結果寫回 D1 */
  waitUntil?: (p: Promise<unknown>) => void;
}

/** 清除逾時未領取或失敗的 AI 工作紀錄（定時排程使用） */
export async function pruneAiJobs(db: Queryable, now: Date, ttlMs = DEFAULT_TTL_MS): Promise<void> {
  await db.query('DELETE FROM ai_jobs WHERE created_at < ?', [now.getTime() - ttlMs]);
}

/** 建立一個以資料庫為後端的 AI 工作存放 */
export function createJobStore<R>(opts: JobStoreOptions): JobStore<R> {
  const { db, kind, now, waitUntil } = opts;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;

  /** 刪掉超過保留時間的舊工作 */
  const sweep = async () => {
    await db.query('DELETE FROM ai_jobs WHERE kind = ? AND created_at < ?', [kind, now().getTime() - ttlMs]);
  };

  return {
    async start(owner, scope, run) {
      await sweep();
      const id = randomUUID();
      await db.query(
        "INSERT INTO ai_jobs (id, kind, owner, scope, status, result, created_at) VALUES (?, ?, ?, ?, 'running', NULL, ?)",
        [id, kind, owner, scope, now().getTime()],
      );
      const work = run().then(
        async (result) => {
          await db.query("UPDATE ai_jobs SET status = 'done', result = ? WHERE id = ?", [JSON.stringify(result), id]);
        },
        async (err: unknown) => {
          console.warn('AI 工作失敗', (err as Error)?.message ?? err);
          await db.query("UPDATE ai_jobs SET status = 'failed' WHERE id = ?", [id]);
        },
      );
      waitUntil?.(work);
      return id;
    },

    async take(id, owner, scope) {
      const row = (
        await db.query<{ status: string; result: string | null }>(
          'SELECT status, result FROM ai_jobs WHERE id = ? AND kind = ? AND owner = ? AND scope = ?',
          [id, kind, owner, scope],
        )
      )[0];
      if (!row) return null;
      if (row.status === 'running') return { status: 'running' };
      const del = await db.query<{ status: string; result: string | null }>(
        'DELETE FROM ai_jobs WHERE id = ? AND kind = ? AND owner = ? AND scope = ? RETURNING status, result',
        [id, kind, owner, scope],
      );
      if (!del.length) return null;
      return del[0].status === 'done' ? { status: 'done', result: parseJson<R>(del[0].result) } : { status: 'failed' };
    },

    async running(owner) {
      await sweep();
      const rows = await db.query<{ n: number }>("SELECT count(*) AS n FROM ai_jobs WHERE kind = ? AND owner = ? AND status = 'running'", [kind, owner]);
      return Number(rows[0]?.n ?? 0);
    },
  };
}
