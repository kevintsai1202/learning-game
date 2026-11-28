/**
 * 多班級（docs/plans/multi-class.md）：一個孩子可以同時在好幾個班級（例如學校的班級＋安親班），最多 MAX_CLASSES 個。
 * 每一班各自的暱稱與孩子密碼放在 class_members；accounts.room_code、pin_hash 是舊欄位，不再讀也不再寫。
 *
 * 兩種「第一個」的定義（全部的程式都用這裡的，才不會不一致）：
 * - 一個孩子的「第一個班級」：最早加入的（joined_at，同時加入再比班級代碼）。回應裡給舊版網頁的 room、
 *   沒說哪一班時進的班級島，都用它。
 * - 兩個孩子的「共同班級」：最早建立的那一班（rooms.created_at，再比代碼）。好友名單上的暱稱、
 *   舊版網頁送禮記在哪一班用它，兩邊看到的一致。
 */
import { asBool, parseJson, type Queryable } from './db';
import type { ClassInfo } from '../src/online/protocol';
import type { CurriculumChoice } from '../src/store/save';
import type { RoomFlags } from '../src/online/realtime';
import { DEFAULT_PLAYGROUND, playgroundSchema, type Playground } from '../src/store/rideKinds';

/** 一個孩子最多幾個班級（使用者決定，第 8 節第 2 點；和畫面共用 protocol.ts 的） */
export { MAX_CLASSES } from '../src/online/protocol';

/** 一筆「我和某位朋友同在一班」的資料（ws.ts / hubDO.ts 從資料庫讀出來，交給 sharedClassNames） */
export interface SharedMembership {
  friendId: string;
  roomCode: string;
  roomCreatedAt: Date;
  /** 朋友在那一班的暱稱 */
  friendNickname: string;
  /** 我在那一班的暱稱 */
  myNickname: string;
}

/** 好友名單上用的名字：朋友在共同班級的暱稱，以及朋友那邊看到的我的名字（同一班） */
export interface SharedName {
  nickname: string;
  myName: string;
  roomCode: string;
}

/**
 * 每位朋友挑「最早建立的共同班級」，回傳朋友 id → 那一班的兩個暱稱。
 * 沒有共同班級的朋友（只是兄弟姊妹）不在結果裡，呼叫端用角色名字。
 */
export function sharedClassNames(rows: SharedMembership[]): Map<string, SharedName> {
  const best = new Map<string, SharedMembership>();
  for (const r of rows) {
    const cur = best.get(r.friendId);
    if (!cur || earlierRoom(r, cur)) best.set(r.friendId, r);
  }
  return new Map([...best].map(([id, r]) => [id, { nickname: r.friendNickname, myName: r.myNickname, roomCode: r.roomCode }]));
}

/** a 的班級是不是比 b 的早建立（同時建立比代碼） */
function earlierRoom(a: Pick<SharedMembership, 'roomCreatedAt' | 'roomCode'>, b: Pick<SharedMembership, 'roomCreatedAt' | 'roomCode'>): boolean {
  const ta = new Date(a.roomCreatedAt).getTime();
  const tb = new Date(b.roomCreatedAt).getTime();
  return ta !== tb ? ta < tb : a.roomCode < b.roomCode;
}

/** 一個孩子在某一班的成員資格（含班級的設定） */
export interface MembershipRow {
  room_code: string;
  nickname: string;
  nickname_key: string;
  /** 這一班的孩子密碼；家長用家長帳號加入、老師還沒設定時是 null */
  pin_hash: string | null;
  joined_at: Date;
  /** 班級名稱 */
  name: string;
  curriculum: CurriculumChoice | null;
  chat_open: boolean;
  gifts_open: boolean;
  /** 班級島的遊樂場（null 是老師還沒設定過，用預設的 4 座） */
  playground: unknown;
  /** 班級內容（班級題庫等）的版本號 */
  content_rev: number;
  room_created_at: Date;
}

/** 一個孩子的所有班級，第一個班級在前面（最早加入的） */
export async function membershipsOf(q: Queryable, accountId: string): Promise<MembershipRow[]> {
  const rows = await q.query<{
    room_code: string;
    nickname: string;
    nickname_key: string;
    pin_hash: string | null;
    joined_at: string | Date;
    name: string;
    curriculum: string | CurriculumChoice | null;
    chat_open: number | boolean;
    gifts_open: number | boolean;
    playground: string | unknown;
    content_rev: number;
    room_created_at: string | Date;
  }>(
    `SELECT m.room_code, m.nickname, m.nickname_key, m.pin_hash, m.joined_at, r.name, r.curriculum, r.chat_open, r.gifts_open, r.playground, r.content_rev, r.created_at AS room_created_at
     FROM class_members m JOIN rooms r ON r.code = m.room_code
     WHERE m.account_id = ? ORDER BY m.joined_at, m.room_code`,
    [accountId],
  );
  return rows.map((r) => ({
    room_code: r.room_code,
    nickname: r.nickname,
    nickname_key: r.nickname_key,
    pin_hash: r.pin_hash,
    joined_at: new Date(r.joined_at),
    name: r.name,
    curriculum: r.curriculum ? parseJson<CurriculumChoice>(r.curriculum) : null,
    chat_open: asBool(r.chat_open),
    gifts_open: asBool(r.gifts_open),
    playground: r.playground ? parseJson<unknown>(r.playground) : null,
    content_rev: r.content_rev ?? 0,
    room_created_at: new Date(r.room_created_at),
  }));
}

/** 回應給孩子裝置的班級清單（代碼、名稱、班級教材、這一班的暱稱），第一個班級在前面 */
export function classInfos(rows: MembershipRow[]): ClassInfo[] {
  return rows.map((m) => ({ code: m.room_code, name: m.name, curriculum: m.curriculum ?? null, contentRev: m.content_rev ?? 0, nickname: m.nickname }));
}

/** 班級的開關（即時連線用） */
export function flagsOf(m: { chat_open: boolean | number; gifts_open: boolean | number; playground: unknown }): RoomFlags {
  return { chatOpen: asBool(m.chat_open), giftsOpen: asBool(m.gifts_open), playground: playgroundOf(m.playground) };
}

/** 資料表裡的遊樂場：老師還沒設定過（null）或格式不對是預設的 4 座；老師設定過就照存的（全空也是） */
export function playgroundOf(v: unknown): Playground {
  const parsed = v === null || v === undefined ? null : parseJson<unknown>(v);
  const r = playgroundSchema.safeParse(parsed);
  return r.success ? r.data : [...DEFAULT_PLAYGROUND];
}

/**
 * 撤銷某一班發的 class 權杖（用那一班的代碼＋暱稱＋密碼登入拿到的）。
 * 條件一定要有 via = 'class'：家長權杖的 room_code 是發權杖當時的班級，不能拿來判斷。
 */
export async function revokeClassTokens(q: Queryable, accountId: string, roomCode: string): Promise<void> {
  await q.query("DELETE FROM tokens WHERE account_id = ? AND via = 'class' AND room_code = ?", [accountId, roomCode]);
}

/**
 * 老師換了教室密碼（L3）：這一班的教室權杖，以及平板從名單點進去發的孩子權杖（via 'tablet'）全部撤銷。
 * 回傳被撤銷權杖的孩子帳號 id（不重複），讓呼叫端把他們踢下線。在家用代碼登入的（class）與家長裝置（parent）不受影響
 */
export async function revokeClassroomTokens(q: Queryable, roomCode: string): Promise<string[]> {
  const rows = await q.query<{ account_id: string | null }>(
    "DELETE FROM tokens WHERE room_code = ? AND (kind = 'classroom' OR (kind = 'kid' AND via = 'tablet')) RETURNING account_id",
    [roomCode],
  );
  return [...new Set(rows.map((r) => r.account_id).filter((id): id is string => id !== null))];
}

/**
 * 讓一個孩子離開某一班（只在交易裡呼叫，那一班的禮物要先結清）：刪掉成員資格與用那一班登入的權杖
 * （代碼登入的 class 與平板的 tablet；家長裝置的留著）
 */
export async function leaveClass(tx: Queryable, accountId: string, roomCode: string): Promise<void> {
  await tx.query('DELETE FROM class_members WHERE account_id = ? AND room_code = ?', [accountId, roomCode]);
  await tx.query("DELETE FROM tokens WHERE account_id = ? AND via IN ('class', 'tablet') AND room_code = ?", [accountId, roomCode]);
}

/** 我和每位同學的共同班級（好友名單的名字用；交給 sharedClassNames 挑最早建立的那一班） */
export async function sharedMembershipsOf(q: Queryable, accountId: string): Promise<SharedMembership[]> {
  const rows = await q.query<{ friend_id: string; room_code: string; room_created_at: string | Date; friend_nickname: string; my_nickname: string }>(
    `SELECT other.account_id AS friend_id, mine.room_code, r.created_at AS room_created_at, other.nickname AS friend_nickname, mine.nickname AS my_nickname
     FROM class_members mine
     JOIN class_members other ON other.room_code = mine.room_code AND other.account_id <> mine.account_id
     JOIN rooms r ON r.code = mine.room_code
     WHERE mine.account_id = ?`,
    [accountId],
  );
  return rows.map((r) => ({
    friendId: r.friend_id,
    roomCode: r.room_code,
    roomCreatedAt: new Date(r.room_created_at),
    friendNickname: r.friend_nickname,
    myNickname: r.my_nickname,
  }));
}
