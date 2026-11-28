/**
 * 伺服器測試共用工具（使用 Node 24 內建 node:sqlite 記憶體資料庫）。
 */
import { createApp, type AppOptions } from '../../server/app';
import { migrate, resetDb, type Db } from '../../server/db';
import { openDb } from '../../server/sqliteNode';
import type { AvatarConfig } from '../../src/store/save';

/**
 * 開一個測試用 SQLite 記憶體資料庫並建好資料表。
 */
export async function openTestDb(): Promise<Db> {
  const db = await openDb({});
  await migrate(db);
  return db;
}

export { resetDb };

/** 可以手動撥快的時鐘 */
export function fakeClock(start = '2026-10-02T10:00:00+08:00') {
  let t = new Date(start).getTime();
  return {
    now: () => new Date(t),
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** 建立測試用 app 與呼叫 API 的小工具 */
export function makeClient(db: Db, opts: Partial<AppOptions> = {}) {
  const app = createApp({ db, ...opts });
  /** 呼叫 API，回傳狀態碼與 JSON 內容 */
  async function call(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
    const res = await app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  return { app, call };
}

export const AVATAR: AvatarConfig = { animal: 'rabbit', color: '#ffffff', hat: null };

/** 測試帳號名稱的流水號（同一毫秒建好幾個也不會撞名） */
let userSeq = 0;

/** 註冊一位大人（預設只有老師身分），回傳權杖與帳號資料 */
export async function createUser(call: ReturnType<typeof makeClient>['call'], roles: { parent?: boolean; teacher?: boolean } = {}) {
  const username = `user_${++userSeq}`;
  const r = await call('POST', '/api/users', {
    username,
    password: 'teach1234',
    email: `${username}@example.com`,
    parent: roles.parent ?? false,
    teacher: roles.teacher ?? true,
  });
  if (r.status !== 200) throw new Error(`註冊失敗：${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { token: string; user: { id: string; username: string } };
}

/** 建立一個班級（沒給老師權杖時，由一位新註冊的老師建立），回傳代碼與老師的權杖 */
export async function createRoom(call: ReturnType<typeof makeClient>['call'], name = '二年一班', teacherToken?: string) {
  const token = teacherToken ?? (await createUser(call)).token;
  const r = await call('POST', '/api/teacher/rooms', { name }, token);
  if (r.status !== 200) throw new Error(`建立班級失敗：${r.status} ${JSON.stringify(r.body)}`);
  return { code: r.body.room.code as string, token };
}

/** 讓一位孩子加入房間，回傳權杖與帳號 */
export async function joinRoom(call: ReturnType<typeof makeClient>['call'], code: string, nickname = '小安', pin = '1234', extra: Record<string, unknown> = { avatar: AVATAR }) {
  const r = await call('POST', '/api/join', { code, nickname, pin, ...extra });
  if (r.status !== 200) throw new Error(`加入失敗：${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { token: string; account: { id: string; nickname: string }; profile: any; rev: number; room: { code: string; name: string } };
}
